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
    const serial0 = field(b, "SERIAL").replace(/^\*/, "");
    const type0 = field(b, "TYPE");
    const existing = cases.find(c => c.serial === serial0);
    if (existing) { existing.polygons.push(polygon); existing.types.push(type0); continue; }
    cases.push({
      polygons: [polygon], types: [type0],
      serial: field(b, "SERIAL").replace(/^\*/, ""),
      desc: field(b, "DESC"),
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
  if (!c || !c.polygons[0] || c.polygons[0].length < 3)
    return new Response(JSON.stringify({ error: "case not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  const rings = c.polygons.map(p=>p.map(([lat, lng]) => [lng, lat]));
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
  }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120, s-maxage=120" } });
}

async function ipHash(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + ":outages"));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
async function submitReport(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
  const lat = Math.round(+body.lat * 1000) / 1000;
  const lng = Math.round(+body.lng * 1000) / 1000;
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
  const hist = (gate && gate.hist) || [];
  const recent = hist.filter(h => now - h.ts < 600000);
  const far = recent.filter(h => Math.hypot(h.lat-lat, (h.lng-lng)*0.61) > 0.02).length;
  const flips = recent.filter(h => h.kind !== kind && now - h.ts < 300000).length;
  const grief = far >= 3 || flips >= 2;
  recent.push({ lat, lng, kind, ts: now });
  await env.REPORTS.put("gate:" + hash,
    JSON.stringify({ until: now + (grief ? 900000 : 60000), hist: recent.slice(-8) }),
    { expirationTtl: grief ? 960 : 660 });
  await env.REPORTS.put("report:" + hash,
    JSON.stringify({ lat, lng, kind, ts: now }), { expirationTtl: 21600 });
  return json({ ok: true });
}
async function province() {
  const [jr, kr] = await Promise.all([
    fetch("https://www.saskpower.com/api/sitecore/Content/GetOutageJsonFile", { headers: { "User-Agent": "Mozilla/5.0" } }),
    fetch("https://www.saskpower.com/api/sitecore/Content/GetOutageKmlFile", { headers: { "User-Agent": "Mozilla/5.0" } }),
  ]);
  const j = await jr.json();
  const kml = await kr.text();
  const polys = {};
  for (const m of kml.matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)) {
    const name = (m[1].match(/<name>([^<]*)<\/name>/) || [])[1] || "";
    const coords = (m[1].match(/<coordinates>([\s\S]*?)<\/coordinates>/) || [])[1] || "";
    const pts = coords.trim().split(/\s+/).map(p => { const [lng, lat] = p.split(",").map(Number); return [lat, lng]; })
      .filter(p => Number.isFinite(p[0]));
    if (pts.length >= 3) (polys[name] = polys[name] || []).push(pts.length > 60 ? pts.filter((_, i) => i % 3 === 0) : pts);
  }
  const seen = new Set(); const outages = (j.Outages || []).filter(o => !seen.has(o.Region) && seen.add(o.Region)).map(o => ({
    id: o.OutageId, region: o.Region, planned: o.Planned,
    latest: o.Alerts && o.Alerts[0] ? o.Alerts[0].Message.trim() : "",
    updated: o.Alerts && o.Alerts[0] ? o.Alerts[0].CreateDate : "",
    polygons: polys[o.Region] || [],
  }));
  return new Response(JSON.stringify({ outages, fetchedAt: new Date().toISOString() }),
    { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120, s-maxage=120" } });
}
async function listReports(env) {
  const list = await env.REPORTS.list({ prefix: "report:", limit: 500 });
  const reports = [];
  for (const k of list.keys) {
    const v = await env.REPORTS.get(k.name);
    if (v) reports.push(JSON.parse(v));
  }
  return new Response(JSON.stringify({ reports: reports.sort((a, b) => b.ts - a.ts) }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30, s-maxage=30" } });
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
// City outTime looks like "2026-12-11 04:49 PM" in local time.
// Saskatchewan is UTC-6 year-round (no DST), so a fixed offset is exact.
function parseOutTime(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) (AM|PM)$/.exec(s || "");
  if (!m) return null;
  let h = +m[4] % 12;
  if (m[6] === "PM") h += 12;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], h + 6, +m[5]);
}
async function stats(env) {
  const list = await env.REPORTS.list({ prefix: "case:", limit: 1000 });
  const done = [];
  let excluded = 0;
  for (const k of list.keys) {
    const e = await env.REPORTS.get(k.name, "json");
    if (e && e.restoredAt && e.history.length && e.history[e.history.length-1].curCust === 0) {
      // Already restored when archiving first saw it: the true restore
      // moment is unknown, so it cannot count toward durations.
      if (e.history[0].curCust === 0) { excluded++; continue; }
      const start = parseOutTime(e.history[0].outTime) ?? e.history[0].ts;
      const durationMin = Math.round((e.restoredAt - start) / 60000);
      if (durationMin < 0) { excluded++; continue; }
      done.push({ serial: e.serial, desc: e.desc, durationMin,
        maxOut: Math.max(...e.history.map(h => h.initCust)), cause: e.history[0].cause });
    }
  }
  const durations = done.map(d => d.durationMin).sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const median = !durations.length ? null
    : durations.length % 2 ? durations[mid]
    : Math.round((durations[mid - 1] + durations[mid]) / 2);
  return json({ restoredCases: done.length, excludedAlreadyRestored: excluded,
    medianDurationMin: median, cases: done.slice(-50) });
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
      const changed = !last || last.curCust !== c.curCust || last.status !== c.status;
      if (changed) {
        entry.history.push({ ts: now, curCust: c.curCust, initCust: c.initCust, status: c.status, cause: c.cause, outTime: c.outTime, restoreTime: c.restoreTime });
        entry.lastSeen = now; entry.desc = c.desc; entry.changedAt = now;
        if (c.curCust === 0 && !entry.restoredAt) entry.restoredAt = now;
        if (c.curCust > 0) entry.restoredAt = null;
        await env.REPORTS.put(key, JSON.stringify(entry), { expirationTtl: 86400 * 90 });
      }
    }
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/outages/report" && request.method === "POST") return submitReport(request, env);
    if (url.pathname === "/outages/reports") return listReports(env);
    if (url.pathname === "/outages/feedback" && request.method === "POST") return submitFeedback(request, env);
    if (url.pathname === "/outages/history") return history(env, url.searchParams.get("serial") || "");
    if (url.pathname === "/outages/stats") return stats(env);
    if (url.pathname === "/outages/province") return province();
    if (url.pathname === "/outages/parcels") {
      return parcels(url.searchParams.get("mode") || "current", url.searchParams.get("serial") || "");
    }
    if (url.pathname === "/outages/api") {
      return api(url.searchParams.get("mode") || "current");
    }
    if (url.pathname === "/outages" || url.pathname === "/outages/") {
      const cf = request.cf || {};
      const page = PAGE.replace("__CF_LOC__", JSON.stringify({lat: cf.latitude||null, lng: cf.longitude||null, city: cf.city||null}));
      return new Response(page, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=120, s-maxage=120",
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
<meta property="og:title" content="Saskatchewan Outages — is your power out?">
<meta property="og:description" content="Check your address, see who is still out, and report power on or off. A clearer map of the City of Saskatoon's outage data.">
<meta property="og:image:width" content="1600"><meta property="og:image:height" content="1000"><meta property="og:url" content="https://example.com/outages"><meta property="og:image:alt" content="Saskatchewan outage map"><meta property="og:image" content="https://raw.githubusercontent.com/pauljones0/saskatoon-outage-map/main/docs/map.png">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Saskatchewan Outages — is your power out?">
<meta name="twitter:description" content="Check your address, see who is still out, and report power on or off.">
<meta name="twitter:image" content="https://raw.githubusercontent.com/pauljones0/saskatoon-outage-map/main/docs/map.png">
<meta name="theme-color" content="#0d1117">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 48 48%27%3E%3Crect width=%2748%27 height=%2748%27 rx=%2710%27 fill=%27%2314532d%27/%3E%3Cpath d=%27M6 34 Q24 20 42 34%27 stroke=%27%23fbbf24%27 stroke-width=%273%27 fill=%27none%27/%3E%3Cpath d=%27M24 6 l3 7 h-6 z%27 fill=%27%23fde68a%27/%3E%3C/svg%3E">
<link rel="preconnect" href="https://unpkg.com">
<link rel="preconnect" href="https://server.arcgisonline.com">
<meta name="robots" content="noindex, nofollow">
<title>Saskatchewan Outages</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<style>
  :root { color-scheme: dark; --bg:#0c0f14; --panel:#12161e; --line:#232b38; --text:#e8ecf2; --dim:#8d99ab; }
  * { box-sizing:border-box; }
  html,body { height:100dvh; overflow:hidden; overscroll-behavior:none; }
  #verdict { grid-column:1/-1; grid-row:3; font-size:.92rem; color:var(--text); }
  .head-right { grid-row:1; grid-column:3; }
  #verdict:empty { display:none; }
  #pull-ind { position:fixed; left:50%; top:8px; transform:translateX(-50%) translateY(-48px); z-index:1300;
    background:rgba(22,28,38,.92); border:1px solid rgba(255,255,255,.16); border-radius:999px;
    padding:.45rem 1rem; font-weight:600; transition:transform .18s ease; pointer-events:none; }
  #pull-ind.show { transform:translateX(-50%) translateY(0); }
  @media (max-width:380px){
    .seg { max-width:calc(100vw - 76px); overflow-x:auto; scrollbar-width:none; }
    .seg::-webkit-scrollbar { display:none; }
    .seg button { padding:.3rem .55rem; white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
    .menu { top:236px !important; }
  }
  body { margin:0; font:15px/1.45 system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); display:flex; flex-direction:column; }
  header { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem 1.4rem; padding:.65rem 1rem;
           background:var(--panel); border-bottom:1px solid var(--line); }
  header h1 { font-size:1.1rem; margin:0; letter-spacing:.01em; }
  .stat b { font-size:1.35rem; font-variant-numeric:tabular-nums; }
  .stat span { color:var(--dim); font-size:.72rem; text-transform:uppercase; letter-spacing:.06em; }
  .stat.hot b { color:#f87171; }
  #updated { margin-left:auto; color:var(--dim); font-size:.82rem; }
  .toolbar { position:relative; display:flex; flex-wrap:wrap; gap:.45rem; align-items:center; position:relative; z-index:1200; padding:.5rem 1rem;
             background:var(--panel); border-bottom:1px solid var(--line); }
  .toolbar button, .toolbar input { font:inherit; border-radius:999px; border:1px solid #2e3949;
    background:#1a212d; color:var(--text); padding:.34rem .95rem; }
  .toolbar button { cursor:pointer; }
  .toolbar button[aria-pressed="true"] { background:#2563eb; border-color:#2563eb; color:#fff; }
  .toolbar form { display:flex; gap:.45rem; flex:1 1 260px; }
  .toolbar input { flex:1; min-width:0; font-size:1rem; padding:.5rem 1rem .5rem 2.6rem; width:100%; box-sizing:border-box; }
  .addr-wrap { position:relative; flex:1; min-width:0; display:flex; }
  #addr-locate { position:absolute; left:4px; top:50%; transform:translateY(-50%);
    border:none; background:transparent; color:#60a5fa; padding:.35rem; min-height:0;
    display:flex; align-items:center; border-radius:999px; }
  #addr-locate:hover { background:rgba(96,165,250,.15); }
  #addr-check { position:absolute; right:4px; top:50%; transform:translateY(-50%);
    border:none; background:#2563eb; color:#fff; border-radius:999px; padding:.35rem .9rem; min-height:0; font-weight:600; }
  .toolbar input { padding-right:5.2rem !important; }
  .seg { position:absolute; z-index:800; left:12px; top:calc(100% + 10px); display:flex; background:rgba(22,28,38,.78) !important; backdrop-filter:blur(12px); background:#1a212d; border:1px solid #2e3949; border-radius:999px; padding:2px; }
  .seg button { border:none; background:transparent; padding:.3rem .8rem; }
  .seg button[aria-pressed="true"] { background:#2563eb; color:#fff; }
  .primary { background:#b45309 !important; border-color:#b45309 !important; color:#fff !important; font-weight:700; }
  .menu-wrap { position:relative; }
  .menu { position:absolute; max-width:calc(100vw - 24px); left:0; top:calc(100% + 6px); z-index:900; display:flex; flex-direction:column;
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
  #reset-toast { position:fixed; left:50%; transform:translateX(-50%); bottom:calc(30dvh + 72px); z-index:950;
    background:rgba(22,28,38,.88); backdrop-filter:blur(14px); color:var(--text);
    border:1px solid rgba(255,255,255,.14); border-radius:999px; padding:.55rem 1.1rem;
    box-shadow:0 10px 34px rgba(0,0,0,.55); font-weight:600; }
  @media (min-width:761px){ #reset-toast { bottom:28px; } }
  dialog textarea { width:100%; box-sizing:border-box; background:#0d1117; color:var(--text);
           border:1px solid #2e3949; border-radius:12px; padding:.7rem; font:inherit; resize:vertical; }
  .dialog-actions { display:flex; justify-content:flex-end; gap:.5rem; margin-top:.9rem; }
  :focus-visible { outline:2px solid #60a5fa; outline-offset:2px; }
  .logo { width:30px; height:30px; vertical-align:-8px; margin-right:.35rem; }
  header { display:grid; grid-template-columns:auto 1fr auto; align-items:center; column-gap:.6rem; } .stats{grid-column:1/-1;}
  header h1 { white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
  .head-right { margin-left:auto; display:flex; align-items:center; gap:.55rem; white-space:nowrap; height:28px; } .head-right > * { display:flex; align-items:center; height:28px; }
  #feedback-btn { border:none; background:transparent; font-size:1.15rem; padding:.2rem; }
  .stat { white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
  .stats { display:flex; gap:clamp(.6rem,3vw,1.1rem); align-items:baseline; font-size:clamp(.72rem,2.6vw,.95rem); }
  @media (max-width:760px){
    header { flex-wrap:wrap; }
    header h1 { order:1; font-size:clamp(.95rem,4.5vw,1.15rem); } .logo{width:24px;height:24px;vertical-align:-6px;} .head-right { order:2; }
    #updated { font-size:.72rem; }
    .stats { order:3; flex-basis:100%; gap:.9rem; }
    .stat { font-size:.8rem; } .stat b { font-size:1rem; }
  }
  #feedback-form { display:block; } .leaflet-bottom { z-index:500 !important; }
  dialog .dialog-actions button { min-height:44px; padding:.55rem 1.1rem; }
  #auto { border:none; background:transparent; color:#4ade80; font-size:1.15rem; padding:0; width:28px; height:28px; line-height:28px; text-align:center; transform-origin:50% 50%;
          animation:spin 4s linear infinite; text-shadow:0 0 8px rgba(74,222,128,.8); }
  #auto[aria-pressed="false"] { color:#8b98a9; animation:none; text-shadow:none; }
  @keyframes spin { to { transform:rotate(360deg); } }
  button { min-height:40px; }
  .card { cursor:pointer; }
  #toast { position:fixed; left:50%; bottom:calc(30dvh + 76px); transform:translateX(-50%) translateY(20px);
    background:rgba(22,28,38,.92); backdrop-filter:blur(14px); color:var(--text); z-index:1200;
    border:1px solid rgba(255,255,255,.14); border-radius:999px; padding:.6rem 1.2rem; font-weight:600;
    opacity:0; pointer-events:none; transition:all .3s ease; white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
  #toast.show { opacity:1; transform:translateX(-50%) translateY(0); }
  #playbar { position:absolute; z-index:950; left:12px; right:12px; bottom:calc(30dvh + 14px); z-index:900;
    display:flex; align-items:center; gap:.6rem; background:rgba(22,28,38,.85); backdrop-filter:blur(14px);
    border:1px solid rgba(255,255,255,.12); border-radius:999px; padding:.45rem .9rem; }
  #playbar[hidden] { display:none; }
  #play-btn { border:none; background:transparent; color:var(--text); font-size:1rem; min-height:0; }
  #play-range { flex:1; accent-color:#f87171; }
  #play-label { font-size:.78rem; color:var(--dim); white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
  @media (min-width:761px){ #playbar { left:372px; bottom:18px; } }
  .dot { display:inline-block; width:10px; height:10px; border-radius:50%; margin-right:.5rem; }
  .leaflet-top.leaflet-right { z-index:500; }
  #addr-result { width:100%; font-size:.88rem; color:var(--dim); }
  #addr-result b { color:var(--text); }
  main { display:grid; grid-template-columns:360px 1fr; flex:1; min-height:0; }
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
  footer { position:fixed; left:8px; bottom:6px; z-index:400; pointer-events:none; opacity:.45; color:#aab6c6; font-size:.65rem; max-width:70vw; } footer a { pointer-events:auto; color:#aab6c6; }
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
    .toolbar { position:relative; padding:.5rem .8rem; }
    .toolbar form { flex:1 1 100%; min-width:0; } .toolbar form button { flex:0 0 auto; }
    .toolbar button { padding:.4rem .85rem; font-size:.92rem; }
    
    .menu { position:fixed; left:12px; right:12px; top:178px; min-width:0; }
    .menu button { padding:.7rem .9rem; font-size:1rem; }
    main { display:block; position:relative; flex:1; min-height:0; }
    #map { position:absolute; inset:0; height:100%; }
    #list { position:absolute; left:0; right:0; bottom:0; max-height:30dvh; overflow-y:auto;
            background:var(--bg); border-top:2px solid var(--line); border-radius:16px 16px 0 0;
            box-shadow:0 -8px 30px rgba(0,0,0,.55);  z-index:600; }
    #list.expanded { max-height:calc(100dvh - 190px); }
    #list.collapsed { max-height:52px; overflow:hidden; }
    #sheet { position:absolute; left:0; right:0; bottom:0; z-index:1000; display:flex; flex-direction:column;
      background:rgba(22,28,38,.92); backdrop-filter:blur(16px); border-top:1px solid rgba(255,255,255,.12);
      border-radius:18px 18px 0 0; box-shadow:0 -8px 32px rgba(0,0,0,.5); }
    #handle { height:28px; flex:0 0 28px; cursor:grab; touch-action:none; position:relative; }
    #handle::after { content:""; position:absolute; left:50%; top:10px; transform:translateX(-50%);
      width:44px; height:5px; border-radius:3px; background:#5b6b82; }
    #list { position:static !important; max-height:30dvh; overflow-y:auto; background:transparent !important;
      border:none !important; border-radius:0 !important; box-shadow:none !important; }
    #sheet.expanded #list { max-height:calc(100dvh - 300px); }
    #sheet.collapsed #list { max-height:0; padding:0; overflow:hidden; }
    #list::before { display:none !important; }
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
  <h1 id="logo-title" title="Refresh" style="cursor:pointer;white-space:nowrap;font-size:clamp(1rem,5vw,1.35rem)"><svg class="logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="10" fill="#14532d"/><path d="M6 34 Q24 20 42 34" stroke="#fbbf24" stroke-width="3" fill="none"/><path d="M10 34v-8M18 34V22M26 34V20M34 34v-9M40 34v-6" stroke="#e6edf3" stroke-width="2"/><path d="M24 6 l3 7 h-6 z" fill="#fde68a"/><path d="M24 13v7" stroke="#fde68a" stroke-width="2"/></svg> Saskatchewan Outages</h1>
  <div class="stats">
    <div class="stat"><b id="s-outages">–</b> <span>cases</span></div>
    <div class="stat hot"><b id="s-still">–</b> <span>still out</span></div>
    <div class="stat"><b id="s-affected">–</b> <span>affected</span></div>
  </div>
  <div id="verdict" role="status"></div>
  <div class="head-right"><span id="updated"></span><a href="https://github.com/pauljones0/saskatoon-outage-map" target="_blank" rel="noopener" title="Source code on GitHub" aria-label="Source code on GitHub" style="display:flex"><svg width="20" height="20" viewBox="0 0 16 16" fill="#e6edf3" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg></a><button id="feedback-btn" type="button" title="Suggest an improvement" aria-label="Suggest an improvement"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#e6edf3" stroke-width="2" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7a8.5 8.5 0 1 1 16.1-3.8z"/></svg></button><button id="auto" type="button" aria-pressed="true" title="Auto-update on — tap to pause" aria-label="Auto-update on, tap to pause"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true" style="display:block;margin:auto"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button></div>
</header>
<div class="toolbar">
  <form id="addr-form">
    <div class="addr-wrap">
      <input id="addr" type="search" placeholder="Enter your address…" autocomplete="street-address">
      <button type="button" id="addr-locate" title="Use my location" aria-label="Use my location">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>
      </button>
      <button type="submit" id="addr-check">Check</button>
    </div>
  </form>
  <div class="seg" role="group" aria-label="Which outages to show">
    <button data-mode="current" aria-pressed="true">Current</button>
    <button data-mode="scheduled" aria-pressed="false">Scheduled</button>
    
  </div>
  <div class="menu-wrap">
    <button id="report-btn" type="button" class="primary" hidden aria-haspopup="menu" aria-expanded="false">⚡ Report</button>
    <div class="menu" id="report-menu" hidden>
      <button data-report="out" type="button">⚡ Power is OFF here</button>
      <button data-report="back" type="button">💡 Power is ON here</button>
      <div class="menu-note" id="report-note">Uses your location, or the address you checked.</div>
    </div>
  </div>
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
  <div id="playbar" hidden>
    <button id="play-btn" type="button" aria-label="Play timeline"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button>
    <input id="play-range" type="range" min="0" max="100" value="100" aria-label="Timeline">
    <span id="play-label"></span>
  </div>
  <div id="sheet"><div id="handle" role="button" aria-label="Resize outage list" tabindex="0"></div><section id="list" aria-label="Outage list"></section></div>
  <section id="map" aria-label="Outage map"></section>
</main>

<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const CF_LOC = __CF_LOC__;
const _cfInSK = CF_LOC.lat && +CF_LOC.lat > 49 && +CF_LOC.lat < 60 && +CF_LOC.lng > -110 && +CF_LOC.lng < -101;
const map = L.map("map", { preferCanvas:true, zoomControl:false })
  .setView(_cfInSK ? [+CF_LOC.lat, +CF_LOC.lng] : [52.1332,-106.6700], _cfInSK && CF_LOC.city !== "Saskatoon" ? 10 : 12);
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
function polyOf(c){ return (c.polygons && c.polygons[0]) || c.polygon || []; }
function inCase(lat,lng,c){ return (c.polygons||[c.polygon||[]]).some(p=>p.length>=3 && pointInPolygon(lat,lng,p)); }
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

let provinceLayer = L.layerGroup();
let provinceData = null;
async function loadProvince(fly){
  let d;
  try { const r = await fetch("/outages/province"); if (!r.ok) throw 0; d = await r.json(); }
  catch { showToast("⚠️ Couldn't load SaskPower areas — try again"); return; }
  provinceData = d;
  provinceLayer.clearLayers();
  const bounds = [];
  let active = 0;
  for (const o of d.outages){
    if (/restored/i.test(o.latest)) continue;
    active++;
    const planned = /^planned$/i.test(o.planned);
    for (const poly of o.polygons){
    L.polygon(poly, { color: planned ? "#60a5fa" : "#f87171", weight:1.5, fillColor: planned ? "#60a5fa" : "#f87171", fillOpacity:.25 })
      .bindPopup("<b>" + esc(o.region) + "</b><br>" + esc(o.latest) + "<br><i>SaskPower, updated " + esc(o.updated) + "</i>")
      .addTo(provinceLayer);
    bounds.push(...poly);
    }
  }
  provinceLayer.addTo(map);
  if (fly && bounds.length) map.flyToBounds(bounds, { padding:[20,20] });
  if (fly) showToast(active + " SaskPower areas out across Saskatchewan");
}
async function load(){ try { return await loadInner(); } catch(e){ showToast('⚠️ Could not refresh — showing last data'); } }
async function loadInner(){
  const res = await fetch("/outages/api?mode=" + mode);
  const data = await res.json();
  lastCases = data.cases;
  document.getElementById("s-outages").textContent = data.totals.outages;
  document.getElementById("s-still").textContent = data.totals.customersStillOut.toLocaleString();
  document.getElementById("s-affected").textContent = data.totals.customersAffected.toLocaleString();
  const stillOut = data.totals.customersStillOut;
  document.getElementById("verdict").textContent = stillOut > 0
    ? stillOut.toLocaleString() + " homes in Saskatoon are without power right now. Check your address below to see if yours is one of them."
    : "No homes in Saskatoon are reported without power right now. If yours is out, check your breaker, then report it below.";
  window._fetchedAt = Date.parse(data.fetchedAt); tickUpdated();

  const changedAt = (c) => {
    const rt = c.curCust === 0 && c.restoreTime ? parseCityTime(c.restoreTime).getTime() : 0;
    const ot = parseCityTime(c.outTime).getTime() || 0;
    return Math.max(rt || 0, ot);
  };
  const cases = [...data.cases].sort((a,b)=> changedAt(b)-changedAt(a) || b.curCust-a.curCust);
  layer.clearLayers(); shapes.clear();
  const list = document.getElementById("list");
  const savedScroll = list.scrollTop;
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
    const rings = (c.polygons||[]).filter(p=>p.length>=3);
    if (rings.length){
      shape = L.layerGroup();
      rings.forEach((ring,i)=>{
        const t = String((c.types||[])[i] ?? "");
        const rc = t === "1" ? "#4ade80" : t === "2" ? "#f87171" : color;
        const rout = t === "2" ? true : t === "1" ? false : out;
        L.polygon(ring, { color: rc, weight: rout?2.5:1.5, fillColor: rc,
          fillOpacity: rout?0.32:0.10, opacity: rout?0.95:0.55 }).addTo(shape);
      });
      shape.getBounds = () => L.latLngBounds(rings.flat());
      shape.setStyle = (st) => shape.eachLayer(l=>l.setStyle && l.setStyle(st));
      shape.openPopup = () => { const f = shape.getLayers()[0]; if (f) f.openPopup(); };
      shape.bindPopup = (p) => { shape.eachLayer(l=>l.bindPopup(p)); return shape; };
      shape.on = (ev, fn) => { shape.eachLayer(l=>l.on(ev, fn)); return shape; };
    }
    else if (Number.isFinite(c.lat) && Number.isFinite(c.lng))
      shape = L.circleMarker([c.lat,c.lng], { radius:9, color, weight:2, fillColor:color, fillOpacity:0.5 });
    if (shape){ shape.bindPopup(popup).addTo(layer); shapes.set(c.serial, shape);
      shape.on("popupopen", () => {
        document.querySelectorAll(".card").forEach(el => {
          const on = el.dataset.serial === c.serial;
          el.classList.toggle("active", on);
          if (on) el.scrollIntoView({ block:"nearest" });
        });
      });
    }

    const card = document.createElement("article");
    card.className = "card"; card.dataset.serial = c.serial; card.style.borderLeftColor = color; if (!out && c.status !== "scheduled" && c.status !== "planned") card.style.opacity = "0.55";
    const headline = out ? c.curCust.toLocaleString() + " homes still without power"
      : (c.status === "scheduled" || c.status === "planned") ? "Planned outage · " + c.initCust.toLocaleString() + " homes"
      : "Power restored";
    const restore = c.restoreTime ? " · back by <b>" + fmtTime(c.restoreTime) + "</b>" : "";
    const when = out ? 'Out since <b>' + fmtTime(c.outTime) + "</b> (" + ago(c.outTime) + ")"
      : 'Was out from <b>' + fmtTime(c.outTime) + "</b>";
    card.innerHTML = '<h2><span class="dot" style="background:' + color + '"></span>' + headline + "</h2>" +
      '<div class="meta">' + when + restore +
      (c.cause && c.cause.toLowerCase() !== "unknown" ? " · cause: " + esc(c.cause) : "") +
      (c.message ? "<br>" + esc(c.message) : "") + "</div>";
    const activate = () => {
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      const s = shapes.get(c.serial);
      if (s){ if (s.getBounds) map.fitBounds(s.getBounds().pad(0.25), { maxZoom: 16 }); else map.setView(s.getLatLng(),15); s.openPopup(); }
    };
    card.onclick = activate;
    list.appendChild(card);
  }
  list.scrollTop = savedScroll;
  if (!fittedOnce && cases.length){ fittedOnce = true; fitToOutages(); }
  
  buildTimeline();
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

document.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => {
  mode = b.dataset.mode; fittedOnce = false;
  document.getElementById("addr-result").hidden = true;
  document.querySelectorAll("[data-mode]").forEach(x=>x.setAttribute("aria-pressed", x===b));
  if (mode === "province") loadProvince(true); else { map.removeLayer(provinceLayer); load(); }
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
    if (!provinceData) await loadProvince().catch(()=>{});
    checkedPoint = { lat, lng }; document.getElementById("report-btn").hidden = false;
    document.getElementById("report-note").textContent = "Reporting for: " + q;
    if (window._meMarker) map.removeLayer(window._meMarker);
    window._meMarker = L.marker([lat,lng]).addTo(map).bindPopup(esc(hits[0].display_name)).openPopup();
    map.setView([lat,lng], 15);
    const inside = (lastCases||[]).filter(c => inCase(lat,lng,c));
    const spIn = provinceData ? provinceData.outages.filter(o => !/restored/i.test(o.latest) && o.polygons.some(p=>pointInPolygon(lat,lng,p))) : [];
    out.innerHTML = inside.length
      ? "<b>" + esc(q) + "</b> is inside an outage area (" + inside[0].curCust.toLocaleString() + " homes still out)."
      : spIn.length ? "<b>" + esc(q) + "</b> is in a SaskPower outage area: " + esc(spIn[0].region) + "."
      : "<b>" + esc(q) + "</b> is not inside any outage area shown.";
  } catch { out.textContent = "Address lookup failed."; }
};
let reportLayer = L.layerGroup().addTo(map);
let lastReports = [];
async function loadReports(){
  try {
    const r = await fetch("/outages/reports"); const d = await r.json();
    lastReports = d.reports; 
    reportLayer.clearLayers();
    for (const rep of [...d.reports].sort((a,b)=>a.ts-b.ts)){
      const ageH = (Date.now() - rep.ts) / 3600000;
      let opacity = Math.max(0.15, 1 - ageH / 6);
      const superseded = rep.kind !== "back" && (lastCases||[]).some(c => c.curCust === 0 && inCase(rep.lat, rep.lng, c));
      if (superseded) opacity *= 0.3;
      const color = rep.kind === "back" ? "#4ade80" : rep.kind === "light" ? "#fbbf24" : "#f87171";
      const label = rep.kind === "back" ? "Power back" : rep.kind === "light" ? "Traffic light out" : "Power out";
      L.circle([rep.lat, rep.lng], { radius:60, color, weight:2, fillColor:color, fillOpacity:0.55*opacity, opacity })
        .bindPopup("<b>" + label + "</b> — reported " + Math.round(ageH*60) + " min ago")
        .addTo(reportLayer);
    }
  } catch {}
}
let checkedPoint = null;
function toggleMenu(id){
  for (const m of document.querySelectorAll(".menu"))
    m.hidden = (m.id !== id) ? true : !m.hidden;
  document.getElementById("report-btn").setAttribute("aria-expanded", !document.getElementById("report-menu").hidden);
  
}
document.getElementById("report-btn").onclick = () => toggleMenu("report-menu");

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".menu-wrap")){
    document.querySelectorAll(".menu").forEach(m => m.hidden = true);
    document.getElementById("report-btn").setAttribute("aria-expanded", "false");
  }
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
fbDialog.addEventListener("click", (e) => {
  const r = fbDialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) fbDialog.close();
});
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
const sheet = document.getElementById("sheet");
const handle = document.getElementById("handle");
let drag = null;
handle.addEventListener("pointerdown", (e) => {
  drag = { startY: e.clientY, startH: document.getElementById("list").getBoundingClientRect().height, moved:false };
  handle.setPointerCapture(e.pointerId);
});
handle.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dy = drag.startY - e.clientY;
  if (Math.abs(dy) > 10) drag.moved = true;
  const list = document.getElementById("list");
  list.style.maxHeight = Math.max(0, Math.min(window.innerHeight-300, drag.startH+dy)) + "px";
});
handle.addEventListener("pointercancel", () => { dragging = false; list.style.maxHeight = ""; });
handle.addEventListener("pointerup", () => {
  if (!drag) return;
  const list = document.getElementById("list");
  const h = list.getBoundingClientRect().height;
  list.style.maxHeight = "";
  const was = sheet.className;
  sheet.classList.remove("collapsed","expanded");
  if (!drag.moved) {
    if (was.includes("collapsed")) sheet.classList.add("expanded");
    else if (was.includes("expanded")) sheet.classList.add("collapsed");
    else sheet.classList.add("collapsed");
  } else if (h < 70) sheet.classList.add("collapsed");
  else if (h > window.innerHeight*0.45) sheet.classList.add("expanded");
  drag = null;
  positionPlaybar();
});
function positionPlaybar(){
  const bar = document.getElementById("playbar");
  if (window.innerWidth > 760){ bar.style.bottom = ""; return; }
  // Sit just above the drawer whatever height it is: never buried under an
  // expanded sheet, never floating mid-map when collapsed.
  bar.style.bottom = (sheet.getBoundingClientRect().height + 12) + "px";
}
window.addEventListener("resize", positionPlaybar);
function showToast(msg){
  let t = document.getElementById("toast");
  if (!t){ t = document.createElement("div"); t.id = "toast"; document.body.appendChild(t); }
  t.textContent = msg; t.className = "show";
  clearTimeout(t._h); t._h = setTimeout(() => t.className = "", 4000);
}
let timeline = [], playTimer = null;
const PLAY_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
function buildTimeline(){
  const range = document.getElementById("play-range");
  const prevValue = +range.value, prevMax = +range.max;
  const wasAtEnd = prevMax === 0 || prevValue >= prevMax;
  timeline = [];
  for (const c of (lastCases||[])){
    // parseCityTime returns a Date; Number.isFinite(Date) is always false,
    // which kept the timeline empty and the playbar permanently hidden.
    const t = parseCityTime(c.outTime).getTime();
    if (Number.isFinite(t)) timeline.push({ t, c, kind:"out" });
    // Chronological changes matter: a case that went bad -> good shows its
    // restoration too (and a later re-outage arrives as a new out event).
    if (c.curCust === 0 && c.restoreTime){
      const rt = parseCityTime(c.restoreTime).getTime();
      if (Number.isFinite(rt) && rt > t && rt <= Date.now())
        timeline.push({ t: rt, c, kind:"restored" });
    }
  }
  timeline.sort((a,b)=>a.t-b.t);
  const bar = document.getElementById("playbar");
  bar.hidden = timeline.length < 2;
  range.max = Math.max(0, timeline.length-1);
  // A 60s refresh must not teleport the playhead: keep position unless the
  // user was parked at the live end (or playback is running).
  range.value = (wasAtEnd && !playTimer) ? range.max : Math.min(prevValue, +range.max);
  updatePlayLabel();
  positionPlaybar();
}
function updatePlayLabel(moveCam){
  const i = +document.getElementById("play-range").value;
  const ev = timeline[i];
  document.getElementById("play-label").textContent = ev
    ? new Date(ev.t).toLocaleTimeString("en-CA",{hour:"numeric",minute:"2-digit"}) +
      (ev.kind === "restored" ? " · restored" : " · " + ev.c.curCust.toLocaleString() + " out")
    : "";
  document.querySelectorAll(".card").forEach(el=>el.classList.toggle("active", ev && el.dataset.serial===ev.c.serial));
  if (ev && moveCam){ const sh = shapes.get(ev.c.serial); if (sh && sh.getBounds) map.flyToBounds(sh.getBounds(), {padding:[30,30]}); }
}
// Scrubbing updates label/highlight per pixel; the camera moves once, on release.
document.getElementById("play-range").addEventListener("input", () => updatePlayLabel(false));
document.getElementById("play-range").addEventListener("change", () => updatePlayLabel(true));
// Scrolling the drawer highlights the polygon for the card at the top:
// swipe through the list, swipe through the outages in time order.
let listScrollRaf = null;
document.getElementById("list").addEventListener("scroll", () => {
  if (listScrollRaf) return;
  listScrollRaf = requestAnimationFrame(() => {
    listScrollRaf = null;
    const list = document.getElementById("list");
    const top = list.getBoundingClientRect().top;
    let best = null, bestDist = Infinity;
    document.querySelectorAll(".card").forEach(el => {
      const d = Math.abs(el.getBoundingClientRect().top - top);
      if (d < bestDist){ bestDist = d; best = el; }
    });
    if (!best) return;
    document.querySelectorAll(".card").forEach(el => el.classList.toggle("active", el === best));
    for (const [serial, sh] of shapes)
      if (sh.setStyle) sh.setStyle({ weight: serial === best.dataset.serial ? 5 : 2.5 });
  });
}, { passive:true });
document.getElementById("play-btn").onclick = (e) => {
  if (playTimer){ clearInterval(playTimer); playTimer = null; e.currentTarget.innerHTML = PLAY_SVG; return; }
  e.currentTarget.innerHTML = PAUSE_SVG;
  const range = document.getElementById("play-range");
  if (+range.value >= +range.max) range.value = 0;
  playTimer = setInterval(() => {
    range.value = +range.value + 1; updatePlayLabel(true);
    if (+range.value >= +range.max){ clearInterval(playTimer); playTimer = null;
      document.getElementById("play-btn").innerHTML = PLAY_SVG; }
  }, 1400);
};
document.getElementById("list").addEventListener("scroll", () => {
  const list = document.getElementById("list");
  const cards = [...list.querySelectorAll(".card")];
  const top = list.getBoundingClientRect().top;
  let best = null, bestD = 1e9;
  for (const c of cards){ const d = Math.abs(c.getBoundingClientRect().top - top); if (d < bestD){ bestD = d; best = c; } }
  cards.forEach(c => c.classList.toggle("active", c === best));
}, { passive:true });
function tickUpdated(){
  if (!window._fetchedAt) return;
  const s = Math.max(0, Math.round((Date.now()-window._fetchedAt)/1000));
  document.getElementById("updated").textContent = s < 60 ? s + "s ago" : Math.floor(s/60) + "m ago";
}
setInterval(tickUpdated, 1000);
load();
loadReports();
loadProvince().catch(()=>{});
document.getElementById("addr-locate").onclick = () => {
  const out = document.getElementById("addr-result");
  out.hidden = false; out.textContent = "Finding your location…";
  if (!navigator.geolocation){ out.textContent = "Location is not available in this browser — enter your address instead."; return; }
  navigator.geolocation.getCurrentPosition(async (pos) => {
    if (!provinceData) await loadProvince().catch(()=>{});
    const { latitude: lat, longitude: lng } = pos.coords;
    checkedPoint = { lat, lng }; document.getElementById("report-btn").hidden = false;
    map.flyTo([lat,lng], 16);
    if (window._meMarker) map.removeLayer(window._meMarker); window._meMarker = L.circleMarker([lat,lng], { radius:8, color:"#60a5fa", fillColor:"#60a5fa", fillOpacity:.9 }).addTo(map);
    const inside = (lastCases||[]).filter(c => c.curCust > 0 && inCase(lat,lng,c));
    const spInside = provinceData ? provinceData.outages.filter(o => !/restored/i.test(o.latest) && o.polygons.some(p => pointInPolygon(lat,lng,p))) : [];
    const verdict = inside.length ? "⚠️ Power out near you — " + inside[0].curCust.toLocaleString() + " homes still out in your area."
      : spInside.length ? "⚠️ SaskPower outage area: " + spInside[0].region
      : "✅ Power looks fine here — you are not inside any reported outage area. If your power is out, check your breaker, then tap Report.";
    showToast(verdict);
    out.hidden = false; out.textContent = verdict;
    document.getElementById("report-note").textContent = "Reporting for: your location";
  }, () => { out.textContent = "Location permission denied — enter your address instead."; },
  { enableHighAccuracy:true, timeout:10000 });
};
map.on("contextmenu", async (e) => {
  const { lat, lng } = e.latlng;
  checkedPoint = { lat, lng }; document.getElementById("report-btn").hidden = false;
  document.getElementById("report-note").textContent = "Reporting for: dropped pin";
  // A dropped pin must be visible, and re-dropping replaces it (no leak).
  if (window._meMarker) map.removeLayer(window._meMarker);
  window._meMarker = L.marker([lat,lng]).addTo(map)
    .bindPopup("📍 Pin dropped — tap Report for this spot").openPopup();
  showToast("📍 Pin dropped — tap Report for this spot");
  try {
    const r = await fetch("https://nominatim.openstreetmap.org/reverse?format=json&lat=" + lat + "&lon=" + lng);
    const d = await r.json();
    if (d.display_name) document.getElementById("addr").value = d.display_name.split(",").slice(0,2).join(",");
  } catch {}
});
let suppressLogoClick = false;
document.getElementById("logo-title").onclick = () => { if (!suppressLogoClick) location.reload(); };
// Pull-to-refresh from the header only (never the map, so panning south is
// safe), with a visible indicator; overscroll-behavior:none stops the
// browser's own pull-reload from racing it.
let pullY = null;
const pullInd = document.createElement("div");
pullInd.id = "pull-ind"; pullInd.textContent = "↓ Release to refresh";
document.body.appendChild(pullInd);
document.querySelector("header").addEventListener("touchstart", (e) => { pullY = e.touches[0].clientY; }, {passive:true});
document.querySelector("header").addEventListener("touchmove", (e) => {
  if (pullY === null) return;
  const dy = e.touches[0].clientY - pullY;
  pullInd.classList.toggle("show", dy > 40);
  pullInd.textContent = dy > 90 ? "↻ Release to refresh" : "↓ Pull to refresh";
}, {passive:true});
document.querySelector("header").addEventListener("touchend", (e) => {
  const dy = pullY === null ? 0 : e.changedTouches[0].clientY - pullY;
  pullY = null;
  pullInd.classList.remove("show");
  if (dy > 90){
    suppressLogoClick = true;
    setTimeout(() => suppressLogoClick = false, 400);
    load(); loadReports();
    showToast("↻ Refreshed");
  }
});
setTimeout(() => { map.invalidateSize(); }, 300);
window.addEventListener("resize", () => map.invalidateSize());
window.addEventListener("orientationchange", () => setTimeout(() => map.invalidateSize(), 300));
let autoTimer = setInterval(() => { if (!document.hidden) load(); }, 60000);
document.getElementById("auto").onclick = (e) => {
  const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
  e.currentTarget.setAttribute("aria-pressed", on);
  e.currentTarget.title = on ? "Auto-update on — tap to pause" : "Auto-update off — tap to resume";
  clearInterval(autoTimer);
  if (on){ load(); autoTimer = setInterval(() => { if (!document.hidden) load(); }, 60000); }
};
setInterval(() => { if (!document.hidden) loadReports(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden){ load(); loadReports(); } });
</script>
</body>
</html>`;
