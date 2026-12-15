const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const nodemailer = require('nodemailer');
const pool = require('../db');
const jwt = require('jsonwebtoken');
const { protect } = require('../middleware/auth');

const router = express.Router();

const OTP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const OTP_RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
const OTP_MAX_ATTEMPTS = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// In-memory email OTPs: lowercased email -> { code, expiresAt, attempts, sentAt }
const emailOtpStore = new Map();

// Helper: normalizes 10-digit Indian numbers to +91XXXXXXXXXX
function formatPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 10 && /^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return null;
}

function normalizeEmail(raw) {
  return String(raw || '').trim().toLowerCase();
}

function hasEmailField(body) {
  return body.email !== undefined && body.email !== null && String(body.email).trim() !== '';
}

function pruneEmailOtps(now = Date.now()) {
  for (const [email, record] of emailOtpStore) {
    if (record.expiresAt <= now) emailOtpStore.delete(email);
  }
}

function generateOtp() {
  return String(crypto.randomInt(100000, 999999));
}

let mailTransport = null;

function getMailTransport() {
  const host = process.env.SMTP_HOST;
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  if (!mailTransport) {
    const port = Number(process.env.SMTP_PORT || 587);
    mailTransport = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
    });
  }
  return mailTransport;
}

async function sendOtpEmail(email, code) {
  const transport = getMailTransport();
  if (!transport) {
    const err = new Error(
      'Email login is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and EMAIL_FROM in backend/.env.'
    );
    err.statusCode = 503;
    throw err;
  }
  await transport.sendMail({
    from: process.env.EMAIL_FROM || process.env.SMTP_USER,
    to: email,
    subject: `CivicWatch sign-in code: ${code}`,
    text: `Your CivicWatch verification code is ${code}. It expires in 5 minutes.`,
    html:
      `<p style="font-family:Arial,sans-serif;color:#0f172a">Your CivicWatch verification code is ` +
      `<strong style="font-size:20px;letter-spacing:4px">${code}</strong>.</p>` +
      `<p style="font-family:Arial,sans-serif;color:#64748b">The code expires in 5 minutes. ` +
      `If you did not request it, you can ignore this email.</p>`,
  });
}

// The public.users table is shared with the phone login flow; detect whether it carries an
// email column. Information_schema also lists Supabase's internal auth.users (which always has
// email), so the lookup has to be limited to the schema this connection actually writes to.
let usersEmailColumnCache = null;

