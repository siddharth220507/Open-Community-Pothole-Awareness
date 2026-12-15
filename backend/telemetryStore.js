'use strict';

// Process-local live state for the ESP32 bus node (MPU6050 + NEO-6M GPS).
// Shared by:
//   POST /api/telemetry                     (hardware_bridge.py, x-ingest-key)
//   POST /api/reports/hardware-telemetry    (ESP32 Wi-Fi upload, x-api-key)
//   GET  /api/telemetry/status              (Live Bus Tracker + tracker overlay)
//   GET  /api/reports/hardware-telemetry    (legacy alias of the same view)
// The 15 s ring buffer feeds the ai-ingest sensor fusion, i.e. Double Verification.

const TELEMETRY_BUFFER_MS = 15000;
// A packet this recent keeps NODE STATUS on "Online", even indoors with 0 satellites.
const NODE_ONLINE_WINDOW_MS = 5000;
const FUSION_WINDOW_MS = 2000;
const TELEMETRY_MAX_SAMPLES = 3000;

// A fix this recent survives IMU-only packets, so a fast accelerometer stream can
// never wipe the live GPS state.
const GPS_HOLD_MS = 10000;

let node = null;
// Last real fix, kept across IMU-only packets: { lat, lng, sats, speed_kmh, received_at_ms, source }
let lastValidGps = null;
// Last fix that came from a phone (Android Sensor Logger).
let lastPhoneGps = null;
const samples = [];

function toFinite(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toFlag(value) {
  if (value === true || value === false) return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on', 'fix'].includes(text)) return true;
    if (['false', '0', 'no', 'off', 'nofix'].includes(text)) return false;
  }
  return null;
}

function round(value, digits) {
  return value === null ? null : Number(value.toFixed(digits));
}

