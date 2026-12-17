/**
 * Pure logic for the HiMark Property Logs app (no DOM) so it can be unit-tested in Node.
 */

export const CATEGORIES = [
  { id: "rent", title: "Rent", color: "#f29e2e" },
  { id: "inspections", title: "Inspections", color: "#60a5fa" },
  { id: "maintenance", title: "Maintenance", color: "#f97316" },
  { id: "finance", title: "Finance", color: "#33b39e" },
  { id: "tenancy", title: "Tenancy", color: "#a78bfa" },
  { id: "compliance", title: "Compliance", color: "#22c55e" },
  { id: "media", title: "Media", color: "#ec4899" },
  { id: "correspondence", title: "Correspondence", color: "#94a3b8" },
];

export const catMeta = (id) =>
  CATEGORIES.find((c) => c.id === id) || { id, title: id, color: "#94a3b8" };

export function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
  );
}

export function money(n, cur = "AUD") {
  if (n == null || Number.isNaN(Number(n))) return "—";
  return new Intl.NumberFormat("en-AU", { style: "currency", currency: cur || "AUD" }).format(Number(n));
}

export function bytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function fmtDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" });
}

export function timeAgo(iso, now = Date.now()) {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "never";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function validateCatalog(c) {
  if (!c || typeof c !== "object") throw new Error("Catalog is not a JSON object");
  if (!Array.isArray(c.items)) throw new Error("Catalog has no items list");
  c.stats = c.stats || { byCategory: {}, byMonth: {}, attachmentBytes: 0, totalItems: c.items.length };
  c.portfolio = c.portfolio || { properties: [], rooms: [], rentLedger: [], billsLedger: [], insights: [] };
  for (const k of ["properties", "rooms", "rentLedger", "billsLedger", "insights"]) c.portfolio[k] = c.portfolio[k] || [];
  for (const i of c.items) {
    i.attachments = i.attachments || [];
    i.labels = i.labels || [];
    i.title = i.title || "(no subject)";
    i.summary = i.summary || "";
    i.property = i.property || "Unspecified property";
  }
  return c;
}

export function kpis(c) {
  const rooms = c.portfolio.rooms;
  const weeklyRent = rooms.reduce((s, r) => s + (Number(r.weeklyRent) || 0), 0);
  const fortnightlyRent = rooms.reduce((s, r) => s + (Number(r.fortnightlyRent) || 0), 0);
  const attachments = c.items.reduce((s, i) => s + i.attachments.length, 0);
  const bills = c.portfolio.billsLedger || [];
  return {
    items: c.items.length,
    properties: c.portfolio.properties.length,
    rooms: rooms.length,
    occupied: rooms.filter((r) => r.status === "occupied").length,
    vacant: rooms.filter((r) => r.status === "vacant").length,
    weeklyRent,
    fortnightlyRent,
    attachments,
    attachmentBytes: c.stats.attachmentBytes || 0,
    unpaid: c.portfolio.rentLedger.filter((l) => l.paid === false).length,
    maintenance: c.items.filter((i) => i.category === "maintenance").length,
    billsOutstanding: bills.filter((b) => b.reconciled === "outstanding").length,
    billsOutstandingTotal: bills.filter((b) => b.reconciled === "outstanding").reduce((s, b) => s + (Number(b.amount) || 0), 0),
  };
}

/** Rooms joined with their property name, numbered first (Room 1..9), for a tenant overview. */
export function roomsOverview(c) {
  const byId = Object.fromEntries(c.portfolio.properties.map((p) => [p.id, p]));
  return c.portfolio.rooms.map((r) => ({ ...r, propertyName: byId[r.propertyId]?.name || "Unspecified property" }));
}

/** Rent ledger grouped per room (newest first) with a running balance of unpaid amounts. */
export function rentLedgerByRoom(c) {
  const byId = Object.fromEntries(c.portfolio.properties.map((p) => [p.id, p]));
  const rooms = roomsOverview(c);
  const byRoom = Object.fromEntries(rooms.map((r) => [r.id, r]));
  const groups = new Map();
  for (const l of c.portfolio.rentLedger) {
    const key = l.roomId || `property:${l.propertyId}`;
    if (!groups.has(key)) {
      const r = l.roomId ? byRoom[l.roomId] : null;
      groups.set(key, {
        key,
        room: r || null,
        propertyName: r?.propertyName || byId[l.propertyId]?.name || "Unspecified property",
        entries: [],
        balanceDue: 0,
      });
    }
    groups.get(key).entries.push(l);
  }
  for (const g of groups.values()) {
    g.entries.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    g.balanceDue = g.entries.filter((l) => l.paid === false).reduce((s, l) => s + (Number(l.amount) || 0), 0);
  }
  return [...groups.values()].sort((a, b) => {
    const an = a.room?.number, bn = b.room?.number;
    if (a.propertyName !== b.propertyName) return a.propertyName.localeCompare(b.propertyName);
    if (an != null && bn != null && an !== bn) return an - bn;
    return String(a.room?.label || "").localeCompare(b.room?.label || "");
  });
}

/** Bills & expenses with reconciliation status, plus running totals for a statement view. */
export function billsSummary(c) {
  const byId = Object.fromEntries(c.portfolio.properties.map((p) => [p.id, p]));
  const bills = (c.portfolio.billsLedger || []).map((b) => ({ ...b, propertyName: byId[b.propertyId]?.name || "Unspecified property" }));
  const totals = bills.reduce(
    (s, b) => {
      const amt = Number(b.amount) || 0;
      s.total += amt;
      if (b.reconciled === "reconciled") s.reconciled += amt;
      else if (b.reconciled === "outstanding") s.outstanding += amt;
      else s.pending += amt;
      return s;
    },
    { total: 0, reconciled: 0, outstanding: 0, pending: 0 }
  );
  return { bills, totals };
}

/** Last `n` months ending at the newest month in the data (gaps filled with 0). */
export function monthSeries(c, n = 12) {
  const keys = Object.keys(c.stats.byMonth || {}).sort();
  if (!keys.length) return [];
  const [y, m] = keys[keys.length - 1].split("-").map(Number);
  const out = [];
  for (let k = n - 1; k >= 0; k--) {
    const d = new Date(Date.UTC(y, m - 1 - k, 1));
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    out.push({ key, value: c.stats.byMonth[key] || 0 });
  }
  return out;
}

export function categoryCounts(c) {
  const by = {};
  for (const i of c.items) by[i.category] = (by[i.category] || 0) + 1;
  return CATEGORIES.map((m) => ({ ...m, count: by[m.id] || 0 })).concat(
    Object.keys(by)
      .filter((k) => !CATEGORIES.some((m) => m.id === k))
      .map((k) => ({ id: k, title: k, color: "#94a3b8", count: by[k] }))
  );
}

export function filterItems(items, { q = "", category = "all" } = {}) {
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  return items
    .filter((i) => category === "all" || i.category === category)
    .filter((i) => {
      if (!terms.length) return true;
      const hay = `${i.title} ${i.property} ${i.summary} ${i.category} ${(i.attachments || []).map((a) => a.name).join(" ")}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    })
    .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
}

export function itemsForProperty(c, property) {
  const name = String(property.name || "").toLowerCase();
  return c.items
    .filter(
      (i) =>
        String(i.enrichment?.propertyName || i.property || "").toLowerCase() === name ||
        String(i.property || "").toLowerCase() === name
    )
    .sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)));
}

const STOP = new Set(
  "the a an and or of to in on for with is are was were what which who whom how many much any all show me my tell about from this that do does did there have has had at by be it its can you please give list find".split(
    " "
  )
);

function tokens(q) {
  return String(q)
    .toLowerCase()
    .replace(/[^a-z0-9$/\- ]+/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 2 && !STOP.has(t));
}

export function searchItems(c, question, limit = 5) {
  const terms = tokens(question);
  if (!terms.length) return [];
  const scored = c.items
    .map((i) => {
      const title = i.title.toLowerCase();
      const prop = String(i.property).toLowerCase();
      const body = `${i.summary} ${(i.attachments || []).map((a) => a.name).join(" ")}`.toLowerCase();
      let s = 0;
      for (const t of terms) {
        if (title.includes(t)) s += 3;
        if (prop.includes(t)) s += 3;
        if (body.includes(t)) s += 1;
      }
      return { i, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || String(b.i.receivedAt).localeCompare(String(a.i.receivedAt)));
  return scored.slice(0, limit).map((x) => x.i);
}

const latest = (arr, n = 5) =>
  [...arr].sort((a, b) => String(b.receivedAt || b.at).localeCompare(String(a.receivedAt || a.at))).slice(0, n);

/** Offline assistant: intent rules + retrieval over the catalog. Never needs a network. */
export function askLocal(question, c) {
  const q = String(question || "").toLowerCase();
  const k = kpis(c);
  const out = { engine: "local", answer: "", items: [], actions: [] };

  if (/\b(overdue|arrears|unpaid|owing|late|behind)\b/.test(q)) {
    const open = c.portfolio.rentLedger.filter((l) => l.paid === false);
    const arrears = c.items.filter((i) => /arrears|overdue|unpaid|late rent/i.test(`${i.title} ${i.summary}`));
    out.items = latest(arrears, 6);
    out.answer = open.length || arrears.length
      ? `${open.length} ledger entr${open.length === 1 ? "y is" : "ies are"} flagged unpaid and ${arrears.length} email${arrears.length === 1 ? "" : "s"} mention arrears or overdue rent.`
      : "Nothing is flagged unpaid or overdue in the synced mail.";
    out.actions = ["Open Portfolio → Ledger", "Filter Inbox by Rent"];
    return out;
  }

  if (/\b(vacan|occup|rooms?\b|units?\b|beds?\b)/.test(q)) {
    const rooms = c.portfolio.rooms;
    const rented = rooms.filter((r) => r.weeklyRent != null);
    out.answer = rooms.length
      ? `${rooms.length} room${rooms.length === 1 ? "" : "s"} across ${k.properties} propert${k.properties === 1 ? "y" : "ies"}: ${k.occupied} occupied, ${k.vacant} vacant. ${rented.length ? `Mapped weekly rent totals ${money(k.weeklyRent)}.` : ""}`
      : "No rooms have been detected yet. Rooms appear when emails mention a Unit/Room number; adding an AI key in Settings improves this.";
    out.actions = ["Open Portfolio → Rooms"];
    return out;
  }

  if (/\b(maintenance|repair|broken|leak|lock|plumb|electric|fix|urgent)/.test(q)) {
    const m = c.items.filter((i) => i.category === "maintenance");
    out.items = latest(m, 6);
    out.answer = m.length
      ? `${m.length} maintenance thread${m.length === 1 ? "" : "s"} in the catalog. Most recent shown below.`
      : "No maintenance emails in the synced mail.";
    return out;
  }

  const catHit = [
    ["inspections", /\binspect/],
    ["compliance", /\b(complian|certificate|smoke|safety|gas\b)/],
    ["tenancy", /\b(tenanc|lease|tenant|renewal|bond)/],
    ["finance", /\b(financ|statement|invoice|disburse|income|expense|owner)/],
    ["rent", /\b(rent|payment|receipt)/],
    ["media", /\b(photo|image|picture|media)/],
  ].find(([, re]) => re.test(q));
  if (catHit) {
    const list = c.items.filter((i) => i.category === catHit[0]);
    out.items = latest(list, 6);
    out.answer = `${list.length} ${catMeta(catHit[0]).title.toLowerCase()} item${list.length === 1 ? "" : "s"} in the catalog.`;
    if (catHit[0] === "finance" || catHit[0] === "rent") {
      const pay = c.portfolio.rentLedger.filter((l) => l.amount != null);
      if (pay.length) out.answer += ` ${pay.length} have a detected amount.`;
    }
    return out;
  }

  if (/\b(how many|count|total|summary|overview|status|everything|stats)\b/.test(q) && !searchItems(c, q, 1).length) {
    out.answer = `${k.items} emails catalogued, ${k.properties} propert${k.properties === 1 ? "y" : "ies"}, ${k.rooms} room${k.rooms === 1 ? "" : "s"}, ${k.attachments} file${k.attachments === 1 ? "" : "s"} (${bytes(k.attachmentBytes)}). ${k.unpaid} unpaid flag${k.unpaid === 1 ? "" : "s"}, ${k.maintenance} maintenance thread${k.maintenance === 1 ? "" : "s"}.`;
    return out;
  }

  const hits = searchItems(c, question, 6);
  if (hits.length) {
    out.items = hits;
    out.answer = `Found ${hits.length} matching item${hits.length === 1 ? "" : "s"}.`;
    return out;
  }

  out.answer = `I couldn't match that. I'm tracking ${k.items} emails, ${k.properties} propert${k.properties === 1 ? "y" : "ies"} and ${k.rooms} room${k.rooms === 1 ? "" : "s"}. Try a property name, "maintenance", "rent arrears" or "statements".`;
  return out;
}

/** Compact context for an optional live AI model. */
export function buildAIContext(question, c) {
  const k = kpis(c);
  return {
    totals: k,
    byCategory: c.stats.byCategory,
    properties: c.portfolio.properties.slice(0, 40).map((p) => ({ name: p.name, rooms: p.roomCount, maintenance: p.openMaintenance, rent: p.rentStatus })),
    rooms: c.portfolio.rooms.slice(0, 60),
    unpaid: c.portfolio.rentLedger.filter((l) => l.paid === false).slice(0, 20),
    relevant: searchItems(c, question, 8).map((i) => ({ date: i.receivedAt, category: i.category, title: i.title, property: i.property, summary: i.summary })),
    recent: latest(c.items, 8).map((i) => ({ date: i.receivedAt, category: i.category, title: i.title, property: i.property })),
  };
}
