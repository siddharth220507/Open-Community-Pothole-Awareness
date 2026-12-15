const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const pool = require('../db');
const { protect } = require('../middleware/auth');
// Live ESP32 node state + 15 s fusion buffer, shared with /api/telemetry.
const telemetryStore = require('../telemetryStore');

const router = express.Router();

// Detections below this confidence are rejected before any file or row is stored.
const AI_MIN_CONFIDENCE = 0.50;

// --- MPU6050 telemetry ring buffer (last 15 s) & additive sensor helpers ---
const FUSION_WINDOW_MS = 2000;
// Vertical shake (g) above which the accelerometer corroborates the camera detection.
const SHOCK_THRESHOLD_G = 0.35;
// Normalised bounding-box area that maps to the top of the vision severity scale.
const FULL_AREA_RATIO = 0.12;
// Camera data alone always scores 15..75; an IMU shock can only add on top of that.
const VISUAL_MIN_POINTS = 15;
const VISUAL_AREA_POINTS = 45;
const VISUAL_CONFIDENCE_POINTS = 15;
const SHOCK_BONUS_MAX = 25;
// Campus default point: used only when neither the tracker nor the node sends coordinates,
// so a detection is still registered.
const DEFAULT_LAT = 23.6546;
const DEFAULT_LNG = 86.4737;

// --- Closed-loop municipal accountability (5-day lock, proof, citizen audit) ---
const MAINTENANCE_LOCK_DAYS = 5;
const MAINTENANCE_SETTLE_DAYS = 5;
const MAINTENANCE_RADIUS_M = 15;


function samplesAround(detectionTs) {
  return telemetryStore.samplesAround(detectionTs, FUSION_WINDOW_MS);
}

function resolveDetectionTs(body) {
  const explicit = Number(body.detection_ts_ms);
  if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);
  if (body.timestamp) {
    const parsed = Date.parse(String(body.timestamp).replace(' ', 'T'));
    // A clock-skewed or stale tracker timestamp must not blank the fusion window.
    if (Number.isFinite(parsed) && Math.abs(Date.now() - parsed) <= 5 * 60 * 1000) return parsed;
  }
  return Date.now();
}

function joltThresholdG() {
  const configured = Number(process.env.FUSION_JOLT_THRESHOLD_G);
  return Number.isFinite(configured) && configured > 0 ? configured : SHOCK_THRESHOLD_G;
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

// --- Strict live GPS gate + 10 m single-capture block ---
// One hazard per 10 m: an existing non-completed row inside this radius wins.
const DUPLICATE_RADIUS_M = 10;
// A tracker frame this close to the campus fallback point proves no real fix.
const FALLBACK_PROOF_RADIUS_M = 5;

// Live node fix only: online, real fix, real coordinates.
function liveGpsFix() {
  const status = telemetryStore.getStatus() || {};
  const lat = Number(status.lat);
  const lng = Number(status.lng);
  if (status.online !== true || status.gps_fix !== true) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) < 1e-6 && Math.abs(lng) < 1e-6) return null;
  return { lat, lng };
}

// Tracker coordinates are trusted only with an explicit fix flag and away from fallback.
function trackerGps(body) {
  const lat = Number(body.latitude);
  const lng = Number(body.longitude);
  const fixFlag = body.gps_fix === true || body.gps_fix === 'true';
  if (!fixFlag) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (distanceMeters(lat, lng, DEFAULT_LAT, DEFAULT_LNG) <= FALLBACK_PROOF_RADIUS_M) return null;
  return { lat, lng };
}

// Never falls back to the campus point: no real fix means no record.
function resolveIngestGps(body) {
  const live = liveGpsFix();
  const tracker = trackerGps(body || {});
  if (tracker) return { lat: tracker.lat, lng: tracker.lng, source: 'tracker' };
  if (live) return { lat: live.lat, lng: live.lng, source: 'esp32' };
  return null;
}

// Nearest non-completed report inside the radius, or null.
async function findReportWithinRadius(lat, lng, radiusM) {
  const result = await pool.query(
    `SELECT * FROM (
       SELECT r.id,
              2 * 6371000 * ASIN(SQRT(
                POWER(SIN(RADIANS(r.latitude::double precision - $1::double precision) / 2), 2) +
                COS(RADIANS($1::double precision)) * COS(RADIANS(r.latitude::double precision)) *
                POWER(SIN(RADIANS(r.longitude::double precision - $2::double precision) / 2), 2)
              )) AS distance_m
       FROM reports r
       WHERE COALESCE(r.status, 'active') <> 'completed'
         AND r.latitude IS NOT NULL
         AND r.longitude IS NOT NULL
     ) nearby
     WHERE nearby.distance_m <= $3
     ORDER BY nearby.distance_m ASC
     LIMIT 1`,
    [lat, lng, radiusM]
  );
  const row = result.rows[0];
  return row ? { id: row.id, distance_m: Number(Number(row.distance_m).toFixed(1)) } : null;
}

