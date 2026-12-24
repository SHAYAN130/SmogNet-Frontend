const API_BASE_OVERRIDE = String(
  window.SMOGNET_API_BASE ||
    document.querySelector('meta[name="smognet-api-base"]')?.content ||
    "",
).trim().replace(/\/+$/, "");
const IS_LOCAL_DEV =
  ["127.0.0.1", "localhost"].includes(window.location.hostname) &&
  window.location.port === "5500";
const API_BASE = API_BASE_OVERRIDE || (IS_LOCAL_DEV
  ? `${window.location.protocol}//${window.location.hostname}:8000`
  : "");
const state = { summary: null, alerts: [], cities: [], loading: new Set() };
let csrfToken = "";
let authenticated = false;
let authReturnSection = "";

const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[char]));

async function api(path, options = {}) {
  if (!API_BASE) {
    throw new Error(
      "Production API URL is not configured. Set the smognet-api-base meta tag in index.html to your FastAPI origin.",
    );
  }
  const method = (options.method || "GET").toUpperCase();
  const isMutation = !["GET", "HEAD", "OPTIONS"].includes(method);
  if (isMutation && authenticated && !["/api/auth/login", "/api/auth/register"].includes(path) && !csrfToken) {
    const csrfPayload = await api("/api/auth/csrf");
    csrfToken = csrfPayload.csrf_token;
  }
  const headers = { ...options.headers };
  if (!(options.body instanceof FormData) && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }
  if (isMutation && authenticated && csrfToken) {
    headers["X-CSRF-Token"] = csrfToken;
  }
  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    credentials: "include",
    headers,
  });
  let payload = null;
  try { payload = await response.json(); } catch (_) {}
  if (!response.ok) {
    if (response.status === 401 && !["/api/auth/login", "/api/auth/register"].includes(path)) {
      window.dispatchEvent(new CustomEvent("smognet:session-expired", { detail: payload?.detail || "Session expired. Please sign in again." }));
    }
    const error = new Error(payload?.detail || payload?.message || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload?.data === undefined ? payload : payload.data;
}

function setLoading(containerId, label = "Loading…") {
  const container = $(containerId);
  if (container) container.innerHTML = `<div class="loading-state"><span class="spinner"></span>${escapeHtml(label)}</div>`;
}

function setError(containerId, error) {
  const container = $(containerId);
  if (container) container.innerHTML = `<div class="error-state">Unable to load data: ${escapeHtml(error.message || error)}</div>`;
}

function setActiveSection(name) {
  document.querySelectorAll(".page-section").forEach((section) => section.classList.toggle("active", section.id === `${name}-section`));
  document.querySelectorAll(".nav-link").forEach((button) => button.classList.toggle("active", button.dataset.view === name));
  if (name === "map") setTimeout(renderMap, 50);
  if (name === "analytics") loadAnalytics();
  if (name === "ai") loadAI();
  if (name === "data") loadDataManagement();
  if (name === "admin") loadAdmin();
}

document.querySelectorAll(".nav-link").forEach((button) => {
  button.addEventListener("click", () => setActiveSection(button.dataset.view));
});

function normalizeSeverity(severity) {
  const value = String(severity || "").toLowerCase();
  if (value.includes("hazard") || value.includes("severe")) return "hazardous";
  if (value.includes("critical") || value.includes("very high")) return "critical";
  if (value.includes("warning") || value.includes("high") || value.includes("moderate")) return "warning";
  return "normal";
}

async function loadDashboard() {
  setLoading("summary-cards", "Loading dashboard…");
  setLoading("city-list", "Loading cities…");
  setLoading("alert-list", "Loading alerts…");
  try {
    const payload = await api("/api/dashboard");
    state.summary = payload.summary;
    state.alerts = payload.alerts || [];
    state.cities = payload.summary.cities_data || [];
    renderSummary();
    renderCities();
    renderAlerts();
    renderForecast();
    $("system-status").textContent = payload.summary.data_status === "SIMULATED DATA" ? "Simulated data" : "Monitoring live";
  } catch (error) {
    setError("summary-cards", error);
    setError("city-list", error);
    setError("alert-list", error);
    $("system-status").textContent = "Backend offline";
  }
}

function renderSummary() {
  const summary = state.summary;
  if (!summary) return;
  $("hero-aqi").textContent = summary.avg_aqi ?? "--";
  $("summary-cards").innerHTML = [
    ["Cities monitored", summary.cities, "Database-backed"],
    ["Active alerts", summary.alerts, "Persistent alert history"],
    ["Average AQI", summary.avg_aqi, "Current city readings"],
    ["Highest-risk city", summary.highest_risk_city || "Unavailable", "Deterministic risk"],
  ].map(([label, value, detail]) => `<article class="metric-card"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div><div class="delta">${escapeHtml(detail)}</div></article>`).join("");
}

function renderCities() {
  if (!state.cities.length) {
    $("city-list").innerHTML = '<div class="empty-state">No city readings are available.</div>';
    $("cities-panel").innerHTML = '<div class="empty-state">No city data has been ingested.</div>';
    return;
  }
  $("city-list").innerHTML = state.cities.map((city) => `
    <button class="city-row" data-city="${escapeHtml(city.city)}">
      <span class="city-meta"><span class="city-name">${escapeHtml(city.city)}</span><span class="city-stats">AQI ${escapeHtml(city.aqi)} · PM2.5 ${escapeHtml(city.pm25)} · ${escapeHtml(city.risk_level)}</span><span class="progress-bar"><span style="width:${Math.min(100, Math.max(10, city.aqi))}%"></span></span></span>
      <span class="badge ${normalizeSeverity(city.severity)}">${escapeHtml(city.severity)}</span>
    </button>`).join("");
  $("city-list").querySelectorAll("[data-city]").forEach((row) => row.addEventListener("click", () => openCityDetail(row.dataset.city)));

  $("cities-panel").innerHTML = `<div class="toolbar"><input id="city-search" type="search" placeholder="Search city…" /><button class="action-button" id="city-refresh">Refresh</button></div><div id="city-cards" class="cards-grid"></div>`;
  const renderCards = (filter = "") => {
    const visible = state.cities.filter((city) => city.city.toLowerCase().includes(filter.toLowerCase()));
    $("city-cards").innerHTML = visible.length ? visible.map((city) => `
      <article class="city-card"><h3>${escapeHtml(city.city)}</h3><div class="badge ${normalizeSeverity(city.severity)}">${escapeHtml(city.severity)}</div><p><strong>AQI:</strong> ${escapeHtml(city.aqi)}</p><p><strong>PM2.5:</strong> ${escapeHtml(city.pm25)} µg/m³</p><p><strong>PM10:</strong> ${escapeHtml(city.pm10)} µg/m³</p><p><strong>Risk:</strong> ${escapeHtml(city.risk_level)}</p><button class="action-button city-detail-button" data-city="${escapeHtml(city.city)}">View details</button></article>`).join("") : '<div class="empty-state">No city matches your search.</div>';
    $("city-cards").querySelectorAll("[data-city]").forEach((button) => button.addEventListener("click", () => openCityDetail(button.dataset.city)));
  };
  renderCards();
  $("city-search").addEventListener("input", (event) => renderCards(event.target.value));
  $("city-refresh").addEventListener("click", loadDashboard);
}

async function openCityDetail(cityName) {
  setActiveSection("cities");
  setLoading("cities-panel", `Loading ${cityName}…`);
  try {
    const cities = await api("/api/cities");
    const city = cities.find((item) => item.name === cityName);
    if (!city) throw new Error("City not found");
    const [detail, history, risk, forecast] = await Promise.all([
      api(`/api/cities/${city.id}`),
      api(`/api/cities/${city.id}/history?hours=168`),
      api(`/api/risk/${city.id}`),
      api(`/api/forecast/${city.id}`),
    ]);
    const latest = detail.latest;
    $("cities-panel").innerHTML = `
      <button class="action-button" id="city-back">← All cities</button>
      <div class="content-grid city-detail-grid">
        <div class="panel"><h3>${escapeHtml(city.name)} current reading</h3><p><strong>AQI:</strong> ${escapeHtml(latest?.aqi ?? "Unavailable")}</p><p><strong>PM2.5:</strong> ${escapeHtml(latest?.pm25 ?? "Unavailable")} µg/m³</p><p><strong>PM10:</strong> ${escapeHtml(latest?.pm10 ?? "Unavailable")} µg/m³</p><p><strong>Updated:</strong> ${escapeHtml(latest?.timestamp ?? "Unavailable")}</p><p><strong>Source:</strong> ${escapeHtml(latest?.source ?? "Unknown")} (${escapeHtml(latest?.source_kind ?? "unknown")})</p></div>
        <div class="panel"><h3>Risk assessment</h3><p><strong>${escapeHtml(risk.level)} — ${escapeHtml(risk.score)}</strong></p><p>${escapeHtml(risk.explanation)}</p></div>
      </div>
      <div class="panel"><h3>Historical PM2.5</h3><div class="chart-bars">${renderBars(history.slice(-48).map((item) => item.pm25), "pm25")}</div></div>
      <div class="panel"><h3>Baseline forecast</h3>${forecast.map((item) => `<p>${escapeHtml(item.horizon_hours)}h: <strong>${escapeHtml(item.value)} µg/m³</strong> — ${escapeHtml(item.prediction_type)}</p>`).join("")}</div>`;
    $("city-back").addEventListener("click", renderCities);
  } catch (error) {
    setError("cities-panel", error);
  }
}

function renderAlerts() {
  const alerts = state.alerts;
  if (!alerts.length) {
    $("alert-list").innerHTML = '<div class="empty-state">No active alerts.</div>';
    $("alerts-panel").innerHTML = '<div class="empty-state">No persistent alert history.</div>';
    return;
  }
  $("alert-list").innerHTML = alerts.slice(0, 5).map((alert) => `<article class="alert-item"><div class="alert-head"><span class="alert-city">${escapeHtml(alert.city)}</span><span class="badge ${normalizeSeverity(alert.severity)}">${escapeHtml(alert.severity)}</span></div><p class="alert-message">${escapeHtml(alert.message)}</p></article>`).join("");
  $("alerts-panel").innerHTML = `<div class="toolbar"><input id="alert-search" type="search" placeholder="Search alerts…" /><select id="alert-severity"><option value="">All severities</option><option>Warning</option><option>Critical</option><option>Hazardous</option></select></div><div id="alert-cards" class="alerts-grid"></div>`;
  const render = () => {
    const search = ($("alert-search")?.value || "").toLowerCase();
    const severity = ($("alert-severity")?.value || "").toLower();
    const visible = alerts.filter((alert) => (!severity || String(alert.severity).toLowerCase() === severity) && (`${alert.city} ${alert.message}`.toLowerCase().includes(search)));
    $("alert-cards").innerHTML = visible.length ? visible.map((alert) => `<article class="alert-card"><h3>${escapeHtml(alert.city)}</h3><div class="badge ${normalizeSeverity(alert.severity)}">${escapeHtml(alert.severity)}</div><p>${escapeHtml(alert.message)}</p><p><strong>Time:</strong> ${escapeHtml(alert.timestamp)}</p></article>`).join("") : '<div class="empty-state">No alerts match the filters.</div>';
  };
  $("alert-search").addEventListener("input", render);
  $("alert-severity").addEventListener("change", render);
  render();
}

async function renderForecast() {
  if (!state.cities.length) {
    $("forecast-panel").innerHTML = '<div class="empty-state">No forecast data because no city readings exist.</div>';
    return;
  }
  setLoading("forecast-panel", "Loading forecasts…");
  try {
    const cities = await api("/api/cities");
    const selected = cities.slice(0, 6);
    const forecasts = await Promise.all(selected.map((city) => api(`/api/forecast/${city.id}`).catch(() => null)));
    $("forecast-panel").innerHTML = selected.map((city, index) => {
      const items = forecasts[index];
      if (!items) return `<article class="forecast-card"><h3>${escapeHtml(city.name)}</h3><p>Data insufficient for a forecast.</p></article>`;
      return `<article class="forecast-card"><h3>${escapeHtml(city.name)}</h3>${items.map((item) => `<p>${escapeHtml(item.horizon_hours)} hour: <strong>${escapeHtml(item.value)} µg/m³</strong></p>`).join("")}<p class="forecast-warning">Baseline estimate — not a validated trained forecast.</p></article>`;
    }).join("");
  } catch (error) {
    setError("forecast-panel", error);
  }
}

function renderBars(values, label) {
  const clean = values.filter((value) => Number.isFinite(Number(value)));
  if (!clean.length) return '<div class="empty-state">No historical values available.</div>';
  const max = Math.max(...clean.map(Number), 1);
  return clean.slice(-30).map((value) => `<div class="bar-row" title="${escapeHtml(label)} ${escapeHtml(value)}"><span>${escapeHtml(Number(value).toFixed(1))}</span><i style="width:${Math.max(4, Number(value) / max * 100)}%"></i></div>`).join("");
}

async function loadAnalytics() {
  setLoading("analytics-status", "Loading analytics…");
  try {
    const cities = await api("/api/cities");
    const select = $("analytics-city");
    if (!select.options.length) {
      select.innerHTML = cities.map((city) => `<option value="${city.id}">${escapeHtml(city.name)}</option>`).join("");
    }
    await renderAnalyticsCity();
  } catch (error) { setError("analytics-status", error); }
}

async function renderAnalyticsCity() {
  const cityId = $("analytics-city").value;
  const hours = $("analytics-hours").value;
  if (!cityId) return;
  setLoading("analytics-status", "Loading historical readings…");
  try {
    const history = await api(`/api/cities/${cityId}/history?hours=${hours}`);
    if (!history.length) {
      $("analytics-status").innerHTML = '<div class="empty-state">No historical readings are available for this range.</div>';
      $("pm25-chart").innerHTML = ""; $("pollutant-chart").innerHTML = "";
      return;
    }
    $("analytics-status").innerHTML = `<div class="status-banner success">Loaded ${history.length} recorded readings.</div>`;
    $("pm25-chart").innerHTML = renderBars(history.map((item) => item.pm25), "PM2.5");
    const latest = history[history.length - 1];
    $("pollutant-chart").innerHTML = [["PM2.5", latest.pm25], ["PM10", latest.pm10], ["NO2", latest.no2], ["SO2", latest.so2]].map(([name, value]) => `<div class="comparison-row"><span>${escapeHtml(name)}</span><strong>${escapeHtml(value ?? "N/A")}</strong></div>`).join("");
  } catch (error) { setError("analytics-status", error); }
}

$("analytics-refresh")?.addEventListener("click", renderAnalyticsCity);
$("analytics-city")?.addEventListener("change", renderAnalyticsCity);
$("analytics-hours")?.addEventListener("change", renderAnalyticsCity);

async function loadAI() {
  setLoading("ai-status", "Loading AI status…");
  setLoading("agent-status", "Loading agents…");
  try {
    const [status, anomalies] = await Promise.all([api("/api/agents/status"), api("/api/ai/anomalies")]);
    $("ai-status").innerHTML = '<div class="status-banner success">AI pipeline status loaded.</div>';
    $("agent-status").innerHTML = Object.entries(status).map(([name, value]) => `<article class="city-card"><h3>${escapeHtml(name)}</h3><div class="badge normal">${escapeHtml(value)}</div></article>`).join("");
    $("anomaly-panel").innerHTML = anomalies.length ? anomalies.slice(0, 20).map((item) => `<p><strong>${escapeHtml(item.city)}</strong>: ${escapeHtml(item.description)}</p>`).join("") : '<div class="empty-state">No statistically significant anomalies found in the stored data.</div>';
  } catch (error) { setError("ai-status", error); setError("agent-status", error); }
}

$("run-analysis")?.addEventListener("click", async () => {
  setLoading("ai-status", "Running analysis…");
  try {
    await api("/api/ai/analyze", { method: "POST" });
    await loadAI();
  } catch (error) { setError("ai-status", error); }
});

async function loadDataManagement() {
  setLoading("data-sources", "Loading data sources…");
  try {
    const sources = await api("/api/data-sources");
    $("data-sources").innerHTML = sources.map((source) => `<div class="source-row"><strong>${escapeHtml(source.name)}</strong><span class="badge ${source.kind === "synthetic" ? "warning" : "normal"}">${escapeHtml(source.kind)}</span></div>`).join("");
  } catch (error) { setError("data-sources", error); }
}

$("ingest-data")?.addEventListener("click", async () => {
  setLoading("upload-result", "Ingesting synthetic data…");
  try {
    const result = await api("/api/data/ingest", { method: "POST", body: JSON.stringify({ source: "synthetic" }) });
    $("upload-result").innerHTML = `<div class="status-banner success">${escapeHtml(result.note || "Data refresh completed.")}</div>`;
    await loadDashboard();
  } catch (error) { setError("upload-result", error); }
});

$("upload-csv")?.addEventListener("click", async () => {
  const file = $("csv-file").files[0];
  if (!file) {
    $("upload-result").innerHTML = '<div class="error-state">Choose a CSV file first.</div>';
    return;
  }
  const form = new FormData();
  form.append("file", file);
  setLoading("upload-result", "Uploading and validating CSV…");
  try {
    const result = await api("/api/data/upload", { method: "POST", body: form });
    $("upload-result").innerHTML = `<div class="status-banner success">Imported ${result.imported} rows; rejected ${result.failed} rows.</div>${result.failed_rows?.length ? `<pre>${escapeHtml(JSON.stringify(result.failed_rows, null, 2))}</pre>` : ""}`;
    await loadDashboard();
  } catch (error) { setError("upload-result", error); }
});

async function renderMap() {
  setLoading("map-status", "Loading geographic readings…");
  try {
    const cities = await api("/api/cities");
    if (typeof window.L === "undefined") throw new Error("Map library unavailable");
    const details = await Promise.all(cities.map(async (city) => ({ city, detail: await api(`/api/cities/${city.id}`) })));
    $("map-status").innerHTML = '<div class="status-banner success">Map locations use stored city coordinates.</div>';
    if (!window.__smognetMap) {
      window.__smognetMap = L.map("pollution-map").setView([30.3753, 69.3451], 5);
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "&copy; OpenStreetMap contributors" }).addTo(window.__smognetMap);
    }
    details.forEach(({ city, detail }) => {
      const latest = detail.latest;
      L.circleMarker([city.latitude, city.longitude], { radius: 10, color: "#67d6ff", fillColor: latest?.aqi >= 100 ? "#ff7878" : "#7ef8b6", fillOpacity: 0.85 }).addTo(window.__smognetMap).bindPopup(`<strong>${escapeHtml(city.name)}</strong><br>AQI: ${escapeHtml(latest?.aqi ?? "N/A")}<br>PM2.5: ${escapeHtml(latest?.pm25 ?? "N/A")}<br>Source: ${escapeHtml(latest?.source_kind || "unknown")}<br>Updated: ${escapeHtml(latest?.timestamp || "N/A")}`);
    });
  } catch (error) { setError("map-status", error); }
}

