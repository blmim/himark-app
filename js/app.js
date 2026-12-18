import {
  CATEGORIES, askLocal, billsSummary, buildAIContext, bytes, catMeta, categoryCounts, esc, feesForRoom, filterItems,
  fmtDate, itemsForProperty, itemsForRoom, kpis, monthSeries, money, propertiesOverview, rentLedgerByRoom,
  roomsOverview, timeAgo, validateCatalog,
} from "./logic.js";
import { DEFAULTS, askLiveAI, fetchCatalogText, fetchFileBlob, testConnection } from "./github.js";
import { deriveKey, newSalt, open, seal, verifyLogin } from "./vault.js";

const VERSION = "1.6.1";
const LS = { settings: "hm.settings", catalog: "hm.catalog", meta: "hm.meta", salt: "hm.salt" };
const AUTO_LOCK_MS = 5 * 60 * 1000;
const PUBLIC_SETTINGS = ["owner", "repo", "branch", "path", "apiBase", "aiBase", "aiModel"];
const $ = (s) => document.querySelector(s);

/* ---------- state ---------- */
const read = (k, d) => {
  try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; }
};
const write = (k, v) => {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
};

const state = {
  settings: { ...DEFAULTS },
  catalog: null,
  meta: {},
  loading: false,
  error: "",
  route: "command",
  portfolioTab: "properties",
  portfolioQuery: "",
  inbox: { q: "", cat: "all" },
  chat: [],
  asking: false,
};

/* ---------- vault: login + encrypted storage ---------- */
let vaultKey = null; // lives in memory only; dropped on lock
let hiddenAt = 0;
let loginFails = 0;
let loginBusy = false;
let loginMsg = "";
// Optional ?api= override (used for testing against a mock server); applied after unlock.
const apiParam = new URLSearchParams(location.search).get("api");

async function persistSettings() {
  if (!vaultKey) return;
  const s = state.settings;
  const pub = {};
  PUBLIC_SETTINGS.forEach((k) => { pub[k] = s[k]; });
  write(LS.settings, { ...pub, enc: await seal(vaultKey, { token: s.token || "", aiKey: s.aiKey || "" }) });
}
async function persistCatalog() {
  if (!vaultKey) return;
  const ok = state.catalog ? write(LS.catalog, { enc: await seal(vaultKey, state.catalog) }) : (localStorage.removeItem(LS.catalog), true);
  write(LS.meta, state.meta);
  if (!ok) toast("Storage is full — the catalog won't be available offline.");
}

async function loadVault() {
  const s = read(LS.settings, {});
  let secrets = {};
  if (s.enc) { try { secrets = await open(vaultKey, s.enc); } catch { secrets = {}; } }
  else if (s.token || s.aiKey) secrets = { token: s.token || "", aiKey: s.aiKey || "" }; // migrate older plaintext
  state.settings = { ...DEFAULTS, ...Object.fromEntries(PUBLIC_SETTINGS.filter((k) => s[k]).map((k) => [k, s[k]])), ...secrets };
  state.meta = read(LS.meta, {});
  const c = read(LS.catalog, null);
  let cat = null;
  if (c?.enc) { try { cat = await open(vaultKey, c.enc); } catch { cat = null; } }
  else if (c?.items) cat = c; // migrate older plaintext
  try { state.catalog = cat ? validateCatalog(cat) : null; } catch { state.catalog = null; }
  if (apiParam) state.settings.apiBase = apiParam;
  await persistSettings(); await persistCatalog(); // re-saves everything encrypted
}

function lock(reason = "") {
  vaultKey = null; loginMsg = reason;
  state.catalog = null; state.settings = { ...DEFAULTS }; state.meta = {}; state.chat = []; state.error = "";
  closeSheet(); render();
}

async function tryLogin(user, pass) {
  if (loginBusy) return;
  loginBusy = true; loginMsg = ""; render();
  try {
    if (await verifyLogin(user, pass)) {
      let salt = localStorage.getItem(LS.salt);
      if (!salt) { salt = newSalt(); localStorage.setItem(LS.salt, salt); }
      vaultKey = await deriveKey(pass, salt);
      loginFails = 0;
      await loadVault();
      loginBusy = false; render();
      if (state.settings.token && !state.meta.demo) pull();
      return;
    }
    loginFails += 1;
    const wait = Math.min(2 ** loginFails, 30);
    loginMsg = `Wrong username or password. Try again in ${wait}s.`;
    render();
    await new Promise((r) => setTimeout(r, wait * 1000));
    loginMsg = "Wrong username or password.";
  } catch {
    loginMsg = "This browser can't run the secure login (it needs HTTPS and a recent iOS/Safari).";
  }
  loginBusy = false; render();
}

/* ---------- helpers ---------- */
function toast(msg, ms = 3800) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { t.hidden = true; }, ms);
}
function openSheet(html) { $("#sheet-body").innerHTML = html; $("#sheet").hidden = false; $(".sheet-panel").scrollTop = 0; }
function closeSheet() { $("#sheet").hidden = true; $("#sheet-body").innerHTML = ""; }
const icon = {
  refresh: '<svg viewBox="0 0 24 24"><path d="M17.65 6.35A8 8 0 1 0 19.73 14h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"/></svg>',
  close: '<svg viewBox="0 0 24 24"><path d="M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6z"/></svg>',
  clip: "📎",
};
// The big H1 is the section you're actually looking at (Command, Portfolio, Inbox, ...);
// the badge/logo stays for brand recognition on mobile where there's no sidebar, and is
// hidden on desktop since the sidebar already carries the HiMark wordmark there.
const header = (title, sub = "") => `
  <div class="top">
    <div class="brand"><div class="logo">H</div><div><h1>${esc(title)}</h1>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</div></div>
    <div style="display:flex;gap:8px"><button class="iconbtn" data-act="lock" aria-label="Lock">🔒</button><button class="iconbtn ${state.loading ? "spin" : ""}" data-act="refresh" aria-label="Refresh">${icon.refresh}</button></div>
  </div>${state.error ? `<div class="banner">${esc(state.error)}</div>` : ""}`;

function syncLine() {
  if (state.loading) return "Syncing…";
  if (!state.catalog) return "Not connected";
  const demo = state.meta.demo ? "Demo data · " : "";
  return `${demo}Updated ${timeAgo(state.catalog.generatedAt)} · checked ${timeAgo(state.meta.checkedAt)}`;
}

