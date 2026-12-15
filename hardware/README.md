# CivicWatch Hardware Telemetry Node (ESP32 + NEO-6M GPS + Optional MPU6050)

## Firmware
- Sketch: `hardware/esp32_pothole_node/esp32_pothole_node.ino`
- Library required in Arduino IDE Library Manager: **TinyGPSPlus** (by Mikal Hart)
- Board package: **ESP32 by Espressif Systems**

## Wiring
| Module Pin | ESP32 Pin | Notes |
|---|---|---|
| NEO-6M TX | GPIO 16 (`RX2`) | UART2 receive |
| NEO-6M RX | GPIO 17 (`TX2`) | UART2 transmit |
| NEO-6M VCC / GND | 3.3V or 5V / GND | Check your NEO-6M breakout regulator |
| MPU6050 SDA *(optional)* | GPIO 21 | Auto-detected at `0x68`; runs GPS-only if absent |
| MPU6050 SCL *(optional)* | GPIO 22 | Auto-detected at `0x68` |
| MPU6050 VCC / GND | 3.3V / GND | |

## Configuration before flashing
Edit the top of `esp32_pothole_node.ino`:
- `WIFI_SSID` and `WIFI_PASSWORD` (same Wi-Fi / hotspot as your laptop)
- `LAPTOP_IP` (your laptop's IPv4 address on Wi-Fi; currently detected as `192.168.1.7` — verify with `ipconfig`)

> **Windows Firewall note:** Allow inbound TCP port `5000` on Private/Wi-Fi networks so the ESP32 can reach `http://<LAPTOP_IP>:5000/api/reports/hardware-telemetry`.

## Endpoints & Telemetry JSON
1. **Push to backend (every 1 s):** `POST http://<LAPTOP_IP>:5000/api/reports/hardware-telemetry` with header `x-api-key: civicwatch-yolo-2026`
2. **Direct local backup on ESP32:** `GET http://<ESP32_IP>/telemetry`
3. **USB Serial (115200 baud):** one JSON line per MPU6050 sample at 50 Hz (plus a 1 Hz GPS
   heartbeat while the IMU is silent), forwarded by `webcam-detector/hardware_bridge.py` to
   `POST http://localhost:5000/api/telemetry` with `x-ingest-key` read from `backend/.env`
   (`INGEST_KEY` or `AI_INGEST_KEY`).
4. **Live node state for the website:** `GET http://localhost:5000/api/telemetry/status` returns
   `online` (packet in the last 5 s), `sats`, `gps_fix` and `lat`/`lng`, so the Live Bus Tracker
   shows `NODE STATUS: Online` even indoors with `0 sats`.
   `GET /api/reports/hardware-telemetry` is kept as an alias of the same view.

JSON schema (HTTP):
```json
{
  "gps_fix": true,
  "sats": 8,
  "lat": 23.814500,
  "lng": 86.441200,
  "speed_kmh": 14.25,
  "z_shock": 0.42,
  "ax_g": 0.021,
  "ay_g": -0.014,
  "az_g": 1.043,
  "jolt_g": 0.043,
  "bump": false,
  "mpu_severity": "None",
  "source": "esp32_wifi"
}
```

Serial line schema (50 Hz, consumed by the Python bridge):
```json
{"type":"imu","ms":152340,"ax":0.021,"ay":-0.014,"az":1.043,"gps_fix":true,"lat":23.814500,"lng":86.441200,"speed_kmh":14.25}
```

## Accelerometer Bridge
```powershell
backend\.venv\Scripts\python.exe -m pip install pyserial
backend\.venv\Scripts\python.exe webcam-detector\hardware_bridge.py --port auto
```
Use `--esp32-ip 192.168.1.50` to poll the ESP32 `/telemetry` endpoint instead of USB serial,
and `--dry-run` to print normalized samples without posting.