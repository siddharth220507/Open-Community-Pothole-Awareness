"""
CivicWatch MPU6050 Accelerometer Bridge
---------------------------------------
Reads ESP32 + MPU6050 telemetry, normalizes Z-axis acceleration to g, computes the
instantaneous vertical jolt and forwards samples to the CivicWatch backend so the
AI ingest route can fuse vision (YOLO) with physical sensor evidence.

Input modes (pick one):
  1) USB Serial (default): one JSON line per sample at ~20-50 Hz, e.g.
     {"type":"imu","ms":1234,"ax":0.01,"ay":-0.02,"az":1.004,
      "gps_fix":true,"lat":23.8145,"lng":86.4412,"speed_kmh":14.2}
     CSV lines are accepted too:  ax,ay,az[,lat,lng,speed_kmh]
  2) HTTP polling of the ESP32 backup endpoint: --esp32-ip 192.168.1.50

Output:
  POST http://localhost:5000/api/telemetry  (header x-ingest-key from backend/.env)
  { gps_fix, sats, lat, lng, speed_kmh, ax_g, ay_g, az_g, jolt_g,
    z_shock, bump, mpu_severity, ts, source }
  The backend keeps the packet as the live node state and in its 15 s fusion
  buffer, which powers GET /api/telemetry/status (NODE STATUS / sats / coords)
  and the Double Verification sensor fusion in ai-ingest.

Units: firmware sends acceleration in g. Values above 3.5 are assumed to be m/s^2
and divided by 9.80665, so either firmware format works.
"""

from __future__ import annotations

import argparse
import json
import math
import queue
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import requests

G_TO_MS2 = 9.80665
GRAVITY_G = 1.0
DEFAULT_BACKEND_URL = "http://localhost:5000"
DEFAULT_API_KEY = "civicwatch-yolo-2026"
DEFAULT_BAUD = 115200
DEFAULT_POST_HZ = 10.0
DEFAULT_HTTP_POLL_HZ = 10.0
TELEMETRY_PATH = "/api/telemetry"

# Sustained serial silence (s) before the port is reopened.
SERIAL_READ_TIMEOUT_S = 1.0
SERIAL_REOPEN_DELAY_S = 2.0


def load_env_value(key: str) -> str | None:
    """Read one key from a nearby .env without a python-dotenv dependency."""
    here = Path(__file__).resolve().parent
    candidates = [
        here / ".env",
        here.parent / ".env",
        here.parent / "backend" / ".env",
        Path.cwd() / ".env",
        Path.cwd() / "backend" / ".env",
    ]
    for candidate in candidates:
        try:
            lines = candidate.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            continue
        for line in lines:
            text = line.strip()
            if not text or text.startswith("#") or "=" not in text:
                continue
            name, _, value = text.partition("=")
            if name.strip() != key:
                continue
            return value.strip().strip('"').strip("'") or None
    return None


def env_ingest_key() -> str:
    """Telemetry ingest key from backend/.env (INGEST_KEY or AI_INGEST_KEY)."""
    for key in ("INGEST_KEY", "AI_INGEST_KEY"):
        value = load_env_value(key)
        if value:
            return value
    return DEFAULT_API_KEY


@dataclass
class SensorSample:
    ts_ms: int
    ax_g: float
    ay_g: float
    az_g: float
    jolt_g: float
    lat: float | None
    lng: float | None
    speed_kmh: float | None
    gps_fix: bool
    sats: int
    source: str
    z_shock_ms2: float
    # "packet" = this packet carried GPS, "cache" = borrowed fix, "none" = unknown.
    gps_source: str = "packet"

    def to_payload(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "ax_g": round(self.ax_g, 3),
            "ay_g": round(self.ay_g, 3),
            "az_g": round(self.az_g, 3),
            "jolt_g": self.jolt_g,
            "z_shock": round(self.z_shock_ms2, 2),
            "bump": self.jolt_g >= 0.35,
            "mpu_severity": classify_jolt(self.jolt_g),
            "ts": self.ts_ms,
            "source": self.source,
        }
        # With no fresh fix the GPS keys are omitted, so the backend keeps the live
        # fix it already has instead of clearing it to False / 0 satellites.
        if self.gps_source == "none":
            return payload
        payload["gps_fix"] = self.gps_fix
        payload["sats"] = self.sats
        if self.lat is not None and self.lng is not None:
            payload["lat"] = round(self.lat, 6)
            payload["lng"] = round(self.lng, 6)
        if self.speed_kmh is not None:
            payload["speed_kmh"] = round(self.speed_kmh, 2)
        return payload