/* ---------- data loading ---------- */
const saveCatalog = persistCatalog;

async function pull({ manual = false } = {}) {
  if (state.loading) return;
  if (state.meta.demo && !state.settings.token) { toast("Demo mode. Add your token in Settings to load real data."); return; }
  if (!state.settings.token) { state.error = ""; if (manual) { location.hash = "#/settings"; toast("Add your read-only GitHub token first."); } return; }
  state.loading = true; state.error = ""; render();
  try {
    const useEtag = state.catalog && !state.meta.demo && !manual ? state.meta.etag : null;
    const r = await fetchCatalogText(state.settings, useEtag);
    state.meta.checkedAt = new Date().toISOString();
    if (!r.notModified) {
      state.catalog = validateCatalog(JSON.parse(r.text));
      state.meta = { ...state.meta, etag: r.etag, demo: false, fetchedAt: state.meta.checkedAt };
      if (manual) toast(`Loaded ${state.catalog.items.length} items.`);
    } else if (manual) toast("Already up to date.");
    await saveCatalog();
  } catch (e) {
    state.error = e instanceof SyntaxError ? "The catalog file is not valid JSON." : e.message;
  } finally {
    state.loading = false; render();
  }
}

async function loadDemo() {
  try {
    const res = await fetch("demo.json", { cache: "no-store" });
    state.catalog = validateCatalog(await res.json());
    state.meta = { demo: true, checkedAt: new Date().toISOString() };
    state.error = ""; await saveCatalog(); location.hash = "#/"; render();
    toast("Demo data loaded. This is sample data, not your real portfolio.");
  } catch { toast("Could not load demo data."); }
}

/* ---------- charts ---------- */
function donut(parts) {
  const total = parts.reduce((s, p) => s + p.count, 0);
  if (!total) return '<svg width="150" height="150" viewBox="0 0 150 150"><circle cx="75" cy="75" r="56" fill="none" stroke="#232d39" stroke-width="22"/></svg>';
  const r = 56, c = 2 * Math.PI * r; let off = 0;
  const arcs = parts.filter((p) => p.count).map((p) => {
    const len = (p.count / total) * c;
    const s = `<circle cx="75" cy="75" r="${r}" fill="none" stroke="${p.color}" stroke-width="22" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 75 75)"/>`;
    off += len; return s;
  }).join("");
  return `<svg width="150" height="150" viewBox="0 0 150 150" role="img" aria-label="Items by category">${arcs}<text x="75" y="73" text-anchor="middle" fill="#edf2f7" font-size="26" font-weight="800">${total}</text><text x="75" y="92" text-anchor="middle" fill="#a1adbd" font-size="11">emails</text></svg>`;
}
function bars(series) {
  const max = Math.max(1, ...series.map((s) => s.value));
  const w = 300 / series.length;
  const b = series.map((s, i) => {
    const h = Math.round((s.value / max) * 78);
    const x = i * w + 3;
    const label = s.key.slice(5);
    return `<rect x="${x.toFixed(1)}" y="${90 - h}" width="${(w - 6).toFixed(1)}" height="${Math.max(h, s.value ? 2 : 0)}" rx="3" fill="${s.value ? "#f29e2e" : "#232d39"}"/>` +
      (s.value ? `<text x="${(x + (w - 6) / 2).toFixed(1)}" y="${86 - h}" text-anchor="middle" fill="#edf2f7" font-size="9">${s.value}</text>` : "") +
      `<text x="${(x + (w - 6) / 2).toFixed(1)}" y="104" text-anchor="middle" fill="#a1adbd" font-size="9">${label}</text>`;
  }).join("");
  return `<svg viewBox="0 0 300 110" width="100%" role="img" aria-label="Emails per month">${b}</svg>`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function monthLabel(key) { const [, m] = key.split("-").map(Number); return MONTHS[m - 1] || key; }

/** Buckets ledger-style entries ({ at, amount, paid }) into monthly totals, oldest first. */
function monthlyTotals(entries, { onlyPaid = false } = {}) {
  const by = {};
  for (const l of entries) {
    if (onlyPaid && l.paid === false) continue;
    const d = new Date(l.at);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    by[key] = (by[key] || 0) + (Number(l.amount) || 0);
  }
  return Object.entries(by).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => ({ label: monthLabel(k), value: v }));
}