function fuseDetection({ confidence, bboxAreaRatio, detectionTs }) {
  const mlConfidence = Math.max(0, Math.min(1, Number(confidence) || 0));
  const window = samplesAround(detectionTs);
  const peakJoltG = window.length
    ? Number(Math.max(...window.map((sample) => Number(sample.jolt_g) || 0)).toFixed(3))
    : 0;
  // The accelerometer is optional: corroboration needs a real shock inside the window.
  const sensorVerified = peakJoltG >= joltThresholdG();

  // 1. Base severity from the camera alone, always inside 15..75 points.
  const areaNorm = Math.min(1, Math.max(0, Number(bboxAreaRatio) || 0) / FULL_AREA_RATIO);
  const confidenceNorm = Math.min(1, Math.max(0, (mlConfidence - AI_MIN_CONFIDENCE) / (1 - AI_MIN_CONFIDENCE)));
  const visionScore = Math.round(
    VISUAL_MIN_POINTS + areaNorm * VISUAL_AREA_POINTS + confidenceNorm * VISUAL_CONFIDENCE_POINTS
  );

  // 2. The MPU6050 is a pure severity booster: the shock adds points, nothing else.
  const shockBonus = sensorVerified ? Math.min(SHOCK_BONUS_MAX, Math.round(peakJoltG * 25)) : 0;
  const severityScore = Math.min(100, visionScore + shockBonus);
  const severity =
    severityScore >= 75 ? 'Critical' : severityScore >= 50 ? 'Large' : severityScore >= 25 ? 'Medium' : 'Small';

  // Confidence is the camera figure only; the accelerometer no longer re-labels a report.
  const combinedConfidence = Math.min(100, Math.round(mlConfidence * 100));

  return {
    sensorVerified,
    peakJoltG,
    combinedConfidence,
    visionScore,
    shockBonus,
    severityScore,
    severity,
    sampleCount: window.length,
    shockThresholdG: joltThresholdG(),
  };
}

