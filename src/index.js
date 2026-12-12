// Saskatoon outage map — better front end on the City's own data feed.
// Upstream: POST https://outages.saskatoon.ca/Outages/Home/UpdatePushpin
//   (no params = current, ?M=s = scheduled, ?M=t = last 24 hours)
// Returns XML <NewDataSet><OMSCASES>…</OMSCASES></NewDataSet>, no auth.
// Deploy on any route you like, e.g. example.com/outages*
// from anywhere on the main site.

const UPSTREAM = "https://outages.saskatoon.ca/Outages/Home/UpdatePushpin";
const MODES = { current: "", scheduled: "?M=s", last24: "?M=t" };

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, "&");
}

function field(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? decodeEntities(m[1].trim()) : "";
}

function statusOf(planned, caseStat, workStat) {
  // Mirrors the City's own jOutageMap_Google_Map.js logic.
  if (caseStat === 1) {
    if (planned === 0) return "unverified";
    if (planned <= 2) return "scheduled";
    return "unknown";
  }
  if (caseStat === 5) return "momentary";
  if (workStat >= 3) return "restored";
  if (caseStat === 3) return "closed";
  return planned > 0 ? "planned" : "unplanned";
}

function parseCases(xml) {
  const cases = [];
  const blocks = xml.match(/<OMSCASES>[\s\S]*?<\/OMSCASES>/g) || [];
  for (const b of blocks) {
    const planned = parseInt(field(b, "PLANNED") || "0", 10);
    const caseStat = parseInt(field(b, "CASESTAT") || "0", 10);
    const workStat = parseInt(field(b, "WORKSTAT") || "0", 10);
    const coords = field(b, "COORDLIST")
      .split(",").map(Number).filter((n) => Number.isFinite(n));
    const polygon = [];
    for (let i = 0; i + 1 < coords.length; i += 2) polygon.push([coords[i], coords[i + 1]]);
    cases.push({
      serial: field(b, "SERIAL").replace(/^\*/, ""),
      desc: field(b, "DESC"),
      notes: field(b, "NOTES"),
      planned,
      status: statusOf(planned, caseStat, workStat),
      lat: parseFloat(field(b, "AVGLAT")),
      lng: parseFloat(field(b, "AVGLONG")),
      outTime: field(b, "OUTTIME"),
      initCust: parseInt(field(b, "INITCUST") || "0", 10) || 0,
      curCust: parseInt(field(b, "CURCUST") || "0", 10) || 0,
      restoreTime: field(b, "RESTORETIM"),
      cause: field(b, "DESC_CAUSE"),
      message: field(b, "PUBLICMSG"),
      polygon,
    });
  }
  return cases;
}

async function api(mode) {
  const res = await fetch(UPSTREAM + (MODES[mode] ?? ""), {
    method: "POST",
    headers: { "Content-Length": "0", "User-Agent": "saskatoon-outage-map (open-source front end)" },
    cf: { cacheTtl: 30, cacheEverything: true },
  });
  if (!res.ok) {
    return new Response(JSON.stringify({ error: `upstream ${res.status}` }), {
      status: 502, headers: { "Content-Type": "application/json" },
    });
  }
  const xml = await res.text();
  const cases = parseCases(xml);
  const body = JSON.stringify({
    mode,
    fetchedAt: new Date().toISOString(),
    totals: {
      outages: cases.length,
      customersAffected: cases.reduce((a, c) => a + c.initCust, 0),
      customersStillOut: cases.reduce((a, c) => a + c.curCust, 0),
    },
    cases,
  });
  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=30",
    },
  });
}

