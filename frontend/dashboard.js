let MAPBOX_TOKEN = '';

const API_ORIGIN = window.location.protocol.startsWith('http')
  ? window.location.origin
  : 'http://localhost:5000';
const API_URL = API_ORIGIN + '/api/reports';
const AUTH_URL = API_ORIGIN + '/api/auth';
const DASHCAM_STREAM_URL = API_ORIGIN + '/api/dashcam/stream';
const TELEMETRY_URL = API_ORIGIN + '/api/telemetry/status';
const NEAR_METRES = 40; // Hazard counts as "on route" within 40 meters
const POLL_INTERVAL_MS = 2000;
const DASHCAM_TELEMETRY_POLL_MS = 1500;
const MAIN_MAP_TELEMETRY_POLL_MS = 2000;

const MAP_STYLES = {
  standard: 'mapbox://styles/mapbox/standard',
  satellite: 'mapbox://styles/mapbox/standard-satellite',
  streets: 'mapbox://styles/mapbox/streets-v12',
};

const token = localStorage.getItem('civicwatch_token');
let user = null;

try {
  const rawUser = localStorage.getItem('civicwatch_user');
  if (rawUser && rawUser !== 'undefined') user = JSON.parse(rawUser);
} catch (_) {
  user = null;
}

if (!token) {
  window.location.replace('/login.html');
}

// --- Application State ---
let allReports = [];
let lastDataSignature = '';
let reportMarkers = [];
let markerById = {};
let routePoints = [];
let routeMarkers = [];
let currentRouteGeoJSON = null;
let draftMarker = null;

let activeView = 'feed';
let isPinPickMode = false;
let hasFittedMapOnce = false;
let adminRenderDeferred = false;
let pollTimer = null;
let dashcamMap = null;
let dashcamMapLoaded = false;
let dashcamBusMarker = null;
let dashcamPotholeMarkers = [];
let dashcamTrailCoords = [];
let currentBusLngLat = [86.4737, 23.6546];
let followBusEnabled = true;
let dashcamTelemetryTimer = null;
let dashcamStreamDesired = false;
let mainMapBusMarker = null;
let mainMapFollowBus = false;
let mainMapTelemetryTimer = null;

// Feed & Admin Filters
let feedStatusFilter = 'all';
let feedSourceFilter = 'all';
let feedSortMode = 'priority';

let adminQueueFilter = 'pending';
let adminCategoryFilter = 'all';

// --- Utilities ---
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatCategory(cat) {
  return String(cat || 'hazard').replace(/_/g, ' ');
}

function getDaysOpen(createdAt) {
  const diffMs = Date.now() - new Date(createdAt).getTime();
  const days = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
  if (days === 0) return 'Reported today';
  if (days === 1) return 'Open for 1 day';
  return `Open for ${days} days`;
}

function getAgeLabel(report) {
  if (report.status === 'completed') {
    return report.resolved_at ? `Fixed ${formatDateTime(report.resolved_at)}` : 'Fixed';
  }
  return getDaysOpen(report.created_at);
}

function formatDateTime(iso) {
  if (!iso) return 'Just now';
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch (_) {
    return String(iso);
  }
}

function computeSeverityScore(report) {
  const base = report.risk_level === 'high' ? 75 : report.risk_level === 'medium' ? 50 : 25;
  return Math.min(99, base + (Number(report.corroboration_count || 1) - 1) * 6);
}

function getPinColor(report) {
  if (report.status === 'completed') return '#16a34a';
  if (report.status === 'in_progress') return '#2563eb';
  if (report.risk_level === 'high') return '#dc2626';
  if (report.risk_level === 'low') return '#64748b';
  return '#d97706';
}

function getStatusLabel(status) {
  if (status === 'in_progress') return 'Maintaining';
  if (status === 'completed') return 'Fixed';
  return 'Active';
}

function isAiCameraReport(report) {
  return Boolean(
    report &&
      (report.is_ai_camera === true ||
        report.reporter_name === 'CivicWatch AI Camera' ||
        report.reporter_phone === '+910000000000')
  );
}

// --- Report labels: location, coordinates and telemetry ---
const DEFAULT_LOCATION_LABEL = 'BIT Sindri Campus Rd, Dhanbad';

function isUnknownPlace(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text) return true;
  const lower = text.toLowerCase();
  return ['unknown', 'n/a', 'na', 'null', 'undefined', 'address unavailable', 'unnamed road'].includes(lower);
}

function getLocationLabel(report) {
  if (report && !isUnknownPlace(report.road_address)) return String(report.road_address).trim();
  const lat = Number(report && report.latitude);
  const lng = Number(report && report.longitude);
  if (Number.isFinite(lat) && Number.isFinite(lng)) return `Area (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
  return DEFAULT_LOCATION_LABEL;
}

function formatCoords(report) {
  const lat = Number(report && report.latitude);
  const lng = Number(report && report.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '\u2014';
  return `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}

function getStatusKey(status) {
  return status === 'in_progress' || status === 'completed' ? status : 'active';
}

function getStatusTagHtml(report) {
  const key = getStatusKey(report.status);
  return `<span class="status-tag"><span class="status-dot ${key}"></span>${getStatusLabel(key)}</span>`;
}

function getSourceLabel(report) {
  return isAiCameraReport(report) ? 'Patrol Unit' : 'Citizen';
}

function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function getJoltG(report) {
  const jolt = Number(report && report.peak_jolt_g);
  return Number.isFinite(jolt) ? jolt : 0;
}

const SHOCK_THRESHOLD_G = 0.35;

function getShockBonus(report) {
  const peak = getJoltG(report);
  return peak >= SHOCK_THRESHOLD_G ? Math.min(25, Math.round(peak * 25)) : 0;
}

// Peak shockwave in the +/-2 s window, with the threshold that it is compared to.
function getShockwaveText(report) {
  const peak = getJoltG(report);
  return `${peak.toFixed(2)}g (Threshold: ${SHOCK_THRESHOLD_G.toFixed(2)}g)`;
}

// Community Feed priority: upvotes, then severity. The MPU6050 only lifts severity.
function getPriorityScore(report) {
  const votes = Number(report && report.corroboration_count);
  const upvotes = Number.isFinite(votes) ? votes : 1;
  const severity = getSeverityScore(report) || 0;
  return upvotes * 10 + severity;
}

function getVisualConfidence(report) {
  return clampPercent(report && report.combined_confidence);
}

function getConfidenceHtml(report) {
  const combined = clampPercent(report && report.combined_confidence);
  if (combined === null) return '';
  return `<span class="confidence-pill">${combined}% confidence</span>`;
}

function getSeverityScore(report) {
  return clampPercent(report && report.severity_score);
}

function getSeverityWord(score) {
  if (score === null) return '\u2014';
  if (score >= 75) return 'Critical';
  if (score >= 50) return 'Large';
  if (score >= 25) return 'Medium';
  return 'Small';
}

function getRoadHealth(report) {
  const score = getSeverityScore(report);
  return score === null ? null : Math.max(5, 100 - score);
}

function getTrackNumber(report) {
  const match = /T(?:rack)?\s*#\s*([A-Za-z0-9-]+)/i.exec(String((report && report.description) || ''));
  return match ? match[1] : '\u2014';
}

// Photos may be saved as a web root, a full link, a data URL or a bare filename.
// Return a loadable URL, or null when the report has no image at all.
function resolveReportImage(report) {
  const raw = String((report && (report.image_url || report.image)) || '').trim();
  if (!raw) return null;
  if (/^(https?:\/\/|data:)/i.test(raw)) return raw;
  // Web-root paths are served by the API host, which may differ from the page host.
  const host = API_ORIGIN && API_ORIGIN !== window.location.origin ? API_ORIGIN : '';
  if (raw.startsWith('/')) return host + raw;
  const base = raw.replace(/\\/g, '/').split('/').pop().split('?')[0].split('#')[0];
  return base ? `${host}/uploads/${encodeURIComponent(base)}` : null;
}

// Hide a broken photo instead of showing the browser placeholder.
const REPORT_IMG_FALLBACK = "this.style.display='none'";

function getCapturedFrame(report) {
  const url = resolveReportImage(report) || '';
  if (!url || url.startsWith('data:')) return '\u2014';
  const file = url.split('?')[0].split('#')[0].split('/').pop();
  if (!file) return '\u2014';
  try {
    return decodeURIComponent(file);
  } catch (_) {
    return file;
  }
}