// --- Smart 5-day maintenance lock helpers ---
function resolveFixedAt(report) {
  const raw = report.fixed_at || report.resolved_at;
  const parsed = raw ? Date.parse(String(raw)) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

// Looks for an existing report inside the 15 m contractor-accountability radius and
// decides whether a fresh bus detection must be suppressed or must reopen the record.
async function findMaintenanceLock({ category, lat, lng }) {
  const result = await pool.query(
    `SELECT * FROM (
       SELECT r.*,
              2 * 6371000 * ASIN(SQRT(
                POWER(SIN(RADIANS(r.latitude::double precision - $2::double precision) / 2), 2) +
                COS(RADIANS($2::double precision)) * COS(RADIANS(r.latitude::double precision)) *
                POWER(SIN(RADIANS(r.longitude::double precision - $3::double precision) / 2), 2)
              )) AS distance_m
       FROM reports r
       WHERE r.category = $1
         AND COALESCE(r.status, 'active') IN ('in_progress', 'completed')
         AND r.latitude IS NOT NULL
         AND r.longitude IS NOT NULL
     ) nearby
     WHERE nearby.distance_m <= $4
     ORDER BY nearby.distance_m ASC
     LIMIT 1`,
    [category, lat, lng, MAINTENANCE_RADIUS_M]
  );

  const report = result.rows[0];
  if (!report) return null;

  const now = Date.now();

  if (report.status === 'in_progress') {
    const until = report.maintenance_until ? Date.parse(String(report.maintenance_until)) : NaN;
    if (Number.isFinite(until) && until > now) {
      return { action: 'suppressed', report, reason: 'Under 5-day maintenance window' };
    }
    return { action: 'reopened', report, reason: '5-day maintenance window expired without a repair' };
  }

  const fixedAt = resolveFixedAt(report);
  if (fixedAt && now - fixedAt <= MAINTENANCE_SETTLE_DAYS * 24 * 60 * 60 * 1000) {
    return { action: 'suppressed', report, reason: 'Recently fixed within 5-day settle window' };
  }
  return { action: 'reopened', report, reason: 'Repair failed after the 5-day settle window' };
}

async function reopenAccountableReport({
  id, imageUrl, description, roadAddress, riskLevel, fusion, bboxAreaRatio,
}) {
  const updated = await pool.query(
    `UPDATE reports
        SET status = 'active',
            maintenance_until = NULL,
            fixed_at = NULL,
            resolved_at = NULL,
            resolved_by = NULL,
            resolved_image_url = NULL,
            repair_proof_url = NULL,
            citizen_verified = false,
            citizen_verify_count = 0,
            citizen_verified_by = '[]'::jsonb,
            reopen_count = COALESCE(reopen_count, 0) + 1,
            created_at = NOW(),
            image_url = $2,
            description = $3,
            road_address = COALESCE($4, road_address),
            risk_level = $5,
            sensor_verified = $6,
            peak_jolt_g = $7,
            shock_threshold_g = $11,
            bbox_area_ratio = $8,
            combined_confidence = $9,
            severity_score = $10
      WHERE id = $1
      RETURNING *`,
    [
      id, imageUrl, description, roadAddress, riskLevel,
      fusion.sensorVerified, fusion.peakJoltG, Number(bboxAreaRatio.toFixed(5)),
      fusion.combinedConfidence, fusion.severityScore, fusion.shockThresholdG,
    ]
  );
  return updated.rows[0] || null;
}

function verifyAiKey(req, res, next) {
  const expected = process.env.AI_INGEST_KEY || 'civicwatch-yolo-2026';
  if (!req.get('x-api-key') || req.get('x-api-key') !== expected) {
    return res.status(401).json({ error: 'Invalid or missing AI API key.' });
  }
  next();
}

// Ensure uploads directory exists
const uploadDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Configure Multer for image uploads (max 5MB)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${Math.round(Math.random() * 1e6)}${path.extname(file.originalname)}`;
    cb(null, uniqueName);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed.'));
  },
});

function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Forbidden: Municipal admin privileges required.' });
  }
  next();
}

function handleSingleUpload(fieldName) {
  return (req, res, next) => {
    upload.single(fieldName)(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || 'Image upload failed.' });
      }
      next();
    });
  };
}

// After-repair proof may arrive as `resolved_photo` (legacy UI) or `repair_proof`.
function handleProofUpload(req, res, next) {
  upload.fields([
    { name: 'resolved_photo', maxCount: 1 },
    { name: 'repair_proof', maxCount: 1 },
  ])(req, res, (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || 'Image upload failed.' });
    }
    const files = req.files || {};
    req.file =
      (files.resolved_photo && files.resolved_photo[0]) ||
      (files.repair_proof && files.repair_proof[0]) ||
      null;
    next();
  });
}

// Hardware telemetry is intentionally process-local; it does not require schema changes.
router.post('/hardware-telemetry', verifyAiKey, (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const { node, sample } = telemetryStore.recordTelemetry(body);
  return res.status(200).json({
    message: 'Hardware telemetry received.',
    telemetry: node,
    buffered_samples: telemetryStore.bufferedCount(),
    sensor_sample: sample,
  });
});

// Legacy alias for the same live node state as GET /api/telemetry/status.
router.get('/hardware-telemetry', (req, res) => res.json(telemetryStore.getStatus()));

// A report must never store or display the word "Unknown" as its location.
const DEFAULT_ROAD_NAME = 'BIT Sindri Campus Rd, Dhanbad';
const REVERSE_GEOCODE_TIMEOUT_MS = 2000;
// Rough bounding box around the BIT Sindri campus / Dhanbad area.
const DHANBAD_BOX = { minLat: 23.5, maxLat: 23.9, minLng: 86.2, maxLng: 86.6 };

function isUnknownRoadName(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return true;
  const lower = text.toLowerCase();
  return ['unknown', 'n/a', 'na', 'null', 'undefined', 'address unavailable', 'unnamed road'].includes(lower);
}

function areaLabel(lat, lng) {
  return `Area (${Number(lat).toFixed(4)}, ${Number(lng).toFixed(4)})`;
}

// Last-resort name when the geocoder is offline or busy.
function fallbackRoadName(lat, lng) {
  const inDhanbad =
    lat >= DHANBAD_BOX.minLat && lat <= DHANBAD_BOX.maxLat &&
    lng >= DHANBAD_BOX.minLng && lng <= DHANBAD_BOX.maxLng;
  return inDhanbad ? DEFAULT_ROAD_NAME : areaLabel(lat, lng);
}

// Reverse geocode with a short hard timeout so ingest never hangs on the network.
async function reverseGeocodeRoadName(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const mapboxToken =
    process.env.MAPBOX_TOKEN || process.env.MAPBOX_ACCESS_TOKEN || process.env.MAPBOX_SECRET_TOKEN;
  const url = mapboxToken
    ? `https://api.mapbox.com/geocoding/v5/mapbox.places/${lng},${lat}.json?types=address,place&limit=1&access_token=${encodeURIComponent(mapboxToken)}`
    : `https://nominatim.openstreetmap.org/reverse?format=json&zoom=18&lat=${lat}&lon=${lng}`;

  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': 'CivicWatch-App/1.0' },
      signal: AbortSignal.timeout(REVERSE_GEOCODE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const data = await response.json();
    const geocoded = mapboxToken
      ? (Array.isArray(data.features) && data.features[0] ? data.features[0].place_name : null)
      : data.display_name;
    return isUnknownRoadName(geocoded) ? null : String(geocoded).trim();
  } catch (err) {
    console.warn('Reverse geocoding skipped:', err.message);
    return null;
  }
}