/** A clean, professional-looking SVG line + area chart. points: [{ label, value, ok? }]. */
function lineChart(points, { height = 110, color = "#f29e2e" } = {}) {
  if (!points.length) return '<p class="muted small">No history yet.</p>';
  if (points.length === 1) points = [{ label: "", value: 0, ok: null }, points[0]];
  const w = 300, h = height, pad = 12;
  const vals = points.map((p) => p.value);
  const max = Math.max(...vals, 1), min = Math.min(0, ...vals);
  const range = max - min || 1;
  const stepX = (w - pad * 2) / (points.length - 1);
  const xy = points.map((p, i) => [pad + i * stepX, pad + (h - pad * 2) * (1 - (p.value - min) / range)]);
  const path = xy.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const area = `${path} L${xy[xy.length - 1][0].toFixed(1)},${(h - pad).toFixed(1)} L${xy[0][0].toFixed(1)},${(h - pad).toFixed(1)} Z`;
  const dots = points.map((p, i) => {
    if (!p.label) return "";
    const [x, y] = xy[i];
    const dc = p.ok === false ? "#e65952" : p.ok === true ? "#22c55e" : color;
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.6" fill="${dc}" stroke="${color}" stroke-width="1"/>`;
  }).join("");
  const last = points[points.length - 1];
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="Trend">
      <path d="${area}" fill="${color}22" stroke="none"/>
      <path d="${path}" fill="none" stroke="${color}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
      ${dots}
    </svg>
    <div class="lc-labels muted small">${points.filter((p) => p.label).map((p) => `<span>${esc(p.label)}</span>`).join("")}</div>`;
}

/* ---------- views ---------- */
function itemRow(i) {
  const m = catMeta(i.category);
  return `<button class="row" data-act="item" data-id="${esc(i.id)}">
    <span class="dot" style="background:${m.color}"></span>
    <span class="main"><div class="title">${esc(i.title)}</div><div class="meta">${esc(m.title)} · ${esc(i.property)}${i.attachments.length ? ` · ${icon.clip} ${i.attachments.length}` : ""}</div></span>
    <span class="end muted">${esc(fmtDate(i.receivedAt))}</span></button>`;
}

const ROUTE_TITLES = { command: "Command", portfolio: "Portfolio", inbox: "Inbox", ask: "Ask", settings: "Settings" };
function emptyState() {
  return `${header(ROUTE_TITLES[state.route] || "HiMark", syncLine())}<div class="card empty"><div class="logo">H</div>
    <h1 style="font-size:22px">Connect your logs</h1>
    <p class="muted">Paste the read-only GitHub token in Settings to load your Property.me catalog, or look around with sample data first.</p>
    <div class="btns" style="justify-content:center"><a class="btn" href="#/settings" style="text-decoration:none">Open Settings</a><button class="btn ghost" data-act="demo">Try demo data</button></div></div>`;
}

function viewCommand() {
  const c = state.catalog;
  if (!c) return emptyState();
  const k = kpis(c);
  const cats = categoryCounts(c);
  const recent = [...c.items].sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt))).slice(0, 6);
  const insights = c.portfolio.insights.map((n) => `<div class="kv"><span>${n.level === "warn" ? "⚠️" : n.level === "ok" ? "✅" : "ℹ️"} ${esc(n.title)}</span></div>`).join("");
  return `${header("Command", syncLine())}
    ${state.meta.demo ? '<div class="banner info">Showing demo data.</div>' : ""}
    <div class="grid">
      <button class="kpi" data-act="goto" data-href="#/inbox"><div class="v">${k.items}</div><div class="l">Emails</div></button>
      <button class="kpi" data-act="goto" data-href="#/portfolio" data-tab="properties"><div class="v">${k.properties}</div><div class="l">Properties</div></button>
      <button class="kpi" data-act="goto" data-href="#/portfolio" data-tab="rooms"><div class="v">${k.rooms}</div><div class="l">Rooms</div></button>
      <button class="kpi ok" data-act="goto" data-href="#/portfolio" data-tab="rooms"><div class="v">${k.occupied}</div><div class="l">Occupied</div></button>
      <button class="kpi ${k.vacant ? "gold" : ""}" data-act="goto" data-href="#/portfolio" data-tab="rooms"><div class="v">${k.vacant}</div><div class="l">Vacant</div></button>
      <button class="kpi gold" data-act="goto" data-href="#/portfolio" data-tab="rooms"><div class="v">${k.fortnightlyRent ? money(k.fortnightlyRent) : "—"}</div><div class="l">Fortnightly rent mapped</div></button>
      <button class="kpi ${k.unpaid ? "warn" : ""}" data-act="goto" data-href="#/portfolio" data-tab="ledger"><div class="v">${k.unpaid}</div><div class="l">Unpaid flags</div></button>
      <button class="kpi ${k.billsOutstanding ? "warn" : ""}" data-act="goto" data-href="#/portfolio" data-tab="bills"><div class="v">${k.billsOutstanding}</div><div class="l">Bills outstanding</div></button>
      <button class="kpi" data-act="goto" data-href="#/portfolio" data-tab="bills"><div class="v">${k.agencyFeesTotal ? money(k.agencyFeesTotal) : "—"}</div><div class="l">Agency fees paid</div></button>
      <button class="kpi" data-act="goto" data-href="#/inbox" data-cat="maintenance"><div class="v">${k.maintenance}</div><div class="l">Maintenance</div></button>
    </div>
    ${insights ? `<div class="card"><h2>Insights</h2>${insights}</div>` : ""}
    <div class="cols2">
      <div class="card linecard"><h2>Rent collected per month</h2><div class="lc-foot"><span class="muted small">Across all properties</span><b>${money(k.fortnightlyRent)}<span class="muted small">/fortnight mapped</span></b></div>${lineChart(monthlyTotals(c.portfolio.rentLedger, { onlyPaid: true }), { color: "#33b39e" })}</div>
      <div class="card"><h2>By category</h2><div class="chart">${donut(cats)}<div class="legend">${cats.filter((x) => x.count).map((x) => `<div><i style="background:${x.color}"></i>${esc(x.title)}<b>${x.count}</b></div>`).join("")}</div></div></div>
    </div>
    <div class="card"><h2>Emails per month</h2>${bars(monthSeries(c, 12))}</div>
    <div class="card"><h2>Recent activity</h2><div class="list">${recent.map(itemRow).join("")}</div></div>
    <p class="muted small" style="text-align:center">${k.attachments} files · ${bytes(k.attachmentBytes)} stored in GitHub</p>`;
}

const PORTFOLIO_TABS = [
  ["properties", "Properties"],
  ["rooms", "Rooms & Tenants"],
  ["ledger", "Rent Ledger"],
  ["bills", "Bills & Expenses"],
];

function viewPortfolio() {
  const c = state.catalog;
  if (!c) return emptyState();
  const t = state.portfolioTab;
  const seg = `<div class="seg wrap">${PORTFOLIO_TABS.map(([x, label]) => `<button class="${t === x ? "on" : ""}" data-act="ptab" data-tab="${x}">${esc(label)}</button>`).join("")}</div>`;
  const PH = { properties: "Search properties…", rooms: "Search rooms, tenants…", ledger: "Search by room, tenant, property…", bills: "Search bills & expenses…" };
  return `${header("Portfolio", PORTFOLIO_TABS.find(([x]) => x === t)?.[1])}${seg}
    <input id="ptab-q" type="search" placeholder="${esc(PH[t] || "Search…")}" value="${esc(state.portfolioQuery)}" autocomplete="off" />
    <div id="ptab-body">${portfolioBody()}</div>`;
}

function matchQuery(hay, q) {
  if (!q) return true;
  return String(hay || "").toLowerCase().includes(q.toLowerCase());
}

function portfolioBody() {
  const c = state.catalog;
  const t = state.portfolioTab;
  const q = state.portfolioQuery.trim();
  if (t === "properties") return propertiesBody(c, q);
  if (t === "rooms") return roomsAndTenantsBody(c, q);
  if (t === "ledger") return rentLedgerBody(c, q);
  return billsBody(c, q);
}

function emailLinkBtn(itemId) {
  if (!itemId || !state.catalog.items.some((i) => i.id === itemId)) return "";
  return `<button class="btn ghost small" data-act="item" data-id="${esc(itemId)}">View email</button>`;
}

function propertiesBody(c, q) {
  let ps = propertiesOverview(c);
  if (q) ps = ps.filter((p) => matchQuery(p.name, q) || p.rooms.some((r) => matchQuery(r.tenant, q) || matchQuery(r.label, q)));
  if (!ps.length) return '<div class="card empty muted">No properties match your search.</div>';
  return `<div class="card"><div class="list cards">${ps.map((p) => {
    const chip = p.rentStatus === "overdue_or_due" ? '<span class="chip bad">Rent due</span>' : p.rentStatus === "current" ? '<span class="chip ok">Current</span>' : '<span class="chip">—</span>';
    const rentLine = p.fortnightlyRent ? `<div class="muted small">${money(p.fortnightlyRent)}/fortnight mapped</div>` : "";
    const billsLine = p.billsOutstanding ? `<div class="muted small" style="color:var(--danger)">${p.billsOutstanding} bill(s) owing · ${money(p.billsOutstandingTotal)}</div>` : "";
    const feesLine = p.agencyFeesCount ? `<div class="muted small">Agency fees paid: ${money(p.agencyFeesTotal)} (${p.agencyFeesCount})</div>` : "";
    // A property with no rooms (e.g. a build-in-progress with only builder/utility bills) gets
    // a bills-focused summary instead of a 0-rooms/0-occupied line that doesn't apply to it.
    const metaLine = p.rooms.length
      ? `${esc(p.kind)} · ${p.rooms.length} room(s) · ${p.occupied} occupied · ${p.vacant} vacant · ${p.openMaintenance} maintenance`
      : `${esc(p.kind)} · No rooms/tenants · ${p.billsCount} bill(s) &amp; expense(s) on file`;
    return `<button class="row" data-act="property" data-id="${esc(p.id)}"><span class="main"><div class="title">${esc(p.name)}</div><div class="meta">${metaLine}</div>${rentLine}${billsLine}${feesLine}</span><span class="end">${chip}</span></button>`;
  }).join("")}</div></div>`;
}

function roomsAndTenantsBody(c, q) {
  let rs = roomsOverview(c);
  if (q) rs = rs.filter((r) => matchQuery(r.label, q) || matchQuery(r.tenant, q) || matchQuery(r.propertyName, q));
  if (!rs.length) return `<div class="card empty muted">${c.portfolio.rooms.length ? "No rooms match your search." : "No rooms detected yet. Rooms appear when emails mention a Unit or Room number. An AI key in Settings improves this."}</div>`;
  const occupied = rs.filter((r) => r.status === "occupied").length;
  const vacant = rs.filter((r) => r.status === "vacant").length;
  const rows = rs.map((r) => {
    const chip = r.status === "occupied" ? "ok" : r.status === "vacant" ? "gold" : "";
    const paidChip = r.paidToDate ? `<span class="chip ${new Date(r.paidToDate) >= new Date() ? "ok" : "bad"}" style="margin-left:6px">Paid to ${esc(fmtDate(r.paidToDate))}</span>` : "";
    return `<button class="row" data-act="room" data-id="${esc(r.id)}">
      <span class="main">
        <div class="title">${esc(r.label)}<span class="chip ${chip}" style="margin-left:8px">${esc(r.status)}</span></div>
        <div class="meta">${esc(r.propertyName)}</div>
        <div class="meta">${r.tenant ? `👤 ${esc(r.tenant)}` : "No tenant on file"}${r.moveInDate ? ` · moved in ${esc(fmtDate(r.moveInDate))}` : ""}</div>
        <div class="meta">${paidChip}${r.lastFee != null ? ` <span class="muted">Last fee ${esc(money(r.lastFee, r.currency))}</span>` : ""}</div>
      </span>
      <span class="end">
        <div><b>${r.fortnightlyRent != null ? money(r.fortnightlyRent, r.currency) : "—"}</b></div>
        <div class="muted small">per fortnight</div>
        <div class="muted small">${r.weeklyRent != null ? `${money(r.weeklyRent, r.currency)}/wk` : ""}</div>
      </span></button>`;
  }).join("");
  return `<div class="card"><h2>${rs.length} room(s) · ${occupied} occupied · ${vacant} vacant</h2><div class="list cards">${rows}</div></div>`;
}

function rentLedgerBody(c, q) {
  let groups = rentLedgerByRoom(c);
  if (q) groups = groups.filter((g) => matchQuery(g.room?.label, q) || matchQuery(g.room?.tenant, q) || matchQuery(g.propertyName, q));
  if (!groups.length) return `<div class="card empty muted">${c.portfolio.rentLedger.length ? "No ledger entries match your search." : "No rent entries yet."}</div>`;
  const totalDue = groups.reduce((s, g) => s + g.balanceDue, 0);
  const cards = groups.map((g) => {
    const chip = g.balanceDue > 0 ? `<span class="chip bad">${money(g.balanceDue)} owing</span>` : '<span class="chip ok">Up to date</span>';
    const entries = g.entries.map((l) => {
      const c2 = l.paid === false ? '<span class="chip bad">Unpaid</span>' : l.paid === true ? '<span class="chip ok">Paid</span>' : "";
      return `<div class="kv"><span>${esc(fmtDate(l.at))}<br><small class="muted">${esc(l.note || "Rent event")}</small></span><span><b>${l.amount != null ? money(l.amount, l.currency) : "—"}</b><br>${c2} ${emailLinkBtn(l.itemId)}</span></div>`;
    }).join("");
    return `<div class="card"><h2>${esc(g.room?.label || g.propertyName)}${g.room ? ` · ${esc(g.propertyName)}` : ""}${g.room?.tenant ? ` · 👤 ${esc(g.room.tenant)}` : ""} ${chip}</h2>${entries}</div>`;
  }).join("");
  return `<div class="card ${totalDue ? "warn" : ""}"><h2>${groups.length} room ledger(s) · ${totalDue ? money(totalDue) + " total owing" : "No balances owing"}</h2></div>${cards}`;
}

const BILL_TYPE_LABEL = { fee: "Agency/management fee", owner_statement: "Owner payout", bill: "Bill/expense" };
function billsBody(c, q) {
  const { bills: allBills, totals } = billsSummary(c);
  const bills = q ? allBills.filter((b) => matchQuery(b.note, q) || matchQuery(b.type, q) || matchQuery(b.propertyName, q)) : allBills;
  if (!bills.length) return `<div class="card empty muted">${allBills.length ? "No bills match your search." : "No bills or expenses detected yet. These come from invoices, rates, levies and maintenance costs in your mail."}</div>`;
  const rows = bills.map((b) => {
    const chip = b.reconciled === "reconciled" ? '<span class="chip ok">Reconciled</span>' : b.reconciled === "outstanding" ? '<span class="chip bad">Outstanding</span>' : '<span class="chip">Pending</span>';
    const typeChip = `<span class="chip ${b.type === "fee" ? "gold" : ""}">${esc(BILL_TYPE_LABEL[b.type] || b.type)}</span>`;
    return `<div class="row" style="cursor:default"><span class="main"><div class="title">${esc(b.note || b.type)}</div><div class="meta">${esc(fmtDate(b.at))} · ${esc(b.propertyName)} · ${typeChip}</div></span><span class="end"><div><b>${b.amount != null ? money(b.amount, b.currency) : "—"}</b></div>${chip}<div style="margin-top:6px">${emailLinkBtn(b.itemId)}</div></span></div>`;
  }).join("");
  return `<div class="card"><h2>Statement reconciliation</h2>
      <div class="kv"><span>Total billed</span><span><b>${money(totals.total)}</b></span></div>
      <div class="kv"><span>Reconciled (paid)</span><span>${money(totals.reconciled)}</span></div>
      <div class="kv"><span>Outstanding</span><span>${money(totals.outstanding)}</span></div>
      <div class="kv"><span>Pending / unconfirmed</span><span>${money(totals.pending)}</span></div>
      <div class="kv"><span>— Agency/management fees</span><span>${money(totals.fees)}</span></div>
      <div class="kv"><span>— Owner payouts</span><span>${money(totals.ownerPayouts)}</span></div>
      <div class="kv"><span>— Other bills/expenses</span><span>${money(totals.otherBills)}</span></div>
    </div>
    <div class="card"><h2>${bills.length} bill(s) &amp; expense(s)</h2><div class="list">${rows}</div></div>`;
}

function inboxList() {
  const list = filterItems(state.catalog.items, state.inbox);
  return list.length ? `<div class="card"><div class="list">${list.slice(0, 200).map(itemRow).join("")}</div></div>${list.length > 200 ? `<p class="muted small">Showing 200 of ${list.length}. Refine your search.</p>` : ""}` : '<div class="card empty muted">No items match.</div>';
}
function viewInbox() {
  const c = state.catalog;
  if (!c) return emptyState();
  const cats = categoryCounts(c).filter((x) => x.count);
  const chips = [`<button class="${state.inbox.cat === "all" ? "on" : ""}" data-act="cat" data-cat="all">All ${c.items.length}</button>`]
    .concat(cats.map((x) => `<button class="${state.inbox.cat === x.id ? "on" : ""}" data-act="cat" data-cat="${esc(x.id)}">${esc(x.title)} ${x.count}</button>`)).join("");
  return `${header("Inbox", `${c.items.length} email${c.items.length === 1 ? "" : "s"} synced`)}<input id="q" type="search" placeholder="Search subject, property, file name…" value="${esc(state.inbox.q)}" autocomplete="off" />
    <div class="chips">${chips}</div><div id="inbox-list">${inboxList()}</div>`;
}

const SUGGEST = ["Any rent arrears?", "Which rooms are vacant?", "Latest maintenance", "Show finance statements", "Give me an overview"];
function viewAsk() {
  const c = state.catalog;
  if (!c) return emptyState();
  const live = state.settings.aiKey ? "Live AI on" : "Offline assistant";
  const msgs = state.chat.map((m) => m.me
    ? `<div class="bubble me">${esc(m.text)}</div>`
    : `<div class="bubble ai">${esc(m.text)}${m.items?.length ? `<div class="list" style="margin-top:8px">${m.items.map(itemRow).join("")}</div>` : ""}${m.actions?.length ? `<div class="muted small" style="margin-top:6px">${m.actions.map(esc).join(" · ")}</div>` : ""}<div class="muted small" style="margin-top:6px">${esc(m.engine)}</div></div>`).join("");
  return `${header("Ask", live)}
    <div class="chat">${msgs || `<div class="bubble ai">Ask about rent, rooms, maintenance or any property. ${state.settings.aiKey ? "Answers use your AI model." : "Answers come from your synced mail on this device; add an AI key in Settings for deeper answers."}</div>`}
      ${state.asking ? '<div class="bubble ai muted">Thinking…</div>' : ""}</div>
    <div class="chips" style="margin-top:0">${SUGGEST.map((s) => `<button data-act="suggest" data-q="${esc(s)}">${esc(s)}</button>`).join("")}</div>
    <form class="askbar" id="askform"><input id="askq" placeholder="Ask HiMark…" autocomplete="off" /><button class="btn" ${state.asking ? "disabled" : ""}>Ask</button></form>`;
}

function viewSettings() {
  const s = state.settings;
  const c = state.catalog;
  const input = (id, label, val, type = "text", ph = "") => `<label for="${id}">${label}</label><input id="${id}" type="${type}" value="${esc(val)}" placeholder="${esc(ph)}" autocomplete="off" autocapitalize="off" spellcheck="false" />`;
  return `${header("Settings")}
    <div class="card"><h2>GitHub storage</h2>
      <p class="muted small">Your data stays in a private repository. This device only holds a read-only token.</p>
      ${input("s-owner", "Owner", s.owner)}${input("s-repo", "Repository", s.repo)}${input("s-branch", "Branch", s.branch)}${input("s-path", "Catalog path", s.path)}
      ${input("s-token", "Read-only token", s.token, "password", "github_pat_…")}
      <div class="btns"><button class="btn" data-act="save-pull">Save &amp; pull</button><button class="btn ghost" data-act="test">Test connection</button></div>
      <div id="test-result" class="small" style="margin-top:10px"></div>
    </div>
    <div class="card"><h2>AI assistant (optional)</h2>
      <p class="muted small">Without a key the Ask tab uses a built-in offline assistant. With a key it answers using an OpenAI-compatible model. The key is stored only on this device and sent only to the endpoint below.</p>
      ${input("s-aikey", "API key", s.aiKey, "password", "sk-…")}${input("s-aibase", "Base URL", s.aiBase)}${input("s-aimodel", "Model", s.aiModel)}
      <div class="btns"><button class="btn ghost" data-act="save-ai">Save AI settings</button></div>
    </div>
    <div class="card"><h2>This device</h2>
      <div class="kv"><span>Catalog</span><span>${c ? `${c.items.length} items${state.meta.demo ? " (demo)" : ""}` : "none"}</span></div>
      <div class="kv"><span>Generated</span><span>${c ? esc(fmtDate(c.generatedAt)) : "—"}</span></div>
      <div class="kv"><span>Version</span><span>${VERSION}</span></div>
      <div class="btns"><button class="btn ghost" data-act="demo">Load demo data</button><button class="btn danger" data-act="clear">Remove data &amp; token from this device</button></div>
    </div>
    <div class="card"><h2>Install on iPhone</h2><p class="small muted">In Safari tap Share → <b>Add to Home Screen</b>. It then opens full-screen like an app and works offline with your last sync.</p></div>`;
}

const VIEWS = { command: viewCommand, portfolio: viewPortfolio, inbox: viewInbox, ask: viewAsk, settings: viewSettings };

function viewLogin() {
  return `<div class="login"><div class="card">
    <div class="logo">H</div><h1>HiMark</h1><p class="muted">Property Logs · sign in</p>
    <form id="loginform" autocomplete="on">
      <label for="l-user">Username</label>
      <input id="l-user" name="username" autocomplete="username" autocapitalize="off" spellcheck="false" required />
      <label for="l-pass">Password</label>
      <input id="l-pass" name="password" type="password" autocomplete="current-password" required />
      ${loginMsg ? `<div class="banner" style="margin:14px 0 0">${esc(loginMsg)}</div>` : ""}
      <div class="btns"><button class="btn" style="width:100%" ${loginBusy ? "disabled" : ""}>${loginBusy ? "Checking…" : "Unlock"}</button></div>
    </form>
    <p class="muted small" style="margin-top:14px">Your data is encrypted on this device and locks after 5 minutes away.</p>
  </div></div>`;
}

function render() {
  document.getElementById("app").classList.toggle("locked", !vaultKey);
  if (!vaultKey) {
    const u = $("#l-user")?.value ?? "";
    $("#view").innerHTML = viewLogin();
    if (u) $("#l-user").value = u;
    if (!loginBusy) ($("#l-user").value ? $("#l-pass") : $("#l-user")).focus();
    return;
  }
  const route = (location.hash.replace(/^#\/?/, "") || "command").split("?")[0];
  state.route = VIEWS[route] ? route : "command";
  const keep = document.activeElement?.id;
  $("#view").innerHTML = VIEWS[state.route]();
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("on", a.dataset.tab === state.route));
  if (keep === "q" || keep === "ptab-q") {
    const el = $(`#${keep}`);
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
  }
}