function formatTimestamp(iso) {
  if (!iso) return 'Not recorded';
  try {
    return new Date(iso).toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch (_) {
    return String(iso);
  }
}

// One report per 10 m spot: later detections never create a second row or a new photo.
function getReportIdLabel(report) {
  return report && report.id ? `#${report.id}` : '\u2014';
}

// Cards show the first 8 characters only; the drawer keeps the full id.
function getShortReportId(report) {
  return report && report.id ? `#${String(report.id).slice(0, 8)}` : '\u2014';
}

function getDetailsPairs(report) {
  const score = getSeverityScore(report);
  const health = getRoadHealth(report);
  const visual = getVisualConfidence(report);
  const bboxRaw = Number(report.bbox_area_ratio);
  const bboxText = Number.isFinite(bboxRaw)
    ? `${(Math.max(0, Math.min(1, bboxRaw)) * 100).toFixed(1)}%`
    : '\u2014';
  const reporterName = String(report.reporter_name || '').trim();
  const combined = clampPercent(report.combined_confidence);
  const reporter = isAiCameraReport(report)
    ? 'Patrol Unit (Automated)'
    : reporterName
      ? `Citizen Submission \u00b7 ${reporterName}`
      : 'Citizen Submission';

  return [
    ['Report ID', getReportIdLabel(report)],
    ['Last Detected', formatTimestamp(report.last_seen_at || report.created_at)],
    ['Track #', getTrackNumber(report)],
    ['Reported by', reporter],
    ['Status', getStatusLabel(getStatusKey(report.status))],
    ['Combined confidence', combined === null ? '\u2014' : `${combined}%`],
    ['Visual detection', visual === null ? '\u2014' : `${visual}%`],
    ['Peak Shockwave', getShockwaveText(report)],
    [
      'Severity Score',
      score === null
        ? '\u2014'
        : getShockBonus(report) > 0
          ? `${score}/100 (+${getShockBonus(report)} shockwave boost)`
          : `${score}/100`,
    ],
    ['Road health', health === null ? '\u2014' : `${health}/100`],
    ['Bounding box area', bboxText],
    ['Maintenance lock', report.maintenance_until ? `Until ${formatTimestamp(report.maintenance_until)}` : '\u2014'],
    ['Reopen count', `${Number(report.reopen_count || 0)}`],
    ['Citizen verifications', `${Number(report.citizen_verify_count || 0)}`],
    ['Upvotes', `${Number(report.corroboration_count || 1)}`],
    ['Coordinates', formatCoords(report)],
    ['Reported at', formatTimestamp(report.created_at)],
    ['Address', getLocationLabel(report)],
    ['Captured frame', getCapturedFrame(report)],
  ];
}

function getDataSignature(reports) {
  return (reports || [])
    .map(
      (r) =>
        `${r.id}:${r.status}:${r.risk_level}:${r.corroboration_count}:${
          r.severity_score || 0
        }:${r.last_seen_at || ''}:${r.resolved_image_url || ''}:${
          r.repair_proof_url || ''
        }:${r.reopen_count || 0}:${r.citizen_verify_count || 0}:${r.user_has_verified_fix ? 1 : 0}:${
          r.maintenance_until || ''
        }:${r.user_has_upvoted ? 1 : 0}`
    )
    .join('|');
}

// --- Auth & Logout ---
document.getElementById('logoutBtn').addEventListener('click', () => {
  localStorage.removeItem('civicwatch_token');
  localStorage.removeItem('civicwatch_user');
  window.location.replace('/login.html');
});

function applyUserUI() {
  if (!user) return;
  document.getElementById('welcomeUser').textContent = user.full_name || 'Citizen';
  const roleBadge = document.getElementById('userRoleBadge');
  roleBadge.textContent = user.role || 'citizen';
  roleBadge.classList.toggle('admin', user.role === 'admin');

  const navAdmin = document.getElementById('navAdmin');
  if (user.role === 'admin') {
    navAdmin.classList.remove('hidden');
  } else {
    navAdmin.classList.add('hidden');
    if (activeView === 'admin') switchView('feed');
  }
}

// --- Mobile Sidebar Drawer ---
const sidebar = document.getElementById('sidebar');
const sidebarBackdrop = document.getElementById('sidebarBackdrop');

function closeMobileSidebar() {
  sidebar.classList.remove('open');
  sidebarBackdrop.classList.remove('open');
}

document.getElementById('mobileMenuBtn').addEventListener('click', () => {
  sidebar.classList.toggle('open');
  sidebarBackdrop.classList.toggle('open');
});

sidebarBackdrop.addEventListener('click', closeMobileSidebar);

// --- Lightbox Modal ---
const imageModal = document.getElementById('imageModal');
const modalImg = document.getElementById('modalImg');
const modalCaption = document.getElementById('modalCaption');

window.openImageModal = function (src, caption) {
  modalImg.src = src;
  modalCaption.textContent = caption || 'Hazard Photo';
  imageModal.classList.remove('hidden');
};

function closeImageModal() {
  imageModal.classList.add('hidden');
  modalImg.src = '';
}

document.getElementById('modalCloseBtn').addEventListener('click', closeImageModal);
imageModal.addEventListener('click', (e) => {
  if (e.target === imageModal) closeImageModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !imageModal.classList.contains('hidden')) closeImageModal();
});

// --- Report details modal & coordinate copy ---
const detailsBackdrop = document.getElementById('detailsBackdrop');
const detailsGrid = document.getElementById('detailsGrid');
const detailsNote = document.getElementById('detailsNote');

function renderDetailsGrid(report) {
  detailsGrid.innerHTML = getDetailsPairs(report)
    .map(
      ([label, value]) =>
        `<div><div class="kv-label">${escapeHtml(label)}</div><div class="kv-value">${escapeHtml(value)}</div></div>`
    )
    .join('');

  const description = String(report.description || '').trim();
  if (description) {
    detailsNote.textContent = description;
    detailsNote.classList.remove('hidden');
  } else {
    detailsNote.textContent = '';
    detailsNote.classList.add('hidden');
  }
}

let currentDetailsReportId = null;

window.openReportDetails = function (reportId) {
  const report = allReports.find((r) => r.id === reportId);
  if (!report) return;
  currentDetailsReportId = report.id;
  document.getElementById('detailsTitle').textContent = getLocationLabel(report);
  document.getElementById('detailsSub').textContent =
    `${formatCategory(report.category)} \u00b7 ${getStatusLabel(getStatusKey(report.status))} \u00b7 ${formatTimestamp(report.created_at)}`;
  renderDetailsGrid(report);
  detailsBackdrop.classList.remove('hidden');
};

function closeReportDetails() {
  detailsBackdrop.classList.add('hidden');
}

document.getElementById('detailsCloseBtn').addEventListener('click', closeReportDetails);
document.getElementById('detailsFootCloseBtn').addEventListener('click', closeReportDetails);
document.getElementById('detailsMapBtn').addEventListener('click', () => {
  const reportId = currentDetailsReportId;
  closeReportDetails();
  if (reportId) window.viewOnMap(reportId);
});
detailsBackdrop.addEventListener('click', (e) => {
  if (e.target === detailsBackdrop) closeReportDetails();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !detailsBackdrop.classList.contains('hidden')) closeReportDetails();
});

window.copyReportCoords = async function (reportId, btn) {
  const report = allReports.find((r) => r.id === reportId);
  if (!report) return;
  const text = formatCoords(report);
  const copyIcon =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>';
  const doneIcon =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="m5 13 4 4L19 7"/></svg>';
  try {
    await navigator.clipboard.writeText(text);
    if (btn) {
      btn.innerHTML = doneIcon;
      setTimeout(() => {
        btn.innerHTML = copyIcon;
      }, 1400);
    }
  } catch (_) {
    window.prompt('Copy coordinates:', text);
  }
};

// --- Mapbox Initialization ---
let map = null;
const mapReady = initMainMap();

async function initMainMap() {
  try {
    const res = await fetch(`${API_ORIGIN}/api/config`);
    const cfg = await res.json();
    MAPBOX_TOKEN = (cfg && cfg.mapboxToken) || '';
  } catch (_) {
    MAPBOX_TOKEN = '';
  }

  if (!MAPBOX_TOKEN) {
    document.getElementById('map').innerHTML = `
      <div style="height:100%; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:24px; text-align:center; background:#f1f5f9; color:#334155;">
        <h3 style="margin-bottom:8px; color:#0f172a;">Add Your Free Mapbox Token</h3>
        <p style="max-width:440px; font-size:0.9rem; line-height:1.5;">
          Set <code>MAPBOX_TOKEN</code> in <code>backend/.env</code>, then restart the server and refresh.
        </p>
      </div>
    `;
  }

  mapboxgl.accessToken = MAPBOX_TOKEN;
  map = new mapboxgl.Map({
    container: 'map',
    style: MAP_STYLES.standard,
    center: [86.4737, 23.6546],
    zoom: 14.5,
    pitch: 45,
    bearing: 0,
    antialias: true,
  });

  map.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), 'top-right');
  map.addControl(new mapboxgl.FullscreenControl(), 'top-right');
  map.addControl(
    new mapboxgl.GeolocateControl({
      positionOptions: { enableHighAccuracy: true },
      trackUserLocation: true,
      showUserHeading: true,
    }),
    'top-right'
  );

  return map;
}