async function loadAdmin() {
  setLoading("admin-status", "Checking administrator access…");
  try {
    const stats = await api("/api/admin/statistics");
    $("admin-status").innerHTML = '<div class="status-banner success">Administrator statistics loaded.</div>';
    $("admin-stats").innerHTML = Object.entries(stats).map(([label, value]) => `<article class="metric-card"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div></article>`).join("");
  } catch (error) {
    const isUnauthorized = error.status === 401;
    if (isUnauthorized || error.status === 403) $("admin-stats").innerHTML = "";
    const hint = isUnauthorized
      ? " Your session is missing, invalid, or expired. Sign in again to continue."
      : error.message.includes("Admin role required") || error.message.includes("does not have the Admin role")
        ? " This account is not an administrator. Ask an existing administrator to promote it."
        : "";
    $("admin-status").innerHTML = `<div class="error-state">${escapeHtml(error.message)}${escapeHtml(hint)}</div>`;
    if (isUnauthorized) {
      authReturnSection = "admin";
      if (!$("auth-dialog").open) $("auth-dialog").showModal();
    }
  }
}

window.addEventListener("smognet:session-expired", (event) => {
  authenticated = false;
  csrfToken = "";
  $("auth-status").textContent = "Session expired";
  $("auth-open").hidden = false;
  $("auth-logout").hidden = true;
  if ($("admin-section").classList.contains("active")) {
    $("admin-stats").innerHTML = "";
    $("admin-status").innerHTML = `<div class="error-state">${escapeHtml(event.detail)} Please sign in again.</div>`;
    authReturnSection = "admin";
    setActiveSection("overview");
    if (!$("auth-dialog").open) $("auth-dialog").showModal();
  }
});