/* ---------- detail sheets ---------- */
function itemSheet(id) {
  const i = state.catalog.items.find((x) => x.id === id);
  if (!i) return;
  const m = catMeta(i.category);
  const e = i.enrichment || {};
  const kv = (k, v) => (v == null || v === "" ? "" : `<div class="kv"><span>${k}</span><span>${v}</span></div>`);
  openSheet(`<button class="iconbtn sheet-close" data-act="close-sheet" aria-label="Close">${icon.close}</button>
    <span class="chip gold" style="background:${m.color}22;color:${m.color}">${esc(m.title)}</span>
    <h1 style="font-size:21px;margin:10px 0 4px">${esc(i.title)}</h1>
    <p class="muted small">${esc(i.property)} · ${esc(fmtDate(i.receivedAt))}</p>
    <div class="card"><h2>Summary</h2><p>${esc(i.summary || "No summary extracted.")}</p></div>
    ${(e.roomLabel || e.amount != null || e.paid != null || e.tenantName) ? `<div class="card"><h2>Structured by ${esc(e.engine || "AI")}</h2>
      ${kv("Room", esc(e.roomLabel))}${kv("Tenant", esc(e.tenantName))}${kv("Amount", e.amount != null ? esc(money(e.amount, e.currency)) : "")}${kv("Weekly rent", e.weeklyRent != null ? esc(money(e.weeklyRent, e.currency)) : "")}${kv("Paid", e.paid == null ? "" : e.paid ? "Yes" : "No")}${kv("Occupancy", esc(e.occupancy))}</div>` : ""}
    ${i.attachments.length ? `<div class="card"><h2>Files (${i.attachments.length})</h2>${i.attachments.map((a) => `<div class="kv"><span>${icon.clip} ${esc(a.name)}<br><small class="muted">${esc(bytes(a.bytes))}</small></span><span><button class="btn ghost" data-act="open-file" data-path="${esc(a.path)}" data-mime="${esc(a.mime)}" data-name="${esc(a.name)}">Open</button></span></div>`).join("")}</div>` : ""}
    <div class="card"><h2>Traceability</h2>${kv("Gmail id", `<span class="mono">${esc(i.gmailId || "—")}</span>`)}${kv("Catalog id", `<span class="mono">${esc(i.id)}</span>`)}</div>`);
}