// --- View Switching & Map Resize Handling ---
function setPinPickMode(enabled) {
  isPinPickMode = enabled;
  const banner = document.getElementById('pinPickBanner');
  const instruction = document.getElementById('mapInstruction');
  if (enabled) {
    banner.classList.remove('hidden');
    instruction.innerHTML = 'Pin-Pick Mode active: <strong>Click anywhere on the map</strong> to capture hazard coordinates.';
  } else {
    banner.classList.add('hidden');
    instruction.innerHTML = 'Route Mode active: Click map for <strong>Start</strong> &rarr; <strong>Destination</strong>. Right-click &amp; drag to tilt 3D.';
  }
}

function switchView(viewName, options = {}) {
  if (viewName === 'admin' && user?.role !== 'admin') {
    viewName = 'feed';
  }

  activeView = viewName;
  closeMobileSidebar();

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  const viewMap = {
    feed: 'viewFeed',
    map: 'viewMap',
    dashcam: 'viewDashcam',
    report: 'viewReport',
    admin: 'viewAdmin',
  };

  Object.entries(viewMap).forEach(([key, elId]) => {
    const el = document.getElementById(elId);
    if (el) el.classList.toggle('hidden', key !== viewName);
  });

  if (viewName !== 'dashcam') {
    deactivateDashcamTab();
  }
  if (viewName !== 'map') {
    deactivateMainMapBusTracking();
  }

  if (viewName === 'map') {
    setPinPickMode(Boolean(options.pinPick));
    activateMainMapBusTracking();
    loadReports(false);
    requestAnimationFrame(() => {
      setTimeout(() => {
        map.resize();
        if (typeof options.afterResize === 'function') {
          options.afterResize();
        } else if (!hasFittedMapOnce && allReports.length > 0 && MAPBOX_TOKEN) {
          hasFittedMapOnce = true;
          const bounds = new mapboxgl.LngLatBounds();
          allReports.forEach((r) => bounds.extend([Number(r.longitude), Number(r.latitude)]));
          map.fitBounds(bounds, { padding: 60, maxZoom: 15.5, pitch: 45, duration: 700 });
        }
      }, 50);
    });
  } else if (viewName === 'dashcam') {
    setPinPickMode(false);
    activateDashcamTab();
  } else {
    setPinPickMode(false);
    if (viewName === 'admin') {
      renderAdminDesk(false);
    }
    // Road Reports must show a new 10 m registration at once.
    if (viewName === 'feed') {
      loadReports(false);
    }
  }
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchView(btn.dataset.view);
  });
});

document.getElementById('cancelPinPickBtn').addEventListener('click', () => {
  setPinPickMode(false);
  switchView('report');
});

window.viewOnMap = function (reportId) {
  switchView('map', {
    pinPick: false,
    afterResize: () => {
      hasFittedMapOnce = true;
      window.focusHazard(reportId);
    },
  });
};

window.openAdminForReport = function () {
  if (user?.role === 'admin') {
    switchView('admin');
  }
};

// --- Mapbox Route Drawing, Style Switcher & Place Search ---
function drawRouteOnMap(geojson) {
  currentRouteGeoJSON = geojson;
  if (!map.isStyleLoaded()) return;

  if (map.getSource('civic-route')) {
    map.getSource('civic-route').setData(geojson);
  } else {
    map.addSource('civic-route', { type: 'geojson', data: geojson });
    map.addLayer({
      id: 'civic-route-casing',
      type: 'line',
      source: 'civic-route',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': 0.9 },
    });
    map.addLayer({
      id: 'civic-route-line',
      type: 'line',
      source: 'civic-route',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#2563eb', 'line-width': 5.5, 'line-opacity': 0.95 },
    });
  }
}

function clearRouteLine() {
  currentRouteGeoJSON = null;
  if (map.getLayer('civic-route-line')) map.removeLayer('civic-route-line');
  if (map.getLayer('civic-route-casing')) map.removeLayer('civic-route-casing');
  if (map.getSource('civic-route')) map.removeSource('civic-route');
}

mapReady.then(() => {
  map.on('style.load', () => {
    drawMainMapBusTrail();
    if (currentRouteGeoJSON) {
      drawRouteOnMap(currentRouteGeoJSON);
    }
  });
});

document.querySelectorAll('.style-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.style;
    document.querySelectorAll('.style-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    map.setStyle(MAP_STYLES[key]);
    map.easeTo({ pitch: key === 'streets' ? 0 : 45, duration: 500 });
  });
});

document.getElementById('placeSearchForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = document.getElementById('placeSearchInput').value.trim();
  if (!q) return;

  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
    const results = await res.json();
    if (results.length > 0) {
      map.flyTo({
        center: [Number(results[0].lon), Number(results[0].lat)],
        zoom: 15.5,
        pitch: 45,
        essential: true,
      });
    } else {
      alert('Location not found. Try adding the city name.');
    }
  } catch (_) {
    alert('Search unavailable right now.');
  }
});

