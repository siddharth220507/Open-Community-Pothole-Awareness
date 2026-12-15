const express = require('express');
const cors = require('cors');
const http = require('http');
const https = require('https');
const path = require('path');
const pool = require('./db');
const { ensureUsersEmailColumn, ensureReportsSensorColumns, ensureReportsAccountabilityColumns } = pool;
const authRoutes = require('./routes/auth');
const reportRoutes = require('./routes/reports');
const telemetryRoutes = require('./routes/telemetry');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
app.use(cors());
app.use(express.json());

// Serve uploaded hazard photos and frontend static files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use(express.static(path.join(__dirname, '..', 'frontend')));

// Root and dashboard HTML routes
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'login.html'));
});

app.get('/dashboard.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'dashboard.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'admin-login.html'));
});

app.get('/admin-login.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'admin-login.html'));
});

app.get('/admin.html', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'admin.html'));
});

// Health check & API routes
app.get('/api/health', async (req, res) => {
  try {
    const result = await pool.query('SELECT NOW()');
    res.json({ status: 'Connected to Supabase!', time: result.rows[0].now });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/dashcam/stream', (req, res) => {
  const rawUrl = process.env.ESP32_CAM_STREAM_URL || 'http://127.0.0.1:5001/video_feed';
  let targetUrl;
  try {
    targetUrl = new URL(rawUrl);
  } catch (_) {
    return res.status(503).json({ error: 'Invalid dashcam stream URL.' });
  }

  const transport = targetUrl.protocol === 'https:' ? https : http;
  let clientClosed = false;
  let upstreamRes = null;

  const upstreamReq = transport.get(targetUrl, (proxyRes) => {
    clearTimeout(connectTimer);
    if (clientClosed) {
      proxyRes.destroy();
      return;
    }

    if (proxyRes.statusCode !== 200) {
      proxyRes.resume();
      if (!res.headersSent) {
        res.status(503).json({ error: 'Dashcam stream unavailable.' });
      }
      return;
    }

    upstreamRes = proxyRes;
    const contentType = proxyRes.headers['content-type'] || 'multipart/x-mixed-replace; boundary=frame';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Connection: 'close',
    });

    proxyRes.pipe(res);
    proxyRes.on('error', () => {
      if (!res.writableEnded) res.end();
    });
  });

  const connectTimer = setTimeout(() => {
    upstreamReq.destroy(new Error('Upstream stream connection timed out'));
  }, 4000);

  upstreamReq.on('error', () => {
    clearTimeout(connectTimer);
    if (!clientClosed && !res.headersSent) {
      res.status(503).json({ error: 'Dashcam stream offline.' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  const cleanup = () => {
    if (clientClosed) return;
    clientClosed = true;
    clearTimeout(connectTimer);
    upstreamReq.destroy();
    if (upstreamRes) upstreamRes.destroy();
  };

  req.on('close', cleanup);
  res.on('close', cleanup);
});

app.use('/api/auth', authRoutes);
app.use('/api/telemetry', telemetryRoutes);
app.use('/api/reports', reportRoutes);

app.get('/api/config', (req, res) => res.json({ mapboxToken: process.env.MAPBOX_TOKEN || '' }));

const PORT = process.env.PORT || 5000;
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`Server running on http://0.0.0.0:${PORT} (local: http://localhost:${PORT})`);
  const hasEmail = await ensureUsersEmailColumn();
  console.log(
    hasEmail
      ? '[CivicWatch] users.email column ready for email OTP login.'
      : '[CivicWatch] users.email column unavailable; email login will fall back to phone_number storage.'
  );
  const hasSensorColumns = await ensureReportsSensorColumns();
  console.log(
    hasSensorColumns
      ? '[CivicWatch] reports sensor fusion columns ready (sensor_verified, peak_jolt_g, bbox_area_ratio, combined_confidence, severity_score).'
      : '[CivicWatch] reports sensor fusion columns unavailable; AI ingest will report a schema error.'
  );
  const hasAccountabilityColumns = await ensureReportsAccountabilityColumns();
  console.log(
    hasAccountabilityColumns
      ? '[CivicWatch] reports accountability columns ready (maintenance_until, fixed_at, repair_proof_url, citizen_verify_count, reopen_count).'
      : '[CivicWatch] reports accountability columns unavailable; maintenance lock and repair proof will report a schema error.'
  );
});