// A tracker may send only a bare filename. Serve those from /uploads, keep absolute
// links and web roots as they are, and never return an empty reference.
function normalizeImageRef(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (/^(https?:\/\/|data:|\/)/i.test(raw)) return raw;
  const base = path.basename(raw.replace(/\\/g, '/')).split('?')[0].split('#')[0];
  return base ? `/uploads/${encodeURIComponent(base)}` : '';
}

// POST /api/reports/ai-ingest — API-key protected bus camera + sensor report.
router.post('/ai-ingest', verifyAiKey, handleSingleUpload('photo'), async (req, res) => {
  let trackerPayload = null;
  try {
    let body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
    if (typeof body.payload === 'string') {
      try {
        const parsed = JSON.parse(body.payload);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Payload must be a JSON object.');
        trackerPayload = parsed;
        body = { ...body, ...parsed };
      } catch (err) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(400).json({ error: `Invalid tracker payload: ${err.message}` });
      }
    } else if (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
      trackerPayload = body.payload;
      body = { ...body, ...body.payload };
    }

    const trackerMode = body.track_id !== undefined && body.track_id !== null && body.track_id !== '';
    if (trackerMode && !trackerPayload) {
      const trackerFields = ['track_id', 'confidence', 'severity', 'road_health', 'latitude', 'longitude', 'road_name', 'timestamp', 'status', 'image'];
      trackerPayload = Object.fromEntries(trackerFields
        .filter((field) => Object.prototype.hasOwnProperty.call(body, field))
        .map((field) => [field, body[field]]));
    }

    const rawConfidence = body.confidence;
    const hasConfidence =
      rawConfidence !== undefined && rawConfidence !== null && String(rawConfidence).trim() !== '';
    if (hasConfidence && Number(rawConfidence) < AI_MIN_CONFIDENCE) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(422).json({ ok: false, rejected: true, reason: 'Confidence below 50%' });
    }

    const category = body.category || (trackerMode ? 'pothole' : '');
    const { confidence, z_shock, speed_kmh, gps_fix, mpu_severity } = body;
    // Strict live GPS gate: no real fix means no record at all.
    const gps = resolveIngestGps(body);
    if (!gps) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(200).json({ ok: true, skipped: true, reason: 'gps_fallback_active' });
    }
    const lat = gps.lat;
    const lng = gps.lng;
    const locationSource = gps.source;
    const imageName = body.image ? path.basename(String(body.image)) : '';
    // Store a path the browser can load: the real saved Multer file when a frame arrived,
    // otherwise the tracker reference with /uploads/ added when it has no root.
    const imageUrl = req.file
      ? `/uploads/${req.file.filename}`
      : normalizeImageRef(body.image_url || body.image || imageName);

    if ((!req.file && !imageUrl) || !category) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'A photo or image reference and category are required.' });
    }

    // 10 m single-capture block: the stored row and its photo stay untouched.
    const duplicate = await findReportWithinRadius(lat, lng, DUPLICATE_RADIUS_M);
    if (duplicate) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(200).json({
        ok: true,
        skipped: true,
        reason: 'within_10m_radius',
        id: duplicate.id,
        distance_m: duplicate.distance_m,
      });
    }

    const mlConfidence = Number.isFinite(Number(confidence)) ? Number(confidence) : 0;
    const bboxAreaRatio = Number.isFinite(Number(body.bbox_area_ratio))
      ? Math.max(0, Math.min(1, Number(body.bbox_area_ratio)))
      : 0;
    const detectionTs = resolveDetectionTs(body);
    const fusion = fuseDetection({ confidence: mlConfidence, bboxAreaRatio, detectionTs });
    const roadHealth = Math.max(5, 100 - fusion.severityScore);
    const riskLevel =
      fusion.severity === 'Medium' ? 'medium' : fusion.severity === 'Small' ? 'low' : 'high';
    const conf = Number(confidence);
    const confLabel = Number.isFinite(conf) ? `${Math.round(conf * 100)}% conf` : 'AI detection';
    // Fast label only: reverse geocoding runs in the background after the 201 reply, so a
    // slow Nominatim call never delays the insert.
    const suppliedRoad = isUnknownRoadName(body.road_name) ? '' : String(body.road_name).trim();
    const roadAddress = suppliedRoad || fallbackRoadName(lat, lng);
    const needsGeocode = !suppliedRoad;
    let autoDescription;
    if (trackerMode) {
      const health = Number.isFinite(Number(body.road_health))
        ? Math.max(0, Math.min(100, Math.round(Number(body.road_health)))) : '—';
      const timestamp = body.timestamp ? String(body.timestamp) : new Date().toISOString();
      const displayImage = imageName || (body.image ? String(body.image) : 'uploaded image');
      const sensorLabel = fusion.sensorVerified
        ? `MPU6050 +${fusion.peakJoltG}g (severity +${fusion.shockBonus})`
        : 'Camera only';
      autoDescription = `Track #${String(body.track_id)} • Severity: ${fusion.severity} • Road Health: ${roadHealth}/100 (vision ${health}/100) • Combined: ${fusion.combinedConfidence}% • Fusion: ${sensorLabel} • Image: ${displayImage} • ${timestamp}`;
    } else {
      const details = [
        'Bus AI + ESP32 Fusion',
        confLabel,
        `Combined: ${fusion.combinedConfidence}%`,
        `Severity: ${fusion.severity}`,
      ];
      if (z_shock !== undefined && Number.isFinite(Number(z_shock))) details.push(`Z-Shock: ${Number(z_shock).toFixed(1)} m/s²`);
      if (speed_kmh !== undefined && Number.isFinite(Number(speed_kmh))) details.push(`Speed: ${Number(speed_kmh).toFixed(1)} km/h`);
      if (gps_fix !== undefined) details.push(gps_fix === true || gps_fix === 'true' ? 'GPS Lock' : 'Waiting for Real GPS Fix');
      if (mpu_severity) details.push(`MPU: ${String(mpu_severity).toLowerCase()}`);
      autoDescription = details.join(' • ');
    }
    // Smart 5-day maintenance lock for citizen reports: suppress fresh reports while a
    // contractor is on the clock, and auto-reopen when the window expires or a repair
    // fails. Tracker frames always insert, so a colour box never disappears here.
    if (!trackerMode) {
      const lock = await findMaintenanceLock({ category, lat, lng });
      if (lock && lock.action === 'suppressed') {
        if (req.file) fs.unlink(req.file.path, () => {});
        const response = {
          ok: true,
          suppressed: true,
          reason: lock.reason,
          id: lock.report.id,
          report: lock.report,
        };
        if (trackerPayload) response.tracker_payload = trackerPayload;
        return res.status(200).json(response);
      }
      if (lock && lock.action === 'reopened') {
        const reopened = await reopenAccountableReport({
          id: lock.report.id,
          imageUrl,
          description: autoDescription,
          roadAddress,
          riskLevel,
          fusion,
          bboxAreaRatio,
        });
        if (!reopened) {
          if (req.file) fs.unlink(req.file.path, () => {});
          return res.status(404).json({ error: 'Report could not be reopened.' });
        }
        const response = {
          ok: true,
          reopened: true,
          id: reopened.id,
          reason: lock.reason,
          reopened_from: lock.report.status,
          report: reopened,
        };
        if (trackerPayload) response.tracker_payload = trackerPayload;
        return res.status(200).json(response);
      }
    }

    const result = await pool.query(
      `INSERT INTO reports (user_id, category, description, image_url, latitude, longitude, road_address, risk_level,
                            sensor_verified, peak_jolt_g, shock_threshold_g, bbox_area_ratio,
                            combined_confidence, severity_score)
       SELECT id, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13 FROM users
       WHERE phone_number = '+910000000000' OR full_name = 'CivicWatch AI Camera'
       ORDER BY CASE WHEN phone_number = '+910000000000' THEN 0 ELSE 1 END LIMIT 1
       RETURNING *`,
      [
        category,
        autoDescription,
        imageUrl,
        lat,
        lng,
        roadAddress,
        riskLevel,
        fusion.sensorVerified,
        fusion.peakJoltG,
        fusion.shockThresholdG,
        Number(bboxAreaRatio.toFixed(5)),
        fusion.combinedConfidence,
        fusion.severityScore,
      ]
    );
    if (!result.rows.length) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(503).json({ error: 'AI reporter user is missing. Create the existing CivicWatch AI Camera user before ingesting detections.' });
    }
    // The 201 goes out first; the street label follows in the background.
    if (needsGeocode) {
      const reportId = result.rows[0].id;
      setImmediate(() => {
        reverseGeocodeRoadName(lat, lng)
          .then((name) =>
            name ? pool.query('UPDATE reports SET road_address = $1 WHERE id = $2', [name, reportId]) : null
          )
          .catch((err) => console.warn('Background reverse geocode skipped:', err.message));
      });
    }
    const response = {
      message: 'AI hazard ingested successfully.',
      report: result.rows[0],
      fusion: {
        sensor_verified: fusion.sensorVerified,
        peak_jolt_g: fusion.peakJoltG,
        shock_threshold_g: fusion.shockThresholdG,
        bbox_area_ratio: Number(bboxAreaRatio.toFixed(5)),
        combined_confidence: fusion.combinedConfidence,
        vision_score: fusion.visionScore,
        shock_bonus: fusion.shockBonus,
        severity_score: fusion.severityScore,
        severity: fusion.severity,
        road_health: roadHealth,
        location_source: locationSource,
        telemetry_samples: fusion.sampleCount,
      },
    };
    if (trackerPayload) response.tracker_payload = trackerPayload;
    return res.status(201).json(response);
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(500).json({ error: err.message });
  }
});