function propertySheet(id) {
  const c = state.catalog; const p = c.portfolio.properties.find((x) => x.id === id);
  if (!p) return;
  const items = itemsForProperty(c, p);
  const rooms = roomsOverview(c).filter((r) => r.propertyId === p.id);
  const ledger = rentLedgerByRoom(c).filter((g) => rooms.some((r) => r.id === g.room?.id) || g.propertyName === p.name);
  const { bills } = billsSummary(c);
  const propBills = bills.filter((b) => b.propertyId === p.id);
  const outstanding = propBills.filter((b) => b.reconciled === "outstanding");
  const allEntries = ledger.flatMap((g) => g.entries);
  const totalBalanceDue = ledger.reduce((s, g) => s + g.balanceDue, 0);
  openSheet(`<button class="iconbtn sheet-close" data-act="close-sheet" aria-label="Close">${icon.close}</button>
    <h1 style="font-size:21px;margin:0 0 4px">${esc(p.name)}</h1><p class="muted small">${esc(p.kind)} · ${rooms.length} room(s) · ${items.length} email(s)</p>
    ${allEntries.length ? `<div class="card linecard"><h2>Rent collected</h2><div class="lc-foot"><span class="muted small">${totalBalanceDue ? `${money(totalBalanceDue)} owing` : "Up to date"}</span><b>${money(rooms.reduce((s, r) => s + (Number(r.fortnightlyRent) || 0), 0))}<span class="muted small">/fortnight mapped</span></b></div>${lineChart(monthlyTotals(allEntries, { onlyPaid: true }), { color: "#f29e2e" })}</div>` : ""}
    ${rooms.length ? `<div class="card"><h2>${rooms.length} room(s)</h2><div class="list cards">${rooms.map((r) => {
      const chip = r.status === "occupied" ? "ok" : r.status === "vacant" ? "gold" : "";
      return `<button class="row" data-act="room" data-id="${esc(r.id)}"><span class="main"><div class="title">${esc(r.label)}<span class="chip ${chip}" style="margin-left:8px">${esc(r.status)}</span></div><div class="meta">${r.tenant ? `👤 ${esc(r.tenant)}` : "No tenant on file"}</div></span><span class="end"><b>${r.fortnightlyRent != null ? money(r.fortnightlyRent, r.currency) : "—"}</b><div class="muted small">per fortnight</div></span></button>`;
    }).join("")}</div></div>` : ""}
    ${ledger.length ? `<div class="card"><h2>Rent ledger</h2>${ledger.map((g) => `<div class="kv"><span>${esc(g.room?.label || "General")}</span><span>${g.balanceDue > 0 ? `<span class="chip bad">${money(g.balanceDue)} owing</span>` : '<span class="chip ok">Up to date</span>'}</span></div>`).join("")}</div>` : ""}
    ${propBills.length ? `<div class="card ${outstanding.length ? "warn" : ""}"><h2>Bills &amp; expenses</h2>
      <div class="kv"><span>Outstanding</span><span><b>${money(outstanding.reduce((s, b) => s + (Number(b.amount) || 0), 0))}</b> · ${outstanding.length} bill(s)</span></div>
      <div class="kv"><span>Agency / management fees paid</span><span><b>${money(propBills.filter((b) => b.type === "fee").reduce((s, b) => s + (Number(b.amount) || 0), 0))}</b> · ${propBills.filter((b) => b.type === "fee").length} charge(s)</span></div>
      <div class="kv"><span>Owner payouts received</span><span><b>${money(propBills.filter((b) => b.type === "owner_statement").reduce((s, b) => s + (Number(b.amount) || 0), 0))}</b></span></div>
    </div>` : ""}
    <div class="card"><h2>Mail</h2><div class="list">${items.slice(0, 50).map(itemRow).join("") || '<p class="muted">No emails.</p>'}</div></div>`);
}

