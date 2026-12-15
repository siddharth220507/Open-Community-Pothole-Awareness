let MAPBOX_TOKEN = '';

const API_ORIGIN = window.location.protocol.startsWith('http')
  ? window.location.origin
  : 'http://localhost:5000';
const REPORTS_API = API_ORIGIN + '/api/reports';
const AUTH_API = API_ORIGIN + '/api/auth';
const POLL_INTERVAL_MS = 5000;

// Load the public Mapbox token from the backend at startup (never hardcoded).
const mapboxConfigReady = (async () => {
  try {
    const res = await fetch(`${API_ORIGIN}/api/config`);
    const cfg = await res.json();
    MAPBOX_TOKEN = (cfg && cfg.mapboxToken) || '';
  } catch (_) {
    MAPBOX_TOKEN = '';
  }
  mapboxgl.accessToken = MAPBOX_TOKEN;
  return MAPBOX_TOKEN;
})();

const MAP_STYLES = {
  standard: 'mapbox://styles/mapbox/standard',
  satellite: 'mapbox://styles/mapbox/standard-satellite',
  streets: 'mapbox://styles/mapbox/streets-v12',
};

const token = localStorage.getItem('civicwatch_token');
if (!token) {
  window.location.replace('/admin-login.html');
}

// --- Application State ---
let adminUser = null;
let allReports = [];
let adminStats = null;
let lastReportsSignature = '';
let lastStatsSignature = '';
let pollTimer = null;
let telemetryPollTimer = null;

let activeView = 'queue';
let selectedReportId = null;
let proofPreviewObjectUrl = null;

// Queue & Map & Audit Filters
let queueStatusFilter = 'pending';
let queueSourceFilter = 'all';
let queueCategoryFilter = 'all';
let queuePriorityFilter = 'all';
let queueSearchQuery = '';
let queueSortMode = 'priority';
let mapSourceFilter = 'all';
let auditSearchQuery = '';

// Mapbox Instances
let opsMap = null;
let opsMarkers = [];
let hasFittedOpsMapOnce = false;

let miniMap = null;
let miniMapMarker = null;
let miniMapStyleKey = 'satellite';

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

function isAiCameraReport(report) {
  return Boolean(
    report &&
      (report.is_ai_camera === true ||
        report.reporter_name === 'CivicWatch AI Camera' ||
        report.reporter_phone === '+910000000000')
  );
}

function getStatusLabel(status) {
  if (status === 'in_progress') return 'Maintaining';
  if (status === 'completed') return 'Fixed';
  return 'Active';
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

// Dispatch priority: upvotes, then severity. The MPU6050 only lifts severity.
function getPriorityScore(report) {
  const votes = Number(report && report.corroboration_count);
  const upvotes = Number.isFinite(votes) ? votes : 1;
  const severity = getSeverityScore(report) || 0;
  return upvotes * 10 + severity;
}

function getVisualConfidence(report) {
  return clampPercent(report && report.combined_confidence);
}

function getConfidenceText(report) {
  const combined = clampPercent(report && report.combined_confidence);
  return combined === null ? '' : `${combined}% confidence`;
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

// One report per 10 m spot: later detections never create a second row or a new photo.
function getReportIdLabel(report) {
  return report && report.id ? `#${report.id}` : '\u2014';
}

// Queue rows show the first 8 characters only; the drawer keeps the full id.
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
    ['Last Detected', formatDateTime(report.last_seen_at || report.created_at)],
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
    ['Maintenance lock', report.maintenance_until ? `Until ${formatDateTime(report.maintenance_until)}` : '\u2014'],
    ['Reopen count', `${Number(report.reopen_count || 0)}`],
    ['Citizen verifications', `${Number(report.citizen_verify_count || 0)}`],
    ['Upvotes', `${Number(report.corroboration_count || 1)}`],
    ['Coordinates', formatCoords(report)],
    ['Reported at', formatDateTime(report.created_at)],
    ['Address', getLocationLabel(report)],
    ['Captured frame', getCapturedFrame(report)],
  ];
}

// --- Report details modal ---
const detailsBackdrop = document.getElementById('detailsBackdrop');
const detailsGrid = document.getElementById('detailsGrid');
const detailsNote = document.getElementById('detailsNote');

let currentDetailsReportId = null;

window.openReportDetails = function (reportId) {
  const report = allReports.find((r) => r.id === reportId);
  if (!report) return;
  currentDetailsReportId = report.id;

  document.getElementById('detailsTitle').textContent = getLocationLabel(report);
  document.getElementById('detailsSub').textContent =
    formatCategory(report.category) + ' \u00b7 ' + getStatusLabel(getStatusKey(report.status));

  detailsGrid.innerHTML = getDetailsPairs(report)
    .map(
      ([label, value]) =>
        '<div><div class="kv-label">' + escapeHtml(label) + '</div><div class="kv-value">' + escapeHtml(value) + '</div></div>'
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
  switchView('map');
  const report = allReports.find((r) => r.id === reportId);
  if (!report) return;
  setTimeout(() => {
    if (!opsMap) return;
    opsMap.flyTo({
      center: [Number(report.longitude), Number(report.latitude)],
      zoom: 16.5,
      pitch: 45,
      duration: 700,
    });
  }, 260);
});
detailsBackdrop.addEventListener('click', (e) => {
  if (e.target === detailsBackdrop) closeReportDetails();
});