function pickField(obj, names) {
  for (const name of names) {
    const value = obj[name];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function normalizeG(value) {
  // Phone accelerometers report m/s^2; the store works in g.
  return Math.abs(value) > 3.5 ? value / 9.80665 : value;
}

// Android Sensor Logger HTTP Push: [{ name: 'location', values: {...} }, ...]
function parseSensorLogger(entries) {
  const out = {
    lat: null, lng: null, sats: null, speedKmh: null, ax: null, ay: null, az: null, hasGps: false,
  };
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const values = entry.values && typeof entry.values === 'object' ? entry.values : entry;
    const name = String(entry.name || entry.sensor || '').toLowerCase();
    if (name.includes('location') || name.includes('gps')) {
      const lat = toFinite(pickField(values, ['latitude', 'lat']));
      const lng = toFinite(pickField(values, ['longitude', 'lng', 'lon']));
      if (lat !== null && lng !== null) {
        out.lat = lat;
        out.lng = lng;
        out.hasGps = true;
      }
      const sats = toFinite(pickField(values, ['satellites', 'sats']));
      if (sats !== null) out.sats = Math.round(sats);
      // Sensor Logger speed is in m/s.
      const speed = toFinite(pickField(values, ['speed', 'speed_mps']));
      if (speed !== null) out.speedKmh = Math.min(200, Math.abs(speed) * 3.6);
    } else if (name.includes('accelerometer')) {
      const ax = toFinite(values.x);
      const ay = toFinite(values.y);
      const az = toFinite(values.z);
      if (ax !== null) out.ax = ax;
      if (ay !== null) out.ay = ay;
      if (az !== null) out.az = az;
    }
  }
  return out;
}

function hasRealFix(gpsFix, lat, lng) {
  return (
    gpsFix === true &&
    lat !== null &&
    lng !== null &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    (Math.abs(lat) > 1e-6 || Math.abs(lng) > 1e-6)
  );
}

function trimSamples(now) {
  const cutoff = now - TELEMETRY_BUFFER_MS;
  while (samples.length && samples[0].ts < cutoff) samples.shift();
  if (samples.length > TELEMETRY_MAX_SAMPLES) {
    samples.splice(0, samples.length - TELEMETRY_MAX_SAMPLES);
  }
}

// Stores one telemetry packet and returns { node, sample }. `sample` is null for
// GPS-only heartbeats, which still refresh the live node state.
function recordTelemetry(payload) {
  const isArray = Array.isArray(payload);
  const raw = payload && typeof payload === 'object' && !isArray ? payload : {};
  const phoneEntries = isArray ? payload : Array.isArray(raw.payload) ? raw.payload : null;
  const phone = phoneEntries ? parseSensorLogger(phoneEntries) : null;
  const previous = node;
  const now = Date.now();

  const reportedFix = phone ? (phone.hasGps ? true : null) : toFlag(pickField(raw, ['gps_fix', 'fix']));
  const latIn = phone ? phone.lat : toFinite(pickField(raw, ['lat', 'latitude']));
  const lngIn = phone ? phone.lng : toFinite(pickField(raw, ['lng', 'lon', 'longitude']));
  const satsIn = phone ? phone.sats : toFinite(pickField(raw, ['sats', 'satellites']));
  const realFix = hasRealFix(reportedFix === null ? latIn !== null && lngIn !== null : reportedFix, latIn, lngIn);
  // Any packet that talks about GPS, even with no fix, is an explicit GPS report.
  const hasGpsFields = phone
    ? phone.hasGps
    : latIn !== null || lngIn !== null || satsIn !== null || reportedFix !== null;

  const sats = satsIn === null ? 0 : Math.max(0, Math.min(99, Math.round(satsIn)));

  const speedIn = phone ? phone.speedKmh : toFinite(raw.speed_kmh);
  const speedKmh = speedIn === null ? null : Math.max(0, Math.min(200, round(speedIn, 2)));

  let azG = toFinite(raw.az_g);
  if (azG === null) azG = toFinite(pickField(raw, ['az', 'z']));
  let axG = toFinite(raw.ax_g);
  if (axG === null) axG = toFinite(pickField(raw, ['ax', 'x']));
  let ayG = toFinite(raw.ay_g);
  if (ayG === null) ayG = toFinite(pickField(raw, ['ay', 'y']));
  if (phone) {
    if (phone.ax !== null) axG = phone.ax;
    if (phone.ay !== null) ayG = phone.ay;
    if (phone.az !== null) azG = phone.az;
  }
  if (azG !== null) azG = normalizeG(azG);
  if (axG !== null) axG = normalizeG(axG);
  if (ayG !== null) ayG = normalizeG(ayG);

  let joltG = toFinite(raw.jolt_g);
  if (joltG === null && azG !== null) joltG = Math.abs(azG - 1.0);

  const zShock = toFinite(raw.z_shock);
  const bumpIn = toFlag(raw.bump);
  const sourceIn = typeof raw.source === 'string' && raw.source ? raw.source : 'esp32';
  const isPhone = phone !== null || /phone/i.test(sourceIn);
  const source = isPhone ? 'phone_gps' : sourceIn;

  // --- Keep a dedicated last real fix so IMU-only packets preserve it ---
  if (realFix) {
    lastValidGps = {
      lat: round(latIn, 6),
      lng: round(lngIn, 6),
      sats,
      speed_kmh: speedKmh,
      received_at_ms: now,
      source,
    };
    if (isPhone) lastPhoneGps = { ...lastValidGps, source: 'phone_gps' };
  } else if (hasGpsFields && reportedFix === false) {
    const phoneFresh = lastPhoneGps && now - lastPhoneGps.received_at_ms <= GPS_HOLD_MS;
    // An explicit fix:false from the ESP32 must not wipe a live phone GPS.
    if (!phoneFresh) lastValidGps = null;
  }

  const gpsFresh = lastValidGps !== null && now - lastValidGps.received_at_ms <= GPS_HOLD_MS;
  const activeGps = gpsFresh ? lastValidGps : null;

  const hasImu = azG !== null || joltG !== null || axG !== null || ayG !== null;
  const imu = hasImu
    ? {
        ax_g: axG === null ? (previous ? previous.ax_g : 0) : round(axG, 3),
        ay_g: ayG === null ? (previous ? previous.ay_g : 0) : round(ayG, 3),
        az_g: azG === null ? (previous ? previous.az_g : 1) : round(azG, 3),
        az: azG === null ? (previous ? previous.az : 1) : round(azG, 3),
        jolt_g: joltG === null ? (previous ? previous.jolt_g : 0) : round(joltG, 3),
        z_shock:
          zShock !== null
            ? round(zShock, 2)
            : round((joltG === null ? (previous ? previous.jolt_g : 0) : joltG) * 9.80665, 2),
        mpu_severity:
          typeof raw.mpu_severity === 'string' && raw.mpu_severity
            ? raw.mpu_severity
            : classifyJolt(joltG === null ? (previous ? previous.jolt_g : 0) : joltG),
        bump: bumpIn === null ? (previous ? previous.bump : false) : bumpIn,
      }
    : {
        ax_g: previous ? previous.ax_g : 0,
        ay_g: previous ? previous.ay_g : 0,
        az_g: previous ? previous.az_g : 1,
        az: previous ? previous.az : 1,
        jolt_g: previous ? previous.jolt_g : 0,
        z_shock: previous ? previous.z_shock : 0,
        mpu_severity: previous ? previous.mpu_severity : 'None',
        bump: previous ? previous.bump : false,
      };

  const ts = now;
  node = {
    received_at: new Date(now).toISOString(),
    received_at_ms: now,
    gps_fix: activeGps !== null,
    gps_fix_reported: reportedFix,
    sats: activeGps ? activeGps.sats : sats,
    lat: activeGps ? activeGps.lat : null,
    lng: activeGps ? activeGps.lng : null,
    speed_kmh: activeGps ? (activeGps.speed_kmh === null ? speedKmh : activeGps.speed_kmh) : null,
    gps_held: activeGps !== null && !realFix,
    ...imu,
    source,
  };

  let sample = null;
  if (azG !== null || joltG !== null) {
    sample = {
      ts,
      az_g: azG === null ? null : round(azG, 3),
      jolt_g: round(joltG === null ? 0 : joltG, 3),
      speed_kmh: activeGps ? (activeGps.speed_kmh === null ? speedKmh : activeGps.speed_kmh) : null,
    };
    samples.push(sample);
    trimSamples(now);
  }

  return { node, sample };
}

function classifyJolt(joltG) {
  if (joltG >= 1.0) return 'High';
  if (joltG >= 0.55) return 'Medium';
  if (joltG >= 0.25) return 'Low';
  return 'None';
}

function publicTelemetry() {
  if (!node) return null;
  const { received_at_ms: receivedAtMs, ...rest } = node;
  return { ...rest, age_ms: Date.now() - receivedAtMs };
}

// Live node view consumed by the Live Bus Tracker: freshness alone decides Online.
function getStatus() {
  if (!node) {
    return { online: false, node_status: 'Fallback', age_ms: null, telemetry: null };
  }
  const ageMs = Date.now() - node.received_at_ms;
  const online = ageMs <= NODE_ONLINE_WINDOW_MS;
  return {
    online,
    node_status: online ? 'Online' : 'Fallback',
    age_ms: ageMs,
    sats: node.sats,
    gps_fix: node.gps_fix,
    lat: node.lat,
    lng: node.lng,
    telemetry: publicTelemetry(),
  };
}

function samplesAround(detectionTs, windowMs = FUSION_WINDOW_MS) {
  return samples.filter((sample) => Math.abs(sample.ts - detectionTs) <= windowMs);
}

function bufferedCount() {
  return samples.length;
}

function reset() {
  node = null;
  lastValidGps = null;
  lastPhoneGps = null;
  samples.length = 0;
}

module.exports = {
  TELEMETRY_BUFFER_MS,
  NODE_ONLINE_WINDOW_MS,
  GPS_HOLD_MS,
  FUSION_WINDOW_MS,
  recordTelemetry,
  getStatus,
  samplesAround,
  bufferedCount,
  reset,
};