function roomSheet(id) {
  const c = state.catalog; const r = roomsOverview(c).find((x) => x.id === id);
  if (!r) return;
  const group = rentLedgerByRoom(c).find((g) => g.room?.id === id);
  const fees = feesForRoom(c, r);
  const feesTotal = fees.reduce((s, f) => s + (Number(f.amount) || 0), 0);
  const linked = itemsForRoom(c, r);
  const chip = r.status === "occupied" ? "ok" : r.status === "vacant" ? "gold" : "";
  const paidOk = r.paidToDate && new Date(r.paidToDate) >= new Date();
  const kv = (k, v) => (v == null || v === "" ? "" : `<div class="kv"><span>${esc(k)}</span><span>${v}</span></div>`);
  openSheet(`<button class="iconbtn sheet-close" data-act="close-sheet" aria-label="Close">${icon.close}</button>
    <h1 style="font-size:21px;margin:0 0 4px">${esc(r.label)} <span class="chip ${chip}">${esc(r.status)}</span></h1>
    <p class="muted small">${esc(r.propertyName)}</p>
    <div class="card"><h2>Tenant &amp; rent</h2>
      ${kv("Tenant", r.tenant ? esc(r.tenant) : "No tenant on file")}
      ${kv("Move-in date", r.moveInDate ? esc(fmtDate(r.moveInDate)) : "")}
      ${kv("Fortnightly rent", r.fortnightlyRent != null ? esc(money(r.fortnightlyRent, r.currency)) : "")}
      ${kv("Weekly rent", r.weeklyRent != null ? esc(money(r.weeklyRent, r.currency)) : "")}
      ${kv("Rent payment status", r.paidToDate ? `<span class="chip ${paidOk ? "ok" : "bad"}">${paidOk ? "Current" : "Overdue"} — paid to ${esc(fmtDate(r.paidToDate))}</span>` : r.tenant ? '<span class="chip">No statement data yet</span>' : "")}
      ${kv("Last agency/management fee", r.lastFee != null ? `${esc(money(r.lastFee, r.currency))}${r.lastStatementNumber ? ` (Statement #${r.lastStatementNumber})` : ""}` : "")}
      ${kv("Last update", r.lastEventAt ? esc(fmtDate(r.lastEventAt)) : "")}
    </div>
    ${group && group.entries.length > 1 ? `<div class="card linecard"><h2>Payment history</h2>${lineChart([...group.entries].reverse().slice(-10).map((l) => ({ label: fmtDate(l.at).replace(/, \d{4}$/, ""), value: Number(l.amount) || 0, ok: l.paid })), { color: "#f29e2e" })}</div>` : ""}
    ${group ? `<div class="card ${group.balanceDue ? "warn" : ""}"><h2>Rent ledger ${group.balanceDue ? `· ${money(group.balanceDue)} owing` : "· up to date"}</h2>${group.entries.map((l) => {
      const c2 = l.paid === false ? '<span class="chip bad">Unpaid</span>' : l.paid === true ? '<span class="chip ok">Paid</span>' : "";
      return `<div class="kv"><span>${esc(fmtDate(l.at))}<br><small class="muted">${esc(l.note || "Rent event")}</small></span><span><b>${l.amount != null ? money(l.amount, l.currency) : "—"}</b><br>${c2} ${emailLinkBtn(l.itemId)}</span></div>`;
    }).join("")}</div>` : ""}
    ${fees.length ? `<div class="card"><h2>Agency &amp; management fees · ${money(feesTotal)} total</h2>${fees.map((f) => `<div class="kv"><span>${esc(fmtDate(f.at))}<br><small class="muted">${esc(f.note)}</small></span><span><b>${money(f.amount, f.currency)}</b><br>${emailLinkBtn(f.itemId)}</span></div>`).join("")}</div>` : ""}
    <div class="card"><h2>Linked emails (${linked.length})</h2><div class="list">${linked.map(itemRow).join("") || '<p class="muted">No linked emails yet.</p>'}</div></div>`);
}