// Helper: Fetch street address from Nominatim & rain forecast from Open-Meteo
async function enrichLocationAndRisk(lat, lon, category, userSeverity) {
  let roadAddress = `${lat}, ${lon}`;
  let rain48h = 0;

  try {
    const geoRes = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}`,
      {
        headers: { 'User-Agent': 'CivicWatch-App/1.0' },
        signal: AbortSignal.timeout(5000),
      }
    );
    if (geoRes.ok) {
      const geoData = await geoRes.json();
      if (geoData.display_name) roadAddress = geoData.display_name;
    }
  } catch (e) {
    console.warn('Nominatim lookup skipped:', e.message);
  }

  try {
    const weatherRes = await fetch(
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&daily=precipitation_sum&forecast_days=2`,
      { signal: AbortSignal.timeout(5000) }
    );
    if (weatherRes.ok) {
      const weatherData = await weatherRes.json();
      const sums = weatherData.daily?.precipitation_sum || [];
      rain48h = sums.reduce((acc, val) => acc + (val || 0), 0);
    }
  } catch (e) {
    console.warn('Open-Meteo lookup skipped:', e.message);
  }

  // Risk Flagging Engine
  let riskLevel = 'medium';
  if (userSeverity === 'high' || ((category === 'pothole' || category === 'waterlogging') && rain48h > 5)) {
    riskLevel = 'high';
  } else if (userSeverity === 'low' && rain48h <= 2) {
    riskLevel = 'low';
  }

  return { roadAddress, riskLevel };
}