async function parcels(mode, serial) {
  const res = await fetch(UPSTREAM + (MODES[mode] ?? ""), {
    method: "POST", headers: { "Content-Length": "0" },
    cf: { cacheTtl: 30, cacheEverything: true },
  });
  const cases = parseCases(await res.text());
  const c = cases.find((x) => x.serial === serial);
  if (!c || c.polygon.length < 3)
    return new Response(JSON.stringify({ error: "case not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  const rings = [c.polygon.map(([lat, lng]) => [lng, lat])];
  const body = new URLSearchParams({
    geometry: JSON.stringify({ rings, spatialReference: { wkid: 4326 } }),
    geometryType: "esriGeometryPolygon",
    spatialRel: "esriSpatialRelIntersects",
    outFields: "FullAddress,StreetName,StreetNumber,StreetSuff,StreetPostDir",
    returnGeometry: "false", f: "json", resultRecordCount: "4000",
  });
  const r = await fetch("https://gisext.saskatoon.ca/arcgisod/rest/services/OD/LandSurface/MapServer/1/query", {
    method: "POST", body,
    headers: { "User-Agent": "Mozilla/5.0 (saskatoon-outage-map)" },
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  const d = await r.json();
  const feats = (d.features || []).map((f) => f.attributes);
  const streets = {};
  for (const a of feats) {
    const key = [a.StreetName, a.StreetSuff, a.StreetPostDir].filter(Boolean).join(" ");
    if (!streets[key]) streets[key] = { street: key, parcels: 0, min: Infinity, max: -Infinity };
    const st = streets[key];
    st.parcels++;
    const n = parseInt(a.StreetNumber, 10);
    if (Number.isFinite(n)) { st.min = Math.min(st.min, n); st.max = Math.max(st.max, n); }
  }
  return new Response(JSON.stringify({
    serial, desc: c.desc, customersStillOut: c.curCust, customersAffected: c.initCust,
    parcelsInPolygon: feats.length,
    streets: Object.values(streets).sort((a, b) => b.parcels - a.parcels),
  }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
}

async function ipHash(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + ":outages"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
async function submitReport(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
  const lat = Math.round(+body.lat * 10000) / 10000;
  const lng = Math.round(+body.lng * 10000) / 10000;
  const kind = ["out", "back", "light"].includes(body.kind) ? body.kind : null;
  if (!kind || !Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < 52.0 || lat > 52.3 || lng < -106.9 || lng > -106.4)
    return json({ error: "outside Saskatoon or bad kind" }, 400);
  const hash = await ipHash(request);
  const gate = await env.REPORTS.get("gate:" + hash, "json");
  if (gate && gate.until > Date.now()) {
    const wait = Math.max(1, Math.ceil((gate.until - Date.now()) / 1000));
    return json({ error: "Slow mode is on — you already reported recently. You can report again in " + wait + "s.", retryAfterSec: wait }, 429);
  }
  const now = Date.now();
  await env.REPORTS.put("gate:" + hash, JSON.stringify({ until: Date.now() + 60000 }), { expirationTtl: 120 });
  await env.REPORTS.put("report:" + hash,
    JSON.stringify({ lat, lng, kind, ts: now }), { expirationTtl: 21600 });
  return json({ ok: true });
}
async function listReports(env) {
  const list = await env.REPORTS.list({ prefix: "report:", limit: 500 });
  const reports = [];
  for (const k of list.keys) {
    const v = await env.REPORTS.get(k.name);
    if (v) reports.push(JSON.parse(v));
  }
  return json({ reports: reports.sort((a, b) => b.ts - a.ts) });
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

async function submitFeedback(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
  const text = String(body.text || "").trim().slice(0, 1000);
  if (text.length < 3) return json({ error: "feedback too short" }, 400);
  const hash = await ipHash(request);
  if (await env.REPORTS.get("fbgate:" + hash))
    return json({ error: "one feedback per IP per hour" }, 429);
  await env.REPORTS.put("fbgate:" + hash, "1", { expirationTtl: 3600 });
  await env.REPORTS.put("feedback:" + Date.now() + ":" + hash,
    JSON.stringify({ text, ts: Date.now() }));
  return json({ ok: true });
}

async function history(env, serial) {
  const entry = await env.REPORTS.get("case:" + serial, "json");
  if (!entry) return json({ error: "no history yet (archiving started recently)" }, 404);
  return json(entry);
}
async function stats(env) {
  const list = await env.REPORTS.list({ prefix: "case:", limit: 1000 });
  const done = [];
  for (const k of list.keys) {
    const e = await env.REPORTS.get(k.name, "json");
    if (e && e.restoredAt && e.history.length) {
      const start = e.history[0].ts;
      done.push({ serial: e.serial, desc: e.desc, durationMin: Math.round((e.restoredAt - start) / 60000),
        maxOut: Math.max(...e.history.map(h => h.initCust)), cause: e.history[0].cause });
    }
  }
  const durations = done.map(d => d.durationMin).sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor(durations.length / 2)] : null;
  return json({ restoredCases: done.length, medianDurationMin: median, cases: done.slice(-50) });
}

export default {
  async scheduled(event, env) {
    const res = await fetch(UPSTREAM, { method: "POST", headers: { "Content-Length": "0" } });
    const cases = parseCases(await res.text());
    const now = Date.now();
    for (const c of cases) {
      const key = "case:" + c.serial;
      const prev = await env.REPORTS.get(key, "json");
      const entry = prev || { serial: c.serial, desc: c.desc, firstSeen: now, history: [] };
      const last = entry.history[entry.history.length - 1];
      if (!last || last.curCust !== c.curCust || last.status !== c.status) {
        entry.history.push({ ts: now, curCust: c.curCust, initCust: c.initCust, status: c.status, cause: c.cause, outTime: c.outTime, restoreTime: c.restoreTime });
      }
      entry.lastSeen = now; entry.desc = c.desc;
      if (c.curCust === 0 && !entry.restoredAt) entry.restoredAt = now;
      await env.REPORTS.put(key, JSON.stringify(entry), { expirationTtl: 86400 * 90 });
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/outages/report" && request.method === "POST") return submitReport(request, env);
    if (url.pathname === "/outages/reports") return listReports(env);
    if (url.pathname === "/outages/feedback" && request.method === "POST") return submitFeedback(request, env);
    if (url.pathname === "/outages/history") return history(env, url.searchParams.get("serial") || "");
    if (url.pathname === "/outages/stats") return stats(env);
    if (url.pathname === "/outages/parcels") {
      return parcels(url.searchParams.get("mode") || "current", url.searchParams.get("serial") || "");
    }
    if (url.pathname === "/outages/api") {
      return api(url.searchParams.get("mode") || "current");
    }
    if (url.pathname === "/outages" || url.pathname === "/outages/") {
      return new Response(PAGE, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Robots-Tag": "noindex, nofollow",
        },
      });
    }
    return new Response("Not found", { status: 404 });
  },
};

const PAGE = `<!doctype html>
<html lang="en-CA">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Is your power out in Saskatoon? Check your address, see how many neighbours are still out, and report power on or off.">
<meta property="og:type" content="website">
<meta property="og:title" content="Saskatoon Outages — is your power out?">
<meta property="og:description" content="Check your address, see who is still out, and report power on or off. A clearer map of the City of Saskatoon's outage data.">
<meta property="og:image" content="https://raw.githubusercontent.com/pauljones0/saskatoon-outage-map/main/docs/map.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Saskatoon Outages — is your power out?">
<meta name="twitter:description" content="Check your address, see who is still out, and report power on or off.">
<meta name="twitter:image" content="https://raw.githubusercontent.com/pauljones0/saskatoon-outage-map/main/docs/map.png">
<meta name="theme-color" content="#0d1117">
<meta name="robots" content="noindex, nofollow">
<title>Saskatoon Outages</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
  :root { color-scheme: dark; --bg:#0c0f14; --panel:#12161e; --line:#232b38; --text:#e8ecf2; --dim:#8d99ab; }
  * { box-sizing:border-box; }
  body { margin:0; font:15px/1.45 system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); }
  header { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem 1.4rem; padding:.65rem 1rem;
           background:var(--panel); border-bottom:1px solid var(--line); }
  header h1 { font-size:1.1rem; margin:0; letter-spacing:.01em; }
  .stat b { font-size:1.35rem; font-variant-numeric:tabular-nums; }
  .stat span { color:var(--dim); font-size:.72rem; text-transform:uppercase; letter-spacing:.06em; }
  .stat.hot b { color:#f87171; }
  #updated { margin-left:auto; color:var(--dim); font-size:.82rem; }
  .toolbar { display:flex; flex-wrap:wrap; gap:.45rem; align-items:center; position:relative; z-index:1200; padding:.5rem 1rem;
             background:var(--panel); border-bottom:1px solid var(--line); }
  .toolbar button, .toolbar input { font:inherit; border-radius:999px; border:1px solid #2e3949;
    background:#1a212d; color:var(--text); padding:.34rem .95rem; }
  .toolbar button { cursor:pointer; }
  .toolbar button[aria-pressed="true"] { background:#2563eb; border-color:#2563eb; color:#fff; }
  .toolbar form { display:flex; gap:.45rem; flex:1 1 260px; }
  .toolbar input { flex:1; min-width:0; font-size:1rem; padding:.5rem 1rem; }
  .seg { display:flex; background:#1a212d; border:1px solid #2e3949; border-radius:999px; padding:2px; }
  .seg button { border:none; background:transparent; padding:.3rem .8rem; }
  .seg button[aria-pressed="true"] { background:#2563eb; color:#fff; }
  .primary { background:#b45309 !important; border-color:#b45309 !important; color:#fff !important; font-weight:700; }
  .menu-wrap { position:relative; }
  .menu { position:absolute; left:0; top:calc(100% + 6px); z-index:900; display:flex; flex-direction:column;
          gap:.3rem; background:var(--panel); border:1px solid var(--line); border-radius:14px;
          padding:.5rem; box-shadow:0 12px 40px rgba(0,0,0,.6); min-width:210px; max-width:calc(100vw - 24px); }
  .menu[hidden] { display:none; }
  .menu button { text-align:left; border:none; background:transparent; border-radius:10px; padding:.55rem .7rem; }
  .menu button:hover, .menu button[aria-pressed="true"] { background:rgba(255,255,255,.09); }
  .menu { background:rgba(22,28,38,.82); backdrop-filter:blur(14px) saturate(1.4);
          border:1px solid rgba(255,255,255,.10); border-radius:16px; padding:.35rem; }
  .leaflet-bar { border:none !important; border-radius:12px !important; overflow:hidden;
          box-shadow:0 4px 18px rgba(0,0,0,.5) !important; }
  .leaflet-bar a { background:rgba(22,28,38,.82) !important; color:#e6edf3 !important;
          backdrop-filter:blur(14px); border:none !important; width:36px !important; height:36px !important;
          line-height:36px !important; font-size:18px !important; }
  .leaflet-bar a:first-child { border-bottom:1px solid rgba(255,255,255,.12) !important; }
  .leaflet-control-attribution { background:rgba(13,17,23,.7) !important; color:#8b98a9 !important; font-size:10px !important; }
  .leaflet-control-attribution a { color:#8b98a9 !important; }
  .menu-note { font-size:.78rem; color:var(--dim); padding:.2rem .4rem; }
  dialog { background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:18px;
           padding:1.2rem; width:min(480px, calc(100vw - 32px)); box-shadow:0 24px 80px rgba(0,0,0,.7); }
  dialog::backdrop { background:rgba(0,0,0,.6); backdrop-filter:blur(3px); }
  dialog h2 { margin:0 0 .8rem; font-size:1.1rem; }
  #reset-toast { position:fixed; left:50%; transform:translateX(-50%); bottom:calc(30dvh + 18px); z-index:1100;
    background:rgba(22,28,38,.88); backdrop-filter:blur(14px); color:var(--text);
    border:1px solid rgba(255,255,255,.14); border-radius:999px; padding:.55rem 1.1rem;
    box-shadow:0 10px 34px rgba(0,0,0,.55); font-weight:600; }
  @media (min-width:761px){ #reset-toast { bottom:28px; } }
  dialog textarea { width:100%; box-sizing:border-box; background:#0d1117; color:var(--text);
           border:1px solid #2e3949; border-radius:12px; padding:.7rem; font:inherit; resize:vertical; }
  .dialog-actions { display:flex; justify-content:flex-end; gap:.5rem; margin-top:.9rem; }
  #addr-result { width:100%; font-size:.88rem; color:var(--dim); }
  #addr-result b { color:var(--text); }
  main { display:grid; grid-template-columns:360px 1fr; height:calc(100dvh - 132px); }
  #list { overflow-y:auto; border-right:1px solid var(--line); }
  #map { height:100%; background:var(--bg); }
  .group { padding:.55rem 1rem .3rem; font-size:.74rem; font-weight:700; letter-spacing:.07em;
           text-transform:uppercase; color:var(--dim); position:sticky; top:0; background:var(--bg); }
  .card { padding:.65rem 1rem; border-bottom:1px solid #171e29; cursor:pointer; border-left:4px solid transparent; }
  .card:hover, .card.active { background:#161d29; }
  .card h2 { font-size:.95rem; margin:0 0 .2rem; display:flex; gap:.5rem; align-items:center; flex-wrap:wrap; }
  .pill { font-size:.66rem; font-weight:800; text-transform:uppercase; letter-spacing:.05em;
          padding:.12rem .5rem; border-radius:999px; color:#0b0e13; }
  .feeder { font-family:ui-monospace,monospace; font-size:.8rem; color:#c4cfdd; }
  .meta { color:#a7b3c4; font-size:.86rem; }
  .meta b { color:var(--text); }
  .empty { padding:2.5rem 1rem; color:var(--dim); text-align:center; }
  footer { padding:.4rem 1rem; color:#66738a; font-size:.78rem; background:var(--panel); }
  footer a { color:#93a1b3; }
  .legend { background:rgba(18,22,30,.92); border:1px solid var(--line); border-radius:10px;
            padding:.55rem .8rem; font-size:.8rem; line-height:1.7; color:var(--text); }
  .legend i { display:inline-block; width:12px; height:12px; border-radius:3px; margin-right:.45rem; vertical-align:-1px; }
  .leaflet-popup-content { font:14px/1.5 system-ui,sans-serif; }
  @media (max-width:760px) {
    header { padding:.5rem .8rem; gap:.2rem .9rem; }
    header h1 { font-size:1rem; width:100%; }
    .stat b { font-size:1.1rem; }
    #updated { font-size:.75rem; }
    .toolbar { padding:.5rem .8rem; }
    .toolbar form { flex:1 1 100%; }
    .toolbar button { padding:.4rem .85rem; font-size:.92rem; }
    main { height:calc(100dvh - 168px) !important; }
    .menu { position:fixed; left:12px; right:12px; top:178px; min-width:0; }
    .menu button { padding:.7rem .9rem; font-size:1rem; }
    main { display:block; position:relative; height:calc(100dvh - 128px); }
    #map { position:absolute; inset:0; height:100%; }
    #list { position:absolute; left:0; right:0; bottom:0; max-height:30dvh; overflow-y:auto;
            background:var(--bg); border-top:2px solid var(--line); border-radius:16px 16px 0 0;
            box-shadow:0 -8px 30px rgba(0,0,0,.55); transition:max-height .25s ease; z-index:600; }
    #list.expanded { max-height:82dvh; }
    #list.collapsed { max-height:52px; overflow:hidden; }
    #list::before { content:""; display:block; width:44px; height:5px; border-radius:999px;
            background:#3a4658; margin:.5rem auto .2rem; position:sticky; top:.5rem; z-index:2; }
    .legend { display:none; }
    .legend { font-size:.72rem; padding:.4rem .6rem; line-height:1.55; }
    .card { padding:.6rem .8rem; }
    footer { font-size:.72rem; }
  }
</style>
</head>
<body>
<header>
  <h1>Saskatoon Outages</h1>
  <div class="stat"><b id="s-outages">–</b> <span>cases</span></div>
  <div class="stat hot"><b id="s-still">–</b> <span>customers still out</span></div>
  <div class="stat"><b id="s-affected">–</b> <span>affected</span></div>
  <div id="updated"></div>
</header>
<div class="toolbar">
  <form id="addr-form">
    <input id="addr" type="search" placeholder="Enter your address…" autocomplete="street-address">
    <button type="submit">Check</button>
    <button type="button" id="addr-locate" title="Use my location" aria-label="Use my location">◎</button>
  </form>
  <div class="seg" role="group" aria-label="Which outages to show">
    <button data-mode="current" aria-pressed="true">Current</button>
    <button data-mode="scheduled" aria-pressed="false">Scheduled</button>
    <button data-mode="last24" aria-pressed="false">24h</button>
  </div>
  <div class="menu-wrap">
    <button id="report-btn" type="button" class="primary">⚡ Report</button>
    <div class="menu" id="report-menu" hidden>
      <button data-report="out" type="button">⚡ Power is OFF here</button>
      <button data-report="back" type="button">💡 Power is ON here</button>
      <button data-report="light" type="button">🚦 Traffic light is out</button>
      <div class="menu-note" id="report-note">Uses your location, or the address you checked.</div>
    </div>
  </div>
  <div class="menu-wrap">
    <button id="layers-btn" type="button">Layers ▾</button>
    <div class="menu" id="layers-menu" hidden>
      <button id="fit" type="button">⌖&ensp;Zoom map to outages</button>
      <button id="heat" type="button" aria-pressed="false">Estimated dark area</button>
      <button id="auto" type="button" aria-pressed="true">Auto-update: on</button>
      <button id="locate" type="button">◎&ensp;Zoom to my location</button>
      <button id="signals" type="button" aria-pressed="false">🚦&ensp;Traffic lights in outages</button>
    </div>
  </div>
  <button id="feedback-btn" type="button" title="Suggest an improvement to this site">💬</button>
  <div id="addr-result" hidden></div>
<dialog id="feedback-dialog">
  <form method="dialog" id="feedback-form">
    <h2>How could this map be better?</h2>
    <textarea id="feedback-text" rows="5" maxlength="1000" placeholder="What confused you, what's missing, what broke…"></textarea>
    <div class="dialog-actions">
      <button type="button" id="feedback-cancel">Cancel</button>
      <button type="submit" class="primary">Send feedback</button>
    </div>
  </form>
</dialog>
</div>
<button id="reset-toast" type="button" hidden>⌖ Back to outages</button>
<main>
  <section id="list" aria-label="Outage list"></section>
  <section id="map" aria-label="Outage map"></section>
</main>
<footer>Data: City of Saskatoon outage feed (<a href="https://outages.saskatoon.ca/outages/Home/OutageMap">official map</a>), refreshed every minute. Shaded areas are the City's rough outage zones, not exact street boundaries. Unofficial site.</footer>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const map = L.map("map", { preferCanvas:true, zoomControl:false }).setView([52.1332,-106.6700], 12);
L.control.zoom({ position:"topright" }).addTo(map);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
  { attribution:"Esri, HERE, Garmin, OpenStreetMap contributors", maxZoom:16 }).addTo(map);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
  { maxZoom:16 }).addTo(map);
const legend = L.control({ position:"bottomright" });
legend.onAdd = () => { const d = L.DomUtil.create("div","legend");
  d.innerHTML = '<i style="background:#f87171"></i>Still out<br><i style="background:#4ade80"></i>Restored (0 out)<br>' +
    '<i style="background:#fbbf24"></i>Planned / scheduled<br><i style="background:#c084fc"></i>Unverified';
  return d; };
legend.addTo(map);

let layer = L.layerGroup().addTo(map);
let mode = "current", shapes = new Map(), lastCases = [], fittedOnce = false;

function parseCityTime(s) {
  const m = String(s || "").match(/(\\d{4})-(\\d{2})-(\\d{2}) (\\d{1,2}):(\\d{2})\\s*(AM|PM)?/i);
  if (!m) return new Date(s);
  let h = +m[4];
  if (m[6] && m[6].toUpperCase() === "PM" && h < 12) h += 12;
  if (m[6] && m[6].toUpperCase() === "AM" && h === 12) h = 0;
  return new Date(+m[1], +m[2]-1, +m[3], h, +m[5]);
}
function fmtTime(s) {
  if (!s) return "not given";
  const d = parseCityTime(s);
  return isNaN(d) ? s : d.toLocaleString("en-CA",{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
}
function ago(s) {
  const d = parseCityTime(s); if (isNaN(d)) return "";
  const mins = Math.round((Date.now()-d)/60000);
  if (mins < 0){ const a = Math.abs(mins); return "starts in " + (a >= 1440 ? Math.floor(a/1440) + "d " + Math.floor(a%1440/60) + "h" : a >= 60 ? Math.floor(a/60) + "h " + (a%60) + "m" : a + " min"); }
  if (mins < 60) return mins + " min ago";
  return Math.floor(mins/60) + "h " + (mins%60) + "m ago";
}
function esc(s){return String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function feederOf(c){ return (c.desc || "").split("_")[0] || "Unknown area"; }
function isOut(c){ return c.curCust > 0; }
function colorOf(c){
  if (c.status === "scheduled" || c.status === "planned") return "#fbbf24";
  if (c.status === "unverified") return "#c084fc";
  if (!isOut(c)) return "#4ade80";
  return "#f87171";
}
function pointInPolygon(lat, lng, poly){
  let inside = false;
  for (let i=0, j=poly.length-1; i<poly.length; j=i++){
    const [yi,xi] = poly[i], [yj,xj] = poly[j];
    if (((yi>lat) !== (yj>lat)) && (lng < (xj-xi)*(lat-yi)/(yj-yi)+xi)) inside = !inside;
  }
  return inside;
}

async function load(){
  const res = await fetch("/outages/api?mode=" + mode);
  const data = await res.json();
  lastCases = data.cases;
  document.getElementById("s-outages").textContent = data.totals.outages;
  document.getElementById("s-still").textContent = data.totals.customersStillOut.toLocaleString();
  document.getElementById("s-affected").textContent = data.totals.customersAffected.toLocaleString();
  document.getElementById("updated").textContent =
    "Updated " + new Date(data.fetchedAt).toLocaleTimeString("en-CA",{hour:"numeric",minute:"2-digit",second:"2-digit"});

  const cases = [...data.cases].sort((a,b)=>
    feederOf(a).localeCompare(feederOf(b)) ||
    (isOut(b)-isOut(a)) || b.curCust-a.curCust || b.initCust-a.initCust);
  layer.clearLayers(); shapes.clear();
  const list = document.getElementById("list");
  list.innerHTML = cases.length ? "" : '<div class="empty">No outages right now. 🎉</div>';
  let lastGroup = null;

  for (const c of cases){
    const color = colorOf(c), out = isOut(c);
    const popup = "<b>" + esc(c.status) + "</b> · case #" + esc(c.serial) +
      "<br><span style='font-family:monospace'>" + esc(c.desc) + "</span>" +
      "<br>Out since " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
      "<br><b>" + c.curCust.toLocaleString() + "</b> still out of " + c.initCust.toLocaleString() + " affected" +
      "<br>Cause: " + esc(c.cause || "unknown") +
      "<br>Est. restore: " + fmtTime(c.restoreTime) +
      (c.message ? "<br>" + esc(c.message) : "");
    let shape = null;
    if (c.polygon.length >= 3)
      shape = L.polygon(c.polygon, { color, weight: out?2.5:1.5, fillColor:color,
        fillOpacity: out?0.32:0.10, opacity: out?0.95:0.55 });
    else if (Number.isFinite(c.lat) && Number.isFinite(c.lng))
      shape = L.circleMarker([c.lat,c.lng], { radius:9, color, weight:2, fillColor:color, fillOpacity:0.5 });
    if (shape){ shape.bindPopup(popup).addTo(layer); shapes.set(c.serial, shape); }

    const group = feederOf(c);
    if (group !== lastGroup){
      lastGroup = group;
      const g = document.createElement("div"); g.className = "group";
      g.textContent = group; list.appendChild(g);
    }
    const card = document.createElement("article");
    card.className = "card"; card.style.borderLeftColor = color; if (!out && c.status !== "scheduled" && c.status !== "planned") card.style.opacity = "0.55";
    card.innerHTML = '<h2><span class="pill" style="background:' + color + '">' +
      ((c.status === "scheduled" || c.status === "planned") ? esc(c.status) : out ? esc(c.status) : "restored") + "</span>#" + esc(c.serial) +
      " · " + c.curCust.toLocaleString() + " still out</h2>" +
      '<div class="feeder">' + esc(c.desc) + "</div>" +
      '<div class="meta">Out since <b>' + fmtTime(c.outTime) + "</b> (" + ago(c.outTime) + ") · " +
      c.initCust.toLocaleString() + " affected · cause: <b>" + esc(c.cause || "unknown") + "</b><br>" +
      "Est. restore: <b>" + fmtTime(c.restoreTime) + "</b>" +
      (c.message ? "<br>" + esc(c.message) : "") + "</div>";
    const activate = () => {
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      const s = shapes.get(c.serial);
      if (s){ if (s.getBounds) map.fitBounds(s.getBounds().pad(0.25), { maxZoom: 16 }); else map.setView(s.getLatLng(),15); s.openPopup(); }
    };
    const btn = document.createElement("button");
    btn.textContent = "Streets in this area";
    btn.style.cssText = "margin-top:.45rem;font:inherit;font-size:.82rem;border-radius:999px;border:1px solid #2e3949;background:#1a212d;color:var(--text);padding:.25rem .8rem;cursor:pointer";
    const detail = document.createElement("div");
    detail.className = "meta"; detail.style.marginTop = ".45rem";
    btn.onclick = async (e) => {
      e.stopPropagation();
      detail.textContent = "Querying City parcels…";
      try {
        const r = await fetch("/outages/parcels?mode=" + mode + "&serial=" + encodeURIComponent(c.serial));
        const d = await r.json();
        detail.innerHTML = "<b>" + d.parcelsInPolygon.toLocaleString() + " addresses</b> in this area vs <b>" +
          d.customersStillOut.toLocaleString() + " customers out</b> — the shaded area is bigger than the part that is actually dark.<br>" +
          d.streets.map(s => esc(s.street) + (Number.isFinite(s.min) ? " " + s.min + "–" + s.max : "") +
            " (" + s.parcels + ")").join("<br>");
      } catch { detail.textContent = "Parcel query failed."; }
    };
    card.appendChild(btn); card.appendChild(detail);
    card.onclick = activate;
    card.onmouseenter = () => { const s = shapes.get(c.serial);
      if (s && s.setStyle) s.setStyle({ weight:4, fillOpacity:0.5 }); };
    card.onmouseleave = () => { const s = shapes.get(c.serial);
      if (s && s.setStyle) s.setStyle({ weight: out?2.5:1.5, fillOpacity: out?0.32:0.10 }); };
    if (shape) shape.on("click", () => { activate(); card.scrollIntoView({block:"nearest",behavior:"smooth"}); });
    list.appendChild(card);
  }
  if (!fittedOnce && cases.length){ fittedOnce = true; fitToOutages(); }
  if (heatOn) renderHeat();
}
function fitToOutages(){
  const bounds = [];
  for (const s of shapes.values()) if (s.getBounds) bounds.push(s.getBounds());
  if (!bounds.length) return;
  const b = bounds.reduce((a,x)=>a.extend(x));
  fitBoundsCache = b;
  const mobile = window.innerWidth <= 760;
  map.fitBounds(b, { maxZoom: 15,
    paddingTopLeft: [24, 24],
    paddingBottomRight: mobile ? [24, Math.round(window.innerHeight * 0.30)] : [24, 24] });
}
let fitBoundsCache = null;
function updateResetToast(){
  const toast = document.getElementById("reset-toast");
  if (!fitBoundsCache){ toast.hidden = true; return; }
  const view = map.getBounds();
  toast.hidden = view.intersects(fitBoundsCache) && view.contains(fitBoundsCache.getCenter());
}
map.on("moveend zoomend", updateResetToast);
document.getElementById("reset-toast").onclick = () => fitToOutages();
document.getElementById("fit").onclick = fitToOutages;
document.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => {
  mode = b.dataset.mode; fittedOnce = false;
  document.getElementById("addr-result").hidden = true;
  document.querySelectorAll("[data-mode]").forEach(x=>x.setAttribute("aria-pressed", x===b));
  load();
});
document.getElementById("addr-form").onsubmit = async (e) => {
  e.preventDefault();
  const q = document.getElementById("addr").value.trim();
  const out = document.getElementById("addr-result");
  if (!q) return;
  out.hidden = false; out.textContent = "Looking up…";
  try {
    const r = await fetch("https://nominatim.openstreetmap.org/search?format=json&limit=1&q=" +
      encodeURIComponent(q + ", Saskatoon, SK"));
    const hits = await r.json();
    if (!hits.length){ out.textContent = "Address not found."; return; }
    const lat = +hits[0].lat, lng = +hits[0].lon;
    checkedPoint = { lat, lng };
    document.getElementById("report-note").textContent = "Reporting for: " + q;
    L.marker([lat,lng]).addTo(map).bindPopup(esc(hits[0].display_name)).openPopup();
    map.setView([lat,lng], 15);
    const inside = lastCases.filter(c => c.polygon.length>=3 && pointInPolygon(lat,lng,c.polygon));
    out.innerHTML = inside.length
      ? "<b>" + esc(q) + "</b> is inside " +
        inside.map(c => "case #" + esc(c.serial) + " (" + c.curCust.toLocaleString() + " still out, " + esc(c.desc) + ")").join("; ") + "."
      : "<b>" + esc(q) + "</b> is not inside any outage area shown.";
  } catch { out.textContent = "Address lookup failed."; }
};
let reportLayer = L.layerGroup().addTo(map);
let heatLayer = L.layerGroup();
let heatOn = false, lastReports = [];
function renderHeat(){
  heatLayer.clearLayers();
  if (!heatOn) return;
  const out = lastCases.filter(c => c.curCust > 0 && c.polygon.length >= 3);
  if (!out.length) return;
  let minLat=90,maxLat=-90,minLng=180,maxLng=-180;
  for (const c of out) for (const [la,ln] of c.polygon){
    minLat=Math.min(minLat,la); maxLat=Math.max(maxLat,la);
    minLng=Math.min(minLng,ln); maxLng=Math.max(maxLng,ln);
  }
  const step = 0.0012; // ~110m cells
  for (let la=minLat; la<maxLat; la+=step) for (let ln=minLng; ln<maxLng; ln+=step){
    const clat = la+step/2, clng = ln+step/2;
    let score = 0;
    for (const c of out){
      if (!pointInPolygon(clat, clng, c.polygon)) continue;
      // density: customers out spread over polygon area (deg^2 approx)
      let area = 0; const p = c.polygon;
      for (let i=0,j=p.length-1;i<p.length;j=i++) area += (p[j][1]+p[i][1])*(p[j][0]-p[i][0]);
      area = Math.abs(area/2) || 1e-6;
      score += c.curCust / (area * 1e6); // customers per ~km2-ish unit
    }
    // reports: fresh ground truth boosts/clears nearby cells
    for (const rep of lastReports){
      const d = Math.hypot(rep.lat-clat, (rep.lng-clng)*0.61);
      if (d > 0.004) continue;
      const ageH = (Date.now()-rep.ts)/3600000;
      const w = Math.max(0, 1-ageH/6) * (1-d/0.004);
      if (rep.kind === "out" || rep.kind === "light") score += 400*w;
      if (rep.kind === "back") score -= 600*w;
    }
    if (score <= 5) continue;
    const t = Math.min(1, Math.log10(score) / 3); // log scale
    const color = t > 0.66 ? "#ef4444" : t > 0.4 ? "#f97316" : "#facc15";
    L.rectangle([[la,ln],[la+step,ln+step]],
      { color, weight:0, fillColor:color, fillOpacity:0.12+0.5*t, interactive:false }).addTo(heatLayer);
  }
}
document.getElementById("heat").onclick = (e) => {
  heatOn = !heatOn;
  e.currentTarget.setAttribute("aria-pressed", heatOn);
  if (heatOn){ heatLayer.addTo(map); renderHeat(); } else map.removeLayer(heatLayer);
};
async function loadReports(){
  try {
    const r = await fetch("/outages/reports"); const d = await r.json();
    lastReports = d.reports; if (heatOn) renderHeat();
    reportLayer.clearLayers();
    for (const rep of [...d.reports].sort((a,b)=>a.ts-b.ts)){
      const ageH = (Date.now() - rep.ts) / 3600000;
      const opacity = Math.max(0.15, 1 - ageH / 6);
      const color = rep.kind === "back" ? "#4ade80" : rep.kind === "light" ? "#fbbf24" : "#f87171";
      const label = rep.kind === "back" ? "Power back" : rep.kind === "light" ? "Traffic light out" : "Power out";
      L.circleMarker([rep.lat, rep.lng], { radius:8, color, weight:2, fillColor:color, fillOpacity:0.55*opacity, opacity })
        .bindPopup("<b>" + label + "</b> — reported " + Math.round(ageH*60) + " min ago")
        .addTo(reportLayer);
    }
  } catch {}
}
let checkedPoint = null;
function toggleMenu(id){
  for (const m of document.querySelectorAll(".menu"))
    m.hidden = (m.id !== id) ? true : !m.hidden;
}
document.getElementById("report-btn").onclick = () => toggleMenu("report-menu");
document.getElementById("layers-btn").onclick = () => toggleMenu("layers-menu");
document.addEventListener("click", (e) => {
  if (!e.target.closest(".menu-wrap"))
    document.querySelectorAll(".menu").forEach(m => m.hidden = true);
});
async function sendReport(kind, lat, lng){
  const out = document.getElementById("addr-result");
  const r = await fetch("/outages/report", { method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ lat, lng, kind }) });
  const d = await r.json();
  out.hidden = false;
  out.textContent = r.ok ? "Thank you! 🙏 Your report is on the map and helps neighbours see what\u2019s really dark. It fades over 6 hours."
    : (d.error || "Report failed.");
  if (r.ok){ loadReports(); map.flyTo([lat, lng], Math.max(map.getZoom(), 15)); }
}
document.querySelectorAll("[data-report]").forEach(b => b.onclick = () => {
  const kind = b.dataset.report;
  document.querySelectorAll(".menu").forEach(m => m.hidden = true);
  const out = document.getElementById("addr-result");
  if (checkedPoint){ sendReport(kind, checkedPoint.lat, checkedPoint.lng); return; }
  out.hidden = false; out.textContent = "Getting your location…";
  navigator.geolocation.getCurrentPosition(
    (pos) => sendReport(kind, pos.coords.latitude, pos.coords.longitude),
    () => { out.textContent = "Location unavailable — enter your address above, check it, then report."; },
    { enableHighAccuracy:true, timeout:10000 });
});
const fbDialog = document.getElementById("feedback-dialog");
document.getElementById("feedback-btn").onclick = () => { fbDialog.showModal(); document.getElementById("feedback-text").focus(); };
document.getElementById("feedback-cancel").onclick = () => fbDialog.close();
document.getElementById("feedback-form").onsubmit = async (e) => {
  e.preventDefault();
  const text = document.getElementById("feedback-text").value.trim();
  if (text.length < 3) return;
  const out = document.getElementById("addr-result");
  const r = await fetch("/outages/feedback", { method:"POST", headers:{"Content-Type":"application/json"},
    body: JSON.stringify({ text }) });
  const d = await r.json();
  fbDialog.close();
  document.getElementById("feedback-text").value = "";
  out.hidden = false;
  out.textContent = r.ok ? "Thank you! 🙏 Feedback received — it helps make this map better for everyone." : (d.error || "Feedback failed.");
};
fetch("/outages/stats").then(r=>r.json()).then(d=>{
  if (d.medianDurationMin) document.querySelector("footer").innerHTML +=
    " Typical outage so far: <b>" + d.medianDurationMin + " min</b> median across " + d.restoredCases + " restored cases we have archived.";
}).catch(()=>{});
document.getElementById("list").addEventListener("click", (e) => {
  if (window.innerWidth > 760) return;
  const list = document.getElementById("list");
  const rect = list.getBoundingClientRect();
  if (e.clientY - rect.top < 40) {
    if (list.classList.contains("collapsed")) list.classList.remove("collapsed");
    else if (list.classList.contains("expanded")) { list.classList.remove("expanded"); list.classList.add("collapsed"); }
    else list.classList.add("expanded");
  }
});
load();
loadReports();
let autoTimer = setInterval(load, 60000);
const SIGNALS = [[52.15793, -106.66058], [52.15807, -106.66058], [52.12903, -106.62836], [52.12367, -106.6627], [52.14756, -106.62217], [52.15799, -106.66485], [52.10468, -106.60367], [52.12881, -106.63465], [52.12883, -106.62835], [52.1578, -106.67075], [52.14356, -106.65814], [52.15801, -106.66337], [52.12894, -106.63891], [52.1288, -106.63891], [52.1578, -106.66749], [52.12657, -106.62305], [52.11473, -106.69406], [52.29498, -106.67015], [52.12892, -106.64351], [52.1048, -106.60367], [52.12892, -106.64366], [52.12878, -106.64351], [52.16724, -106.63771], [52.15794, -106.66749], [52.1581, -106.65136], [52.14379, -106.7016], [52.15787, -106.66337], [52.15785, -106.66486], [52.15795, -106.67075], [52.15795, -106.66941], [52.12811, -106.59906], [52.12918, -106.60576], [52.12962, -106.60981], [52.1578, -106.6694], [52.16909, -106.67191], [52.28941, -106.67032], [52.2895, -106.67032], [52.2895, -106.6702], [52.28941, -106.6702], [52.12182, -106.63468], [52.15793, -106.65697], [52.1581, -106.65704], [52.15793, -106.65708], [52.12455, -106.67009], [52.14404, -106.70379], [52.12895, -106.63466], [52.12895, -106.63477], [52.12918, -106.62302], [52.12877, -106.64648], [52.15808, -106.65116], [52.15794, -106.65136], [52.1283, -106.66211], [52.13436, -106.71767], [52.13311, -106.72769], [52.13299, -106.72791], [52.13314, -106.72809], [52.12881, -106.63623], [52.12894, -106.63588], [52.12881, -106.63475], [52.15949, -106.6731], [52.1291, -106.69397], [52.12942, -106.67824], [52.08151, -106.62459], [52.12878, -106.64366], [52.15793, -106.65117], [52.12923, -106.62252], [52.15816, -106.65116], [52.09308, -106.55616], [52.12339, -106.6607], [52.08605, -106.53588], [52.1365, -106.55394], [52.1571, -106.64697], [52.12947, -106.72854], [52.12942, -106.66807], [52.29498, -106.67032], [52.1276, -106.54256], [52.10736, -106.62293], [52.08405, -106.64388], [52.12813, -106.66016], [52.12663, -106.66145], [52.12683, -106.66256], [52.12652, -106.66087], [52.13358, -106.59912], [52.13125, -106.75879], [52.12674, -106.74138], [52.12892, -106.64131], [52.10614, -106.61517], [52.10249, -106.61929], [52.14816, -106.5989], [52.11982, -106.63467], [52.12904, -106.7588], [52.12926, -106.75867], [52.12939, -106.75894], [52.12914, -106.75914], [52.12932, -106.72176], [52.12959, -106.72151], [52.12947, -106.7211], [52.12922, -106.72132], [52.09226, -106.67064], [52.09246, -106.67051], [52.09218, -106.67032], [52.09282, -106.67032], [52.09315, -106.67051], [52.09297, -106.67012], [52.09406, -106.67068], [52.09387, -106.6703], [52.09421, -106.6705], [52.09412, -106.67021], [52.08654, -106.64648], [52.12936, -106.72851], [52.12922, -106.72815], [52.12957, -106.72796], [52.12969, -106.72831], [52.12931, -106.73935], [52.12952, -106.73923], [52.12973, -106.73914], [52.11456, -106.71225], [52.11462, -106.71253], [52.11474, -106.71186], [52.11465, -106.71627], [52.11476, -106.71575], [52.11474, -106.71851], [52.11471, -106.71853], [52.11477, -106.71776], [52.11456, -106.71803], [52.11491, -106.71823], [52.12191, -106.71837], [52.12212, -106.71829], [52.12178, -106.71818], [52.12924, -106.76391], [52.12941, -106.76347], [52.12919, -106.76362], [52.12923, -106.76573], [52.12941, -106.76521], [52.12945, -106.76522], [52.12954, -106.76549], [52.13194, -106.65154], [52.1343, -106.65027], [52.13181, -106.65149], [52.14351, -106.64328], [52.1335, -106.66766], [52.13363, -106.66765], [52.11286, -106.65682], [52.08413, -106.64664], [52.08404, -106.64632], [52.08401, -106.64688], [52.08385, -106.64647], [52.11457, -106.6515], [52.11469, -106.65103], [52.08672, -106.64627], [52.08666, -106.64689], [52.08685, -106.64665], [52.13148, -106.72274], [52.13143, -106.72309], [52.13332, -106.72434], [52.13337, -106.72469], [52.13127, -106.72314], [52.13125, -106.7227], [52.13321, -106.72473], [52.1332, -106.7244], [52.11456, -106.70936], [52.11474, -106.70912], [52.11463, -106.70959], [52.15137, -106.76559], [52.15104, -106.76536], [52.15113, -106.76573], [52.15128, -106.76523], [52.1266, -106.7587], [52.12667, -106.75907], [52.12672, -106.75856], [52.12683, -106.75887], [52.14394, -106.70362], [52.1438, -106.704], [52.14096, -106.76546], [52.14116, -106.76526], [52.14125, -106.76565], [52.14398, -106.71783], [52.14387, -106.71767], [52.14387, -106.718], [52.14387, -106.71414], [52.14387, -106.71445], [52.144, -106.71427], [52.14376, -106.71429], [52.14372, -106.72581], [52.14402, -106.72598], [52.14384, -106.72618], [52.14392, -106.72567], [52.14388, -106.70593], [52.144, -106.70574], [52.14388, -106.70562], [52.14377, -106.7058], [52.15833, -106.70029], [52.15822, -106.70083], [52.15812, -106.7005], [52.15897, -106.68734], [52.15885, -106.68699], [52.16391, -106.6871], [52.16404, -106.68743], [52.16375, -106.68725], [52.15865, -106.68714], [52.15876, -106.68756], [52.1596, -106.6734], [52.1596, -106.67295], [52.15971, -106.67318], [52.1578, -106.6734], [52.15807, -106.67327], [52.15795, -106.67301], [52.15767, -106.6732], [52.15425, -106.6818], [52.15444, -106.68194], [52.13456, -106.7178], [52.14372, -106.70135], [52.14393, -106.70101], [52.11982, -106.65654], [52.1197, -106.65669], [52.11988, -106.65688], [52.11882, -106.65701], [52.11891, -106.65685], [52.11871, -106.65667], [52.11882, -106.65652], [52.11671, -106.65701], [52.11661, -106.65666], [52.11682, -106.65652], [52.11691, -106.65686], [52.1177, -106.65667], [52.1178, -106.65702], [52.1178, -106.65652], [52.11791, -106.65685], [52.11479, -106.65685], [52.11447, -106.65666], [52.1147, -106.65652], [52.11456, -106.65702], [52.1147, -106.66204], [52.11448, -106.66219], [52.11456, -106.66251], [52.11479, -106.66233], [52.11496, -106.63529], [52.11471, -106.63546], [52.1146, -106.63529], [52.11447, -106.64649], [52.11463, -106.64668], [52.11482, -106.64648], [52.11476, -106.64631], [52.11471, -106.61992], [52.11485, -106.61955], [52.11461, -106.61971], [52.115, -106.61972], [52.11499, -106.62278], [52.1146, -106.62261], [52.11485, -106.62248], [52.11472, -106.62291], [52.11468, -106.67078], [52.11445, -106.67046], [52.11475, -106.67058], [52.11464, -106.67026], [52.115, -106.61088], [52.11472, -106.61107], [52.11462, -106.61089], [52.11487, -106.6107], [52.11462, -106.61386], [52.11497, -106.63091], [52.11471, -106.63106], [52.11485, -106.63075], [52.11462, -106.6309], [52.11487, -106.63511], [52.11485, -106.61659], [52.115, -106.61676], [52.11471, -106.61691], [52.11462, -106.61675], [52.11484, -106.60489], [52.11496, -106.6052], [52.11468, -106.60537], [52.11462, -106.62608], [52.11471, -106.62624], [52.11497, -106.62608], [52.11486, -106.62589], [52.11471, -106.61404], [52.11485, -106.61368], [52.115, -106.61393], [52.12948, -106.71028], [52.12939, -106.71013], [52.12916, -106.71027], [52.12925, -106.71048], [52.12919, -106.69428], [52.12943, -106.69409], [52.12932, -106.69388], [52.12913, -106.70578], [52.12945, -106.70578], [52.12938, -106.70563], [52.12923, -106.706], [52.12934, -106.68107], [52.12912, -106.68128], [52.1292, -106.68148], [52.1294, -106.68128], [52.13145, -106.67016], [52.13167, -106.67003], [52.13182, -106.67037], [52.13172, -106.67053], [52.1292, -106.67836], [52.12912, -106.67822], [52.12935, -106.67804], [52.12942, -106.67343], [52.1292, -106.6736], [52.12934, -106.67327], [52.12912, -106.67343], [52.13352, -106.67027], [52.13337, -106.66974], [52.13313, -106.67009], [52.1324, -106.67003], [52.13253, -106.67035], [52.1323, -106.67018], [52.13241, -106.67048], [52.12921, -106.67048], [52.12944, -106.67034], [52.12933, -106.66999], [52.12912, -106.67015], [52.14002, -106.67014], [52.1403, -106.67029], [52.1401, -106.67044], [52.14019, -106.66999], [52.13692, -106.67016], [52.13723, -106.6703], [52.13703, -106.67041], [52.12617, -106.67839], [52.12626, -106.67826], [52.12605, -106.67827], [52.12617, -106.67814], [52.1371, -106.66997], [52.14862, -106.6703], [52.14852, -106.66999], [52.14852, -106.67044], [52.14842, -106.67016], [52.14375, -106.67017], [52.14397, -106.67031], [52.14386, -106.67044], [52.14386, -106.67002], [52.15298, -106.67012], [52.15315, -106.67047], [52.15315, -106.66998], [52.15329, -106.67028], [52.12439, -106.67024], [52.12465, -106.67024], [52.12454, -106.67047], [52.12614, -106.66978], [52.12595, -106.67005], [52.12612, -106.67054], [52.12625, -106.6703], [52.12626, -106.67512], [52.12616, -106.67496], [52.12616, -106.67529], [52.12603, -106.67512], [52.12601, -106.67186], [52.12614, -106.67203], [52.12624, -106.67186], [52.12613, -106.67169], [52.12607, -106.69405], [52.12619, -106.69425], [52.1263, -106.69405], [52.12619, -106.69386], [52.12617, -106.70598], [52.12629, -106.70581], [52.12617, -106.70561], [52.12606, -106.70581], [52.12456, -106.67209], [52.12457, -106.6737], [52.12444, -106.67188], [52.12455, -106.67172], [52.12444, -106.67351], [52.12468, -106.6735], [52.12457, -106.67333], [52.12466, -106.67188], [52.12615, -106.67366], [52.12601, -106.67348], [52.12615, -106.67332], [52.12625, -106.67348], [52.12608, -106.68133], [52.12619, -106.68152], [52.12619, -106.68116], [52.1263, -106.68133], [52.1258, -106.66528], [52.12563, -106.66557], [52.12547, -106.66534], [52.12563, -106.66507], [52.12435, -106.66839], [52.12451, -106.66802], [52.12442, -106.66794], [52.12593, -106.66734], [52.12607, -106.66705], [52.12592, -106.66672], [52.12576, -106.66702], [52.12814, -106.66065], [52.1283, -106.66035], [52.12801, -106.66049], [52.12406, -106.66583], [52.12403, -106.66634], [52.12389, -106.66615], [52.1242, -106.66604], [52.12392, -106.66436], [52.12496, -106.66168], [52.12515, -106.66184], [52.12504, -106.66213], [52.12485, -106.66198], [52.12375, -106.66225], [52.12385, -106.66251], [52.12357, -106.6642], [52.12374, -106.66459], [52.12378, -106.66402], [52.12531, -106.66384], [52.12544, -106.6636], [52.12515, -106.6636], [52.12527, -106.6634], [52.12894, -106.66556], [52.12933, -106.66791], [52.12907, -106.66527], [52.12921, -106.66543], [52.12912, -106.66815], [52.12921, -106.66828], [52.12907, -106.66578], [52.12846, -106.66235], [52.12846, -106.66186], [52.12859, -106.66204], [52.13008, -106.66157], [52.12988, -106.66142], [52.12987, -106.65959], [52.12968, -106.65942], [52.12999, -106.66111], [52.12976, -106.65987], [52.12959, -106.65972], [52.13017, -106.66128], [52.12895, -106.66379], [52.12876, -106.66357], [52.12876, -106.66407], [52.12857, -106.66386], [52.13031, -106.66282], [52.13019, -106.66309], [52.13038, -106.66329], [52.13049, -106.66304], [52.12673, -106.66285], [52.12644, -106.66123], [52.12693, -106.66316], [52.12672, -106.6611], [52.12704, -106.66285], [52.12763, -106.66618], [52.12736, -106.66631], [52.12744, -106.66598], [52.13061, -106.66454], [52.13069, -106.66501], [52.1305, -106.66483], [52.1308, -106.66469], [52.13118, -106.66765], [52.1303, -106.65322], [52.13021, -106.65362], [52.1304, -106.65329], [52.13033, -106.65365], [52.13289, -106.65795], [52.13286, -106.65837], [52.13274, -106.65821], [52.1335, -106.66128], [52.13363, -106.66157], [52.13348, -106.6618], [52.13334, -106.66153], [52.13195, -106.66254], [52.13207, -106.66231], [52.13187, -106.66208], [52.13176, -106.6623], [52.13098, -106.66754], [52.13108, -106.66713], [52.13127, -106.66726], [52.15312, -106.71512], [52.15324, -106.71493], [52.1325, -106.6658], [52.13229, -106.66579], [52.13239, -106.66563], [52.1324, -106.66596], [52.13238, -106.66395], [52.13227, -106.66425], [52.13218, -106.66377], [52.13209, -106.66408], [52.13133, -106.65908], [52.13126, -106.65873], [52.13118, -106.65896], [52.13142, -106.65884], [52.13174, -106.66053], [52.13165, -106.66085], [52.13156, -106.66035], [52.13147, -106.66065], [52.13431, -106.72966], [52.13435, -106.72946], [52.1196, -106.73018], [52.11961, -106.73029], [52.13242, -106.65651], [52.13254, -106.65668], [52.13258, -106.65623], [52.13208, -106.65472], [52.13226, -106.65452], [52.13239, -106.65473], [52.13224, -106.65498], [52.13332, -106.65984], [52.13322, -106.6597], [52.13304, -106.65995], [52.13318, -106.6601], [52.13102, -106.6574], [52.13109, -106.65714], [52.13095, -106.65699], [52.13088, -106.65724], [52.13691, -106.74318], [52.13702, -106.74313], [52.14038, -106.71614], [52.12336, -106.73156], [52.12331, -106.73166], [52.12011, -106.68147], [52.12016, -106.68146], [52.1369, -106.73618], [52.13701, -106.73612], [52.13035, -106.69411], [52.13014, -106.69411], [52.13381, -106.66301], [52.13365, -106.66334], [52.13377, -106.66352], [52.13394, -106.6632], [52.13966, -106.72627], [52.1397, -106.72645], [52.13371, -106.66581], [52.13379, -106.66602], [52.13407, -106.66581], [52.13396, -106.6656], [52.12618, -106.69588], [52.12618, -106.696], [52.1262, -106.69234], [52.1262, -106.69222], [52.13343, -106.69412], [52.1335, -106.69412], [52.14843, -106.73032], [52.14848, -106.73031], [52.1337, -106.72225], [52.13368, -106.72231], [52.11396, -106.7036], [52.11402, -106.7036], [52.12678, -106.7413], [52.12669, -106.73035], [52.12619, -106.69037], [52.12619, -106.69052], [52.13713, -106.67177], [52.13702, -106.67203], [52.14386, -106.6777], [52.14386, -106.67783], [52.13128, -106.75896], [52.1323, -106.74091], [52.13229, -106.74061], [52.1346, -106.72534], [52.13459, -106.72512], [52.14622, -106.72833], [52.14622, -106.72825], [52.14036, -106.7162], [52.12405, -106.69408], [52.12398, -106.69408], [52.1278, -106.68131], [52.12773, -106.68131], [52.12424, -106.74873], [52.12424, -106.74839], [52.12078, -106.74626], [52.12079, -106.7464], [52.12656, -106.73047], [52.12617, -106.6994], [52.12617, -106.69949], [52.12938, -106.70423], [52.12923, -106.70438], [52.11313, -106.70938], [52.11307, -106.70941], [52.12619, -106.68875], [52.12619, -106.68864], [52.12618, -106.67984], [52.12618, -106.67993], [52.12923, -106.69786], [52.12937, -106.69772], [52.16389, -106.67941], [52.16389, -106.67954], [52.13538, -106.66075], [52.13518, -106.66066], [52.12616, -106.67661], [52.12617, -106.6769], [52.13351, -106.6813], [52.13342, -106.6813], [52.1334, -106.70582], [52.13347, -106.70582], [52.1436, -106.64321], [52.13097, -106.68128], [52.13075, -106.68128], [52.12934, -106.68422], [52.12919, -106.68432], [52.12933, -106.68863], [52.12919, -106.68902], [52.14388, -106.66595], [52.14388, -106.66606], [52.12923, -106.70111], [52.12938, -106.70099], [52.12939, -106.70736], [52.12923, -106.7075], [52.14386, -106.68588], [52.14386, -106.68599], [52.14209, -106.67031], [52.14201, -106.67015], [52.18167, -106.63297], [52.1816, -106.633], [52.14387, -106.66817], [52.14387, -106.66827], [52.14387, -106.67342], [52.14387, -106.67331], [52.13426, -106.6503], [52.13801, -106.65953], [52.13791, -106.65939], [52.17664, -106.61629], [52.17678, -106.61613], [52.12884, -106.65606], [52.14713, -106.65211], [52.16736, -106.64212], [52.15446, -106.63639], [52.16736, -106.64222], [52.14706, -106.65211], [52.15436, -106.63641], [52.12347, -106.66064], [52.16725, -106.6376], [52.12889, -106.65597], [52.17056, -106.62089], [52.1706, -106.62124], [52.17312, -106.62902], [52.17324, -106.62894], [52.17508, -106.62266], [52.17493, -106.62269], [52.17933, -106.63317], [52.17927, -106.63317], [52.18066, -106.63316], [52.18073, -106.63316], [52.18753, -106.64649], [52.18759, -106.64649], [52.19191, -106.64653], [52.19197, -106.64653], [52.16, -106.64928], [52.15994, -106.6493], [52.11457, -106.66792], [52.11872, -106.66221], [52.11878, -106.66233], [52.12387, -106.64647], [52.12392, -106.64648], [52.1147, -106.66764], [52.11559, -106.65667], [52.11582, -106.65686], [52.11691, -106.66234], [52.11661, -106.66219], [52.11981, -106.65422], [52.11981, -106.65414], [52.12193, -106.64647], [52.11891, -106.64649], [52.12172, -106.64648], [52.11661, -106.6465], [52.11691, -106.6465], [52.11885, -106.64648], [52.12578, -106.63893], [52.12572, -106.63893], [52.12727, -106.64648], [52.12722, -106.64648], [52.12385, -106.63467], [52.12391, -106.63467], [52.12878, -106.64137], [52.1289, -106.63624], [52.12387, -106.63894], [52.12394, -106.63894], [52.10532, -106.67043], [52.10536, -106.67043], [52.11196, -106.67046], [52.11267, -106.67046], [52.1119, -106.67046], [52.11261, -106.67046], [52.11276, -106.65677], [52.11, -106.65677], [52.11008, -106.65677], [52.10733, -106.6428], [52.10733, -106.64288], [52.08157, -106.62459], [52.10733, -106.65113], [52.10733, -106.65107], [52.10539, -106.64651], [52.10532, -106.64651], [52.09289, -106.64646], [52.09296, -106.64659], [52.09685, -106.62258], [52.09692, -106.62284], [52.08083, -106.62068], [52.08091, -106.62068], [52.08557, -106.62531], [52.08557, -106.62543], [52.11034, -106.62278], [52.11029, -106.6226], [52.08405, -106.63893], [52.08393, -106.63905], [52.1438, -106.58496], [52.1438, -106.58505], [52.0934, -106.62836], [52.0934, -106.62849], [52.09449, -106.61384], [52.09452, -106.61368], [52.14385, -106.59117], [52.14385, -106.59106], [52.14385, -106.59436], [52.14385, -106.59425], [52.10273, -106.61047], [52.10281, -106.61043], [52.14809, -106.5989], [52.10165, -106.61781], [52.10172, -106.61781], [52.10698, -106.61948], [52.10697, -106.61938], [52.10616, -106.61526], [52.1025, -106.61936], [52.11886, -106.61303], [52.11886, -106.61294], [52.13157, -106.59895], [52.13151, -106.59895], [52.14383, -106.58706], [52.14383, -106.58698], [52.13659, -106.60415], [52.13659, -106.60408], [52.12423, -106.59678], [52.12423, -106.59685], [52.12193, -106.60273], [52.12182, -106.60286], [52.11723, -106.59481], [52.11726, -106.59473], [52.11836, -106.59892], [52.11841, -106.59892], [52.09501, -106.59889], [52.09467, -106.59888], [52.12044, -106.58707], [52.12036, -106.5869], [52.10765, -106.59892], [52.10774, -106.59892], [52.11557, -106.58709], [52.11551, -106.5869], [52.10436, -106.5886], [52.10424, -106.58844], [52.11128, -106.58708], [52.11122, -106.5869], [52.11836, -106.57507], [52.11825, -106.57508], [52.10831, -106.58708], [52.10822, -106.5869], [52.11243, -106.59892], [52.11238, -106.59892], [52.10034, -106.58201], [52.10045, -106.58177], [52.11333, -106.59389], [52.11328, -106.59388], [52.10948, -106.59891], [52.10939, -106.59891], [52.09062, -106.55299], [52.09067, -106.55307], [52.09305, -106.55623], [52.09696, -106.59891], [52.09705, -106.5989], [52.09307, -106.59309], [52.09306, -106.59323], [52.09068, -106.56981], [52.09064, -106.56967], [52.11823, -106.57913], [52.11823, -106.57925], [52.16942, -106.56589], [52.16924, -106.56589], [52.13653, -106.66003], [52.13664, -106.6603], [52.13664, -106.65982], [52.13676, -106.6601], [52.1207, -106.57509], [52.12049, -106.57509], [52.14366, -106.65849], [52.14356, -106.658], [52.14375, -106.65775], [52.14386, -106.65807], [52.15003, -106.56961], [52.15012, -106.56945], [52.1482, -106.55823], [52.14814, -106.55813], [52.18933, -106.56049], [52.18927, -106.56058], [52.15551, -106.56573], [52.1556, -106.5659], [52.14005, -106.57514], [52.13998, -106.57514], [52.1472, -106.57506], [52.14728, -106.57506], [52.13987, -106.56915], [52.1399, -106.56909], [52.15005, -106.55919], [52.15013, -106.55919], [52.14648, -106.56002], [52.14638, -106.56006], [52.15066, -106.5611], [52.15063, -106.56121], [52.18547, -106.55328], [52.18549, -106.55342], [52.15943, -106.59052], [52.15952, -106.59052], [52.13649, -106.64751], [52.13668, -106.64733], [52.13661, -106.64759], [52.13329, -106.65058], [52.13335, -106.65038], [52.13349, -106.65057], [52.16109, -106.6458], [52.16132, -106.64593], [52.16116, -106.64554], [52.15693, -106.64691], [52.15899, -106.64635], [52.15916, -106.64654], [52.15911, -106.64613], [52.16763, -106.64424], [52.16735, -106.64409], [52.16745, -106.64383], [52.18073, -106.6402], [52.18056, -106.64037], [52.18087, -106.6405], [52.173, -106.64101], [52.17326, -106.64079], [52.17314, -106.64042], [52.1729, -106.64064], [52.18606, -106.6387], [52.1859, -106.63895], [52.18619, -106.63911], [52.19332, -106.628], [52.16893, -106.6718], [52.16909, -106.67169], [52.19475, -106.67115], [52.19443, -106.67069], [52.19454, -106.67131], [52.19465, -106.67043], [52.19383, -106.68533], [52.19383, -106.68557], [52.19411, -106.68533], [52.19409, -106.68562], [52.1975, -106.63069], [52.1976, -106.63096], [52.19727, -106.63096], [52.19737, -106.63122], [52.19728, -106.62271], [52.19761, -106.62289], [52.19749, -106.62254], [52.19735, -106.62306], [52.202, -106.6227], [52.20216, -106.62315], [52.20235, -106.62287], [52.19353, -106.6278], [52.19348, -106.62757], [52.19328, -106.62776], [52.19618, -106.65329], [52.19622, -106.65359], [52.19596, -106.6536], [52.19595, -106.65334], [52.19761, -106.64654], [52.19732, -106.64654], [52.19751, -106.64631], [52.1974, -106.64676], [52.19461, -106.66069], [52.19472, -106.66015], [52.1945, -106.66038], [52.1946, -106.66715], [52.19479, -106.66683], [52.19449, -106.66682], [52.19473, -106.66659], [52.19244, -106.68949], [52.19267, -106.68873], [52.19228, -106.68946], [52.19238, -106.68859], [52.19462, -106.6776], [52.1947, -106.67783], [52.19484, -106.6774], [52.19491, -106.6776], [52.20124, -106.70232], [52.20072, -106.7029], [52.20097, -106.70222], [52.20095, -106.70304], [52.16398, -106.67426], [52.16378, -106.67426], [52.16389, -106.67409], [52.16389, -106.67443], [52.17294, -106.65741], [52.17316, -106.65717], [52.17307, -106.65693], [52.17226, -106.66781], [52.17232, -106.66762], [52.17214, -106.6674], [52.17212, -106.66758], [52.17304, -106.66464], [52.1729, -106.66509], [52.17316, -106.66485], [52.1728, -106.66485], [52.17279, -106.64642], [52.17315, -106.64646], [52.17303, -106.64628], [52.17289, -106.64671], [52.17291, -106.63269], [52.17328, -106.6327], [52.17302, -106.63293], [52.17317, -106.63252], [52.1697, -106.63436], [52.16991, -106.63423], [52.16976, -106.63414], [52.16849, -106.63518], [52.1683, -106.63536], [52.16843, -106.63546], [52.16834, -106.63512], [52.16732, -106.63951], [52.16719, -106.63969], [52.16717, -106.63929], [52.14387, -106.67528], [52.14376, -106.6751], [52.14386, -106.69393], [52.14387, -106.69428], [52.14401, -106.69898], [52.14375, -106.69897], [52.14381, -106.69917], [52.14392, -106.69878], [52.14386, -106.68899], [52.14376, -106.6888], [52.14386, -106.68866], [52.14396, -106.6888], [52.14387, -106.67455], [52.14398, -106.67468], [52.14399, -106.6941], [52.14377, -106.6941], [52.12896, -106.64625], [52.12895, -106.64677], [52.14386, -106.68157], [52.14376, -106.68138], [52.14387, -106.68119], [52.10723, -106.6465], [52.10743, -106.6465], [52.10733, -106.64667], [52.10733, -106.64633], [52.11981, -106.64666], [52.10732, -106.65702], [52.1199, -106.64649], [52.10732, -106.65653], [52.11971, -106.64649], [52.10722, -106.65677], [52.11981, -106.64632], [52.10744, -106.65678], [52.09529, -106.64671], [52.0952, -106.64644], [52.09529, -106.64633], [52.09542, -106.64653], [52.10018, -106.67042], [52.10044, -106.67042], [52.10034, -106.67065], [52.10029, -106.67022], [52.12613, -106.64647], [52.12584, -106.64632], [52.12597, -106.64668], [52.12572, -106.64647], [52.12588, -106.64666], [52.10024, -106.64636], [52.10012, -106.64653], [52.10034, -106.64652], [52.10023, -106.64669], [52.10479, -106.605], [52.1049, -106.60531], [52.10467, -106.60546], [52.10724, -106.66223], [52.10734, -106.66203], [52.10748, -106.66233], [52.10734, -106.66247], [52.10745, -106.63089], [52.10735, -106.63074], [52.10723, -106.63089], [52.10735, -106.63106], [52.09033, -106.64629], [52.09043, -106.64668], [52.09014, -106.64648], [52.1051, -106.60979], [52.10519, -106.60957], [52.10494, -106.6097], [52.10501, -106.60947], [52.10744, -106.6353], [52.10734, -106.6351], [52.10733, -106.63549], [52.10723, -106.6353], [52.09417, -106.62244], [52.09428, -106.62284], [52.09406, -106.62261], [52.10749, -106.62274], [52.10735, -106.62247], [52.10725, -106.62259], [52.15109, -106.59865], [52.15093, -106.59914], [52.15082, -106.59881], [52.15118, -106.59899], [52.15101, -106.59914], [52.14871, -106.61866], [52.14895, -106.61836], [52.14879, -106.61874], [52.14897, -106.61866], [52.14867, -106.61833], [52.14303, -106.62281], [52.14277, -106.62262], [52.14288, -106.62299], [52.12929, -106.62253], [52.12938, -106.62281], [52.12902, -106.62264], [52.12909, -106.62299], [52.13891, -106.6228], [52.13865, -106.62261], [52.1388, -106.623], [52.1476, -106.62187], [52.14729, -106.62198], [52.1474, -106.62174], [52.10036, -106.62282], [52.10025, -106.62295], [52.10016, -106.6226], [52.10025, -106.62246], [52.11478, -106.60346], [52.11461, -106.60389], [52.11448, -106.60361], [52.12172, -106.62261], [52.12192, -106.62277], [52.12181, -106.62247], [52.12181, -106.62297], [52.13472, -106.62264], [52.13479, -106.62301], [52.13495, -106.62283], [52.13487, -106.62248], [52.08985, -106.62259], [52.09019, -106.62279], [52.08871, -106.62286], [52.09001, -106.62244], [52.08863, -106.62255], [52.08888, -106.62273], [52.12642, -106.62263], [52.12672, -106.62283], [52.10273, -106.62244], [52.10273, -106.62295], [52.10263, -106.62261], [52.10283, -106.62281], [52.15551, -106.59894], [52.15526, -106.59876], [52.15539, -106.59912], [52.15539, -106.59856], [52.16843, -106.59879], [52.16873, -106.59849], [52.16884, -106.59897], [52.1791, -106.55221], [52.17896, -106.55185], [52.17912, -106.55162], [52.17925, -106.55198], [52.19383, -106.59532], [52.19391, -106.59493], [52.19361, -106.59522], [52.19371, -106.5948], [52.19001, -106.58236], [52.18987, -106.58208], [52.19017, -106.58166], [52.17578, -106.55318], [52.17558, -106.55284], [52.17589, -106.5529], [52.17572, -106.55257], [52.14621, -106.56585], [52.1464, -106.56572], [52.14609, -106.56547], [52.1463, -106.56535], [52.18978, -106.57527], [52.18968, -106.57506], [52.18999, -106.57506], [52.18988, -106.57486], [52.18278, -106.5517], [52.18267, -106.55224], [52.18285, -106.55209], [52.18257, -106.55186], [52.16413, -106.5649], [52.16427, -106.56468], [52.16442, -106.56493], [52.16428, -106.56518], [52.17139, -106.55752], [52.17134, -106.55761], [52.17154, -106.55796], [52.1716, -106.55765], [52.17133, -106.55786], [52.14994, -106.56574], [52.1502, -106.5659], [52.15011, -106.56558], [52.15002, -106.56607], [52.14051, -106.55938], [52.14062, -106.55978], [52.14069, -106.55942], [52.14044, -106.55974], [52.12771, -106.54316], [52.12784, -106.54266], [52.12779, -106.54311], [52.12755, -106.54303], [52.12766, -106.54255], [52.087, -106.6229], [52.08693, -106.62254], [52.0872, -106.62272], [52.0857, -106.6227], [52.08558, -106.62241], [52.08557, -106.62286], [52.08545, -106.62253], [52.08395, -106.64428], [52.08414, -106.64408], [52.08381, -106.64408], [52.13642, -106.55343], [52.13662, -106.55347], [52.13235, -106.54821], [52.13244, -106.54779], [52.13478, -106.55161], [52.13487, -106.55123], [52.13498, -106.55172], [52.1326, -106.54835], [52.13269, -106.54793], [52.12679, -106.72829], [52.1267, -106.72799], [52.12659, -106.72843], [52.08414, -106.64158], [52.08385, -106.64158], [52.08405, -106.64138], [52.08394, -106.64181], [52.12771, -106.7234], [52.12767, -106.72321], [52.12792, -106.72308], [52.12798, -106.72328], [52.10467, -106.57351], [52.10489, -106.5989], [52.10471, -106.59919], [52.10477, -106.59871], [52.10284, -106.57275], [52.10255, -106.57238], [52.1028, -106.57235], [52.10258, -106.57283], [52.0931, -106.53444], [52.09343, -106.53435], [52.09332, -106.53468], [52.09321, -106.53409], [52.10186, -106.58978], [52.10216, -106.58978], [52.10201, -106.59004], [52.10372, -106.59599], [52.10356, -106.59586], [52.10369, -106.59548], [52.10202, -106.58953], [52.09013, -106.53192], [52.08994, -106.53215], [52.09001, -106.53169], [52.09255, -106.53284], [52.09243, -106.53247], [52.09239, -106.53281], [52.08789, -106.57428], [52.08796, -106.57415], [52.08999, -106.53597], [52.09012, -106.53638], [52.09032, -106.53615], [52.09019, -106.53579], [52.08633, -106.53617], [52.08607, -106.53638], [52.08581, -106.53612], [52.08624, -106.5359], [52.08587, -106.53638], [52.08808, -106.57438], [52.09136, -106.57333], [52.11478, -106.59874], [52.11487, -106.59891], [52.11454, -106.59891], [52.11463, -106.59913], [52.11474, -106.60117], [52.11007, -106.5747], [52.10991, -106.57482], [52.11013, -106.57502], [52.09118, -106.57305], [52.09149, -106.57308], [52.09845, -106.57107], [52.09133, -106.57281], [52.09845, -106.5716], [52.09832, -106.57125], [52.09861, -106.5714], [52.10491, -106.57382], [52.10489, -106.57346], [52.10471, -106.57389], [52.11478, -106.57482], [52.11468, -106.57529], [52.11459, -106.57497], [52.11489, -106.57512], [52.11478, -106.5937], [52.11491, -106.59387], [52.11453, -106.59387], [52.11464, -106.59407], [52.11453, -106.58689], [52.11488, -106.58711], [52.11465, -106.58722], [52.1148, -106.58677], [52.12894, -106.58381], [52.12816, -106.59875], [52.12919, -106.58382], [52.12897, -106.58346], [52.12835, -106.59895], [52.11458, -106.60165], [52.11484, -106.60146], [52.1145, -106.60135], [52.13019, -106.59895], [52.13005, -106.59877], [52.12993, -106.59896], [52.13355, -106.59878], [52.13346, -106.59895], [52.13368, -106.59895], [52.1461, -106.57507], [52.1464, -106.57506], [52.14629, -106.57487], [52.14619, -106.57529], [52.15104, -106.59252], [52.15112, -106.59273], [52.15095, -106.593], [52.13659, -106.59913], [52.14372, -106.59891], [52.14384, -106.59908], [52.14384, -106.59871], [52.14394, -106.59891], [52.1367, -106.59895], [52.13659, -106.59878], [52.13648, -106.59896], [52.14609, -106.58269], [52.1462, -106.58306], [52.14641, -106.58288], [52.14631, -106.58254], [52.14639, -106.57012], [52.14631, -106.56977], [52.14621, -106.57027], [52.14938, -106.57505], [52.14952, -106.57528], [52.14966, -106.57505], [52.14955, -106.57485], [52.1295, -106.61037], [52.12727, -106.67017], [52.12734, -106.67034], [52.10003, -106.55116], [52.09992, -106.55163], [52.09982, -106.55132], [52.10011, -106.55142], [52.12552, -106.73328], [52.12577, -106.73309], [52.12577, -106.73336], [52.12553, -106.73302]];
let signalLayer = null;
document.getElementById("signals").onclick = (e) => {
  const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
  e.currentTarget.setAttribute("aria-pressed", on);
  if (signalLayer){ map.removeLayer(signalLayer); signalLayer = null; }
  if (!on) return;
  signalLayer = L.layerGroup();
  let n = 0;
  for (const [lat,lng] of SIGNALS){
    const inside = lastCases.some(c => c.curCust > 0 && c.polygon.length > 2 && pointInPolygon(lat,lng,c.polygon));
    if (!inside) continue;
    n++;
    L.circleMarker([lat,lng], { radius:5, color:"#fbbf24", weight:2, fillColor:"#f59e0b", fillOpacity:.9 })
      .bindPopup("🚦 Traffic light inside a still-out outage area — may be dark. Treat as a 4-way stop.")
      .addTo(signalLayer);
  }
  signalLayer.addTo(map);
  const out = document.getElementById("addr-result");
  out.hidden = false;
  out.textContent = n + " traffic-light points inside still-out areas (OpenStreetMap). Polygons overstate the dark area, so some may still have power.";
};
document.getElementById("addr-locate").onclick = () => {
  navigator.geolocation.getCurrentPosition((pos) => {
    checkedPoint = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    document.getElementById("report-note").textContent = "Reporting for: your location";
    map.flyTo([checkedPoint.lat, checkedPoint.lng], 16);
    const inside = lastCases.filter(c => c.polygon.length>=3 && pointInPolygon(checkedPoint.lat, checkedPoint.lng, c.polygon));
    const out = document.getElementById("addr-result");
    out.hidden = false;
    out.textContent = inside.length
      ? "Your location is inside " + inside.length + " outage area(s): " + inside.map(c=>"#"+c.serial+" ("+c.curCust+" still out)").join(", ")
      : "Your location is not inside any current outage area.";
  }, () => { const out = document.getElementById("addr-result"); out.hidden = false;
             out.textContent = "Location unavailable — enter your address instead."; },
  { enableHighAccuracy:true, timeout:10000 });
};
document.getElementById("locate").onclick = () => {
  document.querySelectorAll(".menu").forEach(m => m.hidden = true);
  navigator.geolocation.getCurrentPosition(
    (pos) => map.flyTo([pos.coords.latitude, pos.coords.longitude], 16),
    () => { const out = document.getElementById("addr-result"); out.hidden = false;
            out.textContent = "Location unavailable — enter your address above instead."; },
    { enableHighAccuracy:true, timeout:10000 });
};
document.getElementById("auto").onclick = (e) => {
  const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
  e.currentTarget.setAttribute("aria-pressed", on);
  e.currentTarget.textContent = "Auto-update: " + (on ? "on" : "off");
  clearInterval(autoTimer);
  if (on){ load(); autoTimer = setInterval(load, 60000); }
};
setInterval(loadReports, 60000);
</script>
</body>
</html>`;