def classify_jolt(jolt_g: float) -> str:
    if jolt_g >= 1.0:
        return "High"
    if jolt_g >= 0.55:
        return "Medium"
    if jolt_g >= 0.25:
        return "Low"
    return "None"


def _number(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def normalize_az_g(az: float | None) -> float | None:
    """Firmware may send g or m/s^2; anything above 3.5 is treated as m/s^2."""
    if az is None:
        return None
    return az / G_TO_MS2 if abs(az) > 3.5 else az


def _flag(value: Any) -> bool:
    """Firmware sends JSON booleans, but accept 0/1 and "true"/"false" too."""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on", "fix"}
    return bool(value)


GPS_CACHE_MAX_AGE_S = 10.0
GPS_LAT_KEYS = ("lat", "latitude")
GPS_LNG_KEYS = ("lng", "lon", "longitude")
GPS_SATS_KEYS = ("sats", "satellites")

# Thread-safe GPS cache: a 10 Hz IMU stream must never wipe the live fix.
_gps_lock = threading.Lock()
_gps_cache: dict[str, Any] = {
    "gps_fix": False,
    "lat": None,
    "lng": None,
    "sats": 0,
    "speed": None,
    "ts": 0.0,
}


def _first_number(fields: dict[str, Any], names: tuple[str, ...]) -> float | None:
    """First numeric value found under any of the accepted key names."""
    for name in names:
        if name in fields:
            value = _number(fields.get(name))
            if value is not None:
                return value
    return None


def _has_gps_fields(fields: dict[str, Any]) -> bool:
    if str(fields.get("type", "")).strip().lower() == "gps":
        return True
    return any(
        name in fields for name in (*GPS_LAT_KEYS, *GPS_LNG_KEYS, *GPS_SATS_KEYS, "gps_fix")
    )


def _store_gps_cache(
    gps_fix: bool, lat: float | None, lng: float | None, sats: int, speed: float | None
) -> None:
    with _gps_lock:
        _gps_cache.update(
            gps_fix=bool(gps_fix), lat=lat, lng=lng, sats=int(sats), speed=speed, ts=time.monotonic()
        )


def _cached_gps() -> dict[str, Any] | None:
    """Last real fix if it is still fresh (<= 10 s), else None."""
    with _gps_lock:
        if not _gps_cache["gps_fix"] or _gps_cache["lat"] is None or _gps_cache["lng"] is None:
            return None
        age = time.monotonic() - float(_gps_cache["ts"] or 0.0)
        if age > GPS_CACHE_MAX_AGE_S:
            return None
        return dict(_gps_cache)


def build_sample(fields: dict[str, Any], source: str) -> SensorSample | None:
    az_raw = _number(fields.get("az_g"))
    if az_raw is None:
        az_raw = _number(fields.get("az"))

    lat = _first_number(fields, GPS_LAT_KEYS)
    lng = _first_number(fields, GPS_LNG_KEYS)
    sats_raw = _first_number(fields, GPS_SATS_KEYS)
    gps_packet = _has_gps_fields(fields)

    # A GPS-only heartbeat (firmware type "gps") must still refresh live node
    # state: NODE STATUS reads Online whenever packets arrive, even with 0 sats.
    if az_raw is None and lat is None and lng is None and sats_raw is None:
        return None

    az_g = normalize_az_g(az_raw)
    if az_g is None:
        az_g = GRAVITY_G

    ax_g = _number(fields.get("ax_g"))
    if ax_g is None:
        ax_g = _number(fields.get("ax"))
    if ax_g is None:
        ax_g = 0.0

    ay_g = _number(fields.get("ay_g"))
    if ay_g is None:
        ay_g = _number(fields.get("ay"))
    if ay_g is None:
        ay_g = 0.0

    speed = _number(fields.get("speed_kmh"))
    if speed is None:
        speed = _number(fields.get("speed"))
    if speed is None:
        speed = _first_number(fields, ("speed_mps",))

    raw_fix = fields.get("gps_fix")
    has_fix = _flag(raw_fix) if raw_fix is not None else (lat is not None and lng is not None)
    if has_fix and (lat is None or lng is None or (abs(lat) < 1e-6 and abs(lng) < 1e-6)):
        has_fix = False
    if not has_fix:
        lat = None
        lng = None

    sats = 0 if sats_raw is None else max(0, min(99, int(sats_raw)))
    sats = max(sats, 0)

    # A packet with GPS fields refreshes the cache. An IMU-only packet borrows the
    # cached fix (up to 10 s old) instead of reporting gps_fix False / sats 0.
    gps_source = "none"
    if gps_packet:
        _store_gps_cache(has_fix, lat, lng, sats, speed)
        gps_source = "packet"
    else:
        cached = _cached_gps()
        if cached is not None:
            has_fix = True
            lat = cached["lat"]
            lng = cached["lng"]
            sats = max(0, int(cached["sats"] or 0))
            if speed is None:
                speed = cached["speed"]
            gps_source = "cache"

    # Firmware computes jolt against its calibrated resting baseline, which beats
    # assuming exactly 1 g on a tilted mount.
    firmware_jolt = _number(fields.get("jolt_g"))
    jolt_g = (
        round(abs(firmware_jolt), 3)
        if firmware_jolt is not None
        else round(abs(az_g - GRAVITY_G), 3)
    )
    epoch_ts = _number(fields.get("ts"))
    ts_ms = int(epoch_ts) if epoch_ts is not None and epoch_ts > 1e12 else int(time.time() * 1000)

    return SensorSample(
        ts_ms=ts_ms,
        ax_g=ax_g,
        ay_g=ay_g,
        az_g=az_g,
        jolt_g=jolt_g,
        lat=lat,
        lng=lng,
        speed_kmh=speed,
        gps_fix=has_fix,
        sats=sats,
        source=source,
        z_shock_ms2=jolt_g * G_TO_MS2,
        gps_source=gps_source,
    )


def parse_line(line: str, source: str) -> SensorSample | None:
    text = (line or "").strip()
    if not text:
        return None

    if text.startswith("{"):
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            return None
        if not isinstance(parsed, dict):
            return None
        return build_sample(parsed, source)

    # CSV fallback: ax,ay,az[,lat,lng,speed_kmh] with optional non-numeric prefix.
    numbers: list[float] = []
    for token in text.split(","):
        value = _number(token.strip())
        if value is not None:
            numbers.append(value)
    if len(numbers) < 3:
        return None

    fields: dict[str, Any] = {"ax": numbers[0], "ay": numbers[1], "az": numbers[2]}
    if len(numbers) >= 5:
        fields["lat"] = numbers[3]
        fields["lng"] = numbers[4]
        fields["gps_fix"] = True
    if len(numbers) >= 6:
        fields["speed_kmh"] = numbers[5]
    return build_sample(fields, source)


class TelemetryPoster:
    """Rate-limited background uploader so serial reads never block on HTTP."""

    def __init__(
        self,
        backend_url: str,
        api_key: str,
        post_hz: float,
        dry_run: bool = False,
        verbose: bool = False,
    ) -> None:
        self._url = f"{backend_url.rstrip('/')}{TELEMETRY_PATH}"
        self._api_key = api_key
        self._min_interval = 1.0 / max(1.0, post_hz)
        self._dry_run = dry_run
        self._verbose = verbose
        self._queue: queue.Queue[SensorSample | None] = queue.Queue(maxsize=128)
        self._last_submit = 0.0
        self._stop = threading.Event()
        self._session = requests.Session()
        self.sent = 0
        self.failed = 0
        self.last_error: str | None = None
        self._logged_error: str | None = None
        # Strongest transient seen between two allowed POSTs, so a short pothole
        # spike is never lost to the post-rate decimation.
        self._pending_peak: SensorSample | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def submit(self, sample: SensorSample) -> bool:
        now = time.monotonic()
        # A GPS update is never decimated: it goes out at once, so the live fix and
        # the backend node state stay current even at a high IMU rate.
        gps_update = sample.gps_source == "packet" or sample.gps_fix is True
        if not gps_update and now - self._last_submit < self._min_interval:
            if self._pending_peak is None or sample.jolt_g > self._pending_peak.jolt_g:
                self._pending_peak = sample
            return False

        self._last_submit = now
        batch = [sample]
        if self._pending_peak is not None:
            batch.insert(0, self._pending_peak)
            self._pending_peak = None

        for item in batch:
            self._dispatch(item)
        return True

    def _dispatch(self, sample: SensorSample) -> None:
        if self._dry_run:
            print(f"[DryRun] {json.dumps(sample.to_payload())}", flush=True)
            self.sent += 1
            return
        try:
            self._queue.put_nowait(sample)
        except queue.Full:
            # Keep the freshest sample: drop the oldest queued one.
            try:
                self._queue.get_nowait()
                self._queue.put_nowait(sample)
            except (queue.Empty, queue.Full):
                pass

    def _post(self, payload: dict[str, Any]) -> bool:
        for attempt in range(3):
            try:
                response = self._session.post(
                    self._url,
                    json=payload,
                    headers={"x-ingest-key": self._api_key, "x-api-key": self._api_key},
                    timeout=2.0,
                )
                if response.ok:
                    self.last_error = None
                    return True
                self.last_error = f"HTTP {response.status_code}"
            except requests.RequestException as exc:
                self.last_error = str(exc)
            if attempt < 2:
                time.sleep(0.2 * (attempt + 1))
        return False

    def _run(self) -> None:
        while not self._stop.is_set():
            try:
                sample = self._queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if sample is None:
                break
            payload = sample.to_payload()
            if self._post(payload):
                self.sent += 1
                if self._verbose:
                    print(f"[POST] jolt={payload['jolt_g']}g az={payload['az_g']}g", flush=True)
            else:
                self.failed += 1
                if self.failed % 50 == 1 or self.last_error != self._logged_error:
                    print(f"[POST ERR] {self.last_error}", flush=True)
                    self._logged_error = self.last_error

    def stop(self) -> None:
        self._stop.set()
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass
        self._thread.join(timeout=3)
        self._session.close()


def auto_detect_port() -> str | None:
    try:
        from serial.tools import list_ports
    except ImportError:
        return None
    candidates = list(list_ports.comports())
    if not candidates:
        return None
    preferred = ("cp210", "ch340", "ch910", "silicon labs", "usb serial", "usb-serial")
    for port in candidates:
        haystack = f"{port.description} {port.manufacturer or ''}".lower()
        if any(token in haystack for token in preferred):
            return port.device
    return candidates[0].device


def serial_reader(port: str, baud: int, poster: TelemetryPoster, stop: threading.Event) -> None:
    try:
        import serial
    except ImportError:
        print(
            "[Bridge] pyserial is not installed; install it with "
            "`backend\\.venv\\Scripts\\python.exe -m pip install pyserial` "
            "or use --esp32-ip for HTTP polling.",
            flush=True,
        )
        return

    while not stop.is_set():
        try:
            connection = serial.Serial(port, baud, timeout=SERIAL_READ_TIMEOUT_S)
        except Exception as exc:  # serial.SerialException & OS errors
            print(f"[Bridge] Could not open {port}: {exc}. Retrying...", flush=True)
            stop.wait(SERIAL_REOPEN_DELAY_S)
            continue

        print(f"[Bridge] Serial open on {port} @ {baud} baud", flush=True)
        try:
            while not stop.is_set():
                raw = connection.readline()
                if not raw:
                    continue
                line = raw.decode("utf-8", errors="ignore").strip()
                sample = parse_line(line, "esp32_serial")
                if sample is not None:
                    poster.submit(sample)
        except Exception as exc:
            print(f"[Bridge] Serial read error: {exc}", flush=True)
        finally:
            try:
                connection.close()
            except Exception:
                pass

        if not stop.is_set():
            stop.wait(SERIAL_REOPEN_DELAY_S)


def esp32_url(esp32_arg: str | None) -> str | None:
    if not esp32_arg:
        return None
    raw = esp32_arg.strip()
    if not raw:
        return None
    if not raw.startswith(("http://", "https://")):
        raw = f"http://{raw}"
    return raw if raw.rstrip("/").endswith("/telemetry") else f"{raw.rstrip('/')}/telemetry"


def http_reader(url: str, poll_hz: float, poster: TelemetryPoster, stop: threading.Event) -> None:
    session = requests.Session()
    interval = 1.0 / max(1.0, poll_hz)
    print(f"[Bridge] Polling ESP32 telemetry at {url}", flush=True)
    while not stop.is_set():
        try:
            response = session.get(url, timeout=1.5)
            if response.ok:
                data = response.json()
                if isinstance(data, dict):
                    sample = build_sample(data, "esp32_http")
                    if sample is not None:
                        poster.submit(sample)
        except (requests.RequestException, ValueError):
            pass
        stop.wait(interval)
    session.close()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="CivicWatch MPU6050 accelerometer bridge (serial or HTTP telemetry -> backend)"
    )
    parser.add_argument("--port", default="auto", help="Serial port (e.g. COM5) or 'auto' (default: auto)")
    parser.add_argument("--baud", type=int, default=DEFAULT_BAUD, help=f"Serial baud rate (default: {DEFAULT_BAUD})")
    parser.add_argument("--esp32-ip", default=None, help="Poll http://<ip>/telemetry instead of reading serial")
    parser.add_argument("--http-poll-hz", type=float, default=DEFAULT_HTTP_POLL_HZ, help="ESP32 HTTP poll rate")
    parser.add_argument("--backend-url", default=DEFAULT_BACKEND_URL, help=f"Backend base URL (default: {DEFAULT_BACKEND_URL})")
    parser.add_argument(
        "--api-key",
        default=env_ingest_key(),
        help="Telemetry ingest key from backend/.env (INGEST_KEY / AI_INGEST_KEY), sent as x-ingest-key",
    )
    parser.add_argument("--post-hz", type=float, default=DEFAULT_POST_HZ, help=f"Telemetry POST rate (default: {DEFAULT_POST_HZ})")
    parser.add_argument("--dry-run", action="store_true", help="Print normalized samples without posting")
    parser.add_argument("--verbose", action="store_true", help="Log every successful POST")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    stop = threading.Event()

    poster = TelemetryPoster(
        backend_url=args.backend_url,
        api_key=args.api_key,
        post_hz=args.post_hz,
        dry_run=args.dry_run,
        verbose=args.verbose,
    )

    url = esp32_url(args.esp32_ip)
    if url:
        worker = threading.Thread(target=http_reader, args=(url, args.http_poll_hz, poster, stop), daemon=True)
        worker.start()
    else:
        port = args.port
        if not port or port.lower() == "auto":
            port = auto_detect_port()
            if not port:
                print("[Bridge] No serial port detected. Flash the ESP32 or pass --port COMx / --esp32-ip.", flush=True)
                poster.stop()
                return 1
            print(f"[Bridge] Auto-detected serial port: {port}", flush=True)
        worker = threading.Thread(target=serial_reader, args=(port, args.baud, poster, stop), daemon=True)
        worker.start()

    print(
        f"[Bridge] Forwarding to {args.backend_url.rstrip('/')}{TELEMETRY_PATH} "
        f"at up to {args.post_hz:.0f} Hz",
        flush=True,
    )

    try:
        while True:
            time.sleep(5.0)
            print(
                f"[Bridge] posted={poster.sent} failed={poster.failed}"
                + (f" last_error={poster.last_error}" if poster.last_error else ""),
                flush=True,
            )
    except KeyboardInterrupt:
        print("\n[Bridge] Stopping...", flush=True)
    finally:
        stop.set()
        poster.stop()
        worker.join(timeout=3)

    return 0


if __name__ == "__main__":
    sys.exit(main())