async function refreshAuth() {
  try {
    const user = await api("/api/auth/me");
    const csrfPayload = await api("/api/auth/csrf");
    csrfToken = csrfPayload.csrf_token;
    authenticated = true;
    $("auth-status").textContent = `${user.email} · ${user.role}`;
    $("auth-open").hidden = true;
    $("auth-logout").hidden = false;
    if (user.role === "Admin" && $("admin-section").classList.contains("active")) {
      await loadAdmin();
    }
  } catch (_) {
    authenticated = false;
    csrfToken = "";
    $("auth-status").textContent = "Signed out";
    $("auth-open").hidden = false;
    $("auth-logout").hidden = true;
    if ($("admin-section").classList.contains("active") && !$("auth-dialog").open) {
      $("admin-stats").innerHTML = "";
      $("admin-status").innerHTML = '<div class="error-state">Your session has ended. Sign in again to access Administration.</div>';
    } else {
      $("admin-stats").innerHTML = "";
    }
  }
}

$("auth-open")?.addEventListener("click", () => {
  $("auth-dialog").showModal();
  $("auth-message").textContent = "";
});
$("auth-close")?.addEventListener("click", () => $("auth-dialog").close());

async function submitAuth(mode) {
  const email = $("auth-email").value.trim();
  const password = $("auth-password").value;
  if (!email || password.length < 10) {
    $("auth-message").innerHTML = '<div class="error-state">Enter a valid email and a password of at least 10 characters.</div>';
    return;
  }
  try {
    const user = await api(`/api/auth/${mode}`, {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    csrfToken = user.csrf_token || "";
    authenticated = true;
    $("auth-message").innerHTML = `<div class="status-banner success">${mode === "register" ? "Registered" : "Signed in"} as ${escapeHtml(user.email)}.</div>`;
    await refreshAuth();
    if (authReturnSection) {
      const returnSection = authReturnSection;
      authReturnSection = "";
      setActiveSection(returnSection);
    }
  } catch (error) {
    $("auth-message").innerHTML = `<div class="error-state">${escapeHtml(error.message)}</div>`;
  }
}
$("auth-login")?.addEventListener("click", () => submitAuth("login"));
$("auth-register")?.addEventListener("click", () => submitAuth("register"));
$("auth-logout")?.addEventListener("click", async () => {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } finally {
    csrfToken = "";
    authenticated = false;
    await refreshAuth();
    if ($("admin-section").classList.contains("active")) {
      setActiveSection("overview");
    }
  }
});

setActiveSection("overview");
loadDashboard();
refreshAuth();
setInterval(loadDashboard, 30000);
