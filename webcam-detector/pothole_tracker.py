"""
CivicWatch Pothole Detector & ByteTrack Tracker
-----------------------------------------------
- Auto-downloads trained YOLOv8 pothole weights from Hugging Face:
  Harisanth/Pothole-Finetuned-YOLOv8 -> webcam-detector/models/best.pt
- Polls live ESP32 + NEO-6M GPS (+ optional MPU6050) telemetry over Wi-Fi from:
  GET http://localhost:5000/api/reports/hardware-telemetry
  or directly via --esp32-ip http://<ip>/telemetry,
  and registers every coloured detection at the current point.
- One hazard per 5 m spot: a second pothole closer than 5 m to an uploaded spot is
  skipped, so the same hole does not fill the community feed.
- Tracks unique potholes via ByteTrack, computes severity + road_health (0-100),
  saves captures/PTH<track_id>.jpg, and posts exact 10-field JSON + photo to:
  POST http://localhost:5000/api/reports/ai-ingest
"""

from __future__ import annotations

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import queue
import shutil
import threading
import time
from dataclasses import dataclass, field

try:
    import winsound
except ImportError:
    winsound = None
from datetime import datetime
from pathlib import Path
from typing import Any

import cv2
import requests
from huggingface_hub import hf_hub_download, list_repo_files
from ultralytics import YOLO

HF_REPO_ID = "Harisanth/Pothole-Finetuned-YOLOv8"
DEFAULT_API_KEY = "civicwatch-yolo-2026"
DEFAULT_BACKEND_URL = "http://localhost:5000"
DEFAULT_CONF = 0.50
MIN_DETECTION_CONF = 0.50
# Vision alone always scores 15..75; a real MPU6050 jolt can only add on top (<=25).
JOLT_THRESHOLD_G = 0.35
FULL_AREA_RATIO = 0.12
MIN_SEVERITY_POINTS = 15
MAX_SHOCK_BONUS = 25
DEFAULT_LAT = 23.6546
DEFAULT_LNG = 86.4737
DEDUP_RADIUS_M = 10.0
DEFAULT_STREAM_PORT = 5001
STREAM_TARGET_FPS = 15.0
STREAM_JPEG_QUALITY = 75
BEEP_COOLDOWN_SEC = 1.2
BEEP_PAUSE_SEC = 0.06
BEEP_PATTERNS: dict[str, tuple[tuple[int, int], ...]] = {
    "Critical": ((1500, 140), (1900, 220)),
    "Large": ((1400, 120), (1800, 180)),
    "Medium": ((1100, 160),),
    "Small": ((850, 120),),
}

_beep_cooldown_lock = threading.Lock()
_beep_play_lock = threading.Lock()
_last_beep_ts = 0.0

# One hazard per 10 m spot: the spots already sent in this session are remembered, so a
# pothole closer than 10 m to one of them is skipped with no capture and no upload.
_uploaded_spot_lock = threading.Lock()
uploaded_spots: list[tuple[float, float]] = []
MAX_UPLOADED_SPOTS = 500


def haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Great-circle distance between two WGS84 points, in meters."""
    lat1_r, lng1_r, lat2_r, lng2_r = (math.radians(v) for v in (lat1, lng1, lat2, lng2))
    dlat = lat2_r - lat1_r
    dlng = lng2_r - lng1_r
    a = math.sin(dlat / 2) ** 2 + math.cos(lat1_r) * math.cos(lat2_r) * math.sin(dlng / 2) ** 2
    return 2 * 6371000.0 * math.asin(min(1.0, math.sqrt(a)))


def is_within_uploaded_spot(lat: float, lng: float) -> bool:
    with _uploaded_spot_lock:
        return any(
            haversine_m(lat, lng, seen_lat, seen_lng) <= DEDUP_RADIUS_M
            for seen_lat, seen_lng in uploaded_spots
        )


def register_uploaded_spot(lat: float, lng: float) -> None:
    with _uploaded_spot_lock:
        uploaded_spots.append((lat, lng))
        if len(uploaded_spots) > MAX_UPLOADED_SPOTS:
            del uploaded_spots[0 : len(uploaded_spots) - MAX_UPLOADED_SPOTS]


def forget_uploaded_spot(lat: float, lng: float) -> None:
    with _uploaded_spot_lock:
        for index, (seen_lat, seen_lng) in enumerate(uploaded_spots):
            if abs(seen_lat - lat) < 1e-9 and abs(seen_lng - lng) < 1e-9:
                del uploaded_spots[index]
                break

# Severity box colours in BGR order (OpenCV), with white label text on a filled badge.
SEVERITY_BOX_COLORS_BGR: dict[str, tuple[int, int, int]] = {
    "Small": (94, 197, 34),    # green  #22c55e
    "Medium": (22, 115, 249),  # orange #f97316
    "Large": (68, 68, 239),    # red    #ef4444
    "Critical": (68, 68, 239),  # red    #ef4444
}

BASE_DIR = Path(__file__).resolve().parent
MODELS_DIR = BASE_DIR / "models"
CAPTURES_DIR = BASE_DIR / "captures"
LOCAL_WEIGHTS_PATH = MODELS_DIR / "best.pt"


def _safe_float(value: Any, default: float = 0.0) -> float:
    if value is None:
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _safe_int(value: Any, default: int = 0) -> int:
    if value is None:
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _has_valid_coords(lat: Any, lng: Any, gps_fix: Any = True) -> tuple[bool, float, float]:
    if gps_fix is False:
        return False, 0.0, 0.0
    try:
        lat_f = float(lat)
        lng_f = float(lng)
    except (TypeError, ValueError):
        return False, 0.0, 0.0
    if not (-90.0 <= lat_f <= 90.0 and -180.0 <= lng_f <= 180.0):
        return False, 0.0, 0.0
    if abs(lat_f) < 1e-6 and abs(lng_f) < 1e-6:
        return False, 0.0, 0.0
    return True, lat_f, lng_f


def _parse_telemetry_payload(
    payload: dict[str, Any],
    fallback_lat: float,
    fallback_lng: float,
    source_label: str,
) -> dict[str, Any]:
    raw_gps_fix = payload.get("gps_fix", True)
    valid_gps, lat_val, lng_val = _has_valid_coords(payload.get("lat"), payload.get("lng"), raw_gps_fix)
    speed_kmh = _safe_float(payload.get("speed_kmh"), 0.0)
    z_shock = _safe_float(payload.get("z_shock"), 0.0)
    speed_available = bool(payload.get("speed_available", False)) or speed_kmh > 0.0
    shock_available = bool(payload.get("shock_available", False)) or z_shock > 0.0
    mpu_severity = str(payload.get("mpu_severity") or "None")
    # jolt_g is the g-scaled vertical shake; z_shock (m/s²) is only a legacy fallback.
    jolt_g = _safe_float(payload.get("jolt_g"), z_shock / 9.80665 if z_shock > 0.0 else 0.0)
    return {
        "lat": lat_val if valid_gps else fallback_lat,
        "lng": lng_val if valid_gps else fallback_lng,
        "gps_fix": valid_gps,
        "sats": _safe_int(payload.get("sats"), 0),
        "speed_kmh": speed_kmh,
        "z_shock": z_shock,
        "jolt_g": jolt_g,
        "speed_available": speed_available,
        "shock_available": shock_available,
        "bump": bool(payload.get("bump", False)),
        "mpu_severity": mpu_severity,
        "online": True,
        "source_label": source_label if valid_gps else f"{source_label} (No Fix)",
    }


@dataclass
class TelemetrySnapshot:
    gps_fix: bool = False
    sats: int = 0
    lat: float = DEFAULT_LAT
    lng: float = DEFAULT_LNG
    speed_kmh: float = 0.0
    z_shock: float = 0.0
    jolt_g: float = 0.0
    speed_available: bool = False
    shock_available: bool = False
    bump: bool = False
    mpu_severity: str = "None"
    online: bool = False
    source_label: str = "Indoor Fallback"
    lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def read(self, fallback_lat: float, fallback_lng: float) -> dict[str, Any]:
        with self.lock:
            valid_gps, lat_val, lng_val = _has_valid_coords(self.lat, self.lng, self.online and self.gps_fix)
            return {
                "lat": lat_val if valid_gps else fallback_lat,
                "lng": lng_val if valid_gps else fallback_lng,
                "gps_fix": valid_gps,
                "sats": self.sats,
                "speed_kmh": self.speed_kmh,
                "z_shock": self.z_shock,
                "jolt_g": self.jolt_g,
                "speed_available": self.speed_available,
                "shock_available": self.shock_available,
                "bump": self.bump,
                "mpu_severity": self.mpu_severity,
                "online": self.online,
                "source_label": self.source_label if valid_gps else "Indoor Fallback",
            }


def normalize_esp32_url(esp32_arg: str | None) -> str | None:
    if not esp32_arg:
        return None
    raw = esp32_arg.strip()
    if not raw:
        return None
    if not raw.startswith(("http://", "https://")):
        raw = f"http://{raw}"
    if not raw.rstrip("/").endswith("/telemetry"):
        raw = f"{raw.rstrip('/')}/telemetry"
    return raw


def load_pothole_model(weights_path: Path = LOCAL_WEIGHTS_PATH) -> YOLO:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    if weights_path.exists() and weights_path.stat().st_size > 0:
        print(f"[Model] Loading cached weights: {weights_path}")
        return YOLO(str(weights_path))

    print(f"[Model] Downloading weights from Hugging Face ({HF_REPO_ID})...")
    try:
        repo_files = list_repo_files(HF_REPO_ID)
        pt_files = [f for f in repo_files if f.lower().endswith(".pt")]
        if not pt_files:
            raise FileNotFoundError(f"No .pt files found in {HF_REPO_ID}")

        best_candidates = [f for f in pt_files if Path(f).name.lower() == "best.pt"]
        target_file = best_candidates[0] if best_candidates else pt_files[0]
        print(f"[Model] Found remote weight file: {target_file}")

        cached_file = hf_hub_download(repo_id=HF_REPO_ID, filename=target_file)
        shutil.copy2(cached_file, weights_path)
        print(f"[Model] Saved weights to: {weights_path}")
        return YOLO(str(weights_path))
    except Exception as exc:
        print(f"[Model] huggingface_hub download failed ({exc}); falling back to hf:// loader...")
        return YOLO(f"hf://{HF_REPO_ID}")


def telemetry_poller(
    state: TelemetrySnapshot,
    backend_url: str,
    esp32_url: str | None,
    fallback_lat: float,
    fallback_lng: float,
    stop_event: threading.Event,
) -> None:
    session = requests.Session()
    backend_telemetry_url = f"{backend_url.rstrip('/')}/api/reports/hardware-telemetry"

    while not stop_event.is_set():
        online = False
        payload: dict[str, Any] | None = None
        label = "Indoor Fallback"

        if esp32_url:
            try:
                resp = session.get(esp32_url, timeout=1.5)
                if resp.ok:
                    data = resp.json()
                    if isinstance(data, dict):
                        payload = data
                        online = True
                        label = "ESP32 Direct Wi-Fi"
            except Exception:
                payload = None

        if payload is None:
            try:
                resp = session.get(backend_telemetry_url, timeout=1.5)
                if resp.ok:
                    data = resp.json()
                    if isinstance(data, dict) and data.get("online") and isinstance(data.get("telemetry"), dict):
                        payload = data["telemetry"]
                        online = True
                        label = "ESP32 via Backend"
            except Exception:
                payload = None

        with state.lock:
            if online and payload is not None:
                parsed = _parse_telemetry_payload(payload, fallback_lat, fallback_lng, label)
                state.online = True
                state.gps_fix = parsed["gps_fix"]
                state.sats = parsed["sats"]
                state.lat = parsed["lat"]
                state.lng = parsed["lng"]
                state.speed_kmh = parsed["speed_kmh"]
                state.z_shock = parsed["z_shock"]
                state.jolt_g = parsed["jolt_g"]
                state.speed_available = parsed["speed_available"]
                state.shock_available = parsed["shock_available"]
                state.bump = parsed["bump"]
                state.mpu_severity = parsed["mpu_severity"]
                state.source_label = parsed["source_label"]
            else:
                state.online = False
                state.gps_fix = False
                state.sats = 0
                state.lat = fallback_lat
                state.lng = fallback_lng
                state.speed_kmh = 0.0
                state.z_shock = 0.0
                state.jolt_g = 0.0
                state.speed_available = False
                state.shock_available = False
                state.bump = False
                state.mpu_severity = "None"
                state.source_label = "Indoor Fallback"

        stop_event.wait(1.0)


def fetch_fresh_telemetry(
    session: requests.Session,
    backend_url: str,
    esp32_url: str | None,
    last_telem: dict[str, Any],
) -> dict[str, Any]:
    """Perform a fast (0.5s) non-crashing fresh telemetry GET at detection confirm time."""
    target_url = esp32_url if esp32_url else f"{backend_url.rstrip('/')}/api/reports/hardware-telemetry"
    label = "ESP32 Direct Wi-Fi" if esp32_url else "ESP32 via Backend"
    try:
        resp = session.get(target_url, timeout=0.5)
        if not resp.ok:
            return last_telem
        data = resp.json()
        if not isinstance(data, dict):
            return last_telem

        if esp32_url:
            if data.get("online") is False:
                return last_telem
            payload = data
        else:
            if not (data.get("online") and isinstance(data.get("telemetry"), dict)):
                return last_telem
            payload = data["telemetry"]

        return _parse_telemetry_payload(
            payload,
            fallback_lat=_safe_float(last_telem.get("lat"), DEFAULT_LAT),
            fallback_lng=_safe_float(last_telem.get("lng"), DEFAULT_LNG),
            source_label=label,
        )
    except Exception:
        return last_telem


def compute_severity_and_health(
    area_ratio: float,
    confidence: float,
    frame_pothole_count: int,
    jolt_g: float = 0.0,
) -> tuple[str, int]:
    """Vision-first severity (15..75) with an optional additive MPU6050 bonus (<=25).

    The camera alone always yields a usable score, so the tracker never waits for an
    ESP32 / MPU6050 reading. frame_pothole_count is kept for call-site compatibility.
    """
    area_norm = min(1.0, max(0.0, _safe_float(area_ratio, 0.0)) / FULL_AREA_RATIO)
    conf_norm = min(
        1.0,
        max(0.0, (_safe_float(confidence, 0.0) - MIN_DETECTION_CONF) / (1.0 - MIN_DETECTION_CONF)),
    )
    vision_score = round(MIN_SEVERITY_POINTS + area_norm * 45.0 + conf_norm * 15.0)

    safe_jolt = max(0.0, _safe_float(jolt_g, 0.0))
    shock_bonus = min(MAX_SHOCK_BONUS, round(safe_jolt * 25)) if safe_jolt >= JOLT_THRESHOLD_G else 0

    score = min(100, vision_score + shock_bonus)
    severity = (
        "Critical" if score >= 75 else "Large" if score >= 50 else "Medium" if score >= 25 else "Small"
    )
    health = max(5, 100 - score)
    return severity, health


INGEST_LOG_PATH = CAPTURES_DIR / "ingest.log"
INGEST_ATTEMPTS = 3


def log_ingest(message: str) -> None:
    """Print an ingest result and keep it in captures/ingest.log for later checks."""
    line = f"{datetime.now().strftime('%Y-%m-%d %H:%M:%S')} {message}"
    print(line)
    try:
        with INGEST_LOG_PATH.open("a", encoding="utf-8") as fp:
            fp.write(line + "\n")
    except OSError:
        pass


def upload_worker(
    upload_queue: queue.Queue[tuple[dict[str, Any], Path] | None],
    backend_url: str,
    api_key: str,
    dry_run: bool,
    stats: dict[str, int],
) -> None:
    ingest_url = f"{backend_url.rstrip('/')}/api/reports/ai-ingest"
    session = requests.Session()
    jsonl_path = CAPTURES_DIR / "detections.jsonl"

    while True:
        item = upload_queue.get()
        if item is None:
            upload_queue.task_done()
            break

        payload, image_path = item
        payload_lat = _safe_float(payload.get("latitude"), 0.0)
        payload_lng = _safe_float(payload.get("longitude"), 0.0)
        try:
            with jsonl_path.open("a", encoding="utf-8") as fp:
                fp.write(json.dumps(payload) + "\n")

            if dry_run:
                log_ingest(f"[DryRun] Track #{payload['track_id']} payload ready: {json.dumps(payload)}")
                stats["uploaded"] += 1
            else:
                image_bytes = image_path.read_bytes()
                # A busy or freshly started backend can answer 5xx once. Try three times so a
                # real pothole is never lost to a single failed call.
                resp = None
                for attempt in range(1, INGEST_ATTEMPTS + 1):
                    try:
                        resp = session.post(
                            ingest_url,
                            headers={"x-api-key": api_key},
                            files={"photo": (payload["image"], image_bytes, "image/jpeg")},
                            data={"payload": json.dumps(payload)},
                            timeout=10,
                        )
                    except Exception as exc:
                        if attempt == INGEST_ATTEMPTS:
                            raise
                        log_ingest(f"[Ingest RETRY {attempt}] Track #{payload.get('track_id')}: {exc}")
                        time.sleep(1.0)
                        continue
                    if resp.status_code < 500 or attempt == INGEST_ATTEMPTS:
                        break
                    log_ingest(
                        f"[Ingest RETRY {attempt}] Track #{payload.get('track_id')}: HTTP {resp.status_code}"
                    )
                    time.sleep(1.0)
                if resp is not None and resp.status_code in (200, 201):
                    resp_json = resp.json()
                    if resp_json.get("skipped"):
                        # The backend refused this frame; print the reason it gave.
                        log_ingest(
                            f"[Ingest SKIP] Track #{payload.get('track_id')} not registered: "
                            f"{resp_json.get('reason')}"
                        )
                        stats["skipped"] += 1
                    else:
                        log_ingest(
                            f"[Ingest OK {resp.status_code}] Track #{payload.get('track_id')} registered at "
                            f"{payload_lat:.6f},{payload_lng:.6f}."
                        )
                        stats["uploaded"] += 1
                else:
                    # The spot did not reach the feed, so keep it free for a retry.
                    forget_uploaded_spot(payload_lat, payload_lng)
                    log_ingest(f"[Ingest ERR {resp.status_code if resp is not None else 'no reply'}] Track #{payload.get('track_id')}: {(resp.text[:300] if resp is not None else 'no reply')}")
                    stats["failed"] += 1
        except Exception as exc:
            forget_uploaded_spot(payload_lat, payload_lng)
            log_ingest(f"[Ingest EXC] Track #{payload.get('track_id')}: {exc}")
            stats["failed"] += 1
        finally:
            upload_queue.task_done()


def _play_beep_worker(pattern: tuple[tuple[int, int], ...]) -> None:
    with _beep_play_lock:
        if winsound is None:
            for idx, _ in enumerate(pattern):
                if idx > 0:
                    time.sleep(BEEP_PAUSE_SEC)
                print("\a", end="", flush=True)
            return

        for idx, (freq_hz, duration_ms) in enumerate(pattern):
            if idx > 0:
                time.sleep(BEEP_PAUSE_SEC)
            try:
                winsound.Beep(freq_hz, duration_ms)
            except RuntimeError:
                print("\a", end="", flush=True)


def play_beep_alert(severity: str, enabled: bool = True) -> bool:
    """Trigger a non-blocking severity-based beep alert with a 1.2s cooldown."""
    global _last_beep_ts
    if not enabled:
        return False

    pattern = BEEP_PATTERNS.get(severity, BEEP_PATTERNS["Small"])
    now = time.monotonic()
    with _beep_cooldown_lock:
        if now - _last_beep_ts < BEEP_COOLDOWN_SEC:
            return False
        _last_beep_ts = now

    threading.Thread(target=_play_beep_worker, args=(pattern,), daemon=True).start()
    return True


class FrameBroadcaster:
    """Thread-safe latest-frame buffer with background JPEG encoding (~15 FPS)."""

    def __init__(
        self,
        stop_event: threading.Event,
        target_fps: float = STREAM_TARGET_FPS,
        jpeg_quality: int = STREAM_JPEG_QUALITY,
    ) -> None:
        self._stop_event = stop_event
        self._min_interval = 1.0 / max(1.0, target_fps)
        self._jpeg_quality = int(jpeg_quality)
        self._last_accept_ts = 0.0
        self._encode_lock = threading.Lock()
        self._encode_cond = threading.Condition(self._encode_lock)
        self._pending_frame: Any = None
        self._frame_lock = threading.Lock()
        self._frame_cond = threading.Condition(self._frame_lock)
        self._latest_jpeg: bytes | None = None
        self._seq = 0
        self._encoder_thread = threading.Thread(target=self._encoder_loop, daemon=True)
        self._encoder_thread.start()

    def update_frame(self, frame: Any) -> None:
        if self._stop_event.is_set() or frame is None:
            return
        now = time.monotonic()
        if now - self._last_accept_ts < self._min_interval:
            return
        self._last_accept_ts = now
        frame_copy = frame.copy()
        with self._encode_cond:
            self._pending_frame = frame_copy
            self._encode_cond.notify()

    def _encoder_loop(self) -> None:
        encode_params = [int(cv2.IMWRITE_JPEG_QUALITY), self._jpeg_quality]
        while not self._stop_event.is_set():
            with self._encode_cond:
                while self._pending_frame is None and not self._stop_event.is_set():
                    self._encode_cond.wait(timeout=0.5)
                frame_to_encode = self._pending_frame
                self._pending_frame = None
            if frame_to_encode is None:
                continue
            ok, buf = cv2.imencode(".jpg", frame_to_encode, encode_params)
            if ok:
                jpeg_bytes = buf.tobytes()
                with self._frame_cond:
                    self._latest_jpeg = jpeg_bytes
                    self._seq += 1
                    self._frame_cond.notify_all()

    def wait_for_frame(self, last_seq: int, timeout: float = 0.5) -> tuple[int, bytes | None]:
        with self._frame_cond:
            if self._seq == last_seq and not self._stop_event.is_set():
                self._frame_cond.wait(timeout=timeout)
            return self._seq, self._latest_jpeg

    def notify_shutdown(self) -> None:
        with self._encode_cond:
            self._encode_cond.notify_all()
        with self._frame_cond:
            self._frame_cond.notify_all()


class StreamHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        request_handler_cls: type[BaseHTTPRequestHandler],
        broadcaster: FrameBroadcaster,
        stop_event: threading.Event,
    ) -> None:
        self.broadcaster = broadcaster
        self.stop_event = stop_event
        super().__init__(server_address, request_handler_cls)


class MJPEGStreamHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path == "/health":
            body = b'{"online": true}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()
            try:
                self.wfile.write(body)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                pass
            return

        if path == "/video_feed":
            self.send_response(200)
            self.send_header("Content-Type", "multipart/x-mixed-replace; boundary=frame")
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.send_header("Pragma", "no-cache")
            self.send_header("Connection", "close")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.end_headers()

            server: StreamHTTPServer = self.server  # type: ignore[assignment]
            last_seq = 0
            while not server.stop_event.is_set():
                seq, jpeg_bytes = server.broadcaster.wait_for_frame(last_seq, timeout=0.5)
                if jpeg_bytes is None or seq == last_seq:
                    continue
                last_seq = seq
                header = (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    + f"Content-Length: {len(jpeg_bytes)}\r\n\r\n".encode("ascii")
                )
                try:
                    self.wfile.write(header)
                    self.wfile.write(jpeg_bytes)
                    self.wfile.write(b"\r\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    break
            return

        body = b'{"error": "Not found"}'
        self.send_response(404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass


def start_mjpeg_server(
    port: int,
    broadcaster: FrameBroadcaster,
    stop_event: threading.Event,
) -> StreamHTTPServer | None:
    if port <= 0:
        return None
    try:
        server = StreamHTTPServer(("0.0.0.0", port), MJPEGStreamHandler, broadcaster, stop_event)
    except OSError as exc:
        print(f"[Stream] Could not bind MJPEG server on port {port}: {exc}")
        return None
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"[Stream] MJPEG live feed: http://127.0.0.1:{port}/video_feed (health: /health)")
    return server


def open_capture(source_arg: str) -> cv2.VideoCapture:
    source: int | str = int(source_arg) if source_arg.isdigit() else source_arg
    if isinstance(source, int):
        cap = cv2.VideoCapture(source, cv2.CAP_DSHOW)
        if not cap.isOpened():
            cap = cv2.VideoCapture(source)
    else:
        cap = cv2.VideoCapture(source)
    return cap


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="CivicWatch YOLOv8 + ByteTrack Pothole Detector")
    parser.add_argument("--source", default="0", help="Camera index (0, 1), video file path, or RTSP/HTTP stream URL")
    parser.add_argument("--conf", type=float, default=DEFAULT_CONF, help=f"Detection confidence threshold, minimum {MIN_DETECTION_CONF:.2f} (default: {DEFAULT_CONF})")
    parser.add_argument("--backend-url", default=DEFAULT_BACKEND_URL, help=f"Backend base URL (default: {DEFAULT_BACKEND_URL})")
    parser.add_argument("--api-key", default=DEFAULT_API_KEY, help="AI ingest API key (x-api-key)")
    parser.add_argument("--esp32-ip", default=None, help="Direct ESP32 IP or http://<ip>/telemetry URL (optional backup)")
    parser.add_argument("--lat", type=float, default=DEFAULT_LAT, help=f"Indoor fallback latitude (default: {DEFAULT_LAT})")
    parser.add_argument("--lng", type=float, default=DEFAULT_LNG, help=f"Indoor fallback longitude (default: {DEFAULT_LNG})")
    parser.add_argument("--road-name", default="Unknown", help='Default road_name in payload (default: "Unknown")')
    parser.add_argument("--min-frames", type=int, default=1, help="Minimum tracked frames before ingesting a track_id (default: 1, registers on the first solid detection)")
    parser.add_argument("--max-frames", type=int, default=0, help="Optional frame limit (0 = unlimited)")
    parser.add_argument("--no-display", action="store_true", help="Run headless without OpenCV preview window")
    parser.add_argument("--no-beep", action="store_true", help="Mute audible beep alerts on confirmed detections")
    parser.add_argument("--stream-port", type=int, default=DEFAULT_STREAM_PORT, help=f"Port for built-in MJPEG live stream server (default: {DEFAULT_STREAM_PORT})")
    parser.add_argument("--dry-run", action="store_true", help="Save captures & JSON logs locally without POSTing to backend")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    # Never accept sub-50% detections, even when --conf asks for a lower threshold.
    args.conf = max(float(args.conf), MIN_DETECTION_CONF)
    CAPTURES_DIR.mkdir(parents=True, exist_ok=True)

    model = load_pothole_model()
    esp32_url = normalize_esp32_url(args.esp32_ip)

    telemetry_state = TelemetrySnapshot(lat=args.lat, lng=args.lng)
    stop_event = threading.Event()
    poller_thread = threading.Thread(
        target=telemetry_poller,
        args=(telemetry_state, args.backend_url, esp32_url, args.lat, args.lng, stop_event),
        daemon=True,
    )
    poller_thread.start()

    upload_queue: queue.Queue[tuple[dict[str, Any], Path] | None] = queue.Queue()
    upload_stats = {"uploaded": 0, "failed": 0, "skipped": 0}
    worker_thread = threading.Thread(
        target=upload_worker,
        args=(upload_queue, args.backend_url, args.api_key, args.dry_run, upload_stats),
        daemon=True,
    )
    worker_thread.start()

    broadcaster = FrameBroadcaster(stop_event)
    stream_server = start_mjpeg_server(args.stream_port, broadcaster, stop_event)

    cap = open_capture(args.source)
    if not cap.isOpened():
        stop_event.set()
        broadcaster.notify_shutdown()
        if stream_server is not None:
            stream_server.shutdown()
            stream_server.server_close()
        upload_queue.put(None)
        raise RuntimeError(f"Unable to open video source: {args.source}")

    print(f"[Tracker] Running on source={args.source} | conf={args.conf} | backend={args.backend_url}")
    if esp32_url:
        print(f"[Telemetry] Direct ESP32 backup enabled: {esp32_url}")

    beep_enabled = not args.no_beep
    fresh_session = requests.Session()
    track_hits: dict[int, int] = {}
    ingested_tracks: set[int] = set()
    frame_idx = 0

    try:
        while True:
            ok, frame = cap.read()
            if not ok or frame is None:
                break

            frame_idx += 1
            h, w = frame.shape[:2]
            frame_area = max(1, w * h)

            results = model.track(
                frame,
                persist=True,
                tracker="bytetrack.yaml",
                conf=args.conf,
                verbose=False,
            )

            telem = telemetry_state.read(args.lat, args.lng)
            annotated = frame.copy()
            boxes = results[0].boxes if results else None

            if boxes is not None and len(boxes) > 0:
                xyxy_list = boxes.xyxy.cpu().tolist()
                conf_list = boxes.conf.cpu().tolist()
                cls_list = boxes.cls.cpu().tolist()
                id_list = boxes.id.int().cpu().tolist() if boxes.id is not None else [None] * len(xyxy_list)
                frame_count = len(xyxy_list)

                for (x1, y1, x2, y2), conf, cls_idx, track_id in zip(xyxy_list, conf_list, cls_list, id_list):
                    # Reject anything below 50% confidence before tracking, capture, or ingest.
                    if float(conf) < MIN_DETECTION_CONF:
                        continue
                    area_ratio = max(0.0, ((x2 - x1) * (y2 - y1)) / frame_area)
                    severity, road_health = compute_severity_and_health(
                        area_ratio=area_ratio,
                        confidence=float(conf),
                        frame_pothole_count=frame_count,
                        jolt_g=telem["jolt_g"],
                    )

                    # Instant colour-coded box: green (Small), orange (Medium), red
                    # (Large / Critical). Never a grey pending box.
                    color = SEVERITY_BOX_COLORS_BGR.get(severity, (94, 197, 34))
                    ix1, iy1, ix2, iy2 = int(x1), int(y1), int(x2), int(y2)
                    cv2.rectangle(annotated, (ix1, iy1), (ix2, iy2), color, 3)

                    label = f"Pothole | {severity} | {int(round(float(conf) * 100))}%"
                    font_scale, font_thickness = 0.55, 1
                    (text_w, text_h), text_base = cv2.getTextSize(
                        label, cv2.FONT_HERSHEY_SIMPLEX, font_scale, font_thickness
                    )
                    badge_h = text_h + text_base + 8
                    badge_top = max(0, iy1 - badge_h)
                    cv2.rectangle(
                        annotated,
                        (ix1, badge_top),
                        (min(w - 1, ix1 + text_w + 10), badge_top + badge_h),
                        color,
                        -1,
                    )
                    cv2.putText(
                        annotated,
                        label,
                        (ix1 + 5, badge_top + text_h + 4),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        font_scale,
                        (255, 255, 255),
                        font_thickness,
                        cv2.LINE_AA,
                    )

                    if track_id is None:
                        continue

                    tid = int(track_id)
                    track_hits[tid] = track_hits.get(tid, 0) + 1
                    if tid in ingested_tracks or track_hits[tid] < max(1, args.min_frames):
                        continue
                    fresh_telem = fetch_fresh_telemetry(fresh_session, args.backend_url, esp32_url, telem)
                    # Every coloured box is uploaded at once. The current fix is used when
                    # there is one; otherwise the last known point is sent as it is.
                    new_lat = round(_safe_float(fresh_telem.get("lat"), DEFAULT_LAT), 6)
                    new_lng = round(_safe_float(fresh_telem.get("lng"), DEFAULT_LNG), 6)
                    # One hazard per 10 m spot: a pothole within 10 m of an uploaded spot is
                    # skipped here, so it costs no capture and no network delay. The radius
                    # check runs only with a real GPS fix; without a fix every frame sits on
                    # the same fallback point and the check would block every new pothole.
                    has_fix = bool(fresh_telem.get("gps_fix"))
                    if not has_fix:
                        # No live fix: the colour box stays on the preview, but nothing is
                        # captured or uploaded, so no fallback record is created.
                        continue
                    if has_fix and is_within_uploaded_spot(new_lat, new_lng):
                        ingested_tracks.add(tid)
                        log_ingest(
                            f"[Ingest SKIP] Track #{tid} is within {DEDUP_RADIUS_M:.0f} m of an uploaded "
                            f"spot at {new_lat:.6f},{new_lng:.6f}."
                        )
                        continue
                    ingested_tracks.add(tid)
                    if has_fix:
                        register_uploaded_spot(new_lat, new_lng)

                    upload_severity, upload_health = compute_severity_and_health(
                        area_ratio=area_ratio,
                        confidence=float(conf),
                        frame_pothole_count=frame_count,
                        jolt_g=fresh_telem["jolt_g"],
                    )
                    image_filename = f"PTH{tid}.jpg"
                    capture_path = CAPTURES_DIR / image_filename
                    cv2.imwrite(str(capture_path), annotated)

                    payload = {
                        "track_id": tid,
                        "confidence": round(float(conf), 2),
                        "bbox_area_ratio": round(area_ratio, 5),
                        "severity": upload_severity,
                        "road_health": upload_health,
                        "latitude": new_lat,
                        "longitude": new_lng,
                        "road_name": args.road_name,
                        "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
                        "status": "New",
                        "gps_fix": has_fix,
                        "image": image_filename,
                    }
                    upload_queue.put((payload, capture_path))
                    play_beep_alert(upload_severity, enabled=beep_enabled)

            beep_status = "ON" if beep_enabled else "OFF"
            if telem["gps_fix"]:
                hud_line1 = f"GPS: {telem['source_label']} | Lat: {telem['lat']:.5f}, Lng: {telem['lng']:.5f}"
            else:
                hud_line1 = f"GPS: FALLBACK (Registration Paused) | Lat: {telem['lat']:.5f}, Lng: {telem['lng']:.5f}"
            hud_parts = [f"Sats: {telem['sats']}"]
            if telem["speed_available"] or telem["speed_kmh"] > 0.0:
                hud_parts.append(f"Speed: {telem['speed_kmh']:.1f} km/h")
            if telem["shock_available"] or telem["z_shock"] > 0.0:
                hud_parts.append(f"Shock: {telem['z_shock']:.2f}")
            hud_parts.append(f"Uploaded: {upload_stats['uploaded']}")
            hud_parts.append(f"BEEP: {beep_status}")
            hud_line2 = " | ".join(hud_parts)
            cv2.rectangle(annotated, (8, 8), (min(w - 8, 840), 66), (255, 255, 255), -1)
            cv2.rectangle(annotated, (8, 8), (min(w - 8, 840), 66), (226, 232, 240), 1)
            cv2.putText(annotated, hud_line1, (16, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.52, (15, 23, 42), 1, cv2.LINE_AA)
            cv2.putText(annotated, hud_line2, (16, 54), cv2.FONT_HERSHEY_SIMPLEX, 0.50, (51, 65, 85), 1, cv2.LINE_AA)

            broadcaster.update_frame(annotated)

            if not args.no_display:
                cv2.imshow("CivicWatch Pothole Tracker (Q: quit, M: mute)", annotated)
                key = cv2.waitKey(1) & 0xFF
                if key in (ord("q"), ord("Q")):
                    break
                if key in (ord("m"), ord("M")):
                    beep_enabled = not beep_enabled
                    print(f"[Audio] BEEP {'ON' if beep_enabled else 'OFF'}")

            if args.max_frames > 0 and frame_idx >= args.max_frames:
                break
    finally:
        fresh_session.close()
        cap.release()
        if not args.no_display:
            cv2.destroyAllWindows()
        stop_event.set()
        broadcaster.notify_shutdown()
        if stream_server is not None:
            stream_server.shutdown()
            stream_server.server_close()
        upload_queue.put(None)
        upload_queue.join()
        worker_thread.join(timeout=10)
        poller_thread.join(timeout=3)
        print(
            f"[Tracker] Stopped after {frame_idx} frames. "
            f"Tracks ingested: {upload_stats['uploaded']}, failed: {upload_stats['failed']}."
        )


if __name__ == "__main__":
    main()