async function openFile(btn) {
  const { path, mime, name } = btn.dataset;
  if (state.meta.demo) { toast("Demo data has no real files. Connect GitHub to open attachments."); return; }
  const preview = /pdf|image\//.test(mime) ? window.open("", "_blank") : null;
  btn.disabled = true; const label = btn.textContent; btn.textContent = "…";
  try {
    const blob = await fetchFileBlob(state.settings, path, mime);
    const url = URL.createObjectURL(blob);
    if (preview) { preview.location.href = url; }
    else { const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); }
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  } catch (e) { preview?.close(); toast(e.message); }
  finally { btn.disabled = false; btn.textContent = label; }
}

/* ---------- Ask ---------- */
async function ask(q) {
  q = q.trim();
  if (!q || state.asking || !state.catalog) return;
  state.chat.push({ me: true, text: q });
  const local = askLocal(q, state.catalog);
  if (state.settings.aiKey) {
    state.asking = true; render();
    try {
      const text = await askLiveAI(state.settings, q, buildAIContext(q, state.catalog));
      state.chat.push({ text, items: local.items, engine: state.settings.aiModel });
    } catch (e) {
      state.chat.push({ text: `${local.answer}\n\n(Live AI unavailable: ${e.message})`, items: local.items, actions: local.actions, engine: "offline fallback" });
    }
    state.asking = false;
  } else {
    state.chat.push({ text: local.answer, items: local.items, actions: local.actions, engine: "offline assistant" });
  }
  render();
  window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
}