async function usersTableHasEmailColumn() {
  if (usersEmailColumnCache !== null) return usersEmailColumnCache;
  const result = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'users'
       AND column_name = 'email'
     LIMIT 1`
  );
  usersEmailColumnCache = result.rows.length > 0;
  return usersEmailColumnCache;
}

// public.users.phone_number is NOT NULL, UNIQUE and varchar(15), and still identifies
// phone-login accounts. Email accounts have no phone, so they get a stable, clearly non-phone
// placeholder ('em:' + 12 hex = 15 chars) that phone lookup can never produce, since that only
// ever matches +91XXXXXXXXXX or the '+910000000000' AI reporter key.
function emailPlaceholderPhone(email) {
  const digest = crypto.createHash('sha256').update(email).digest('hex').slice(0, 12);
  return `em:${digest}`;
}

// Admin identities are declared in ADMIN_EMAILS (comma-separated, trimmed, lowercased). Rows that
// already carry the admin role in public.users also keep it across email sign-ins.
function adminEmailList() {
  return String(process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function isConfiguredAdminEmail(email) {
  return adminEmailList().includes(String(email || '').trim().toLowerCase());
}

async function markCitizenVerified(id, grantAdmin) {
  const verified = await pool.query(
    `UPDATE users
        SET is_verified = TRUE,
            role = CASE WHEN $2::boolean THEN 'admin' ELSE role END
      WHERE id = $1
      RETURNING id, full_name, email, role, is_verified`,
    [id, Boolean(grantAdmin)]
  );
  return verified.rows[0];
}

async function findOrCreateCitizenUser(email, fullName) {
  const displayName = String(fullName || '').trim() || email.split('@')[0];
  const wantsAdmin = isConfiguredAdminEmail(email);

  if (await usersTableHasEmailColumn()) {
    const existing = await pool.query(
      `SELECT id, role FROM users WHERE LOWER(email) = $1 LIMIT 1`,
      [email]
    );
    if (existing.rows.length > 0) {
      const makeAdmin = wantsAdmin || existing.rows[0].role === 'admin';
      return markCitizenVerified(existing.rows[0].id, makeAdmin);
    }
    try {
      const created = await pool.query(
        `INSERT INTO users (full_name, email, phone_number, role, is_verified)
         VALUES ($1, $2, $3, $4, TRUE)
         RETURNING id, full_name, email, role, is_verified`,
        [displayName, email, emailPlaceholderPhone(email), wantsAdmin ? 'admin' : 'citizen']
      );
      return created.rows[0];
    } catch (err) {
      // Two verifications for the same address raced: reuse the row the other one created.
      if (err.code === '23505') {
        const raced = await pool.query(
          `SELECT id, role FROM users WHERE LOWER(email) = $1 LIMIT 1`,
          [email]
        );
        if (raced.rows.length > 0) {
          return markCitizenVerified(raced.rows[0].id, wantsAdmin || raced.rows[0].role === 'admin');
        }
      }
      throw err;
    }
  }

  // No email column in the existing schema: key the citizen on the existing identity column
  // using the verified email address, so nothing in the Supabase schema has to change.
  const existing = await pool.query(
    `SELECT id, role FROM users WHERE phone_number = $1 LIMIT 1`,
    [email]
  );
  if (existing.rows.length > 0) {
    const verified = await pool.query(
      `UPDATE users
          SET is_verified = TRUE,
              role = CASE WHEN $2::boolean THEN 'admin' ELSE role END
        WHERE id = $1
        RETURNING id, full_name, phone_number, role, is_verified`,
      [existing.rows[0].id, wantsAdmin || existing.rows[0].role === 'admin']
    );
    return verified.rows[0];
  }
  const created = await pool.query(
    `INSERT INTO users (full_name, phone_number, role, is_verified) VALUES ($1, $2, $3, TRUE)
     RETURNING id, full_name, phone_number, role, is_verified`,
    [displayName, email, wantsAdmin ? 'admin' : 'citizen']
  );
  return created.rows[0];
}

async function handleEmailSendOtp(body, res) {
  try {
    const email = normalizeEmail(body.email);
    if (!EMAIL_PATTERN.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }

    const now = Date.now();
    pruneEmailOtps(now);

    const pending = emailOtpStore.get(email);
    if (pending) {
      const remainingMs = OTP_RESEND_COOLDOWN_MS - (now - pending.sentAt);
      if (remainingMs > 0) {
        const retryAfter = Math.ceil(remainingMs / 1000);
        return res.status(429).json({
          error: `Please wait ${retryAfter}s before requesting another OTP.`,
          retry_after_seconds: retryAfter,
        });
      }
    }

    const code = generateOtp();
    emailOtpStore.set(email, {
      code,
      expiresAt: now + OTP_TTL_MS,
      attempts: 0,
      sentAt: now,
    });

    try {
      await sendOtpEmail(email, code);
    } catch (mailErr) {
      emailOtpStore.delete(email);
      console.warn(`[CivicWatch OTP] Email delivery failed for ${email}: ${mailErr.message}`);
      return res.status(mailErr.statusCode || 502).json({ error: mailErr.message });
    }

    console.log(`\n[CivicWatch OTP] Email: ${email} | Code: ${code}\n`);

    return res.status(200).json({
      ok: true,
      message: 'OTP sent to your email.',
      email,
      expires_in_seconds: OTP_TTL_MS / 1000,
      resend_cooldown_seconds: OTP_RESEND_COOLDOWN_MS / 1000,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function handleEmailVerifyOtp(body, res) {
  try {
    const email = normalizeEmail(body.email);
    const otp = String(body.otp || '').trim();

    if (!EMAIL_PATTERN.test(email)) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: 'Enter the 6-digit OTP sent to your email.' });
    }

    const now = Date.now();
    pruneEmailOtps(now);

    const record = emailOtpStore.get(email);
    if (!record) {
      return res.status(400).json({ error: 'No active OTP found. Please request a new one.' });
    }
    if (record.expiresAt <= now) {
      emailOtpStore.delete(email);
      return res.status(400).json({ error: 'OTP has expired. Request a new one.' });
    }
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      emailOtpStore.delete(email);
      return res.status(429).json({ error: 'Too many wrong attempts. Request a new OTP.' });
    }

    if (record.code !== otp) {
      record.attempts += 1;
      const attemptsLeft = Math.max(0, OTP_MAX_ATTEMPTS - record.attempts);
      if (attemptsLeft === 0) {
        emailOtpStore.delete(email);
        return res.status(429).json({ error: 'Too many wrong attempts. Request a new OTP.' });
      }
      return res.status(401).json({ error: 'Invalid OTP.', attempts_left: attemptsLeft });
    }

    emailOtpStore.delete(email);

    const user = await findOrCreateCitizenUser(email, body.full_name);
    if (!user) {
      return res.status(500).json({ error: 'Could not resolve a citizen account for this email.' });
    }

    const token = jwt.sign(
      { userId: user.id, role: user.role || 'citizen', email: user.email || email },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(200).json({ ok: true, message: 'Login successful!', token, user });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function handlePhoneSendOtp(body, res) {
  try {
    const { full_name, phone_number } = body;
    const phone = formatPhone(phone_number);

    if (!phone) {
      return res.status(400).json({ error: 'Enter a valid 10-digit Indian mobile number.' });
    }

    // 1. Check if user already exists
    const existingUser = await pool.query('SELECT * FROM users WHERE phone_number = $1', [phone]);

    if (existingUser.rows.length === 0) {
      // New user: require full_name and create unverified profile
      if (!full_name || full_name.trim().length < 2) {
        return res.status(400).json({ error: 'Full name is required for new registration.' });
      }
      await pool.query(
        'INSERT INTO users (full_name, phone_number) VALUES ($1, $2)',
        [full_name.trim(), phone]
      );
    }

    // 2. Generate 6-digit OTP & hash it with bcrypt
    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS); // 5 minutes from now

    // 3. Replace any previous OTP for this number
    await pool.query('DELETE FROM otp_verifications WHERE phone_number = $1', [phone]);
    await pool.query(
      'INSERT INTO otp_verifications (phone_number, otp_hash, expires_at) VALUES ($1, $2, $3)',
      [phone, otpHash, expiresAt]
    );

    // 4. Print OTP in terminal (simulating SMS gateway)
    console.log(`\n[CivicWatch OTP] Phone: ${phone} | Code: ${otp}\n`);

    return res.status(200).json({
      message: 'OTP sent successfully.',
      phone_number: phone,
      dev_otp: otp // Returned in dev mode so you can test easily
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

async function handlePhoneVerifyOtp(body, res) {
  try {
    const { phone_number, otp } = body;
    const phone = formatPhone(phone_number);

    if (!phone || !otp || String(otp).length !== 6) {
      return res.status(400).json({ error: 'Valid phone number and 6-digit OTP are required.' });
    }

    // 1. Fetch the latest OTP record for this phone number
    const otpResult = await pool.query(
      'SELECT * FROM otp_verifications WHERE phone_number = $1 ORDER BY created_at DESC LIMIT 1',
      [phone]
    );

    if (otpResult.rows.length === 0) {
      return res.status(400).json({ error: 'No active OTP found. Please request a new one.' });
    }

    const record = otpResult.rows[0];

    // 2. Check if expired (5-minute window)
    if (new Date() > new Date(record.expires_at)) {
      await pool.query('DELETE FROM otp_verifications WHERE id = $1', [record.id]);
      return res.status(400).json({ error: 'OTP has expired. Request a new one.' });
    }

    // 3. Check brute-force attempt limit (max 5 tries)
    if (record.attempts >= 5) {
      await pool.query('DELETE FROM otp_verifications WHERE id = $1', [record.id]);
      return res.status(429).json({ error: 'Too many wrong attempts. Request a new OTP.' });
    }

    // 4. Compare submitted OTP against stored bcrypt hash
    const isMatch = await bcrypt.compare(String(otp), record.otp_hash);
    if (!isMatch) {
      await pool.query('UPDATE otp_verifications SET attempts = attempts + 1 WHERE id = $1', [record.id]);
      return res.status(401).json({ error: 'Invalid OTP.' });
    }

    // 5. Success: delete used OTP and mark user as verified
    await pool.query('DELETE FROM otp_verifications WHERE phone_number = $1', [phone]);
    const userResult = await pool.query(
      `UPDATE users SET is_verified = TRUE 
       WHERE phone_number = $1 
       RETURNING id, full_name, phone_number, role, is_verified`,
      [phone]
    );

    const user = userResult.rows[0];

    // 6. Sign a JWT (Bearer token) valid for 7 days
    const token = jwt.sign(
      { userId: user.id, role: user.role, phone: user.phone_number },
      process.env.JWT_SECRET,
      { expiresIn: '7d' }
    );

    return res.status(200).json({
      ok: true,
      message: 'Login successful!',
      token,
      user
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// POST /api/auth/send-otp — email OTP (citizens) and legacy phone OTP (admins).
router.post('/send-otp', async (req, res) => {
  const body = req.body || {};
  if (hasEmailField(body)) return handleEmailSendOtp(body, res);
  return handlePhoneSendOtp(body, res);
});

// POST /api/auth/verify-otp — verify the email OTP and issue a JWT.
router.post('/verify-otp', async (req, res) => {
  const body = req.body || {};
  if (hasEmailField(body)) return handleEmailVerifyOtp(body, res);
  return handlePhoneVerifyOtp(body, res);
});

// GET /api/auth/me (Protected route)
router.get('/me', protect, async (req, res) => {
  const result = await pool.query(
    'SELECT id, full_name, phone_number, role, is_verified, created_at FROM users WHERE id = $1',
    [req.user.userId]
  );
  res.status(200).json({ user: result.rows[0] });
});
module.exports = router;