// --- OSRM 40m Corridor Geometry & Routing ---
function distanceToSegmentMeters(pLat, pLng, aLat, aLng, bLat, bLng) {
  const cosLat = Math.cos((pLat * Math.PI) / 180);
  const mPerDegLat = 110540;
  const mPerDegLng = 111320 * cosLat;

  const px = pLng * mPerDegLng, py = pLat * mPerDegLat;
  const ax = aLng * mPerDegLng, ay = aLat * mPerDegLat;
  const bx = bLng * mPerDegLng, by = bLat * mPerDegLat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;

  let t = lenSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));

  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function minDistanceToRoute(lat, lng, geojsonCoords) {
  let minDist = Infinity;
  for (let i = 0; i < geojsonCoords.length - 1; i++) {
    const [aLng, aLat] = geojsonCoords[i];
    const [bLng, bLat] = geojsonCoords[i + 1];
    const d = distanceToSegmentMeters(lat, lng, aLat, aLng, bLat, bLng);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function createRouteMarker(lngLat, label, bgColor) {
  const el = document.createElement('div');
  el.className = 'cw-route-pin';
  el.style.background = bgColor;
  el.textContent = label;
  return new mapboxgl.Marker({ element: el }).setLngLat(lngLat).addTo(map);
}

async function calculateRoute() {
  const [start, end] = routePoints;
  const hintEl = document.getElementById('routeHint');
  const summaryEl = document.getElementById('routeSummary');
  const listEl = document.getElementById('routeHazardList');

  hintEl.textContent = 'Calculating road route and scanning corridor...';
  summaryEl.classList.add('hidden');
  listEl.innerHTML = '';

  try {
    const url = `https://router.project-osrm.org/route/v1/driving/${start.lng},${start.lat};${end.lng},${end.lat}?overview=full&geometries=geojson`;
    const res = await fetch(url);
    const data = await res.json();

    if (!res.ok || !data.routes || data.routes.length === 0) {
      hintEl.textContent = 'Could not find a drivable road between those two points.';
      return;
    }

    const bestRoute = data.routes[0];
    const coords = bestRoute.geometry.coordinates;

    routeMarkers.forEach((m) => m.remove());
    routeMarkers = [
      createRouteMarker([start.lng, start.lat], 'A', '#0f172a'),
      createRouteMarker([end.lng, end.lat], 'B', '#2563eb'),
    ];

    drawRouteOnMap({
      type: 'Feature',
      properties: {},
      geometry: bestRoute.geometry,
    });

    const bounds = coords.reduce(
      (b, coord) => b.extend(coord),
      new mapboxgl.LngLatBounds(coords[0], coords[0])
    );
    map.fitBounds(bounds, { padding: 60, pitch: 40, duration: 800 });

    const onRoute = allReports
      .filter((r) => r.status !== 'completed')
      .map((r) => ({
        ...r,
        distanceFromRoad: Math.round(minDistanceToRoute(Number(r.latitude), Number(r.longitude), coords)),
        sevScore: computeSeverityScore(r),
      }))
      .filter((r) => r.distanceFromRoad <= NEAR_METRES)
      .sort((a, b) => b.sevScore - a.sevScore);

    const distKm = (bestRoute.distance / 1000).toFixed(2);
    const mins = Math.max(1, Math.round(bestRoute.duration / 60));

    hintEl.textContent = 'Click anywhere on the map to start a new route.';
    summaryEl.classList.remove('hidden');
    summaryEl.innerHTML = `
      <strong>Distance:</strong> ${distKm} km &bull; <strong>Est. Time:</strong> ${mins} min<br/>
      <strong>Corridor Scan:</strong> <span style="color:${onRoute.length > 0 ? '#dc2626' : '#16a34a'}; font-weight:700;">
        ${onRoute.length} active hazard(s) within ${NEAR_METRES}m
      </span>
    `;

    if (onRoute.length === 0) {
      listEl.innerHTML = `<li class="hazard-sub" style="padding:8px 0;">No reported road hazards along this path.</li>`;
    } else {
      listEl.innerHTML = onRoute
        .map((h) => {
          const pillColor = h.sevScore >= 70 ? '#dc2626' : '#d97706';
          return `
            <li class="hazard-item" onclick="focusHazard('${escapeHtml(h.id)}')">
              <div class="hazard-top">
                <span>${escapeHtml(formatCategory(h.category))}</span>
                <span class="sev-pill" style="background:${pillColor}">Severity ${h.sevScore}/100</span>
              </div>
              <div class="hazard-sub">${h.distanceFromRoad}m from road &bull; ${escapeHtml(h.road_address || '')}</div>
            </li>
          `;
        })
        .join('');
    }
  } catch (_) {
    hintEl.textContent = 'Routing service unavailable. Try again.';
  }
}

window.focusHazard = function (reportId) {
  const item = markerById[reportId];
  if (!item) return;

  // Close other open popups so only the targeted pin is open
  reportMarkers.forEach((m) => {
    if (m !== item.marker && m.getPopup()?.isOpen()) {
      m.togglePopup();
    }
  });

  map.flyTo({ center: item.lngLat, zoom: 17.5, pitch: 55, duration: 900 });
  if (!item.marker.getPopup()?.isOpen()) {
    item.marker.togglePopup();
  }
};

document.getElementById('clearRouteBtn').addEventListener('click', () => {
  routePoints = [];
  routeMarkers.forEach((m) => m.remove());
  routeMarkers = [];
  clearRouteLine();
  document.getElementById('routeSummary').classList.add('hidden');
  document.getElementById('routeHazardList').innerHTML = '';
  document.getElementById('routeHint').innerHTML =
    'Click the map to set a <strong>Start</strong> point, then click again to set a <strong>Destination</strong>.';
});

// --- Draft Coordinate Picker & Map Click Handler ---
function setDraftLocation(lat, lng) {
  const cleanLat = Number(lat).toFixed(6);
  const cleanLng = Number(lng).toFixed(6);
  document.getElementById('latitude').value = cleanLat;
  document.getElementById('longitude').value = cleanLng;

  if (draftMarker) draftMarker.remove();
  draftMarker = new mapboxgl.Marker({ color: '#2563eb' })
    .setLngLat([Number(cleanLng), Number(cleanLat)])
    .setPopup(new mapboxgl.Popup({ offset: 25 }).setText('Selected hazard location'))
    .addTo(map);
}

mapReady.then(() => {
  map.on('click', (e) => {
    if (e.originalEvent.target.closest('.mapboxgl-marker, .mapboxgl-popup')) return;

    const { lat, lng } = e.lngLat;

    if (isPinPickMode) {
      setDraftLocation(lat, lng);
      document.getElementById('coordHint').textContent = `Coordinates captured from map (${lat.toFixed(6)}, ${lng.toFixed(6)}).`;
      setPinPickMode(false);
      switchView('report');
      return;
    }

    // Route Scanner Mode
    if (routePoints.length === 2) {
      routePoints = [];
      routeMarkers.forEach((m) => m.remove());
      routeMarkers = [];
      clearRouteLine();
    }
    routePoints.push({ lat, lng });

    if (routePoints.length === 1) {
      routeMarkers.push(createRouteMarker([lng, lat], 'A', '#0f172a'));
      document.getElementById('routeHint').innerHTML = 'Start set. Now click a <strong>Destination</strong> on the map.';
    } else if (routePoints.length === 2) {
      calculateRoute();
    }
  });
});

// --- Citizen Actions: Upvote & Admin Status Updates ---
window.toggleUpvote = async function (reportId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await fetch(`${API_URL}/${reportId}/upvote`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Could not update upvote.');
      return;
    }
    await loadReports(false, { forceRender: true });
  } catch (_) {
    alert('Network error while upvoting.');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
};

// Citizen audit: confirm that a municipal repair really fixed the hazard.
window.verifyFix = async function (reportId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await fetch(`${API_URL}/${reportId}/verify-fix`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Could not confirm this repair.');
      return;
    }
    await loadReports(false, { forceRender: true });
  } catch (_) {
    alert('Network error while confirming the repair.');
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
};

window.updateReportStatus = async function (reportId, newStatus) {
  try {
    const res = await fetch(`${API_URL}/${reportId}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ status: newStatus }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Could not update status.');
      return;
    }
    adminRenderDeferred = false;
    await loadReports(false, { forceRender: true, forceAdminRender: true });
  } catch (_) {
    alert('Network error while updating status.');
  }
};

window.submitFixedWithProof = async function (event, reportId) {
  event.preventDefault();
  const form = event.target;
  const fileInput = form.querySelector('input[type="file"]');
  const submitBtn = form.querySelector('button[type="submit"]');
  const file = fileInput?.files?.[0];

  if (!file) {
    alert('Please select a verified repair photo before marking as fixed.');
    return;
  }

  const formData = new FormData();
  formData.append('status', 'completed');
  formData.append('resolved_photo', file);

  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Uploading Proof...';
  }

  try {
    const res = await fetch(`${API_URL}/${reportId}/status`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(data.error || 'Could not verify repair.');
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Verify & Mark Fixed';
      }
      return;
    }

    adminRenderDeferred = false;
    await loadReports(false, { forceRender: true, forceAdminRender: true });
  } catch (_) {
    alert('Network error while uploading repair proof.');
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Verify & Mark Fixed';
    }
  }
};

// --- Renderers: Feed, Admin Desk, Map Markers & Stats ---
function updateStats() {
  let activeCount = 0;
  let highCount = 0;
  let resolvedCount = 0;

  allReports.forEach((r) => {
    if (r.status === 'completed') resolvedCount++;
    else activeCount++;
    if (r.risk_level === 'high' && r.status !== 'completed') highCount++;
  });

  document.getElementById('statActive').textContent = activeCount;
  document.getElementById('statHigh').textContent = highCount;
  document.getElementById('statResolved').textContent = resolvedCount;

  const badge = document.getElementById('adminPendingBadge');
  if (badge) {
    badge.textContent = activeCount;
    badge.classList.toggle('hidden', activeCount === 0);
  }
}

function renderMapMarkers(fitMap = false) {
  reportMarkers.forEach((m) => m.remove());
  reportMarkers = [];
  markerById = {};

  allReports.forEach((r) => {
    const color = getPinColor(r);
    const sevScore = computeSeverityScore(r);
    const lngLat = [Number(r.longitude), Number(r.latitude)];

    const el = document.createElement('div');
    el.className = 'cw-pin';
    el.style.backgroundColor = color;

    const adminControls =
      user?.role === 'admin' && r.status !== 'completed'
        ? `<div style="display:flex; gap:6px; margin-top:8px;">
            ${r.status === 'active' ? `<button onclick="updateReportStatus('${escapeHtml(r.id)}', 'in_progress')" style="flex:1; padding:5px; background:#2563eb; color:#fff; border:none; border-radius:5px; font-size:11px; cursor:pointer;">Start Work</button>` : ''}
            <button onclick="openAdminForReport()" style="flex:1; padding:5px; background:#0f172a; color:#fff; border:none; border-radius:5px; font-size:11px; cursor:pointer;">Verify Fix in Desk</button>
          </div>`
        : '';

    const citizenConfirmBtn =
      r.status !== 'completed'
        ? `<button onclick="toggleUpvote('${escapeHtml(r.id)}', this)" style="width:100%; margin-top:8px; padding:5px 8px; background:${r.user_has_upvoted ? '#eff6ff' : '#f1f5f9'}; color:${r.user_has_upvoted ? '#2563eb' : '#0f172a'}; border:1px solid ${r.user_has_upvoted ? '#bfdbfe' : '#cbd5e1'}; border-radius:5px; font-size:11px; font-weight:600; cursor:pointer;">
            ${r.user_has_upvoted ? '▲ Upvoted' : '▲ Upvote / Confirm'} (${Number(r.corroboration_count || 1)})
          </button>`
        : '';

    const popupHtml = `
      <div style="width:236px; font-family:sans-serif;">
        <img src="${escapeHtml(r.image_url)}" alt="Hazard" style="width:100%; height:110px; object-fit:cover; border-radius:6px; margin-bottom:6px;" />
        <div style="font-weight:700; text-transform:capitalize; font-size:14px;">
          ${escapeHtml(formatCategory(r.category))}
          <span style="background:${color}; color:#fff; font-size:10px; padding:2px 6px; border-radius:4px; margin-left:4px;">
            ${sevScore}/100
          </span>
        </div>
        <div style="font-size:12px; color:#475569; margin:4px 0;">${escapeHtml(r.road_address || '')}</div>
        <div style="font-size:11px; color:#0f172a; font-weight:600;">
          Status: ${escapeHtml(getStatusLabel(r.status).toUpperCase())} &bull; ${escapeHtml(getDaysOpen(r.created_at))}
        </div>
        ${citizenConfirmBtn}
        ${adminControls}
      </div>
    `;

    const popup = new mapboxgl.Popup({ offset: 18, maxWidth: '264px' }).setHTML(popupHtml);
    const marker = new mapboxgl.Marker({ element: el }).setLngLat(lngLat).setPopup(popup).addTo(map);

    reportMarkers.push(marker);
    markerById[r.id] = { marker, lngLat };
  });

  if (fitMap && activeView === 'map' && allReports.length > 0 && MAPBOX_TOKEN) {
    hasFittedMapOnce = true;
    const bounds = new mapboxgl.LngLatBounds();
    allReports.forEach((r) => bounds.extend([Number(r.longitude), Number(r.latitude)]));
    map.fitBounds(bounds, { padding: 60, maxZoom: 15.5, pitch: 45, duration: 900 });
  }
}

function renderFeed() {
  const container = document.getElementById('feedList');
  if (!container) return;

  const filtered = allReports.filter((r) => {
    const matchStatus = feedStatusFilter === 'all' || r.status === feedStatusFilter;
    const matchSource =
      feedSourceFilter === 'all' ||
      (feedSourceFilter === 'bus' && isAiCameraReport(r)) ||
      (feedSourceFilter === 'citizen' && !isAiCameraReport(r));
    return matchStatus && matchSource;
  });

  filtered.sort((a, b) => {
    if (feedSortMode === 'priority') {
      const scoreDiff = getPriorityScore(b) - getPriorityScore(a);
      if (scoreDiff !== 0) return scoreDiff;
    }
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });

  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state">No hazard reports match your current filters.</div>';
    return;
  }

  container.innerHTML = filtered
    .map((r) => {
      const reporterName = r.reporter_name || 'Citizen';
      const isAiCam = isAiCameraReport(r);
      const latStr = Number(r.latitude).toFixed(6);
      const lngStr = Number(r.longitude).toFixed(6);
      const isCompleted = r.status === 'completed';
      const proofUrl = r.repair_proof_url || r.resolved_image_url || '';
      const imageSrc = resolveReportImage(r) || '';
      const hasProof = isCompleted && Boolean(proofUrl);
      const verifyCount = Number(r.citizen_verify_count || 0);
      const riskKey = r.risk_level === 'high' || r.risk_level === 'low' ? r.risk_level : 'medium';
      const statusKey = r.status === 'in_progress' || r.status === 'completed' ? r.status : 'active';
      const upvotedClass = r.user_has_upvoted ? 'upvoted' : '';

      const citizenAuditHtml = hasProof
        ? `
          <div class="citizen-verify-row">
            ${
              r.citizen_verified === true
                ? `<span class="badge badge-citizen-verified">Verified by Citizens (${verifyCount})</span>`
                : '<span class="verify-note muted">Awaiting citizen audit</span>'
            }
            ${
              r.user_has_verified_fix
                ? '<span class="verify-note">You confirmed this repair</span>'
                : `<button type="button" class="verify-fix-btn" onclick="verifyFix('${escapeHtml(r.id)}', this)">Confirm Repair</button>`
            }
          </div>
        `
        : '';

      let mediaHtml = '';
      if (hasProof) {
        mediaHtml = `
          <div class="post-media">
            <div class="proof-comparison">
              <div class="proof-pane">
                <div class="proof-pane-label">Before (Hazard)</div>
                <img src="${escapeHtml(imageSrc)}" alt="Reported hazard" onerror="${REPORT_IMG_FALLBACK}" onclick="openImageModal('${escapeHtml(imageSrc)}', 'Reported Hazard — ${escapeHtml(formatCategory(r.category))}')" />
              </div>
              <div class="proof-pane after">
                <div class="proof-pane-label">After (Repair Proof)</div>
                <img src="${escapeHtml(proofUrl)}" alt="Repair proof" onclick="openImageModal('${escapeHtml(proofUrl)}', 'Repair Proof — ${escapeHtml(formatCategory(r.category))}')" />
              </div>
            </div>
            <div class="resolved-meta">
              <span>Verified by <strong>${escapeHtml(r.resolved_by_name || 'Municipal Admin')}</strong></span>
              <span>Resolved on ${escapeHtml(formatDateTime(r.resolved_at))}</span>
            </div>
            ${citizenAuditHtml}
          </div>
        `;
      } else {
        mediaHtml = `
          <div class="post-media">
            <img class="hazard-photo" src="${escapeHtml(imageSrc)}" alt="Hazard photo" onerror="${REPORT_IMG_FALLBACK}" onclick="openImageModal('${escapeHtml(imageSrc)}', '${escapeHtml(formatCategory(r.category))} Hazard')" />
            ${isCompleted ? `
              <div class="resolved-meta">
                <span>Marked Fixed by <strong>${escapeHtml(r.resolved_by_name || 'Municipal Admin')}</strong></span>
                <span>Resolved on ${escapeHtml(formatDateTime(r.resolved_at))}</span>
              </div>
            ` : ''}
          </div>
        `;
      }

      return `
        <article class="report-card">
          <div class="report-head">
            <div>
              <h3 class="report-title">${escapeHtml(getLocationLabel(r))}</h3>
              <div class="report-coord-row">
                <span class="report-coords">${escapeHtml(formatCoords(r))}</span>
                <button
                  type="button"
                  class="icon-btn"
                  title="Copy coordinates"
                  aria-label="Copy coordinates"
                  onclick="copyReportCoords('${escapeHtml(r.id)}', this)"
                ><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg></button>
                <button type="button" class="text-btn" onclick="viewOnMap('${escapeHtml(r.id)}')">Map</button>
              </div>
              <div class="report-tags">
                ${getStatusTagHtml(r)}
                ${getConfidenceHtml(r)}
                <span>${escapeHtml(getSourceLabel(r))}</span>
                <span>${escapeHtml(getAgeLabel(r))}</span>
                <span>${escapeHtml(getShortReportId(r))}</span>
              </div>
            </div>
            <button
              type="button"
              class="icon-btn"
              title="More details"
              aria-label="More details"
              onclick="openReportDetails('${escapeHtml(r.id)}')"
            >&#8943;</button>
          </div>

          ${mediaHtml}

          <div class="report-footer">
            <button
              type="button"
              class="upvote-pill ${upvotedClass}"
              ${isCompleted ? 'disabled title="Fixed hazards cannot be upvoted"' : 'title="Upvote to confirm this hazard"'}
              onclick="toggleUpvote('${escapeHtml(r.id)}', this)"
              aria-label="Upvote hazard"
            >&#9650; ${Number(r.corroboration_count || 1)} upvotes</button>
            ${hasProof ? '' : citizenAuditHtml}
          </div>
        </article>
      `;
    })
    .join('');
}

function hasActiveAdminFileSelection() {
  const container = document.getElementById('adminList');
  if (!container) return false;
  if (document.activeElement && container.contains(document.activeElement) && document.activeElement.type === 'file') {
    return true;
  }
  const fileInputs = container.querySelectorAll('input[type="file"]');
  for (const input of fileInputs) {
    if (input.files && input.files.length > 0) return true;
  }
  return false;
}

function renderAdminDesk(force = false) {
  if (user?.role !== 'admin') return;
  const container = document.getElementById('adminList');
  if (!container) return;

  if (!force && hasActiveAdminFileSelection()) {
    adminRenderDeferred = true;
    return;
  }
  adminRenderDeferred = false;

  const filtered = allReports.filter((r) => {
    const matchQueue =
      adminQueueFilter === 'all' ||
      (adminQueueFilter === 'pending' && r.status !== 'completed') ||
      (adminQueueFilter === 'completed' && r.status === 'completed');
    const matchCategory = adminCategoryFilter === 'all' || r.category === adminCategoryFilter;
    return matchQueue && matchCategory;
  });

  // Order Active first, then Maintaining, then Fixed, then by upvotes/date
  const statusOrder = { active: 0, in_progress: 1, completed: 2 };
  filtered.sort((a, b) => {
    const sDiff = (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3);
    if (sDiff !== 0) return sDiff;
    const voteDiff = Number(b.corroboration_count || 1) - Number(a.corroboration_count || 1);
    if (voteDiff !== 0) return voteDiff;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });

  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state">No issues in this verification queue.</div>';
    return;
  }

  container.innerHTML = filtered
    .map((r) => {
      const reporterName = r.reporter_name || 'Citizen';
      const isAiCam = reporterName === 'CivicWatch AI Camera';
      const latStr = Number(r.latitude).toFixed(6);
      const lngStr = Number(r.longitude).toFixed(6);
      const riskKey = r.risk_level === 'high' || r.risk_level === 'low' ? r.risk_level : 'medium';
      const statusKey = r.status === 'in_progress' || r.status === 'completed' ? r.status : 'active';

      const adminProofUrl = r.repair_proof_url || r.resolved_image_url || '';
      const adminImageSrc = resolveReportImage(r) || '';
      let actionHtml = '';
      if (r.status === 'completed') {
        actionHtml = `
          ${adminProofUrl ? `
            <div class="proof-comparison" style="margin-bottom:10px;">
              <div class="proof-pane">
                <div class="proof-pane-label">Original Hazard</div>
                <img src="${escapeHtml(adminImageSrc)}" alt="Original hazard" onerror="${REPORT_IMG_FALLBACK}" onclick="openImageModal('${escapeHtml(adminImageSrc)}', 'Original Hazard')" />
              </div>
              <div class="proof-pane after">
                <div class="proof-pane-label">After (Repair Proof)</div>
                <img src="${escapeHtml(adminProofUrl)}" alt="Repair proof" onclick="openImageModal('${escapeHtml(adminProofUrl)}', 'Verified Repair Proof')" />
              </div>
            </div>
          ` : ''}
          <div class="resolved-meta" style="margin-top:0; margin-bottom:10px;">
            <span>Verified by <strong>${escapeHtml(r.resolved_by_name || 'Admin')}</strong></span>
            <span>${escapeHtml(formatDateTime(r.resolved_at))}</span>
          </div>
          <button type="button" class="admin-btn-reopen" onclick="updateReportStatus('${escapeHtml(r.id)}', 'active')">
            Reopen as Active
          </button>
        `;
      } else {
        const maintainBtn =
          r.status === 'active'
            ? `<button type="button" class="admin-btn-maintain" onclick="updateReportStatus('${escapeHtml(r.id)}', 'in_progress')">
                Mark as Maintaining
              </button>`
            : '';

        actionHtml = `
          ${maintainBtn}
          <form class="proof-upload-box" onsubmit="submitFixedWithProof(event, '${escapeHtml(r.id)}')">
            <div class="proof-upload-title">Mark as Fixed (Proof Required)</div>
            <div class="proof-upload-row">
              <input
                type="file"
                class="admin-proof-input"
                accept="image/*"
                required
                onchange="this.form.querySelector('.admin-btn-fix').disabled = !this.files.length"
              />
              <button type="submit" class="admin-btn-fix" disabled>Verify &amp; Mark Fixed</button>
            </div>
          </form>
        `;
      }

      return `
        <article class="admin-card">
          <div class="admin-card-grid">
            <img
              class="admin-thumb"
              src="${escapeHtml(adminImageSrc)}"
              alt="Hazard evidence"
              onerror="${REPORT_IMG_FALLBACK}"
              onclick="openImageModal('${escapeHtml(adminImageSrc)}', '${escapeHtml(formatCategory(r.category))} Hazard')"
            />
            <div>
              <div class="report-head" style="margin-bottom:8px;">
                <div class="report-title" style="font-size:0.96rem;">${escapeHtml(getLocationLabel(r))}</div>
                <button
                  type="button"
                  class="icon-btn"
                  title="More details"
                  aria-label="More details"
                  onclick="openReportDetails('${escapeHtml(r.id)}')"
                >&#8943;</button>
              </div>

              <div class="report-tags" style="margin-top:0;">
                ${getStatusTagHtml(r)}
                <span>${escapeHtml(formatCategory(r.category))}</span>
                <span>${escapeHtml(getSourceLabel(r))}</span>
                <span>${Number(r.corroboration_count || 1)} upvotes</span>
                <span>${escapeHtml(getDaysOpen(r.created_at))}</span>
                ${Number(r.reopen_count || 0) > 0 ? `<span>Reopened &times;${Number(r.reopen_count)}</span>` : ''}
              </div>

              <div class="admin-actions">
                ${actionHtml}
              </div>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

// --- Feed & Admin Filter Event Listeners ---
document.querySelectorAll('#feedStatusFilters .filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    feedStatusFilter = btn.dataset.status;
    document.querySelectorAll('#feedStatusFilters .filter-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderFeed();
  });
});

const feedSourceSelect = document.getElementById('feedSourceSelect');
if (feedSourceSelect) {
  feedSourceSelect.addEventListener('change', (e) => {
    feedSourceFilter = e.target.value;
    renderFeed();
  });
}

const feedSortSelect = document.getElementById('feedSortSelect');
if (feedSortSelect) {
  feedSortSelect.addEventListener('change', (e) => {
    feedSortMode = e.target.value;
    renderFeed();
  });
}

document.querySelectorAll('#adminQueueFilters .filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    adminQueueFilter = btn.dataset.queue;
    document.querySelectorAll('#adminQueueFilters .filter-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderAdminDesk(true);
  });
});

document.getElementById('adminCategoryFilter').addEventListener('change', (e) => {
  adminCategoryFilter = e.target.value;
  renderAdminDesk(true);
});

document.getElementById('dismissBannerBtn').addEventListener('click', () => {
  document.getElementById('feedBanner').classList.add('hidden');
});

// --- Report Hazard Form Handlers ---
document.getElementById('photo').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  const wrap = document.getElementById('photoPreviewWrap');
  const img = document.getElementById('photoPreviewImg');
  if (file) {
    img.src = URL.createObjectURL(file);
    wrap.classList.remove('hidden');
  } else {
    wrap.classList.add('hidden');
    img.src = '';
  }
});

