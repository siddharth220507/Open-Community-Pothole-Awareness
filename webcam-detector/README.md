# CivicWatch Trained YOLOv8 + ByteTrack Pothole Detector

Uses `backend/.venv` (no separate `.venv` required).

## Quick Start
1. Ensure the Node backend is running (`node backend/server.js`).
2. Run the detector (first run downloads `Harisanth/Pothole-Finetuned-YOLOv8` to `webcam-detector/models/best.pt`):
   ```powershell
   backend\.venv\Scripts\python.exe webcam-detector\pothole_tracker.py
   ```

## Common Options
- Custom video or IP camera stream:
  ```powershell
  backend\.venv\Scripts\python.exe webcam-detector\pothole_tracker.py --source path\to\video.mp4
  ```
- Direct ESP32 backup endpoint (in addition to backend telemetry):
  ```powershell
  backend\.venv\Scripts\python.exe webcam-detector\pothole_tracker.py --esp32-ip 192.168.1.50
  ```
- Indoor GPS fallback coordinates:
  ```powershell
  backend\.venv\Scripts\python.exe webcam-detector\pothole_tracker.py --lat 23.8145 --lng 86.4412
  ```