// POST /api/reports — Submit a new hazard with photo & coordinates
router.post('/', protect, handleSingleUpload('photo'), async (req, res) => {
  try {
    const { category, description, latitude, longitude, severity } = req.body;

    if (!req.file) {
      return res.status(400).json({ error: 'Hazard photo is required.' });
    }
    if (!category || !latitude || !longitude) {
      fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Category, latitude, and longitude are required.' });
    }

    const imageUrl = `http://localhost:${process.env.PORT || 5000}/uploads/${req.file.filename}`;
    const { roadAddress, riskLevel } = await enrichLocationAndRisk(latitude, longitude, category, severity);

    const result = await pool.query(
      `INSERT INTO reports (user_id, category, description, image_url, latitude, longitude, road_address, risk_level)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [req.user.userId, category, description || '', imageUrl, latitude, longitude, roadAddress, riskLevel]
    );

    return res.status(201).json({
      message: 'Hazard reported successfully!',
      report: result.rows[0],
    });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/reports — Fetch all reports (supports ?status=active&risk=high)
router.get('/', async (req, res) => {
  try {
    let currentUserId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
        currentUserId = decoded.userId || null;
      } catch (_) {
        currentUserId = null;
      }
    }

    const { status, risk } = req.query;
    const conditions = [];
    const values = [currentUserId];

    if (status) {
      values.push(status);
      conditions.push(`r.status = $${values.length}`);
    }
    if (risk) {
      values.push(risk);
      conditions.push(`r.risk_level = $${values.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const result = await pool.query(
      `SELECT r.*,
              u.full_name AS reporter_name,
              admin_u.full_name AS resolved_by_name,
              CASE
                WHEN u.phone_number = '+910000000000' OR u.full_name = 'CivicWatch AI Camera' THEN TRUE
                ELSE FALSE
              END AS is_ai_camera,
              CASE
                WHEN $1::uuid IS NULL THEN FALSE
                ELSE EXISTS (
                  SELECT 1 FROM report_upvotes ru
                  WHERE ru.report_id = r.id AND ru.user_id = $1::uuid
                )
              END AS user_has_upvoted,
              CASE
                WHEN $1::uuid IS NULL THEN FALSE
                ELSE COALESCE(r.citizen_verified_by, '[]'::jsonb) @> to_jsonb($1::text)
              END AS user_has_verified_fix
       FROM reports r
       LEFT JOIN users u ON r.user_id = u.id
       LEFT JOIN users admin_u ON r.resolved_by = admin_u.id
       ${whereClause}
       ORDER BY ((COALESCE(r.corroboration_count, 1) * 10) + COALESCE(r.severity_score, 0)) DESC,
                r.created_at DESC`,
      values
    );

    return res.status(200).json({ count: result.rows.length, reports: result.rows });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// GET /api/reports/admin/stats — Municipal Admin operational KPI summary
router.get('/admin/stats', protect, requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS total_reports,
        COUNT(*) FILTER (WHERE r.status = 'active')::int AS active_count,
        COUNT(*) FILTER (WHERE r.status = 'in_progress')::int AS in_progress_count,
        COUNT(*) FILTER (WHERE r.status = 'completed')::int AS completed_count,
        COUNT(*) FILTER (WHERE r.risk_level = 'high' AND COALESCE(r.status, 'active') <> 'completed')::int AS high_risk_active_count,
        COUNT(*) FILTER (WHERE u.phone_number = '+910000000000' OR u.full_name = 'CivicWatch AI Camera')::int AS bus_ai_count,
        COUNT(*) FILTER (WHERE u.id IS NULL OR (COALESCE(u.phone_number, '') <> '+910000000000' AND COALESCE(u.full_name, '') <> 'CivicWatch AI Camera'))::int AS citizen_count,
        ROUND(
          (AVG(EXTRACT(EPOCH FROM (r.resolved_at - r.created_at)) / 3600.0)
            FILTER (WHERE r.status = 'completed' AND r.resolved_at IS NOT NULL))::numeric,
          1
        ) AS avg_resolution_hours
      FROM reports r
      LEFT JOIN users u ON r.user_id = u.id
    `);

    const row = result.rows[0] || {};
    return res.status(200).json({
      total_reports: Number(row.total_reports || 0),
      active_count: Number(row.active_count || 0),
      in_progress_count: Number(row.in_progress_count || 0),
      completed_count: Number(row.completed_count || 0),
      high_risk_active_count: Number(row.high_risk_active_count || 0),
      bus_ai_count: Number(row.bus_ai_count || 0),
      citizen_count: Number(row.citizen_count || 0),
      avg_resolution_hours:
        row.avg_resolution_hours !== null && row.avg_resolution_hours !== undefined
          ? Number(row.avg_resolution_hours)
          : null,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/reports/:id/upvote — Toggle unique citizen upvote & escalate risk_level
router.post('/:id/upvote', protect, async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    await client.query('BEGIN');

    const existing = await client.query('SELECT * FROM reports WHERE id = $1 FOR UPDATE', [id]);
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Report not found.' });
    }

    const report = existing.rows[0];
    if (report.status === 'completed') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This hazard is already marked as resolved.' });
    }

    const voteCheck = await client.query(
      'SELECT id FROM report_upvotes WHERE report_id = $1 AND user_id = $2',
      [id, userId]
    );

    let upvoted = false;
    let newCount = Number(report.corroboration_count || 1);
    let newRisk = report.risk_level || 'medium';

    if (voteCheck.rows.length > 0) {
      await client.query(
        'DELETE FROM report_upvotes WHERE report_id = $1 AND user_id = $2',
        [id, userId]
      );
      upvoted = false;
      newCount = Math.max(1, newCount - 1);
    } else {
      await client.query(
        'INSERT INTO report_upvotes (report_id, user_id) VALUES ($1, $2)',
        [id, userId]
      );
      upvoted = true;
      newCount = newCount + 1;

      if (newCount >= 3) {
        newRisk = 'high';
      } else if (newCount >= 2 && newRisk === 'low') {
        newRisk = 'medium';
      }
    }

    const updated = await client.query(
      `UPDATE reports
       SET corroboration_count = $1, risk_level = $2
       WHERE id = $3
       RETURNING *`,
      [newCount, newRisk, id]
    );

    await client.query('COMMIT');

    return res.status(200).json({
      message: upvoted ? 'Hazard upvoted!' : 'Upvote removed.',
      upvoted,
      report: { ...updated.rows[0], user_has_upvoted: upvoted },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// PATCH /api/reports/:id/corroborate — Legacy fallback endpoint
router.patch('/:id/corroborate', protect, async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await pool.query('SELECT * FROM reports WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }

    const report = existing.rows[0];
    if (report.status === 'completed') {
      return res.status(400).json({ error: 'This hazard is already marked as resolved.' });
    }

    const newCount = Number(report.corroboration_count || 1) + 1;
    let newRisk = report.risk_level || 'medium';
    if (newCount >= 3) newRisk = 'high';
    else if (newCount >= 2 && newRisk === 'low') newRisk = 'medium';

    const updated = await pool.query(
      `UPDATE reports
       SET corroboration_count = $1, risk_level = $2
       WHERE id = $3
       RETURNING *`,
      [newCount, newRisk, id]
    );

    return res.status(200).json({
      message: 'Hazard confirmed! Thank you for corroborating.',
      report: updated.rows[0],
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// PATCH /api/reports/:id/status — Municipal Admin updates repair status.
// Marking Fixed is impossible without an after-repair photo, and dispatching a
// contractor (in_progress) starts the strict 5-day maintenance lock.
router.patch('/:id/status', protect, requireAdmin, handleProofUpload, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};
    const allowedStatuses = ['active', 'in_progress', 'completed'];

    if (!allowedStatuses.includes(status)) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(400).json({ error: 'Status must be active, in_progress, or completed.' });
    }

    const suppliedProofUrl =
      typeof req.body?.repair_proof_url === 'string' ? req.body.repair_proof_url.trim() : '';

    if (status !== 'completed' && req.file) {
      fs.unlink(req.file.path, () => {});
    }

    if (status === 'completed' && !req.file && !suppliedProofUrl) {
      return res.status(400).json({
        error: 'After-repair photo proof is required before marking Fixed',
      });
    }

    const proofUrl =
      status === 'completed'
        ? req.file
          ? `http://localhost:${process.env.PORT || 5000}/uploads/${req.file.filename}`
          : suppliedProofUrl
        : null;
    const now = new Date();
    // Maintaining starts the strict 5-day contractor window.
    const maintenanceUntil =
      status === 'in_progress' ? new Date(now.getTime() + MAINTENANCE_LOCK_DAYS * 24 * 60 * 60 * 1000) : null;

    const updated = await pool.query(
      `UPDATE reports
          SET status = $1,
              resolved_at = $2,
              resolved_by = $3,
              resolved_image_url = $4,
              repair_proof_url = $4,
              fixed_at = $5,
              citizen_verified = false,
              citizen_verify_count = 0,
              citizen_verified_by = '[]'::jsonb,
              maintenance_until = $6,
              reopen_count = CASE
                WHEN $7::boolean AND COALESCE(fixed_at, resolved_at) IS NOT NULL
                  THEN COALESCE(reopen_count, 0) + 1
                ELSE COALESCE(reopen_count, 0)
              END
        WHERE id = $8
        RETURNING *`,
      [
        status,
        status === 'completed' ? now : null,
        status === 'completed' ? req.user.userId : null,
        proofUrl,
        status === 'completed' ? now : null,
        maintenanceUntil,
        status === 'active',
        id,
      ]
    );

    if (updated.rows.length === 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(404).json({ error: 'Report not found.' });
    }

    return res.status(200).json({
      message:
        status === 'completed'
          ? 'Repair proof recorded. Hazard marked Fixed and queued for citizen verification.'
          : status === 'in_progress'
            ? `Maintenance started. 5-day repair window closes on ${new Date(
                updated.rows[0].maintenance_until
              ).toUTCString()}.`
            : 'Report status updated to active.',
      report: updated.rows[0],
    });
  } catch (err) {
    if (req.file) fs.unlink(req.file.path, () => {});
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/reports/:id/verify-fix — Citizen audit of a completed repair.
router.post('/:id/verify-fix', protect, async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    await client.query('BEGIN');

    const existing = await client.query('SELECT * FROM reports WHERE id = $1 FOR UPDATE', [id]);
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Report not found.' });
    }

    const report = existing.rows[0];
    if (report.status !== 'completed') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Only hazards marked Fixed can be verified.' });
    }

    const verifiedBy = Array.isArray(report.citizen_verified_by) ? report.citizen_verified_by : [];
    if (verifiedBy.includes(userId)) {
      await client.query('COMMIT');
      return res.status(200).json({
        ok: true,
        already_verified: true,
        message: 'You already confirmed this repair.',
        report: { ...report, user_has_verified_fix: true },
      });
    }

    const updated = await client.query(
      `UPDATE reports
          SET citizen_verified_by = COALESCE(citizen_verified_by, '[]'::jsonb) || to_jsonb($2::text),
              citizen_verify_count = COALESCE(citizen_verify_count, 0) + 1,
              citizen_verified = TRUE
        WHERE id = $1
        RETURNING *`,
      [id, userId]
    );

    await client.query('COMMIT');

    return res.status(200).json({
      ok: true,
      verified: true,
      message: 'Repair confirmed. Thank you for keeping the city accountable.',
      report: { ...updated.rows[0], user_has_verified_fix: true },
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

module.exports = router;