document.getElementById('gpsBtn').addEventListener('click', () => {
  if (!navigator.geolocation) return alert('Geolocation is not supported by your browser.');
  const coordHint = document.getElementById('coordHint');
  coordHint.textContent = 'Fetching current GPS coordinates...';
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      setDraftLocation(latitude, longitude);
      coordHint.textContent = `GPS coordinates captured (${latitude.toFixed(6)}, ${longitude.toFixed(6)}).`;
    },
    () => {
      coordHint.textContent = 'Unable to fetch GPS. Enter coordinates manually or use Pick on Map.';
    }
  );
});

document.getElementById('pickOnMapBtn').addEventListener('click', () => {
  switchView('map', { pinPick: true });
});

document.getElementById('reportForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msgBox = document.getElementById('formMsg');
  const submitBtn = document.getElementById('submitReportBtn');
  msgBox.style.display = 'none';

  const latVal = document.getElementById('latitude').value.trim();
  const lngVal = document.getElementById('longitude').value.trim();
  const latNum = Number(latVal);
  const lngNum = Number(lngVal);

  if (!latVal || !lngVal || Number.isNaN(latNum) || Number.isNaN(lngNum) || latNum < -90 || latNum > 90 || lngNum < -180 || lngNum > 180) {
    msgBox.textContent = 'Enter valid latitude (-90 to 90) and longitude (-180 to 180), or use GPS / Pick on Map.';
    msgBox.className = 'msg msg-error';
    msgBox.style.display = 'block';
    return;
  }

  const photoFile = document.getElementById('photo').files?.[0];
  if (!photoFile) {
    msgBox.textContent = 'Please attach a hazard photo.';
    msgBox.className = 'msg msg-error';
    msgBox.style.display = 'block';
    return;
  }

  const formData = new FormData();
  formData.append('photo', photoFile);
  formData.append('category', document.getElementById('category').value);
  formData.append('severity', document.getElementById('severity').value);
  formData.append('latitude', latNum.toFixed(6));
  formData.append('longitude', lngNum.toFixed(6));
  formData.append('description', document.getElementById('description').value);

  submitBtn.disabled = true;
  submitBtn.textContent = 'Uploading & Analyzing...';

  try {
    const res = await fetch(API_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Submission failed.');

    document.getElementById('reportForm').reset();
    document.getElementById('photoPreviewWrap').classList.add('hidden');
    document.getElementById('photoPreviewImg').src = '';
    document.getElementById('coordHint').textContent = '';
    if (draftMarker) {
      draftMarker.remove();
      draftMarker = null;
    }

    await loadReports(false, { forceRender: true });

    const banner = document.getElementById('feedBanner');
    document.getElementById('feedBannerText').textContent = `Hazard posted to Community Feed! Severity score: ${computeSeverityScore(data.report)}/100.`;
    banner.classList.remove('hidden');

    switchView('feed');
  } catch (err) {
    msgBox.textContent = err.message;
    msgBox.className = 'msg msg-error';
    msgBox.style.display = 'block';
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Submit Report';
  }
});