/* ---------- settings actions ---------- */
function readSettings() {
  const v = (id) => ($(id)?.value ?? "").trim();
  return {
    ...state.settings,
    owner: v("#s-owner") || DEFAULTS.owner, repo: v("#s-repo") || DEFAULTS.repo,
    branch: v("#s-branch") || DEFAULTS.branch, path: v("#s-path") || DEFAULTS.path,
    token: v("#s-token").replace(/\s+/g, ""),
  };
}

/* ---------- events ---------- */
document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-act]");
  if (!el) return;
  const act = el.dataset.act;
  if (act === "close-sheet") closeSheet();
  else if (act === "refresh") pull({ manual: true });
  else if (act === "demo") loadDemo();
  else if (act === "item") itemSheet(el.dataset.id);
  else if (act === "property") propertySheet(el.dataset.id);
  else if (act === "room") roomSheet(el.dataset.id);
  else if (act === "ptab") { state.portfolioTab = el.dataset.tab; state.portfolioQuery = ""; render(); }
  else if (act === "goto") {
    if (el.dataset.tab) { state.portfolioTab = el.dataset.tab; state.portfolioQuery = ""; }
    if (el.dataset.cat) state.inbox.cat = el.dataset.cat;
    closeSheet();
    location.hash = el.dataset.href;
    render(); // in case the hash doesn't change (already on that route) hashchange won't fire
    window.scrollTo(0, 0);
  }
  else if (act === "cat") { state.inbox.cat = el.dataset.cat; render(); }
  else if (act === "suggest") ask(el.dataset.q);
  else if (act === "open-file") openFile(el);
  else if (act === "save-pull") {
    state.settings = readSettings(); await persistSettings();
    state.meta.etag = null; state.meta.demo = false; await pull({ manual: true });
    if (!state.error && state.catalog) location.hash = "#/";
  } else if (act === "save-ai") {
    const v = (id) => ($(id)?.value ?? "").trim();
    state.settings = { ...state.settings, aiKey: v("#s-aikey"), aiBase: v("#s-aibase") || DEFAULTS.aiBase, aiModel: v("#s-aimodel") || DEFAULTS.aiModel };
    await persistSettings(); toast(state.settings.aiKey ? "Live AI enabled." : "Using offline assistant.");
  } else if (act === "test") {
    const out = $("#test-result"); out.textContent = "Testing…";
    try {
      const r = await testConnection(readSettings());
      out.innerHTML = r.private
        ? `<span class="chip ok">Connected</span> ${esc(r.fullName)} is private ✔`
        : `<span class="chip bad">Warning</span> ${esc(r.fullName)} is PUBLIC — make it private on GitHub.`;
    } catch (e) { out.innerHTML = `<span class="chip bad">Failed</span> ${esc(e.message)}`; }
  } else if (act === "clear") {
    if (!confirm("Remove the catalog, token and AI key from this device?")) return;
    Object.values(LS).forEach((k) => localStorage.removeItem(k));
    lock("Everything was removed from this device. Sign in to start fresh.");
  } else if (act === "lock") lock();
});
document.addEventListener("input", (ev) => {
  if (ev.target.id === "q") { state.inbox.q = ev.target.value; $("#inbox-list").innerHTML = inboxList(); }
  if (ev.target.id === "ptab-q") { state.portfolioQuery = ev.target.value; $("#ptab-body").innerHTML = portfolioBody(); }
});
document.addEventListener("submit", (ev) => {
  if (ev.target.id === "loginform") {
    ev.preventDefault();
    tryLogin($("#l-user").value, $("#l-pass").value);
    return;
  }
  if (ev.target.id === "askform") { ev.preventDefault(); const i = $("#askq"); const q = i.value; i.value = ""; ask(q); }
});
document.addEventListener("keydown", (ev) => { if (ev.key === "Escape") closeSheet(); });
window.addEventListener("hashchange", () => { closeSheet(); render(); window.scrollTo(0, 0); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
  if (!vaultKey) return;
  if (hiddenAt && Date.now() - hiddenAt > AUTO_LOCK_MS) { hiddenAt = 0; lock("Locked after 5 minutes away."); return; }
  hiddenAt = 0;
  if (!state.settings.token || state.meta.demo) return;
  if (Date.now() - new Date(state.meta.checkedAt || 0).getTime() > 10 * 60 * 1000) pull();
});

/* ---------- boot ---------- */
render(); // shows the login screen until unlocked
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