function getPinColor(report) {
  if (report.status === 'completed') return '#16a34a';
  if (report.status === 'in_progress') return '#2563eb';
  if (report.risk_level === 'high') return '#dc2626';
  if (report.risk_level === 'low') return '#64748b';
  return '#d97706';
}

function getDaysOpen(createdAt) {
  if (!createdAt) return 'Reported date not recorded';
  const diffMs = Math.max(0, Date.now() - new Date(createdAt).getTime());
  const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  if (days === 0) return 'Today';
  if (days === 1) return '1 day open';
  return days + ' days open';
}

function formatDateTime(iso) {
  if (!iso) return '—';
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

function formatResolutionDuration(createdAt, resolvedAt) {
  if (!createdAt || !resolvedAt) return '—';
  const diffMs = Math.max(0, new Date(resolvedAt).getTime() - new Date(createdAt).getTime());
  const totalMinutes = Math.round(diffMs / 60000);
  if (totalMinutes < 60) return totalMinutes + ' min';
  const hours = diffMs / (1000 * 60 * 60);
  if (hours < 24) return hours.toFixed(1) + ' hrs';
  const days = Math.floor(hours / 24);
  const remHours = Math.round(hours % 24);
  return remHours > 0 ? days + 'd ' + remHours + 'h' : days + 'd';
}

function getReportsSignature(reports) {
  return (reports || [])
    .map((r) => [r.id, r.status, r.risk_level, r.corroboration_count, r.severity_score || 0, r.last_seen_at || '', r.resolved_image_url || '', r.repair_proof_url || '', r.reopen_count || 0, r.citizen_verify_count || 0, r.maintenance_until || ''].join(':'))
    .join('|');
}

function getStatsSignature(stats) {
  if (!stats) return '';
  return [
    stats.total_reports,
    stats.active_count,
    stats.in_progress_count,
    stats.completed_count,
    stats.high_risk_active_count,
    stats.bus_ai_count,
    stats.citizen_count,
    stats.avg_resolution_hours ?? 'null',
  ].join(':');
}

// --- Mobile Sidebar ---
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

// --- Logout ---
document.getElementById('logoutBtn').addEventListener('click', () => {
  if (pollTimer) clearInterval(pollTimer);
  if (telemetryPollTimer) clearInterval(telemetryPollTimer);
  localStorage.removeItem('civicwatch_token');
  localStorage.removeItem('civicwatch_user');
  window.location.replace('/admin-login.html');
});

// --- Lightbox Modal ---
const imageModal = document.getElementById('imageModal');
const modalImg = document.getElementById('modalImg');
const modalCaption = document.getElementById('modalCaption');

window.openImageModal = function (src, caption) {
  if (!src) return;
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

// --- View Navigation & Map Resize ---
function switchView(viewName) {
  activeView = viewName;
  closeMobileSidebar();

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });

  const viewIds = {
    queue: 'viewQueue',
    map: 'viewMap',
    audit: 'viewAudit',
  };

  Object.entries(viewIds).forEach(([key, id]) => {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('hidden', key !== viewName);
  });

  if (viewName === 'map') {
    ensureOpsMapInitialized().then(() => {
      requestAnimationFrame(() => {
        setTimeout(() => {
          if (opsMap) {
            opsMap.resize();
            if (!hasFittedOpsMapOnce && allReports.length > 0) {
              fitOpsMapToReports();
            }
          }
        }, 50);
      });
    });
  }
}

document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

// --- KPI Strip Renderer ---
function renderStats() {
  if (!adminStats) return;

  const pendingTotal = Number(adminStats.active_count || 0) + Number(adminStats.in_progress_count || 0);
  document.getElementById('kpiActiveMaintaining').textContent = pendingTotal;
  document.getElementById('kpiActiveSub').textContent =
    adminStats.active_count + ' active • ' + adminStats.in_progress_count + ' maintaining';

  document.getElementById('kpiHighRisk').textContent = adminStats.high_risk_active_count;
  document.getElementById('kpiSourceSplit').textContent =
    adminStats.bus_ai_count + ' Patrol Unit • ' + adminStats.citizen_count + ' Citizen';
  document.getElementById('kpiSourceSub').textContent = adminStats.total_reports + ' total reports';

  const avgHours = adminStats.avg_resolution_hours;
  document.getElementById('kpiAvgFixTime').textContent = avgHours !== null && avgHours !== undefined ? avgHours + 'h' : '—';
  document.getElementById('kpiTotalFixed').textContent = adminStats.completed_count + ' total fixed';

  const navQueueBadge = document.getElementById('navQueueBadge');
  if (navQueueBadge) {
    navQueueBadge.textContent = pendingTotal;
    navQueueBadge.classList.toggle('hidden', pendingTotal === 0);
  }
  const navAuditBadge = document.getElementById('navAuditBadge');
  if (navAuditBadge) {
    navAuditBadge.textContent = adminStats.completed_count;
  }
}

