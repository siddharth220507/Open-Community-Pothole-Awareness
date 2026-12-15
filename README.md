# CivicWatch

**Autonomous Road Hazard Intelligence & Closed-Loop Repair Accountability**

CivicWatch turns routine municipal vehicles (buses, sanitation trucks, and patrol vans) into passive road-health auditors using edge computer vision, physical shockwave telemetry, 3D route scanning, and citizen-verified repair accountability.

---

## Core Architecture

1. **Edge Vision & Telemetry Pod (`webcam-detector/`, `hardware/`)**
   - **YOLOv8 + ByteTrack (`pothole_tracker.py`):** Real-time pothole detection (`>= 50%` confidence) with instant severity grading (**Small**, **Medium**, **Large**, **Critical**) on non-blocking worker threads and a built-in MJPEG live stream (`:5001/video_feed`).
   - **Hardware-Agnostic Telemetry (`hardware_bridge.py`):** Ingests live coordinates and vertical Z-axis shockwaves (`g`) from either an **ESP32 + MPU6050 + NEO-6M GPS** pod or an Android smartphone (**Sensor Logger** HTTP Push).
   - **±2,000 ms Sync Ring Buffer:** Aligns camera sightings ahead of the vehicle with physical tyre impact moments.

2. **3-Gate Decision Engine (`backend/routes/reports.js`, `backend/telemetryStore.js`)**
   - **Gate 1 — Strict Live GPS Lock:** Rejects indoor/fallback coordinates so zero unverified pins enter the database.
   - **Gate 2 — 10-Meter Spatial Deduplication:** Haversine radius check blocks repeat captures within 10 m of an active hazard, keeping one clean photo and unique ID per zone.
   - **Gate 3 — Non-Blocking Physics Severity Boost:** Vertical shockwaves `>= 0.35g` add up to `+25` severity points on top of vision scoring without blocking camera-only detections.
   - **Async Ingestion:** Instant HTTP `201` response with background reverse geocoding.

3. **Web Platform & Closed-Loop Verification (`frontend/`)**
   - **Live Patrol Dashcam:** Real-time annotated video stream paired with live Mapbox vehicle tracking and telemetry status.
   - **Citizen Road Reports Feed:** Street-level hazard feed with progressive-disclosure telemetry drawers (`Severity Score`, `Road Health`, `Peak Shockwave g`) and citizen upvotes.
   - **3D Mapbox & 40 m Route Corridor Scanner:** Interactive 3D map that scans any commuter `A -> B` route for active hazards within a 40-meter corridor.
   - **5-Step Municipal Repair Accountability:** `AI Detected` → `Active` → `Maintaining (5-Day Contractor Lock)` → `Fixed (Mandatory Before/After Photo Proof)` → `Citizen Verification (Confirm or Reopen)`.

---

## Tech Stack

- **Edge AI & Hardware:** Python, OpenCV, Ultralytics YOLOv8, ByteTrack, ESP32, MPU6050, NEO-6M GPS
- **Backend & Database:** Node.js, Express, Supabase (PostgreSQL), Multer, Nodemailer (Email OTP)
- **Frontend & Mapping:** HTML5, CSS3, Vanilla JavaScript, Mapbox GL JS 3D

---

## Local Setup

### 1. Backend (`backend/`)
```bash
cd backend
npm install
