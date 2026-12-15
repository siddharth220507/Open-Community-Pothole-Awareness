const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME,
  ssl: { rejectUnauthorized: false },
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000,
});

pool.on('error', (err) => {
  console.error('Unexpected idle DB client error:', err.message);
});

// The public.users table was created for phone login only. Email OTP login needs an
// email column, so add it once on startup (idempotent) instead of assuming it exists.
const USERS_EMAIL_SCHEMA_SQL = [
  "ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT UNIQUE",
  "CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (LOWER(email))",
];

async function ensureUsersEmailColumn() {
  for (const sql of USERS_EMAIL_SCHEMA_SQL) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.warn(`[CivicWatch] Could not ensure users.email schema (${sql}): ${err.message}`);
      return false;
    }
  }
  return true;
}

// The MPU6050 is a pure severity booster: its shock only adds severity points.
// sensor_verified stays for older rows but no longer labels a report in the UI.
// Add the columns idempotently so older databases keep working after an upgrade.
const REPORTS_SENSOR_SCHEMA_SQL = [
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS sensor_verified BOOLEAN DEFAULT false",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS peak_jolt_g DOUBLE PRECISION DEFAULT 0",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS shock_threshold_g DOUBLE PRECISION DEFAULT 0.35",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS bbox_area_ratio DOUBLE PRECISION DEFAULT 0",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS combined_confidence INTEGER DEFAULT 0",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS severity_score INTEGER DEFAULT 0",
  // One report per 10m spot: the row keeps a sighting counter instead of new duplicates.
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS detection_count INTEGER DEFAULT 1",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ DEFAULT NOW()",
  // Backfill the sighting counter so every existing row shows at least Seen 1x.
  "UPDATE reports SET detection_count = 1 WHERE detection_count IS NULL",
];

async function ensureReportsSensorColumns() {
  for (const sql of REPORTS_SENSOR_SCHEMA_SQL) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.warn(`[CivicWatch] Could not ensure reports sensor schema (${sql}): ${err.message}`);
      return false;
    }
  }
  return true;
}

// Closed-loop municipal accountability: 5-day maintenance lock, mandatory after-repair
// photo proof, citizen fix verification and the auto-reopen counter.
const REPORTS_ACCOUNTABILITY_SCHEMA_SQL = [
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS maintenance_until TIMESTAMPTZ",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS fixed_at TIMESTAMPTZ",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS repair_proof_url TEXT",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS citizen_verified BOOLEAN DEFAULT false",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS citizen_verify_count INTEGER DEFAULT 0",
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS reopen_count INTEGER DEFAULT 0",
  // Tracks which citizens confirmed each repair so one account cannot verify twice.
  "ALTER TABLE reports ADD COLUMN IF NOT EXISTS citizen_verified_by JSONB DEFAULT '[]'::jsonb",
];

async function ensureReportsAccountabilityColumns() {
  for (const sql of REPORTS_ACCOUNTABILITY_SCHEMA_SQL) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.warn(`[CivicWatch] Could not ensure reports accountability schema (${sql}): ${err.message}`);
      return false;
    }
  }
  return true;
}

module.exports = pool;
module.exports.ensureUsersEmailColumn = ensureUsersEmailColumn;
module.exports.ensureReportsSensorColumns = ensureReportsSensorColumns;
module.exports.ensureReportsAccountabilityColumns = ensureReportsAccountabilityColumns;
