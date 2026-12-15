const express = require('express');
const telemetryStore = require('../telemetryStore');

const router = express.Router();

// Ingest key shared with the ESP32 firmware and hardware_bridge.py (.env).
function expectedIngestKey() {
  return process.env.INGEST_KEY || process.env.AI_INGEST_KEY || 'civicwatch-yolo-2026';
}

// Android Sensor Logger pushes a bare JSON array, so that needs no custom header.
function isPhonePush(req) {
  const body = req.body;
  return Array.isArray(body) || (body && typeof body === 'object' && Array.isArray(body.payload));
}

function verifyIngestKey(req, res, next) {
  const provided =
    req.get('x-ingest-key') || req.get('x-api-key') || req.query.key || req.query.ingest_key;
  if (isPhonePush(req)) return next();
  if (!provided || provided !== expectedIngestKey()) {
    return res.status(401).json({ error: 'Invalid or missing telemetry ingest key.' });
  }
  next();
}

// POST /api/telemetry — MPU6050 + NEO-6M telemetry from the bus node, or phone GPS.
router.post('/', verifyIngestKey, (req, res) => {
  const body = req.body;
  let payload = {};
  if (Array.isArray(body)) payload = { payload: body };
  else if (body && typeof body === 'object' && body.telemetry && typeof body.telemetry === 'object') {
    payload = body.telemetry;
  } else if (body && typeof body === 'object') payload = body;
  const { node, sample } = telemetryStore.recordTelemetry(payload);
  return res.status(200).json({
    ok: true,
    message: 'Telemetry received.',
    node_status: 'Online',
    telemetry: node,
    buffered_samples: telemetryStore.bufferedCount(),
    sensor_sample: sample,
  });
});

// GET /api/telemetry/status — Live Bus Tracker view (NODE STATUS, sats/GPS fix, coords).
router.get('/status', (req, res) => res.status(200).json(telemetryStore.getStatus()));

router.get('/', (req, res) => res.status(200).json(telemetryStore.getStatus()));

module.exports = router;