// --- Dispatch Queue Renderer ---
function getFilteredQueueReports() {
  const query = queueSearchQuery.trim().toLowerCase();

  const filtered = allReports.filter((r) => {
    if (queueStatusFilter === 'pending' && r.status === 'completed') return false;
    if (queueStatusFilter === 'active' && r.status !== 'active') return false;
    if (queueStatusFilter === 'in_progress' && r.status !== 'in_progress') return false;
    if (queueStatusFilter === 'completed' && r.status !== 'completed') return false;

    const isAi = isAiCameraReport(r);
    if (queueSourceFilter === 'ai' && !isAi) return false;
    if (queueSourceFilter === 'citizen' && isAi) return false;

    if (queueCategoryFilter !== 'all' && r.category !== queueCategoryFilter) return false;
    if (queuePriorityFilter !== 'all' && r.risk_level !== queuePriorityFilter) return false;

    if (query) {
      const haystack = [
        r.road_address || '',
        r.description || '',
        r.reporter_name || '',
        formatCategory(r.category),
        isAi ? 'bus ai camera' : 'citizen report',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });

  const statusOrder = { active: 0, in_progress: 1, completed: 2 };

  filtered.sort((a, b) => {
    if (queueSortMode === 'priority') {
      if (queueStatusFilter === 'all') {
        const aDone = a.status === 'completed' ? 1 : 0;
        const bDone = b.status === 'completed' ? 1 : 0;
        if (aDone !== bDone) return aDone - bDone;
      }
      const scoreDiff = getPriorityScore(b) - getPriorityScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    }

    if (queueSortMode === 'oldest') {
      const sDiff = (statusOrder[a.status] ?? 3) - (statusOrder[b.status] ?? 3);
      if (sDiff !== 0) return sDiff;
      return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
    }

    // newest
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });

  return filtered;
}

function renderDispatchQueue() {
  const tbody = document.getElementById('queueTableBody');
  if (!tbody) return;

  const items = getFilteredQueueReports();
  if (items.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; padding:36px; color:#64748b;">No road hazards match your current filters.</td></tr>';
    return;
  }

  tbody.innerHTML = items
    .map((r) => {
      const reporterName = r.reporter_name || 'Citizen';
      const riskKey = r.risk_level === 'high' || r.risk_level === 'low' ? r.risk_level : 'medium';
      const statusKey = r.status === 'in_progress' || r.status === 'completed' ? r.status : 'active';
      const latStr = Number(r.latitude).toFixed(5);
      const lngStr = Number(r.longitude).toFixed(5);
      const isSelected = selectedReportId === r.id;
      const imageSrc = resolveReportImage(r) || '';

      return `
        <tr class="${isSelected ? 'selected' : ''}" data-report-id="${escapeHtml(r.id)}">
          <td>
            <img class="table-thumb" src="${escapeHtml(imageSrc)}" alt="Hazard thumbnail" loading="lazy" onerror="${REPORT_IMG_FALLBACK}" />
          </td>
          <td>
            <div class="issue-title-row">
              <span class="issue-cat">${escapeHtml(formatCategory(r.category))}</span>
              <span class="meta-sub">${escapeHtml(getSourceLabel(r))}</span>
            </div>
            <div class="issue-reporter">
              By ${escapeHtml(reporterName)}${getConfidenceText(r) ? ` &bull; ${escapeHtml(getConfidenceText(r))}` : ''}
            </div>
            <div class="meta-sub">${escapeHtml(getShortReportId(r))}</div>
          </td>
          <td>
            <div class="loc-address">${escapeHtml(getLocationLabel(r))}</div>
            <div class="loc-coords">${escapeHtml(formatCoords(r))}</div>
          </td>
          <td>
            <div class="cell-stack">
              <span class="meta-sub">${riskKey === 'high' ? 'High' : riskKey === 'low' ? 'Low' : 'Medium'} priority</span>
              <span class="meta-sub">▲ ${Number(r.corroboration_count || 1)} upvotes</span>
            </div>
          </td>
          <td>
            <div class="cell-stack">
              <span class="status-tag"><span class="status-dot ${statusKey}"></span>${getStatusLabel(statusKey)}</span>
              <span class="meta-sub">${escapeHtml(getDaysOpen(r.created_at))}</span>
            </div>
          </td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn-primary inspect-row-btn" data-report-id="${escapeHtml(r.id)}" style="padding:7px 12px; font-size:0.8rem; white-space:nowrap;">
                Manage
              </button>
              <button
                type="button"
                class="icon-btn"
                title="More details"
                aria-label="More details"
                onclick="event.stopPropagation(); openReportDetails('${escapeHtml(r.id)}')"
              >&#8943;</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('tr[data-report-id]').forEach((row) => {
    row.addEventListener('click', (e) => {
      const btn = e.target.closest('.inspect-row-btn');
      const id = btn ? btn.dataset.reportId : row.dataset.reportId;
      if (id) openInspector(id);
    });
  });
}

// --- Live Operations Map ---
async function ensureOpsMapInitialized() {
  if (opsMap) return;
  await mapboxConfigReady;
  mapboxgl.accessToken = MAPBOX_TOKEN;
  opsMap = new mapboxgl.Map({
    container: 'opsMap',
    style: MAP_STYLES.standard,
    center: [86.4737, 23.6546],
    zoom: 13.5,
    pitch: 40,
    bearing: 0,
    antialias: true,
  });
  opsMap.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), 'top-right');
  opsMap.addControl(new mapboxgl.FullscreenControl(), 'top-right');
  renderOpsMapMarkers();
}

function getMapFilteredReports() {
  return allReports.filter((r) => {
    if (mapSourceFilter === 'pending') return r.status !== 'completed';
    if (mapSourceFilter === 'ai') return isAiCameraReport(r);
    if (mapSourceFilter === 'citizen') return !isAiCameraReport(r);
    return true;
  });
}

function renderOpsMapMarkers() {
  if (!opsMap) return;
  opsMarkers.forEach((m) => m.remove());
  opsMarkers = [];

  const items = getMapFilteredReports();
  items.forEach((r) => {
    const el = document.createElement('div');
    el.className = 'ops-pin' + (isAiCameraReport(r) ? ' ai-pin' : '');
    el.style.backgroundColor = getPinColor(r);
    el.title = formatCategory(r.category) + ' (' + getStatusLabel(r.status) + ') — ' + (r.road_address || '');

    el.addEventListener('click', (e) => {
      e.stopPropagation();
      openInspector(r.id);
    });

    const marker = new mapboxgl.Marker({ element: el })
      .setLngLat([Number(r.longitude), Number(r.latitude)])
      .addTo(opsMap);
    opsMarkers.push(marker);
  });
}

function fitOpsMapToReports() {
  if (!opsMap) return;
  const items = getMapFilteredReports();
  if (items.length === 0) return;
  hasFittedOpsMapOnce = true;
  const bounds = new mapboxgl.LngLatBounds();
  items.forEach((r) => bounds.extend([Number(r.longitude), Number(r.latitude)]));
  opsMap.fitBounds(bounds, { padding: 60, maxZoom: 15.5, duration: 650 });
}

document.querySelectorAll('#mapStylePills .style-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#mapStylePills .style-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    if (opsMap) {
      const styleKey = btn.dataset.style;
      opsMap.setStyle(MAP_STYLES[styleKey]);
      opsMap.easeTo({ pitch: styleKey === 'streets' ? 0 : 40, duration: 450 });
    }
  });
});

document.querySelectorAll('#mapSourceFilters .filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    mapSourceFilter = btn.dataset.mapSource;
    document.querySelectorAll('#mapSourceFilters .filter-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderOpsMapMarkers();
  });
});

document.getElementById('fitAllPinsBtn').addEventListener('click', fitOpsMapToReports);

// --- Resolved Audit Log ---
function renderAuditLog() {
  const container = document.getElementById('auditList');
  const countLabel = document.getElementById('auditCountLabel');
  if (!container) return;

  const query = auditSearchQuery.trim().toLowerCase();
  const completed = allReports
    .filter((r) => r.status === 'completed')
    .filter((r) => {
      if (!query) return true;
      const text = [
        r.road_address || '',
        r.resolved_by_name || '',
        r.reporter_name || '',
        formatCategory(r.category),
      ]
        .join(' ')
        .toLowerCase();
      return text.includes(query);
    })
    .sort((a, b) => {
      const ta = new Date(a.resolved_at || a.created_at).getTime();
      const tb = new Date(b.resolved_at || b.created_at).getTime();
      return tb - ta;
    });

  if (countLabel) {
    countLabel.textContent = completed.length + (completed.length === 1 ? ' fixed hazard' : ' fixed hazards');
  }

  if (completed.length === 0) {
    container.innerHTML = '<div class="empty-state">No fixed hazards in the audit log yet.</div>';
    return;
  }

  container.innerHTML = completed
    .map((r) => {
      const riskKey = r.risk_level === 'high' || r.risk_level === 'low' ? r.risk_level : 'medium';
      const duration = formatResolutionDuration(r.created_at, r.resolved_at);
      const proofUrl = r.repair_proof_url || r.resolved_image_url || '';
      const latStr = Number(r.latitude).toFixed(5);
      const lngStr = Number(r.longitude).toFixed(5);

      return `
        <article class="audit-card">
          <div class="audit-top">
            <div>
              <div class="issue-title-row">
                <span class="issue-cat" style="font-size:1rem;">${escapeHtml(formatCategory(r.category))}</span>
                <span class="status-tag"><span class="status-dot completed"></span>Fixed</span>
                <span class="meta-sub">${escapeHtml(getSourceLabel(r))}</span>
              </div>
              <div class="loc-address" style="max-width:none; margin-top:4px;">${escapeHtml(getLocationLabel(r))}</div>
              <div class="loc-coords">${latStr}, ${lngStr} &bull; Reporter: ${escapeHtml(r.reporter_name || 'Citizen')} &bull; ${escapeHtml(getShortReportId(r))}</div>
            </div>

            <div style="display:flex; gap:8px; align-items:center;">
              <button type="button" class="btn-outline" onclick="openInspector('${escapeHtml(r.id)}')">Inspect</button>
              <button type="button" class="btn-reopen" onclick="reopenHazard('${escapeHtml(r.id)}')">Reopen</button>
            </div>
          </div>

          <div class="audit-photos">
            <div class="proof-pane">
              <div class="proof-pane-label">Before (Reported Hazard)</div>
              <img src="${escapeHtml(resolveReportImage(r) || '')}" alt="Before hazard" onerror="${REPORT_IMG_FALLBACK}" onclick="openImageModal('${escapeHtml(resolveReportImage(r) || '')}', 'Before — ${escapeHtml(formatCategory(r.category))}')" />
            </div>
            <div class="proof-pane after">
              <div class="proof-pane-label">After (Repair Proof)</div>
              ${proofUrl
                ? `<img src="${escapeHtml(proofUrl)}" alt="After repair proof" onclick="openImageModal('${escapeHtml(proofUrl)}', 'After Repair Proof — ${escapeHtml(formatCategory(r.category))}')" />`
                : '<div style="height:210px; display:flex; align-items:center; justify-content:center; color:#64748b; font-size:0.84rem;">No after photo recorded</div>'}
            </div>
          </div>

          <div class="audit-meta-bar">
            <span>Verified by <strong>${escapeHtml(r.resolved_by_name || 'Municipal Admin')}</strong></span>
            <span>Resolved: <strong>${escapeHtml(formatDateTime(r.resolved_at))}</strong></span>
            <span>Resolution Time: <strong>${escapeHtml(duration)}</strong></span>
          </div>
        </article>
      `;
    })
    .join('');
}

// --- Right Slide-Over Inspector Drawer ---
const drawerBackdrop = document.getElementById('drawerBackdrop');
const inspectorDrawer = document.getElementById('inspectorDrawer');
const drawerProofInput = document.getElementById('drawerProofInput');
const drawerProofPreviewWrap = document.getElementById('drawerProofPreviewWrap');
const drawerProofPreviewImg = document.getElementById('drawerProofPreviewImg');
const drawerVerifyFixBtn = document.getElementById('drawerVerifyFixBtn');
const drawerStatusMsg = document.getElementById('drawerStatusMsg');

function setDrawerMessage(text, type) {
  if (!text) {
    drawerStatusMsg.className = 'drawer-msg';
    drawerStatusMsg.textContent = '';
    return;
  }
  drawerStatusMsg.textContent = text;
  drawerStatusMsg.className = 'drawer-msg ' + type;
}

function resetProofSelection() {
  drawerProofInput.value = '';
  if (proofPreviewObjectUrl) {
    URL.revokeObjectURL(proofPreviewObjectUrl);
    proofPreviewObjectUrl = null;
  }
  drawerProofPreviewImg.src = '';
  drawerProofPreviewWrap.classList.add('hidden');
  drawerVerifyFixBtn.disabled = true;
  drawerVerifyFixBtn.textContent = 'Verify & Mark as Fixed';
}

async function updateMiniMap(report) {
  const lng = Number(report.longitude);
  const lat = Number(report.latitude);
  const styleUrl = miniMapStyleKey === 'streets' ? MAP_STYLES.streets : MAP_STYLES.satellite;

  await mapboxConfigReady;

  if (!miniMap) {
    mapboxgl.accessToken = MAPBOX_TOKEN;
    miniMap = new mapboxgl.Map({
      container: 'drawerMiniMap',
      style: styleUrl,
      center: [lng, lat],
      zoom: 16.5,
      interactive: true,
    });
    miniMap.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');
    miniMapMarker = new mapboxgl.Marker({ color: getPinColor(report) })
      .setLngLat([lng, lat])
      .addTo(miniMap);
  } else {
    miniMap.setCenter([lng, lat]);
    miniMap.setZoom(16.5);
    if (miniMapMarker) miniMapMarker.remove();
    miniMapMarker = new mapboxgl.Marker({ color: getPinColor(report) })
      .setLngLat([lng, lat])
      .addTo(miniMap);
  }

  requestAnimationFrame(() => {
    setTimeout(() => {
      if (miniMap) miniMap.resize();
    }, 60);
  });
}

document.querySelectorAll('#miniMapStylePills .style-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    miniMapStyleKey = btn.dataset.miniStyle;
    document.querySelectorAll('#miniMapStylePills .style-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    if (miniMap) {
      miniMap.setStyle(miniMapStyleKey === 'streets' ? MAP_STYLES.streets : MAP_STYLES.satellite);
    }
  });
});

function populateDrawer(report, options = {}) {
  const preserveProofInput = Boolean(options.preserveProofInput);
  const riskKey = report.risk_level === 'high' || report.risk_level === 'low' ? report.risk_level : 'medium';
  const statusKey = report.status === 'in_progress' || report.status === 'completed' ? report.status : 'active';
  const latStr = Number(report.latitude).toFixed(6);
  const lngStr = Number(report.longitude).toFixed(6);
  const coordsStr = latStr + ', ' + lngStr;

  document.getElementById('drawerTitle').textContent = formatCategory(report.category) + ' Hazard';
  document.getElementById('drawerBadges').innerHTML =
    '<span class="status-tag"><span class="status-dot ' + statusKey + '"></span>' + getStatusLabel(statusKey) + '</span>' +
    '<span class="meta-sub">' + getSourceLabel(report) + '</span>' +
    (getConfidenceText(report) ? '<span class="meta-sub">' + getConfidenceText(report) + '</span>' : '');

  const hazardImg = document.getElementById('drawerHazardImg');
  const hazardSrc = resolveReportImage(report) || '';
  hazardImg.src = hazardSrc;
  hazardImg.onerror = () => { hazardImg.style.display = 'none'; };
  hazardImg.onclick = () => window.openImageModal(hazardSrc, formatCategory(report.category) + ' — Reported Hazard');
  document.getElementById('drawerZoomBtn').onclick = hazardImg.onclick;

  document.getElementById('drawerAddress').textContent = getLocationLabel(report);
  const descEl = document.getElementById('drawerDesc');
  if (report.description) {
    descEl.textContent = report.description;
    descEl.classList.remove('hidden');
  } else {
    descEl.textContent = '';
    descEl.classList.add('hidden');
  }

  document.getElementById('drawerReporter').textContent = report.reporter_name || 'Citizen';
  document.getElementById('drawerUpvotes').textContent = Number(report.corroboration_count || 1);
  document.getElementById('drawerReportedAt').textContent = formatDateTime(report.created_at);
  document.getElementById('drawerDaysOpen').textContent = getDaysOpen(report.created_at);

  document.getElementById('drawerCoords').textContent = coordsStr;
  document.getElementById('googleMapsLink').href =
    'https://www.google.com/maps?q=' + encodeURIComponent(latStr + ',' + lngStr);

  const copyBtn = document.getElementById('copyCoordsBtn');
  copyBtn.textContent = 'Copy Coords';
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(coordsStr);
      copyBtn.textContent = 'Copied!';
      setTimeout(() => { copyBtn.textContent = 'Copy Coords'; }, 1500);
    } catch (_) {
      window.prompt('Copy coordinates:', coordsStr);
    }
  };

  // Role-Enforced Action Controls
  const startMaintainWrap = document.getElementById('actionStartMaintainWrap');
  const proofForm = document.getElementById('drawerProofForm');
  const completedWrap = document.getElementById('actionCompletedWrap');

  if (report.status === 'completed') {
    startMaintainWrap.classList.add('hidden');
    proofForm.classList.add('hidden');
    completedWrap.classList.remove('hidden');
    resetProofSelection();

    const beforeImg = document.getElementById('drawerBeforeImg');
    const beforeSrc = resolveReportImage(report) || '';
    beforeImg.src = beforeSrc;
    beforeImg.onerror = () => { beforeImg.style.display = 'none'; };
    beforeImg.onclick = () => window.openImageModal(beforeSrc, 'Before (Hazard)');

    const afterImg = document.getElementById('drawerAfterImg');
    const afterProofUrl = report.repair_proof_url || report.resolved_image_url || report.image_url;
    afterImg.src = afterProofUrl;
    afterImg.onclick = () => window.openImageModal(afterProofUrl, 'After (Repair Proof)');

    document.getElementById('drawerResolvedBy').textContent = report.resolved_by_name || 'Municipal Admin';
    document.getElementById('drawerResolvedDetails').textContent =
      'Resolved ' + formatDateTime(report.resolved_at) +
      ' • Duration: ' + formatResolutionDuration(report.created_at, report.resolved_at);
  } else {
    completedWrap.classList.add('hidden');
    startMaintainWrap.classList.toggle('hidden', report.status !== 'active');
    proofForm.classList.remove('hidden');

    if (!preserveProofInput) {
      resetProofSelection();
    }
  }
}

window.openInspector = function (reportId) {
  const report = allReports.find((r) => r.id === reportId);
  if (!report) return;

  const isDifferentReport = selectedReportId !== reportId;
  selectedReportId = reportId;

  if (isDifferentReport) {
    setDrawerMessage('', '');
  }

  populateDrawer(report, { preserveProofInput: !isDifferentReport });

  drawerBackdrop.classList.remove('hidden');
  inspectorDrawer.classList.remove('hidden');
  renderDispatchQueue();
  updateMiniMap(report);
};

function closeInspector() {
  selectedReportId = null;
  drawerBackdrop.classList.add('hidden');
  inspectorDrawer.classList.add('hidden');
  resetProofSelection();
  setDrawerMessage('', '');
  renderDispatchQueue();
}

document.getElementById('drawerCloseBtn').addEventListener('click', closeInspector);
drawerBackdrop.addEventListener('click', closeInspector);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!imageModal.classList.contains('hidden')) {
    closeImageModal();
  } else if (!inspectorDrawer.classList.contains('hidden')) {
    closeInspector();
  }
});

// Proof file selection & instant preview
drawerProofInput.addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (proofPreviewObjectUrl) {
    URL.revokeObjectURL(proofPreviewObjectUrl);
    proofPreviewObjectUrl = null;
  }

  if (file) {
    proofPreviewObjectUrl = URL.createObjectURL(file);
    drawerProofPreviewImg.src = proofPreviewObjectUrl;
    drawerProofPreviewWrap.classList.remove('hidden');
    drawerVerifyFixBtn.disabled = false;
  } else {
    drawerProofPreviewImg.src = '';
    drawerProofPreviewWrap.classList.add('hidden');
    drawerVerifyFixBtn.disabled = true;
  }
});

// Action: Start Maintenance
document.getElementById('drawerStartMaintainBtn').addEventListener('click', async () => {
  if (!selectedReportId) return;
  const btn = document.getElementById('drawerStartMaintainBtn');
  btn.disabled = true;
  btn.textContent = 'Updating...';
  setDrawerMessage('', '');

  try {
    const res = await fetch(REPORTS_API + '/' + selectedReportId + '/status', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({ status: 'in_progress' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not start maintenance.');

    setDrawerMessage('Hazard marked as Maintaining (in progress).', 'success');
    await loadDashboardData({ forceRender: true });
  } catch (err) {
    setDrawerMessage(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Start Maintenance';
  }
});

// Action: Verify & Mark as Fixed (requires resolved_photo)
document.getElementById('drawerProofForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!selectedReportId) return;

  const file = drawerProofInput.files && drawerProofInput.files[0];
  if (!file) {
    setDrawerMessage('Proof of repair photo is required before marking as fixed.', 'error');
    return;
  }

  const formData = new FormData();
  formData.append('status', 'completed');
  formData.append('resolved_photo', file);

  drawerVerifyFixBtn.disabled = true;
  drawerVerifyFixBtn.textContent = 'Uploading Proof...';
  setDrawerMessage('', '');

  try {
    const res = await fetch(REPORTS_API + '/' + selectedReportId + '/status', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer ' + token },
      body: formData,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not verify repair.');

    resetProofSelection();
    setDrawerMessage('Repair verified with proof photo and marked as Fixed.', 'success');
    await loadDashboardData({ forceRender: true });
  } catch (err) {
    setDrawerMessage(err.message, 'error');
    drawerVerifyFixBtn.disabled = !(drawerProofInput.files && drawerProofInput.files.length > 0);
    drawerVerifyFixBtn.textContent = 'Verify & Mark as Fixed';
  }
});

// Action: Reopen as Active (from drawer or Audit Log)
window.reopenHazard = async function (reportId) {
  if (!window.confirm('Reopen this hazard as Active? The previous repair closure will be cleared.')) {
    return;
  }

  try {
    const res = await fetch(REPORTS_API + '/' + reportId + '/status', {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify({ status: 'active' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (selectedReportId === reportId) {
        setDrawerMessage(data.error || 'Could not reopen hazard.', 'error');
      } else {
        alert(data.error || 'Could not reopen hazard.');
      }
      return;
    }

    if (selectedReportId === reportId) {
      setDrawerMessage('Hazard reopened as Active.', 'success');
    }
    await loadDashboardData({ forceRender: true });
  } catch (_) {
    alert('Network error while reopening hazard.');
  }
};

document.getElementById('drawerReopenBtn').addEventListener('click', () => {
  if (selectedReportId) window.reopenHazard(selectedReportId);
});

// --- Filter Event Listeners ---
document.querySelectorAll('#queueStatusFilters .filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    queueStatusFilter = btn.dataset.status;
    document.querySelectorAll('#queueStatusFilters .filter-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderDispatchQueue();
  });
});

document.querySelectorAll('#queueSourceFilters .filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    queueSourceFilter = btn.dataset.source;
    document.querySelectorAll('#queueSourceFilters .filter-pill').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderDispatchQueue();
  });
});

document.getElementById('queueCategoryFilter').addEventListener('change', (e) => {
  queueCategoryFilter = e.target.value;
  renderDispatchQueue();
});

document.getElementById('queuePriorityFilter').addEventListener('change', (e) => {
  queuePriorityFilter = e.target.value;
  renderDispatchQueue();
});

document.getElementById('queueSortSelect').addEventListener('change', (e) => {
  queueSortMode = e.target.value;
  renderDispatchQueue();
});

document.getElementById('queueSearchInput').addEventListener('input', (e) => {
  queueSearchQuery = e.target.value;
  renderDispatchQueue();
});

document.getElementById('auditSearchInput').addEventListener('input', (e) => {
  auditSearchQuery = e.target.value;
  renderAuditLog();
});

// --- Safe 5-Second Real-Time Polling ---
async function loadDashboardData(options = {}) {
  try {
    const [reportsRes, statsRes] = await Promise.all([
      fetch(REPORTS_API, { headers: { Authorization: 'Bearer ' + token } }),
      fetch(REPORTS_API + '/admin/stats', { headers: { Authorization: 'Bearer ' + token } }),
    ]);

    if (reportsRes.status === 401 || statsRes.status === 401 || statsRes.status === 403) {
      if (pollTimer) clearInterval(pollTimer);
      window.location.replace('/admin-login.html');
      return;
    }

    if (!reportsRes.ok || !statsRes.ok) return;

    const [reportsData, statsData] = await Promise.all([reportsRes.json(), statsRes.json()]);
    const incomingReports = reportsData.reports || [];
    const newReportsSig = getReportsSignature(incomingReports);
    const newStatsSig = getStatsSignature(statsData);

    const syncLabel = document.getElementById('lastSyncText');
    if (syncLabel) {
      const now = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      syncLabel.textContent = 'Last synced at ' + now;
    }

    const reportsChanged = newReportsSig !== lastReportsSignature;
    const statsChanged = newStatsSig !== lastStatsSignature;

    if (!reportsChanged && !statsChanged && !options.forceRender) {
      return;
    }

    allReports = incomingReports;
    adminStats = statsData;
    lastReportsSignature = newReportsSig;
    lastStatsSignature = newStatsSig;

    renderStats();
    renderDispatchQueue();
    renderAuditLog();
    renderOpsMapMarkers();

    // Update open Inspector Drawer safely without closing or clearing selected proof file
    if (selectedReportId && !inspectorDrawer.classList.contains('hidden')) {
      const updatedReport = allReports.find((r) => r.id === selectedReportId);
      if (updatedReport) {
        const hasPendingFile = Boolean(drawerProofInput.files && drawerProofInput.files.length > 0);
        populateDrawer(updatedReport, { preserveProofInput: hasPendingFile });
      }
    }
  } catch (err) {
    console.error('Admin polling error:', err);
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    loadDashboardData();
  }, POLL_INTERVAL_MS);
}

async function loadBusTelemetry() {
  const dot = document.getElementById('busTelemetryDot');
  const status = document.getElementById('busTelemetryStatus');
  const details = document.getElementById('busTelemetryDetails');
  if (!dot || !status || !details) return;
  try {
    const response = await fetch(REPORTS_API + '/hardware-telemetry');
    if (!response.ok) throw new Error('Telemetry unavailable');
    const data = await response.json();
    const telemetry = data.telemetry || {};
    if (!data.online) {
      dot.className = 'bus-telemetry-dot offline';
      status.textContent = 'Bus Node Offline';
      details.className = 'bus-telemetry-details';
      details.textContent = 'No recent sensor heartbeat';
      return;
    }
    dot.className = 'bus-telemetry-dot online';
    status.textContent = 'Bus Node Online';

    const gps = telemetry.gps_fix ? 'GPS Lock' : 'Indoor Fallback';
    const sats = Number.isFinite(Number(telemetry.sats)) ? Number(telemetry.sats) : 0;
    const latNum = Number(telemetry.lat);
    const lngNum = Number(telemetry.lng);
    const hasValidCoords =
      Number.isFinite(latNum) &&
      Number.isFinite(lngNum) &&
      (telemetry.gps_fix || Math.abs(latNum) > 1e-6 || Math.abs(lngNum) > 1e-6);
    const coordsText = hasValidCoords
      ? `Lat: ${latNum.toFixed(5)}, Lng: ${lngNum.toFixed(5)}`
      : 'Lat / Lng: Acquiring GPS fix';

    const speedVal = Number(telemetry.speed_kmh);
    const hasSpeed = telemetry.speed_available === true || (Number.isFinite(speedVal) && speedVal > 0);
    const shockVal = Number(telemetry.z_shock);
    const hasShock = telemetry.shock_available === true || (Number.isFinite(shockVal) && shockVal > 0);

    details.className = 'bus-telemetry-details' + (telemetry.bump && hasShock ? ' bump' : '');

    const lines = [
      `${gps} · Sats: ${sats}`,
      coordsText,
    ];
    if (hasSpeed) {
      lines.push(`Speed: ${(Number.isFinite(speedVal) ? speedVal : 0).toFixed(1)} km/h`);
    }
    if (hasShock) {
      lines.push(`Z-Shock: ${(Number.isFinite(shockVal) ? shockVal : 0).toFixed(2)} m/s²`);
    }

    const frag = document.createDocumentFragment();
    for (const line of lines) {
      const row = document.createElement('div');
      row.textContent = line;
      frag.appendChild(row);
    }
    details.replaceChildren(frag);
  } catch (_) {
    dot.className = 'bus-telemetry-dot offline';
    status.textContent = 'Bus Node Offline';
    details.className = 'bus-telemetry-details';
    details.textContent = 'No recent sensor heartbeat';
  }
}

function startTelemetryPolling() {
  if (telemetryPollTimer) clearInterval(telemetryPollTimer);
  loadBusTelemetry();
  telemetryPollTimer = setInterval(loadBusTelemetry, 3000);
}

// --- Startup Auth Guard (/api/auth/me) ---
async function initAdminPortal() {
  if (!token) return;
  await mapboxConfigReady;

  try {
    const res = await fetch(AUTH_API + '/me', {
      headers: { Authorization: 'Bearer ' + token },
    });

    if (!res.ok) {
      localStorage.removeItem('civicwatch_token');
      localStorage.removeItem('civicwatch_user');
      window.location.replace('/admin-login.html');
      return;
    }

    const data = await res.json();
    if (!data.user || data.user.role !== 'admin') {
      window.location.replace('/admin-login.html');
      return;
    }

    adminUser = data.user;
    localStorage.setItem('civicwatch_user', JSON.stringify(adminUser));
    document.getElementById('adminName').textContent = adminUser.full_name || 'Municipal Admin';

    document.getElementById('authGuardScreen').classList.add('hidden');
    document.getElementById('portalRoot').classList.remove('hidden');

    await loadDashboardData({ forceRender: true });
    startPolling();
    startTelemetryPolling();
  } catch (_) {
    window.location.replace('/admin-login.html');
  }
}

initAdminPortal();
