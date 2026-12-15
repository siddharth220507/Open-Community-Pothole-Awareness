const API_ORIGIN = window.location.protocol.startsWith('http')
  ? window.location.origin
  : 'http://localhost:5000';
const API_BASE = API_ORIGIN + '/api/auth';
const DEFAULT_RESEND_SECONDS = 30;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Skip login screen if user already has an active session token
if (localStorage.getItem('civicwatch_token')) {
  window.location.replace('/dashboard.html');
}

let currentEmail = '';
let cooldownSeconds = 0;
let cooldownTimer = null;

// DOM Elements
const emailForm = document.getElementById('emailForm');
const otpForm = document.getElementById('otpForm');
const emailInput = document.getElementById('email');
const fullNameInput = document.getElementById('fullName');
const otpInput = document.getElementById('otpCode');
const displayEmail = document.getElementById('displayEmail');
const statusBox = document.getElementById('statusBox');

const sendOtpBtn = document.getElementById('sendOtpBtn');
const verifyOtpBtn = document.getElementById('verifyOtpBtn');
const resendOtpBtn = document.getElementById('resendOtpBtn');
const changeEmailBtn = document.getElementById('changeEmailBtn');

function showStatus(message, type = 'info') {
  statusBox.textContent = message;
  statusBox.className = `status-box status-${type}`;
  statusBox.style.display = 'block';
}

function clearStatus() {
  statusBox.style.display = 'none';
}

async function postJson(path, payload) {
  const response = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  let data = {};
  try {
    data = await response.json();
  } catch (_) {
    data = {};
  }
  return { ok: response.ok, status: response.status, data };
}

function renderResendButton() {
  if (cooldownSeconds > 0) {
    resendOtpBtn.disabled = true;
    resendOtpBtn.textContent = `Resend OTP in ${cooldownSeconds}s`;
  } else {
    resendOtpBtn.disabled = false;
    resendOtpBtn.textContent = 'Resend OTP';
  }
}

function startCooldown(seconds) {
  cooldownSeconds = Math.max(0, Math.round(Number(seconds) || DEFAULT_RESEND_SECONDS));
  renderResendButton();
  if (cooldownTimer) clearInterval(cooldownTimer);
  if (cooldownSeconds === 0) return;
  cooldownTimer = setInterval(() => {
    cooldownSeconds -= 1;
    if (cooldownSeconds <= 0) {
      cooldownSeconds = 0;
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    renderResendButton();
  }, 1000);
}

function showOtpStep() {
  emailForm.classList.add('hidden');
  otpForm.classList.remove('hidden');
  otpInput.value = '';
  otpInput.focus();
}

function showEmailStep() {
  otpForm.classList.add('hidden');
  emailForm.classList.remove('hidden');
  otpInput.value = '';
  clearStatus();
  emailInput.focus();
}

// Step 1: request a 6-digit code by email
emailForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  clearStatus();

  const email = emailInput.value.trim().toLowerCase();
  const fullName = fullNameInput.value.trim();

  if (!EMAIL_PATTERN.test(email)) {
    return showStatus('Please enter a valid email address.', 'error');
  }

  sendOtpBtn.disabled = true;
  sendOtpBtn.textContent = 'Sending OTP...';

  try {
    const payload = { email };
    if (fullName) payload.full_name = fullName;

    const { ok, data } = await postJson('/send-otp', payload);

    if (!ok) {
      throw new Error(data.error || 'Failed to send OTP.');
    }

    currentEmail = data.email || email;
    displayEmail.textContent = currentEmail;
    showOtpStep();
    startCooldown(data.resend_cooldown_seconds || DEFAULT_RESEND_SECONDS);
    showStatus(`We emailed a 6-digit code to ${currentEmail}. It expires in 5 minutes.`, 'info');
  } catch (err) {
    showStatus(err.message, 'error');
  } finally {
    sendOtpBtn.disabled = false;
    sendOtpBtn.textContent = 'Send OTP';
  }
});

// Step 2: verify the code, store the JWT, and open the dashboard
otpForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  clearStatus();

  const otp = otpInput.value.trim();
  if (!/^\d{6}$/.test(otp)) {
    return showStatus('Enter the 6-digit code from your email.', 'error');
  }

  verifyOtpBtn.disabled = true;
  verifyOtpBtn.textContent = 'Verifying...';

  try {
    const payload = { email: currentEmail, otp };
    const fullName = fullNameInput.value.trim();
    if (fullName) payload.full_name = fullName;

    const { ok, data } = await postJson('/verify-otp', payload);

    if (!ok || !data.token) {
      throw new Error(data.error || 'OTP verification failed.');
    }

    // Same localStorage keys the dashboard and admin pages read.
    const signedInUser = data.user || { full_name: 'Citizen', role: 'citizen' };
    localStorage.setItem('civicwatch_token', data.token);
    localStorage.setItem('civicwatch_user', JSON.stringify(signedInUser));

    // Admins go straight to the Municipal Operations Portal; citizens keep the citizen dashboard.
    const isAdmin = signedInUser.role === 'admin';
    showStatus(
      `Welcome, ${signedInUser.full_name || (isAdmin ? 'Admin' : 'Citizen')}! Redirecting to ${
        isAdmin ? 'the admin portal' : 'your dashboard'
      }...`,
      'success'
    );

    setTimeout(() => {
      window.location.replace(isAdmin ? '/admin.html' : '/dashboard.html');
    }, 600);
  } catch (err) {
    showStatus(err.message, 'error');
  } finally {
    verifyOtpBtn.disabled = false;
    verifyOtpBtn.textContent = 'Verify & Sign In';
  }
});

resendOtpBtn.addEventListener('click', async () => {
  if (cooldownSeconds > 0 || !currentEmail) return;
  clearStatus();

  resendOtpBtn.disabled = true;
  resendOtpBtn.textContent = 'Sending...';

  try {
    const { ok, status, data } = await postJson('/send-otp', { email: currentEmail });

    if (ok) {
      startCooldown(data.resend_cooldown_seconds || DEFAULT_RESEND_SECONDS);
      otpInput.value = '';
      otpInput.focus();
      showStatus(`A new code was sent to ${currentEmail}.`, 'success');
    } else {
      showStatus(data.error || 'Could not resend the OTP.', 'error');
      if (status === 429 && Number(data.retry_after_seconds) > 0) {
        startCooldown(Number(data.retry_after_seconds));
      } else {
        cooldownSeconds = 0;
        renderResendButton();
      }
    }
  } catch (err) {
    showStatus(err.message || 'Could not resend the OTP.', 'error');
    cooldownSeconds = 0;
    renderResendButton();
  }
});

changeEmailBtn.addEventListener('click', showEmailStep);