// --- Data Fetching & 5-Second Live Polling ---
async function loadReports(fitMap = false, options = {}) {
  try {
    const res = await fetch(API_URL, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const data = await res.json();
    if (!res.ok) return;

    const incoming = data.reports || [];
    const newSignature = getDataSignature(incoming);
    const hasChanged = newSignature !== lastDataSignature;

    const syncText = document.getElementById('liveSyncText');
    if (syncText) {
      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      syncText.textContent = `Live Sync (${now})`;
    }

    if (!hasChanged && !options.forceRender) {
      return;
    }

    allReports = incoming;
    lastDataSignature = newSignature;

    updateStats();
    renderFeed();
    renderAdminDesk(Boolean(options.forceAdminRender));
    renderMapMarkers(fitMap);
    renderDashcamPotholeMarkers();

    if (routePoints.length === 2) {
      calculateRoute();
    }
  } catch (err) {
    console.error('Failed to load reports:', err);
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    loadReports(false);
  }, POLL_INTERVAL_MS);
}

// --- Verify Session via /api/auth/me before loading dashboard ---
async function initDashboard() {
  if (!token) return;
  await mapReady;

  try {
    const res = await fetch(`${AUTH_URL}/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (!res.ok) {
      localStorage.removeItem('civicwatch_token');
      localStorage.removeItem('civicwatch_user');
      return window.location.replace('/login.html');
    }

    const data = await res.json();
    user = data.user;
    localStorage.setItem('civicwatch_user', JSON.stringify(user));
    applyUserUI();

    await loadReports(false, { forceRender: true, forceAdminRender: true });
    startPolling();
  } catch (_) {
    if (user) {
      applyUserUI();
      await loadReports(false, { forceRender: true, forceAdminRender: true });
      startPolling();
    } else {
      window.location.replace('/login.html');
    }
  }
}

// --- Live Bus Dashcam & Mini Tracker ---
function setDashcamStreamUI(isLive) {
  const img = document.getElementById('dashcam-stream');
  const offline = document.getElementById('dashcamOfflineState');
  const pill = document.getElementById('dashcamStatusPill');
  const statusText = document.getElementById('dashcamStatusText');
  if (!img || !offline || !pill || !statusText) return;

  if (isLive) {
    img.classList.remove('hidden');
    offline.classList.add('hidden');
    pill.classList.add('live');
    statusText.textContent = 'LIVE';
  } else {
    img.classList.add('hidden');
    offline.classList.remove('hidden');
    pill.classList.remove('live');
    statusText.textContent = 'OFFLINE';
  }
}

function connectDashcamStream() {
  const img = document.getElementById('dashcam-stream');
  if (!img) return;
  dashcamStreamDesired = true;
  img.removeAttribute('src');
  img.src = `${DASHCAM_STREAM_URL}?t=${Date.now()}`;
}

function disconnectDashcamStream() {
  const img = document.getElementById('dashcam-stream');
  dashcamStreamDesired = false;
  if (img) {
    img.removeAttribute('src');
  }
  setDashcamStreamUI(false);
}

function createBusMarkerElement() {
  const busEl = document.createElement('div');
  busEl.className = 'cw-bus-marker';
  busEl.title = 'Live Municipal Bus';
  busEl.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3">' +
    '<rect x="3" y="4" width="18" height="13" rx="2"/>' +
    '<path d="M3 11h18M7 20v-3M17 20v-3"/>' +
    '</svg>';
  return busEl;
}

function updateBusTrailSource(mapInstance, sourceId, coords) {
  if (!mapInstance) return;
  const source = mapInstance.getSource(sourceId);
  if (!source) return;
  source.setData({
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: coords,
    },
  });
}

function appendBusTrailPoint(lng, lat) {
  const last = dashcamTrailCoords[dashcamTrailCoords.length - 1];
  if (!last || Math.abs(last[0] - lng) > 1e-6 || Math.abs(last[1] - lat) > 1e-6) {
    dashcamTrailCoords.push([lng, lat]);
    if (dashcamTrailCoords.length > 500) {
      dashcamTrailCoords.shift();
    }
  }
  if (dashcamMapLoaded) {
    updateBusTrailSource(dashcamMap, 'bus-trail', dashcamTrailCoords);
  }
  updateBusTrailSource(map, 'main-bus-trail', dashcamTrailCoords);
}

function parseBusTelemetry(data) {
  const t = (data && data.telemetry) || {};
  const online = Boolean(data && data.online);
  const sats = Number.isFinite(Number(t.sats)) ? Number(t.sats) : 0;
  const gpsFix = Boolean(t.gps_fix);
  const latNum = Number(t.lat);
  const lngNum = Number(t.lng);
  const hasValidCoords =
    online &&
    Number.isFinite(latNum) &&
    Number.isFinite(lngNum) &&
    (gpsFix || Math.abs(latNum) > 1e-6 || Math.abs(lngNum) > 1e-6);
  const speedNum = Number(t.speed_kmh);
  return { online, sats, gpsFix, latNum, lngNum, hasValidCoords, speedNum };
}

function drawMainMapBusTrail() {
  if (!map || !map.isStyleLoaded()) return;
  const geojson = {
    type: 'Feature',
    geometry: {
      type: 'LineString',
      coordinates: dashcamTrailCoords,
    },
  };
  if (map.getSource('main-bus-trail')) {
    map.getSource('main-bus-trail').setData(geojson);
    return;
  }
  map.addSource('main-bus-trail', { type: 'geojson', data: geojson });
  const layerDef = {
    id: 'main-bus-trail-line',
    type: 'line',
    source: 'main-bus-trail',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': '#2563eb',
      'line-width': 3.5,
      'line-opacity': 0.85,
    },
  };
  if (map.getLayer('civic-route-casing')) {
    map.addLayer(layerDef, 'civic-route-casing');
  } else {
    map.addLayer(layerDef);
  }
}

function ensureMainMapFollowButton() {
  if (document.getElementById('mapFollowBusBtn')) return;
  const stylePills = document.querySelector('#viewMap .style-pills');
  const host = stylePills ? stylePills.parentElement : null;
  if (!host) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'mapFollowBusBtn';
  btn.className = 'follow-toggle-btn' + (mainMapFollowBus ? ' active' : '');
  btn.setAttribute('aria-pressed', String(mainMapFollowBus));
  btn.textContent = `Follow Bus: ${mainMapFollowBus ? 'ON' : 'OFF'}`;
  btn.addEventListener('click', () => {
    mainMapFollowBus = !mainMapFollowBus;
    btn.classList.toggle('active', mainMapFollowBus);
    btn.setAttribute('aria-pressed', String(mainMapFollowBus));
    btn.textContent = `Follow Bus: ${mainMapFollowBus ? 'ON' : 'OFF'}`;
    if (mainMapFollowBus && mainMapBusMarker) {
      map.easeTo({ center: currentBusLngLat, duration: 500 });
    }
  });
  host.insertBefore(btn, stylePills);
}

async function pollMainMapBusTelemetry() {
  if (activeView !== 'map') return;
  if (!MAPBOX_TOKEN) return;

  try {
    const res = await fetch(TELEMETRY_URL);
    if (!res.ok) return;
    const data = await res.json();
    const { online, hasValidCoords, latNum, lngNum } = parseBusTelemetry(data);
    if (!online) return;

    drawMainMapBusTrail();

    if (hasValidCoords) {
      currentBusLngLat = [lngNum, latNum];
      appendBusTrailPoint(lngNum, latNum);
    }

    if (!mainMapBusMarker) {
      const popup = new mapboxgl.Popup({ offset: 14, maxWidth: '210px' }).setHTML(
        '<div style="font-size:12px; color:#0f172a;"><strong>Live Municipal Bus</strong><div style="color:#64748b; margin-top:2px;">Real-time GPS telemetry</div></div>'
      );
      mainMapBusMarker = new mapboxgl.Marker({ element: createBusMarkerElement() })
        .setLngLat(currentBusLngLat)
        .setPopup(popup)
        .addTo(map);
    } else {
      mainMapBusMarker.setLngLat(currentBusLngLat);
    }

    if (mainMapFollowBus && hasValidCoords && !isPinPickMode) {
      map.easeTo({ center: currentBusLngLat, duration: 700 });
    }
  } catch (_) {
    // Ignore transient telemetry fetch errors while map stays usable
  }
}

function activateMainMapBusTracking() {
  ensureMainMapFollowButton();
  drawMainMapBusTrail();
  pollMainMapBusTelemetry();
  if (mainMapTelemetryTimer) clearInterval(mainMapTelemetryTimer);
  mainMapTelemetryTimer = setInterval(pollMainMapBusTelemetry, MAIN_MAP_TELEMETRY_POLL_MS);
}

function deactivateMainMapBusTracking() {
  if (mainMapTelemetryTimer) {
    clearInterval(mainMapTelemetryTimer);
    mainMapTelemetryTimer = null;
  }
}

function updateDashcamTrailSource() {
  if (!dashcamMap || !dashcamMapLoaded) return;
  updateBusTrailSource(dashcamMap, 'bus-trail', dashcamTrailCoords);
}

function renderDashcamPotholeMarkers() {
  if (!dashcamMap || !dashcamMapLoaded) return;
  dashcamPotholeMarkers.forEach((m) => m.remove());
  dashcamPotholeMarkers = [];

  allReports
    .filter((r) => r.status !== 'completed')
    .forEach((r) => {
      const lat = Number(r.latitude);
      const lng = Number(r.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

      const el = document.createElement('div');
      el.className = 'cw-dashcam-pothole-pin';
      el.style.backgroundColor = getPinColor(r);

      const popup = new mapboxgl.Popup({ offset: 10, maxWidth: '210px' }).setHTML(
        `<div style="font-size:12px; color:#0f172a;">
          <strong style="text-transform:capitalize;">${escapeHtml(formatCategory(r.category))}</strong>
          <div style="color:#64748b; margin-top:2px;">${escapeHtml(r.road_address || `${lat.toFixed(5)}, ${lng.toFixed(5)}`)}</div>
        </div>`
      );
      const marker = new mapboxgl.Marker({ element: el }).setLngLat([lng, lat]).setPopup(popup).addTo(dashcamMap);
      dashcamPotholeMarkers.push(marker);
    });
}

function initDashcamMap() {
  const container = document.getElementById('dashcamMap');
  if (!container || dashcamMap) return;
  if (!MAPBOX_TOKEN) {
    container.innerHTML =
      '<div style="height:100%; display:flex; align-items:center; justify-content:center; padding:16px; text-align:center; color:#64748b; font-size:0.84rem;">Mapbox token required for Live Bus Tracker.</div>';
    return;
  }

  dashcamMap = new mapboxgl.Map({
    container: 'dashcamMap',
    style: MAP_STYLES.streets,
    center: currentBusLngLat,
    zoom: 15,
    antialias: true,
  });
  dashcamMap.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');

  dashcamMap.on('load', () => {
    dashcamMapLoaded = true;
    dashcamMap.addSource('bus-trail', {
      type: 'geojson',
      data: {
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: dashcamTrailCoords,
        },
      },
    });
    dashcamMap.addLayer({
      id: 'bus-trail-line',
      type: 'line',
      source: 'bus-trail',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#2563eb',
        'line-width': 3.5,
        'line-opacity': 0.85,
      },
    });

    dashcamBusMarker = new mapboxgl.Marker({ element: createBusMarkerElement() })
      .setLngLat(currentBusLngLat)
      .addTo(dashcamMap);

    updateDashcamTrailSource();
    renderDashcamPotholeMarkers();
  });
}

async function pollDashcamTelemetry() {
  if (activeView !== 'dashcam') return;

  const nodeDot = document.getElementById('dashcamNodeDot');
  const nodeStatus = document.getElementById('dashcamNodeStatus');
  const gpsFixEl = document.getElementById('dashcamGpsFix');
  const coordsEl = document.getElementById('dashcamCoords');
  const speedCell = document.getElementById('dashcamSpeedCell');
  const speedEl = document.getElementById('dashcamSpeed');

  try {
    const res = await fetch(TELEMETRY_URL);
    if (!res.ok) throw new Error('Telemetry request failed');
    const data = await res.json();
    const { online, sats, gpsFix, latNum, lngNum, hasValidCoords, speedNum } = parseBusTelemetry(data);

    if (nodeDot) nodeDot.className = 'dashcam-node-dot' + (online ? ' online' : '');
    if (nodeStatus) nodeStatus.textContent = online ? 'Online' : 'Fallback';

    if (gpsFixEl) {
      gpsFixEl.textContent = online
        ? `${gpsFix ? 'GPS Lock' : 'Indoor Fallback'} · ${sats} sats`
        : 'Indoor Fallback · 0 sats';
    }

    if (hasValidCoords) {
      currentBusLngLat = [lngNum, latNum];
      if (coordsEl) coordsEl.textContent = `${latNum.toFixed(5)}, ${lngNum.toFixed(5)}`;
      appendBusTrailPoint(lngNum, latNum);

      if (dashcamBusMarker) {
        dashcamBusMarker.setLngLat(currentBusLngLat);
      }
      if (dashcamMap && followBusEnabled) {
        dashcamMap.easeTo({ center: currentBusLngLat, duration: 700 });
      }
    } else if (coordsEl) {
      // Node is transmitting but NEO-6M has no fix yet (e.g. indoors): say so instead
      // of showing a stale position as if it were live GPS.
      coordsEl.textContent = online
        ? 'No GPS fix yet'
        : `${currentBusLngLat[1].toFixed(5)}, ${currentBusLngLat[0].toFixed(5)}`;
    }
    const showSpeed = online && Number.isFinite(speedNum) && speedNum > 0;
    if (speedCell && speedEl) {
      speedCell.classList.toggle('hidden', !showSpeed);
      if (showSpeed) {
        speedEl.textContent = `${speedNum.toFixed(1)} km/h`;
      }
    }
  } catch (_) {
    if (nodeDot) nodeDot.className = 'dashcam-node-dot';
    if (nodeStatus) nodeStatus.textContent = 'Fallback';
    if (gpsFixEl) gpsFixEl.textContent = 'Indoor Fallback · 0 sats';
    if (speedCell) speedCell.classList.add('hidden');
  }
}

function activateDashcamTab() {
  initDashcamMap();
  connectDashcamStream();
  pollDashcamTelemetry();
  if (dashcamTelemetryTimer) clearInterval(dashcamTelemetryTimer);
  dashcamTelemetryTimer = setInterval(pollDashcamTelemetry, DASHCAM_TELEMETRY_POLL_MS);

  requestAnimationFrame(() => {
    setTimeout(() => {
      if (dashcamMap) {
        dashcamMap.resize();
        if (followBusEnabled) {
          dashcamMap.easeTo({ center: currentBusLngLat, duration: 400 });
        }
      }
    }, 50);
  });
}

function deactivateDashcamTab() {
  if (dashcamTelemetryTimer) {
    clearInterval(dashcamTelemetryTimer);
    dashcamTelemetryTimer = null;
  }
  disconnectDashcamStream();
}

(function bindDashcamEvents() {
  const img = document.getElementById('dashcam-stream');
  const reconnectBtn = document.getElementById('dashcamReconnectBtn');
  const followBtn = document.getElementById('dashcamFollowBtn');

  if (img) {
    img.addEventListener('load', () => {
      if (dashcamStreamDesired) setDashcamStreamUI(true);
    });
    img.addEventListener('error', () => {
      if (dashcamStreamDesired) setDashcamStreamUI(false);
    });
  }

  if (reconnectBtn) {
    reconnectBtn.addEventListener('click', () => {
      connectDashcamStream();
    });
  }

  if (followBtn) {
    followBtn.addEventListener('click', () => {
      followBusEnabled = !followBusEnabled;
      followBtn.classList.toggle('active', followBusEnabled);
      followBtn.setAttribute('aria-pressed', String(followBusEnabled));
      followBtn.textContent = `Follow Bus: ${followBusEnabled ? 'ON' : 'OFF'}`;
      if (followBusEnabled && dashcamMap) {
        dashcamMap.easeTo({ center: currentBusLngLat, duration: 500 });
      }
    });
  }
})();

initDashboard();
