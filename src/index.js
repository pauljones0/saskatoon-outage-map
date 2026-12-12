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

const _fieldRe = {};
function field(block, tag) {
  const m = block.match(_fieldRe[tag] || (_fieldRe[tag] = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)));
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
    for (let i = 0; i + 1 < coords.length; i += 2) polygon.push([Math.round(coords[i]*1e5)/1e5, Math.round(coords[i+1]*1e5)/1e5]);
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

const _memo = {};
async function withEtag(request, resp){
  if (!resp.ok || !(resp.headers.get("Content-Type")||"").includes("json")) return resp;
  const body = await resp.text();
  const stable = body.replace(/"fetchedAt":"[^"]*",?/, "");
  let h = 2166136261;
  for (let i = 0; i < stable.length; i++){ h ^= stable.charCodeAt(i); h = Math.imul(h, 16777619); }
  const etag = '"' + (h >>> 0).toString(36) + "-" + body.length + '"';
  const headers = new Headers(resp.headers); headers.set("ETag", etag);
  if ((request.headers.get("If-None-Match") || "").includes(etag))
    return new Response(null, { status: 304, headers });
  return new Response(body, { status: resp.status, headers });
}
async function api(mode, env) {
  const hit = _memo["api:"+mode]; if (hit && Date.now()-hit.ts < 45000) return new Response(hit.body, { headers: hit.headers });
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
  const totals = totalsOf(cases, mode);
  if (mode === "current" && env && env.REPORTS) {
    // Affected must survive the City dropping a restored case from the feed
    // before its 6h window ends: the archiver keeps a KV recent-index of
    // restored cases; add any not still in the feed (dedupe by serial,
    // active cases already counted via the feed).
    try {
      const idx = (await env.REPORTS.get("recent:index", "json")) || [];
      const now = Date.now();
      const counted = new Set(totals._counted || []);
      let extra = 0;
      for (const r of idx) {
        if (counted.has(r.serial)) continue;
        if (now - r.restoredAt >= 6 * 3600000) continue;
        extra += r.initCust || 0;
      }
      totals.customersAffected += extra;
      totals.customersAffectedRecent = extra;
    } catch {}
  }
  delete totals._counted;
  const body = JSON.stringify({
    mode,
    fetchedAt: new Date().toISOString(),
    totals,
    cases,
  });
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=20, s-maxage=45, stale-while-revalidate=60" };
  _memo["api:"+mode] = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
}

// Header counters, split by question (kimi+vibe consensus):
// outages/stillOut = live only, decrement the moment curCust hits 0, so the
// header matches the red areas/cards on screen. affected = storm scale:
// active cases plus restored within 6h of restoring, then it ages out and
// resets overnight instead of claiming yesterday's storm all day. Scheduled
// keeps plain feed totals. SaskPower stays separate (no customer counts).
function totalsOf(cases, mode) {
  if (mode === "scheduled") return {
    outages: cases.length,
    customersAffected: cases.reduce((a, c) => a + c.initCust, 0),
    customersStillOut: cases.reduce((a, c) => a + c.curCust, 0),
  };
  const now = Date.now();
  const recent = (c) => {
    if (c.curCust > 0) return true;
    const rt = parseOutTime(c.restoreTime) ?? parseOutTime(c.outTime);
    return rt !== null && now - rt < 6 * 3600000;
  };
  const counted = cases.filter(recent);
  return {
    outages: cases.filter(c => c.curCust > 0).length,
    customersAffected: counted.reduce((a, c) => a + c.initCust, 0),
    customersStillOut: cases.reduce((a, c) => a + c.curCust, 0),
    _counted: counted.map(c => c.serial),
  };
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
  }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=300" } });
}

async function ipHash(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + ":" + (env.REPORT_SALT || "outages")));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
async function submitReport(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
  const lat = Math.round(+body.lat * 1000) / 1000;
  const lng = Math.round(+body.lng * 1000) / 1000;
  const kind = ["out", "back", "light"].includes(body.kind) ? body.kind : null;
  if (!kind || !Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < 49.0 || lat > 60.0 || lng < -110.0 || lng > -101.0)
    return json({ error: "outside Saskatchewan or bad kind" }, 400);
  const hash = await ipHash(request, env);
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
  // Single index key so listing is 1 KV read, not list + N gets.
  try {
    const idx = (await env.REPORTS.get("reports:index", "json")) || [];
    const kept = idx.filter(r => r.hash !== hash && now - r.ts < 21600000);
    kept.push({ hash, lat, lng, kind, ts: now });
    await env.REPORTS.put("reports:index", JSON.stringify(kept.slice(-500)));
  } catch {}
  delete _memo.reports;
  return json({ ok: true });
}
async function fetchProvinceOutages(fresh) {
  const cf = fresh ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 300, cacheEverything: true };
  const [jr, kr] = await Promise.all([
    fetch("https://www.saskpower.com/api/sitecore/Content/GetOutageJsonFile", { headers: { "User-Agent": "Mozilla/5.0" }, cf }),
    fetch("https://www.saskpower.com/api/sitecore/Content/GetOutageKmlFile", { headers: { "User-Agent": "Mozilla/5.0" }, cf }),
  ]);
  const j = await jr.json();
  const kml = await kr.text();
  const polys = {};
  for (const m of kml.matchAll(/<Placemark>([\s\S]*?)<\/Placemark>/g)) {
    const name = (m[1].match(/<name>([^<]*)<\/name>/) || [])[1] || "";
    const coords = (m[1].match(/<coordinates>([\s\S]*?)<\/coordinates>/) || [])[1] || "";
    const pts = coords.trim().split(/\s+/).map(p => { const [lng, lat] = p.split(",").map(Number); return [Math.round(lat*1e5)/1e5, Math.round(lng*1e5)/1e5]; })
      .filter(p => Number.isFinite(p[0]));
    if (pts.length >= 3) (polys[name] = polys[name] || []).push(pts.length > 60 ? pts.filter((_, i) => i % 3 === 0) : pts);
  }
  const seen = new Set();
  return (j.Outages || []).filter(o => !seen.has(o.Region) && seen.add(o.Region)).map(o => ({
    id: o.OutageId, region: o.Region, planned: o.Planned,
    latest: o.Alerts && o.Alerts[0] ? o.Alerts[0].Message.trim() : "",
    updated: o.Alerts && o.Alerts[0] ? o.Alerts[0].CreateDate : "",
    polygons: polys[o.Region] || [],
  }));
}
async function province() {
  const hit = _memo.province; if (hit && Date.now()-hit.ts < 300000) return new Response(hit.body, { headers: hit.headers });
  const outages = await fetchProvinceOutages();
  const pbody = JSON.stringify({ outages, fetchedAt: new Date().toISOString() });
  const pheaders = { "Content-Type": "application/json", "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=300" };
  _memo.province = { ts: Date.now(), body: pbody, headers: pheaders };
  return new Response(pbody, { headers: pheaders });
}
// SaskPower has no history feed, so the cron archives it: per-region state
// events (present/planned/latest/updated) in one KV key, geometry stored
// once per region (latest snapshot, same caveat as city cases). Write only
// when a region actually changed (KV write quota); history pruned to 7 days
// keeping one pre-cutoff event so state at the window start stays known.
async function archiveProvince(env, now) {
  const outages = await fetchProvinceOutages(true);
  if (!outages.length) return; // upstream hiccup: never archive a mass-restore
  const store = (await env.REPORTS.get("prov:history", "json")) || { regions: {} };
  let changed = false;
  const seen = new Set();
  for (const o of outages) {
    seen.add(o.region);
    let entry = store.regions[o.region];
    if (!entry) { entry = store.regions[o.region] = { region: o.region, polygons: o.polygons, history: [] }; }
    const last = entry.history[entry.history.length - 1];
    const geomChanged = JSON.stringify(entry.polygons) !== JSON.stringify(o.polygons);
    if (!last || !last.present || last.planned !== o.planned ||
        last.latest !== o.latest || last.updated !== o.updated || geomChanged) {
      entry.history.push({ ts: now, present: true, planned: o.planned, latest: o.latest, updated: o.updated });
      entry.polygons = o.polygons;
      changed = true;
    }
  }
  for (const entry of Object.values(store.regions)) {
    const last = entry.history[entry.history.length - 1];
    if (!seen.has(entry.region) && last && last.present) {
      entry.history.push({ ts: now, present: false, planned: last.planned, latest: "", updated: last.updated });
      changed = true;
    }
  }
  const cutoff = now - 7 * 86400000;
  for (const [region, entry] of Object.entries(store.regions)) {
    const keepFrom = entry.history.findIndex(h => h.ts >= cutoff);
    if (keepFrom > 1) { entry.history = entry.history.slice(keepFrom - 1); changed = true; }
    const last = entry.history[entry.history.length - 1];
    if (last && !last.present && last.ts < cutoff) { delete store.regions[region]; changed = true; }
  }
  if (changed) await env.REPORTS.put("prov:history", JSON.stringify(store));
}
async function provinceHistory(env) {
  const hit = _memo.provHistory; if (hit && Date.now()-hit.ts < 60000) return new Response(hit.body, { headers: hit.headers });
  const store = (await env.REPORTS.get("prov:history", "json")) || { regions: {} };
  const regions = Object.values(store.regions);
  let since = null;
  for (const r of regions) if (r.history.length)
    since = since === null ? r.history[0].ts : Math.min(since, r.history[0].ts);
  const body = JSON.stringify({ regions, since, fetchedAt: new Date().toISOString() });
  const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" };
  _memo.provHistory = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
}
async function listReports(env) {
  const hit = _memo.reports; if (hit && Date.now()-hit.ts < 30000) return new Response(hit.body, { headers: hit.headers });
  let reports = null;
  const idx = await env.REPORTS.get("reports:index", "json");
  if (Array.isArray(idx)) {
    reports = idx.filter(r => Date.now() - r.ts < 21600000)
      .map(({ hash, ...r }) => r);
  } else {
    // One-time fallback for reports stored before the index existed.
    const list = await env.REPORTS.list({ prefix: "report:", limit: 500 });
    reports = [];
    const backfill = [];
    for (const k of list.keys) {
      const v = await env.REPORTS.get(k.name);
      if (v) { const r = JSON.parse(v); reports.push(r); backfill.push({ hash: k.name.slice(7), ...r }); }
    }
    try { await env.REPORTS.put("reports:index", JSON.stringify(backfill), { expirationTtl: 21600 }); } catch {}
  }
  const rbody = JSON.stringify({ reports: reports.sort((a, b) => b.ts - a.ts) });
  const rheaders = { "Content-Type": "application/json", "Cache-Control": "public, max-age=15, s-maxage=30, stale-while-revalidate=60" };
  _memo.reports = { ts: Date.now(), body: rbody, headers: rheaders };
  return new Response(rbody, { headers: rheaders });
}
async function geocode(url) {
  const ua = { "User-Agent": "SaskatchewanOutages/1.0 (https://example.com/outages)" };
  const q = (url.searchParams.get("q") || "").trim().slice(0, 200);
  let upstream;
  if (q) {
    const limit = Math.min(5, Math.max(1, parseInt(url.searchParams.get("limit") || "1", 10) || 1));
    // Saskatoon first, province fallback: unbounded, "217 Ave E" resolved
    // to Willow Bunch and the Saskatoon match never appeared.
    const base = "https://nominatim.openstreetmap.org/search?format=json&limit=" + limit;
    const local = await fetch(base + "&viewbox=-106.85,52.25,-106.45,52.02&bounded=1&q=" +
      encodeURIComponent(q + ", Saskatoon"), { headers: ua, cf: { cacheTtl: 86400, cacheEverything: true } });
    if (local.ok){
      const hits = await local.json().catch(() => []);
      if (Array.isArray(hits) && hits.length)
        return new Response(JSON.stringify(hits), { headers: {
          "Content-Type": "application/json", "Cache-Control": "public, max-age=86400, s-maxage=86400" } });
    }
    upstream = base + "&q=" + encodeURIComponent(q + ", Saskatchewan");
  } else {
    const lat = +url.searchParams.get("lat"), lng = +url.searchParams.get("lng");
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 49 || lat > 60 || lng < -110 || lng > -101)
      return json({ error: "bad coordinates" }, 400);
    upstream = "https://nominatim.openstreetmap.org/reverse?format=json&lat=" + lat + "&lon=" + lng;
  }
  const r = await fetch(upstream, { headers: ua, cf: { cacheTtl: 86400, cacheEverything: true } });
  if (!r.ok) return json({ error: "geocoder unavailable" }, 502);
  return new Response(await r.text(), { headers: {
    "Content-Type": "application/json", "Cache-Control": "public, max-age=86400, s-maxage=86400" } });
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

async function submitFeedback(request, env) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad json" }, 400); }
  const text = String(body.text || "").trim().slice(0, 1000);
  if (text.length < 3) return json({ error: "feedback too short" }, 400);
  const hash = await ipHash(request, env);
  if (await env.REPORTS.get("fbgate:" + hash))
    return json({ error: "one feedback per IP per hour" }, 429);
  await env.REPORTS.put("fbgate:" + hash, "1", { expirationTtl: 3600 });
  await env.REPORTS.put("feedback:" + Date.now() + ":" + hash,
    JSON.stringify({ text, ts: Date.now() }));
  return json({ ok: true });
}

async function history(env, serial, serials) {
  if (serials) {
    const list = serials.split(",").map(x => x.trim().slice(0,32)).filter(Boolean).slice(0,100);
    const out = {};
    await Promise.all(list.map(async (id) => {
      const e = await env.REPORTS.get("case:" + id, "json");
      if (e && Array.isArray(e.history)) out[id] = e.history;
    }));
    return new Response(JSON.stringify({ histories: out }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" } });
  }
  const entry = await env.REPORTS.get("case:" + serial.slice(0,32), "json");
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
  const hit = _memo.stats; if (hit && Date.now()-hit.ts < 300000) return new Response(hit.body, { headers: hit.headers });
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
        maxOut: Math.max(...e.history.map(h => h.initCust)), cause: e.history[0].cause, estimated: !!e.vanishedAt });
    }
  }
  const durations = done.map(d => d.durationMin).sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const median = !durations.length ? null
    : durations.length % 2 ? durations[mid]
    : Math.round((durations[mid - 1] + durations[mid]) / 2);
  const body = JSON.stringify({ restoredCases: done.length, excludedAlreadyRestored: excluded,
    medianDurationMin: median, cases: done.slice(-50) });
  const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=300" };
  _memo.stats = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
}

const OG_JPG_B64 = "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";
export default {
  async scheduled(event, env) {
    const res = await fetch(UPSTREAM, { method: "POST", headers: { "Content-Length": "0" } });
    if (!res.ok) return;
    const xml = await res.text();
    if (!xml.includes("<OMSCASES>") && !xml.includes("<NewDataSet")) return;
    const cases = parseCases(xml);
    const now = Date.now();
    const recentIdx = new Map();
    // Single active-index key instead of list+get-every-case every minute
    // (KV free tier: 1k list ops/day; cron alone was 1440). Index holds
    // last-seen summary per serial; full case entries are only read/written
    // when a case actually changes or vanishes.
    let active = await env.REPORTS.get("case:active", "json");
    if (!active) { // one-time backfill from existing case entries
      active = {};
      try {
        const list = await env.REPORTS.list({ prefix: "case:", limit: 1000 });
        for (const k of list.keys) {
          const e = await env.REPORTS.get(k.name, "json");
          if (!e || !e.history.length) continue;
          const lastH = e.history[e.history.length - 1];
          active[e.serial] = { curCust: lastH.curCust, initCust: Math.max(...e.history.map(h => h.initCust || 0)),
            status: lastH.status, restoredAt: e.restoredAt || null, vanishedAt: e.vanishedAt || null };
        }
      } catch {}
    }
    let activeChanged = false;
    const seen = new Set();
    for (const c of cases) {
      seen.add(c.serial);
      const prev = active[c.serial];
      const changed = !prev || prev.curCust !== c.curCust || prev.status !== c.status;
      if (changed) {
        const key = "case:" + c.serial;
        const entry = (await env.REPORTS.get(key, "json")) ||
          { serial: c.serial, desc: c.desc, firstSeen: now, history: [] };
        entry.history.push({ ts: now, curCust: c.curCust, initCust: c.initCust, status: c.status, cause: c.cause, outTime: c.outTime, restoreTime: c.restoreTime });
        entry.lastSeen = now; entry.desc = c.desc; entry.changedAt = now;
        if (c.curCust === 0 && !entry.restoredAt) entry.restoredAt = now;
        if (c.curCust > 0) entry.restoredAt = null;
        entry.vanishedAt = null;
        await env.REPORTS.put(key, JSON.stringify(entry), { expirationTtl: 86400 * 90 });
        active[c.serial] = { curCust: c.curCust, initCust: Math.max(c.initCust, prev?.initCust || 0),
          status: c.status, restoredAt: entry.restoredAt, vanishedAt: null };
        activeChanged = true;
      }
      if (c.curCust === 0) {
        const rt = parseOutTime(c.restoreTime) ?? active[c.serial].restoredAt ?? now;
        if (now - rt < 6 * 3600000)
          recentIdx.set(c.serial, { serial: c.serial, initCust: c.initCust, restoredAt: rt });
      }
    }
    // Cases that vanish from the feed without a 0 snapshot: vanish time is
    // approximate restoration (flagged in stats). Restored/vanished cases
    // stay in the recent-index until their 6h window ends, then prune.
    for (const [serial, a] of Object.entries(active)) {
      if (seen.has(serial)) continue;
      if (a.curCust > 0 && !a.vanishedAt) {
        const key = "case:" + serial;
        const e = await env.REPORTS.get(key, "json");
        if (e && e.history.length) {
          const lastH = e.history[e.history.length - 1];
          e.vanishedAt = now;
          if (!e.restoredAt) e.restoredAt = now;
          e.history.push({ ts: now, curCust: 0, initCust: lastH.initCust, status: "vanished", cause: lastH.cause, outTime: lastH.outTime, restoreTime: "" });
          await env.REPORTS.put(key, JSON.stringify(e), { expirationTtl: 86400 * 90 });
          a.restoredAt = e.restoredAt;
        } else { a.restoredAt = now; }
        a.vanishedAt = now; a.curCust = 0; activeChanged = true;
      }
      const rt = a.restoredAt ?? a.vanishedAt;
      if (rt && now - rt < 6 * 3600000)
        recentIdx.set(serial, { serial, initCust: a.initCust || 0, restoredAt: rt });
      else if (a.curCust === 0) { delete active[serial]; activeChanged = true; }
    }
    if (activeChanged)
      await env.REPORTS.put("case:active", JSON.stringify(active), { expirationTtl: 86400 * 90 });
    try {
      const idxArr = [...recentIdx.values()]
        .filter(r => now - r.restoredAt < 6 * 3600000)
        .sort((a, b) => a.serial.localeCompare(b.serial)).slice(-500);
      const idxJson = JSON.stringify(idxArr);
      const prevIdx = await env.REPORTS.get("recent:index");
      if (prevIdx !== idxJson)
        await env.REPORTS.put("recent:index", idxJson, { expirationTtl: 86400 });
    } catch {}
    try {
      const schedMin = new Date(event.scheduledTime || now).getUTCMinutes();
      if (schedMin % 5 === 0) await archiveProvince(env, now);
    } catch {}
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/outages/report" && request.method === "POST") {
      const sfs = request.headers.get("Sec-Fetch-Site");
      if (sfs && sfs !== "same-origin") return new Response("forbidden", { status: 403 });
      return submitReport(request, env);
    }
    if (url.pathname === "/outages/reports") return withEtag(request, await listReports(env));
    if (url.pathname === "/outages/geocode") return geocode(url);
    if (url.pathname === "/outages/feedback" && request.method === "POST") {
      const sfs = request.headers.get("Sec-Fetch-Site");
      if (sfs && sfs !== "same-origin") return new Response("forbidden", { status: 403 });
      return submitFeedback(request, env);
    }
    if (url.pathname === "/outages/history") return withEtag(request, await history(env, url.searchParams.get("serial") || "", url.searchParams.get("serials")));
    if (url.pathname === "/outages/stats") return withEtag(request, await stats(env));
    if (url.pathname === "/outages/og.jpg") {
      const bin = _memo.ogBin || (_memo.ogBin = Uint8Array.from(atob(OG_JPG_B64), c => c.charCodeAt(0)));
      return new Response(bin, { headers: { "Content-Type": "image/jpeg", "Content-Length": String(bin.length), "Cache-Control": "public, max-age=86400, s-maxage=86400" } });
    }
    if (url.pathname === "/outages/province") return withEtag(request, await province());
    if (url.pathname === "/outages/province-history") return withEtag(request, await provinceHistory(env));
    if (url.pathname === "/outages/parcels") {
      return parcels(["current","scheduled","last24"].includes(url.searchParams.get("mode")) ? url.searchParams.get("mode") : "current", (url.searchParams.get("serial") || "").slice(0,32));
    }
    if (url.pathname === "/outages/api") {
      return withEtag(request, await api(["current","scheduled","last24"].includes(url.searchParams.get("mode")) ? url.searchParams.get("mode") : "current", env));
    }
    if (url.pathname === "/outages" || url.pathname === "/outages/") {
      const cf = request.cf || {};
      const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      const socialBot = /Twitterbot|facebookexternalhit|Discordbot|Slackbot|LinkedInBot|WhatsApp|TelegramBot/i.test(request.headers.get("User-Agent") || "");
      let page = PAGE.replaceAll("__NONCE__", nonce).replace("__CF_LOC__", JSON.stringify({lat: cf.latitude||null, lng: cf.longitude||null, city: cf.city||null}));
      if (socialBot) page = page.replace('<meta name="robots" content="noindex, nofollow">', "");
      return new Response(page, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...(socialBot ? {} : { "X-Robots-Tag": "noindex, nofollow" }), "X-Frame-Options": "DENY", "Permissions-Policy": "geolocation=(self)",
          "Content-Security-Policy": "default-src 'self'; script-src 'self' https://unpkg.com 'nonce-" + nonce + "'; style-src 'self' https://unpkg.com 'nonce-" + nonce + "'; img-src 'self' data: https://server.arcgisonline.com https://unpkg.com; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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
<meta property="og:url" content="https://example.com/outages"><meta property="og:image" content="https://pauljones0.uk/outages/og.jpg?v=2"><meta property="og:image:secure_url" content="https://pauljones0.uk/outages/og.jpg?v=2"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Saskatchewan outage map">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Saskatchewan Outages — is your power out?">
<meta name="twitter:description" content="Check your address, see who is still out, and report power on or off.">
<meta name="twitter:image" content="https://example.com/outages/og.jpg?v=2"><meta name="twitter:image:alt" content="Saskatchewan outage map">
<meta name="theme-color" content="#0d1117">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 48 48%27%3E%3Crect width=%2748%27 height=%2748%27 rx=%2710%27 fill=%27%2314532d%27/%3E%3Cpath d=%27M6 34 Q24 20 42 34%27 stroke=%27%23fbbf24%27 stroke-width=%273%27 fill=%27none%27/%3E%3Cpath d=%27M24 6 l3 7 h-6 z%27 fill=%27%23fde68a%27/%3E%3C/svg%3E">
<link rel="preconnect" href="https://unpkg.com">
<link rel="preconnect" href="https://server.arcgisonline.com">
<meta name="robots" content="noindex, nofollow">
<title>Saskatchewan Outages</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
<style nonce="__NONCE__">
  :root { color-scheme: dark; --bg:#0c0f14; --panel:#12161e; --line:#232b38; --text:#e8ecf2; --dim:#8d99ab; }
  * { box-sizing:border-box; }
  html,body { height:100dvh; overflow:hidden; overscroll-behavior:none; }
  .head-right { grid-row:1; grid-column:3; }
  #pull-ind { position:fixed; left:50%; top:8px; transform:translateX(-50%) translateY(-160%); z-index:1300;
    background:rgba(22,28,38,.92); border:1px solid rgba(255,255,255,.16); border-radius:999px;
    padding:.45rem 1rem; font-weight:600; transition:transform .18s ease; pointer-events:none; white-space:nowrap; }
  #pull-ind.show { transform:translateX(-50%) translateY(0); }
  @media (max-width:380px){
    header { padding:.45rem .6rem; gap:.15rem .55rem; }
    #logo-title { font-size:.92rem; }
    #updated { display:none; }
    .stats { gap:.55rem !important; }
    .stat b { font-size:1rem; }
    .stat span { font-size:.6rem; letter-spacing:.03em; }
    .toolbar { padding:.45rem .6rem; }
    .toolbar input { padding-right:6.9rem !important; }
    .seg { max-width:calc(100vw - 76px); overflow-x:auto; scrollbar-width:none; }
    .seg::-webkit-scrollbar { display:none; }
    .seg button { padding:.3rem .55rem; white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
  }
  body { margin:0; font:15px/1.45 system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); display:flex; flex-direction:column; }
  header { display:flex; flex-wrap:wrap; align-items:center; gap:.5rem 1.4rem; padding:.65rem 1rem;
           background:var(--panel); border-bottom:1px solid var(--line); }
  header h1 { font-size:1.1rem; margin:0; letter-spacing:.01em; }
  .stat b { font-size:1.35rem; font-variant-numeric:tabular-nums; }
  .stat span { white-space:nowrap; color:var(--dim); font-size:.72rem; text-transform:uppercase; letter-spacing:.06em; }
  .stat.hot b { color:var(--hot,#f87171); }
  #updated { margin-left:auto; color:var(--dim); font-size:.82rem; }
  .toolbar { position:relative; display:flex; flex-wrap:wrap; gap:.45rem; align-items:center; position:relative; z-index:1200; padding:.5rem 1rem;
             background:var(--panel); border-bottom:1px solid var(--line); }
  .toolbar button, .toolbar input { font:inherit; border-radius:999px; border:1px solid #2e3949;
    background:#1a212d; color:var(--text); padding:.34rem .95rem; }
  .toolbar button { cursor:pointer; }
  .toolbar button[aria-pressed="true"] { background:#2563eb; border-color:#2563eb; color:#fff; }
  .toolbar form { display:flex; gap:.45rem; flex:1 1 260px; }
  .toolbar input { flex:1; min-width:0; font-size:1rem; padding:.62rem 1rem .62rem 2.85rem; width:100%; box-sizing:border-box; }
  .addr-wrap { position:relative; flex:1; min-width:0; display:flex; }
  #addr-locate { position:absolute; left:4px; top:50%; transform:translateY(-50%);
    width:36px; height:36px; border:none; background:rgba(96,165,250,.16); color:#93c5fd;
    padding:0; min-height:0; display:flex; align-items:center; justify-content:center;
    border-radius:999px; cursor:pointer; }
  #addr-locate:hover { background:rgba(96,165,250,.28); }
  #addr-locate.busy svg { animation:spin 1s linear infinite; }
  #addr-clear { position:absolute; right:5.55rem; top:50%; transform:translateY(-50%);
    width:32px; height:32px; border:none; background:transparent; color:var(--dim);
    font-size:1rem; padding:0; min-height:0; border-radius:999px; cursor:pointer; }
  #addr-clear:hover { color:var(--text); background:rgba(255,255,255,.08); }
  #addr-clear[hidden] { display:none; }
  #addr::-webkit-search-cancel-button { -webkit-appearance:none; appearance:none; }
  #addr-suggest { position:absolute; left:0; right:0; top:calc(100% + 6px); z-index:1300;
    display:flex; flex-direction:column; gap:2px; background:rgba(18,24,34,.97);
    border:1px solid rgba(255,255,255,.14); border-radius:16px; padding:.35rem;
    box-shadow:0 16px 44px rgba(0,0,0,.65); }
  #addr-suggest[hidden] { display:none; }
  #addr-suggest button { text-align:left; border:none; background:transparent; color:var(--text);
    border-radius:11px; padding:.6rem .7rem; font-size:.95rem; min-height:44px; cursor:pointer;
    white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  #addr-suggest button:hover, #addr-suggest button:focus-visible { background:rgba(96,165,250,.16); }
  #addr-check { position:absolute; right:4px; top:50%; transform:translateY(-50%);
    border:none; background:#2563eb; color:#fff; border-radius:999px; padding:.35rem .9rem; min-height:0; font-weight:600; }
  .toolbar input { padding-right:7.6rem !important; }
  #addr-check:disabled { opacity:.65; cursor:wait; }
  .seg { position:absolute; z-index:800; left:12px; top:calc(100% + 10px); display:flex; background:rgba(22,28,38,.78) !important; backdrop-filter:blur(12px); background:#1a212d; border:1px solid #2e3949; border-radius:999px; padding:2px; }
  .seg button { border:none; background:transparent; padding:.3rem .8rem; }
  .seg button[aria-pressed="true"] { background:#2563eb; color:#fff; }
  .primary { background:#b45309 !important; border-color:#b45309 !important; color:#fff !important; font-weight:700; }
  .menu-wrap { position:relative; }
  .menu { position:absolute; max-width:calc(100vw - 24px); left:0; top:calc(100% + 6px); z-index:900; display:flex; flex-direction:column;
          gap:.15rem; background:var(--panel); border:1px solid var(--line); border-radius:14px;
          padding:.5rem; box-shadow:0 12px 40px rgba(0,0,0,.6); min-width:210px; max-width:calc(100vw - 24px); }
  .menu[hidden] { display:none; }
  .menu button { text-align:left; border:none; background:transparent; border-radius:10px; padding:.55rem .7rem; }
  .menu button:hover, .menu button[aria-pressed="true"] { background:rgba(255,255,255,.09); }
  .menu { background:rgba(17,23,33,.97); backdrop-filter:blur(14px) saturate(1.4);
          border:1px solid rgba(255,255,255,.14); border-radius:16px; padding:.35rem;
          left:auto; right:0; width:min(300px, calc(100vw - 24px)); }
  .menu .menu-note { order:-1; font-size:.85rem; color:#a7b3c4; padding:.45rem .7rem .3rem; }
  .menu .menu-note b { color:var(--text); }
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
  header h1 { grid-column:1/3; white-space:nowrap; }
  .head-right { margin-left:auto; display:flex; align-items:center; gap:.35rem; white-space:nowrap; height:28px; } .head-right > * { display:flex; align-items:center; height:28px; }
  #feedback-btn { border:none; background:transparent; font-size:1.15rem; padding:.2rem; }
  .stat { white-space:nowrap; text-align:center; }
  .stats { display:flex; flex-wrap:nowrap; white-space:nowrap; gap:clamp(.6rem,3vw,1.1rem); align-items:baseline; font-size:clamp(.72rem,2.6vw,.95rem); }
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
          text-shadow:0 0 8px rgba(74,222,128,.8); }
  #auto[aria-pressed="true"] { animation:spin 3s linear infinite; }
  #auto[aria-pressed="true"].busy { animation-duration:.7s; }
  @media (prefers-reduced-motion: reduce){ #auto[aria-pressed="true"]{ animation-duration:6s; } }
  #auto[aria-pressed="false"] { color:#8b98a9; animation:none; text-shadow:none; }
  @keyframes spin { to { transform:rotate(360deg); } }
  button { min-height:40px; }
  .card { cursor:pointer; }
  #toast { position:fixed; left:50%; bottom:calc(30dvh + 76px); transform:translateX(-50%) translateY(20px);
    background:rgba(22,28,38,.92); backdrop-filter:blur(14px); color:var(--text); z-index:1200;
    border:1px solid rgba(255,255,255,.14); border-radius:16px; padding:.6rem 1rem; font-weight:600;
    opacity:0; pointer-events:none; transition:all .3s ease; white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
  #toast.show { opacity:1; transform:translateX(-50%) translateY(0); }
  #playbar { position:absolute; left:12px; right:12px; bottom:calc(30dvh + 14px); z-index:900;
    display:grid; grid-template-columns:40px 40px 40px 1fr auto;
    grid-template-areas:"prev play next track live" "label label label label label";
    align-items:center; gap:0 .25rem; background:rgba(18,22,30,.94); backdrop-filter:blur(14px);
    border:1px solid rgba(255,255,255,.12); border-radius:18px; padding:.3rem .6rem .35rem;
    box-shadow:0 8px 28px rgba(0,0,0,.45); }
  #playbar[hidden] { display:none; }
  #play-prev { grid-area:prev; } #play-btn { grid-area:play; } #play-next { grid-area:next; }
  #play-btn, .play-nav { border:none; background:transparent; color:var(--text); width:40px; height:40px;
    min-height:40px; padding:0; display:flex; align-items:center; justify-content:center; cursor:pointer;
    border-radius:10px; -webkit-tap-highlight-color:transparent; }
  #play-btn:active, .play-nav:active { background:rgba(255,255,255,.08); }
  .play-nav:disabled { opacity:.3; cursor:default; }
  #play-live { grid-area:live; border:1px solid rgba(74,222,128,.55); background:rgba(74,222,128,.16); color:#4ade80;
    border-radius:999px; padding:.25rem .65rem; font-size:.75rem; font-weight:700; min-height:32px;
    white-space:nowrap; cursor:pointer; }
  #play-live.scrubbed { border-color:rgba(248,113,113,.6); background:rgba(248,113,113,.16); color:#f87171; }
  #play-range { grid-area:track; width:100%; min-width:0; height:40px; margin:0; padding:0;
    -webkit-appearance:none; appearance:none; background:transparent; cursor:pointer; }
  #play-range::-webkit-slider-runnable-track { height:4px; border-radius:2px;
    background:linear-gradient(to right,#e6edf3 0 var(--pct,100%),#333d4d var(--pct,100%) 100%); }
  #play-range::-webkit-slider-thumb { -webkit-appearance:none; width:22px; height:22px; margin-top:-9px;
    border-radius:50%; background:#fff; border:none; box-shadow:0 1px 5px rgba(0,0,0,.6); }
  #play-range::-moz-range-track { height:4px; border-radius:2px; background:#333d4d; }
  #play-range::-moz-range-progress { height:4px; border-radius:2px; background:#e6edf3; }
  #play-range::-moz-range-thumb { width:22px; height:22px; border:none; border-radius:50%; background:#fff;
    box-shadow:0 1px 5px rgba(0,0,0,.6); }
  #play-label { grid-area:label; min-height:16px; font-size:.72rem; line-height:16px; color:#aeb6c2;
    white-space:nowrap; overflow:hidden; text-overflow:ellipsis; text-align:center;
    font-variant-numeric:tabular-nums; }
  @media (min-width:761px){ #playbar { left:372px; bottom:18px; } .seg { left:372px; } }
  .dot { display:inline-block; width:10px; height:10px; border-radius:50%; margin-right:.5rem; }
  .c-f87171 { background:#f87171; } .c-4ade80 { background:#4ade80; } .c-60a5fa { background:#60a5fa; } .c-fbbf24 { background:#fbbf24; } .c-c084fc { background:#c084fc; }
  .c-fbbf24 { background:#fbbf24; } .c-c084fc { background:#c084fc; }
  .sw-out { background:#f87171; } .sw-back { background:#4ade80; }
  .sw-plan { background:#fbbf24; } .sw-prov { background:rgba(252,165,165,.25); border:1px dashed #fca5a5; }
  .sw-provplan { background:#60a5fa; } .sw-unv { background:#c084fc; }
  #logo-title { cursor:pointer; white-space:nowrap; font-size:clamp(.88rem,4.1vw,1.35rem); }
  .gh-link { display:flex; } #auto svg { display:block; margin:auto; }
  .leaflet-top.leaflet-right { z-index:500; }
  #addr-result { order:2; flex:1 1 180px; min-width:0; font-size:.95rem; color:var(--text);
    display:flex; align-items:center; gap:.5rem; line-height:1.3; }
  #addr-result[hidden] { display:none; }
  #addr-result b { color:var(--text); }
  #addr-result .vdot { flex:0 0 auto; width:10px; height:10px; border-radius:50%; background:var(--dim); }
  #addr-result.v-out .vdot { background:#f87171; box-shadow:0 0 8px rgba(248,113,113,.8); }
  #addr-result.v-ok .vdot { background:#4ade80; box-shadow:0 0 8px rgba(74,222,128,.7); }
  #addr-result.v-warn .vdot { background:#fbbf24; }
  #addr-result.v-info .vdot { background:#60a5fa; }
  .menu-wrap { order:3; flex:0 0 auto; }
  #report-btn { padding:.45rem 1rem; min-height:40px; }
  main { display:grid; grid-template-columns:360px 1fr; flex:1; min-height:0; }
  #list { overflow-y:auto; border-right:1px solid var(--line); padding-bottom:15dvh; }
  #map { height:100%; background:var(--bg); }
  .group { padding:.55rem 1rem .3rem; font-size:.74rem; font-weight:700; letter-spacing:.07em;
           text-transform:uppercase; color:var(--dim); position:sticky; top:0; background:var(--bg); }
  .card { padding:.65rem 1rem; border-bottom:1px solid #171e29; cursor:pointer; border-left:4px solid transparent; }
  .card:hover, .card.active { background:#161d29; }
  .card h2 { font-size:.95rem; margin:0 0 .2rem; display:flex; gap:.55rem; align-items:center; flex-wrap:wrap; }
  .card h2 .dot { margin-right:0; flex:0 0 auto; }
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
  #legend-btn { display:none; position:absolute; top:64px; left:12px; z-index:950; align-items:center; gap:.35rem;
    background:rgba(22,28,38,.85); backdrop-filter:blur(14px); color:var(--text);
    border:1px solid rgba(255,255,255,.14); border-radius:999px; padding:.4rem .8rem;
    font-size:.82rem; font-weight:600; min-height:36px; cursor:pointer; }
  #legend-panel { display:none; position:absolute; top:108px; left:12px; z-index:950; max-width:min(240px,calc(100vw - 24px));
    background:rgba(18,22,30,.94); backdrop-filter:blur(14px); border:1px solid var(--line);
    border-radius:12px; padding:.6rem .85rem; font-size:.83rem; line-height:1.75; color:var(--text);
    box-shadow:0 8px 28px rgba(0,0,0,.5); }
  #legend-panel i { display:inline-block; width:12px; height:12px; border-radius:3px; margin-right:.45rem; vertical-align:-1px; }
  .leaflet-popup-content { font:14px/1.45 system-ui,sans-serif; margin:.7rem .9rem; }
  .leaflet-popup-content-wrapper { background:rgba(18,24,34,.96); color:var(--text);
    border:1px solid rgba(255,255,255,.14); border-radius:14px; box-shadow:0 12px 36px rgba(0,0,0,.6); }
  .leaflet-popup-tip { background:rgba(18,24,34,.96); }
  .leaflet-popup-close-button { color:#a7b3c4 !important; }
  .me-dot-wrap { background:none; border:none; pointer-events:none; }
  .me-dot { display:block; width:20px; height:20px; border-radius:50%; box-sizing:border-box;
    background:#2f7bff; border:3px solid #fff;
    box-shadow:0 1px 4px rgba(0,0,0,.55), 0 0 0 1px rgba(0,0,0,.25); }
  @media (max-width:760px) {
    header { padding:.5rem .8rem; gap:.2rem .9rem; }
    header h1 { font-size:1rem; width:100%; }
    .stat b { font-size:1.1rem; }
    #updated { font-size:.75rem; }
    .toolbar { position:relative; padding:.5rem .8rem; }
    .toolbar form { flex:1 1 100%; min-width:0; } .toolbar form button { flex:0 0 auto; }
    .toolbar button { padding:.4rem .85rem; font-size:.92rem; }
    
    .menu { min-width:0; }
    .menu button { padding:.55rem .9rem; font-size:1rem; min-height:44px; display:flex; align-items:center; }
    .menu button + button { border-top:1px solid rgba(255,255,255,.08); border-radius:0 0 11px 11px; }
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
    #playbar { left:8px; right:8px; }
    #legend-btn { display:flex; }
    #legend-panel.open { display:block; }
    .card { padding:.6rem .8rem; }
    footer { font-size:.72rem; }
  }
</style>
</head>
<body>
<header>
  <h1 id="logo-title" title="Refresh"><svg class="logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="10" fill="#14532d"/><path d="M6 34 Q24 20 42 34" stroke="#fbbf24" stroke-width="3" fill="none"/><path d="M10 34v-8M18 34V22M26 34V20M34 34v-9M40 34v-6" stroke="#e6edf3" stroke-width="2"/><path d="M24 6 l3 7 h-6 z" fill="#fde68a"/><path d="M24 13v7" stroke="#fde68a" stroke-width="2"/></svg> Saskatchewan Outages</h1>
  <div class="stats">
    <div class="stat"><b id="s-outages">–</b> <span id="s-outages-l">outages</span></div>
    <div class="stat hot"><b id="s-still">–</b> <span id="s-still-l">without power</span></div>
    <div class="stat"><b id="s-affected">–</b> <span id="s-affected-l">affected</span></div>
  </div>
  <div class="head-right"><span id="updated"></span><a href="https://github.com/pauljones0/saskatoon-outage-map" target="_blank" rel="noopener" title="Source code on GitHub" aria-label="Source code on GitHub" class="gh-link"><svg width="20" height="20" viewBox="0 0 16 16" fill="#e6edf3" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg></a><button id="feedback-btn" type="button" title="Suggest an improvement" aria-label="Suggest an improvement"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#e6edf3" stroke-width="2" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7a8.5 8.5 0 1 1 16.1-3.8z"/></svg></button><button id="auto" type="button" aria-pressed="true" title="Auto-update on — tap to pause" aria-label="Auto-update on, tap to pause"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button></div>
</header>
<div class="toolbar">
  <form id="addr-form">
    <div class="addr-wrap">
      <input id="addr" type="search" aria-label="Enter your address" placeholder="Enter your address…" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="search">
      <button type="button" id="addr-locate" title="Use my location" aria-label="Use my location">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>
      </button>
      <button type="button" id="addr-clear" hidden aria-label="Clear address" title="Clear">✕</button>
      <button type="submit" id="addr-check">Check</button>
      <div id="addr-suggest" hidden role="listbox" aria-label="Address suggestions"></div>
    </div>
  </form>
  <div class="seg" role="group" aria-label="Which outages to show">
    <button data-mode="current" aria-pressed="true">Current</button>
    <button data-mode="scheduled" aria-pressed="false">Scheduled</button>
    
  </div>
  <div class="menu-wrap">
    <button id="report-btn" type="button" class="primary" hidden aria-haspopup="menu" aria-expanded="false">Report</button>
    <div class="menu" id="report-menu" hidden>
      <button data-report="out" type="button">Power is OFF here</button>
      <button data-report="back" type="button">Power is ON here</button>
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
    <button id="play-prev" class="play-nav" type="button" aria-label="Previous change"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h2.5v14H6zM20 5v14L9.5 12z"/></svg></button>
    <button id="play-btn" type="button" aria-label="Play timeline"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button>
    <button id="play-next" class="play-nav" type="button" aria-label="Next change"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15.5 5H18v14h-2.5zM4 5v14l10.5-7z"/></svg></button>
    <input id="play-range" type="range" min="0" max="100" value="100" aria-label="Timeline">
    <span id="play-label"></span>
    <button id="play-live" type="button" aria-label="Back to live">● Live</button>
  </div>
  <button id="legend-btn" type="button" aria-expanded="false" aria-controls="legend-panel">Legend</button>
  <div id="legend-panel" role="note" aria-label="Map legend"></div>
  <div id="sheet"><div id="handle" role="button" aria-label="Resize outage list" tabindex="0"></div><section id="list" aria-label="Outage list"></section></div>
  <section id="map" aria-label="Outage map"></section>
</main>

<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<script nonce="__NONCE__">
const CF_LOC = __CF_LOC__;
const _cfInSK = CF_LOC.lat && +CF_LOC.lat > 49 && +CF_LOC.lat < 60 && +CF_LOC.lng > -110 && +CF_LOC.lng < -101;
const map = L.map("map", { preferCanvas:true, zoomControl:false })
  .setView(_cfInSK ? [+CF_LOC.lat, +CF_LOC.lng] : [52.1332,-106.6700], _cfInSK && CF_LOC.city !== "Saskatoon" ? 10 : 12);
L.control.zoom({ position:"topright" }).addTo(map);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
  { attribution:"Esri, HERE, Garmin, OpenStreetMap contributors", maxZoom:16 }).addTo(map);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
  { maxZoom:16 }).addTo(map);

// Every camera move pads for what actually covers the map right now:
// the Current/Scheduled seg overlapping the top, and on mobile the
// bottom drawer at its CURRENT height (peek/collapsed/expanded/dragged)
// plus the playbar sitting above it. Measuring live rects, never a fixed
// 30dvh guess — an expanded drawer used to swallow the framed outages.
function cameraPadding(extra = 16){
  const mr = map.getContainer().getBoundingClientRect();
  let top = extra, bottom = extra;
  const seg = document.querySelector(".seg");
  if (seg){ const r = seg.getBoundingClientRect();
    if (r.bottom > mr.top && r.top < mr.bottom) top = Math.max(top, r.bottom - mr.top + extra); }
  const bar = document.getElementById("playbar");
  const barVisible = bar && !bar.hidden && bar.getBoundingClientRect().height > 0;
  if (window.innerWidth <= 760){
    const sheetEl = document.getElementById("sheet");
    const sr = sheetEl.getBoundingClientRect();
    // Cover = topmost edge of drawer/playbar stack, measured live: the
    // playbar sits 12px above the sheet, but during a drag / before first
    // positionPlaybar() its CSS bottom is a stale 30dvh guess.
    let coverTop = sr.top;
    if (barVisible) coverTop = Math.min(coverTop, bar.getBoundingClientRect().top);
    bottom = Math.max(bottom, mr.bottom - coverTop + extra);
  } else if (barVisible){
    const br = bar.getBoundingClientRect();
    if (br.top < mr.bottom) bottom = Math.max(bottom, mr.bottom - br.top + extra);
  }
  // An expanded drawer + playbar can cover nearly the whole map; keep a
  // usable visible strip to frame into instead of degenerate padding
  // Leaflet would zoom out to nothing for.
  const minVisible = Math.min(120, mr.height * 0.35);
  bottom = Math.min(bottom, Math.max(extra, mr.height - top - minVisible));
  return { paddingTopLeft:[extra, Math.round(top)],
           paddingBottomRight:[extra, Math.round(bottom)] };
}
let programmaticMoveUntil = 0;
function markProgrammaticMove(){ programmaticMoveUntil = Date.now() + 1600; }
map.on("moveend", () => {
  if (programmaticMoveUntil) programmaticMoveUntil = Math.min(programmaticMoveUntil, Date.now() + 80);
});
function fitCamera(bounds, opts = {}){
  markProgrammaticMove();
  map.invalidateSize({ pan:false }); // first fit can run pre-layout: size ~0 made getBoundsZoom floor out to zoom 9 centred nowhere
  const pad = cameraPadding();
  // Leaflet fitBounds has no zoom floor: province-wide bounds + an expanded
  // drawer framed at zoom 4 (Edmonton on screen). Floor it, centred in the
  // visible strip.
  if (opts.minZoom){
    const z = map.getBoundsZoom(bounds, false, L.point(
      pad.paddingTopLeft[0] + pad.paddingBottomRight[0],
      pad.paddingTopLeft[1] + pad.paddingBottomRight[1]));
    if (z < opts.minZoom){
      const c = bounds.getCenter();
      centerPoint(c.lat, c.lng, opts.minZoom, false);
      return;
    }
    delete opts.minZoom;
  }
  map.fitBounds(bounds, { ...opts, ...pad });
}
function flyCamera(bounds, opts = {}){
  markProgrammaticMove();
  map.flyToBounds(bounds, { ...opts, ...cameraPadding() });
}
// Centre a point in the VISIBLE part of the map (above the drawer /
// playbar, below the seg), not the geometric centre under the sheet.
function centerPoint(lat, lng, zoom, fly = true){
  markProgrammaticMove();
  const p = cameraPadding();
  const offset = L.point((p.paddingTopLeft[0] - p.paddingBottomRight[0]) / 2,
                         (p.paddingTopLeft[1] - p.paddingBottomRight[1]) / 2);
  const centre = map.unproject(map.project([lat,lng], zoom).subtract(offset), zoom);
  // Big zoom jumps fly through scaled-canvas polygon floods; jump instead.
  if (fly && Math.abs(map.getZoom() - zoom) <= 2) map.flyTo(centre, zoom, { duration:.6 });
  else map.setView(centre, zoom);
}
// Popup autopan (polygon tap, marker tap) must respect the same covered
// areas, or Leaflet pans the popup in under the drawer.
map.on("popupopen", (e) => {
  markProgrammaticMove(); // autopan is ours, not user navigation
  const p = cameraPadding(12);
  const mr = map.getContainer().getBoundingClientRect();
  const popupH = e.popup.getElement() ? e.popup.getElement().offsetHeight : 0;
  const maxBottom = mr.height - p.paddingTopLeft[1] - popupH - 12;
  if (p.paddingBottomRight[1] > maxBottom)
    p.paddingBottomRight[1] = Math.max(12, Math.round(maxBottom));
  e.popup.options.autoPanPaddingTopLeft = p.paddingTopLeft;
  e.popup.options.autoPanPaddingBottomRight = p.paddingBottomRight;
  if (e.popup._adjustPan) e.popup._adjustPan();
});
const legend = L.control({ position:"bottomright" });
const LEGEND_HTML = '<i class="sw-out"></i>Still out<br><i class="sw-back"></i>Restored (timeline only)<br>' +
  '<i class="sw-plan"></i>Planned / scheduled<br>' +
  '<i class="sw-prov"></i>SaskPower area<br>' +
  '<i class="sw-provplan"></i>SaskPower planned<br><i class="sw-unv"></i>Unverified';
legend.onAdd = () => { const d = L.DomUtil.create("div","legend");
  d.innerHTML = LEGEND_HTML;
  return d; };
legend.addTo(map);
// Mobile legend: chip over the map (top-left), panel below it — reachable
// without opening the drawer that buries the bottom-right control.
const legendBtn = document.getElementById("legend-btn");
const legendPanel = document.getElementById("legend-panel");
legendPanel.innerHTML = LEGEND_HTML;
legendBtn.onclick = (e) => {
  e.stopPropagation();
  const open = legendPanel.classList.toggle("open");
  legendBtn.setAttribute("aria-expanded", String(open));
};
document.addEventListener("click", (e) => {
  if (legendPanel.classList.contains("open") && !legendPanel.contains(e.target)){
    legendPanel.classList.remove("open");
    legendBtn.setAttribute("aria-expanded", "false");
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && legendPanel.classList.contains("open")){
    legendPanel.classList.remove("open");
    legendBtn.setAttribute("aria-expanded", "false");
  }
});
// SaskPower areas render in their own pane UNDER the city polygons
// (overlayPane is z400), so overlaps read as a pale wash, not double-red.
map.createPane("provincePane");
map.getPane("provincePane").style.zIndex = 350;
// User dot always on top: ring above province(350)/city+reports(400),
// dot above everything except popups(700), in Current/Scheduled/timeline.
map.createPane("meRingPane");
map.getPane("meRingPane").style.zIndex = 450;
map.getPane("meRingPane").style.pointerEvents = "none";
map.createPane("mePane");
map.getPane("mePane").style.zIndex = 650;
map.getPane("mePane").style.pointerEvents = "none";

let layer = L.layerGroup().addTo(map);
let chronoLayer = L.layerGroup(), chronoActive = false;
let historyBySerial = null, historyPromise = null;
let provHistory = null, provHistoryPromise = null;
let mode = "current", shapes = new Map(), lastCases = [], fittedOnce = false;
let cityLoadedMode = null, provinceLoadedMode = null, provinceShown = [], cityTotals = null;
let loadSeq = 0, provinceSeq = 0, fitShapeBounds = [];

function parseCityTime(s) {
  const m = String(s || "").match(/(\\d{4})-(\\d{2})-(\\d{2}) (\\d{1,2}):(\\d{2})\\s*(AM|PM)?/i);
  if (!m) return new Date(s);
  let h = +m[4];
  if (m[6] && m[6].toUpperCase() === "PM" && h < 12) h += 12;
  if (m[6] && m[6].toUpperCase() === "AM" && h === 12) h = 0;
  return new Date(Date.UTC(+m[1], +m[2]-1, +m[3], h + 6, +m[5]));
}
function fmtTime(s) {
  if (!s) return "not given";
  const d = parseCityTime(s);
  return isNaN(d) ? s : d.toLocaleString("en-CA",{timeZone:"America/Regina",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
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
function ringPairs(c){ return (c.polygons||[]).map((ring,i)=>({ ring, t:String((c.types||[])[i] ?? "") })).filter(p=>p.ring.length>=3); }
// Same winding for every ring, else nonzero fill cancels overlaps into holes.
function normRing(ring){
  let a = 0;
  for (let i=0, j=ring.length-1; i<ring.length; j=i++)
    a += (ring[j][1] + ring[i][1]) * (ring[j][0] - ring[i][0]);
  return a > 0 ? [...ring].reverse() : ring;
}
// Current view = current state only: TYPE=1 rings are the restored portion of
// a partially-restored case (changed green); they belong to the chronological
// view only, never Current. Fall back to all rings if no still-out ring exists.
function currentPairs(c){
  const pairs = ringPairs(c);
  if (mode !== "current" || c.curCust <= 0) return pairs;
  const cur = pairs.filter(p => p.t !== "1");
  return cur.length ? cur : pairs;
}
function inCase(lat,lng,c){ return currentPairs(c).some(p=>pointInPolygon(lat,lng,p.ring)); }
function headlinePopup(c){ return c.curCust > 0 ? c.curCust.toLocaleString() + " homes without power" : (c.status==="scheduled"||c.status==="planned") ? "Planned outage" : "Power restored"; }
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

// SaskPower planned text is a verbatim paragraph ("A planned outage is
// scheduled for Dec 15 at 1:00 PM until Dec 15 at 4:00 PM. Number of
// customers affected: 3065, outage reason: System Improvement.") — parse
// it down to the facts, numbers formatted. Fallback: formatted original.
function fmtNums(t){ return String(t).replace(/\\b\\d{4,}\\b/g, n => (+n).toLocaleString()); }
function plannedSummary(o){
  const m = /scheduled for (.+?) until (.+?)\\.\\s*Number of customers affected:\\s*([\\d,]+)(?:,\\s*outage reason:\\s*(.+?))?\\.?\\s*$/i.exec(o.latest || "");
  if (!m) return null;
  const start = m[1].replace(" at ", " "), endFull = m[2].replace(" at ", " ");
  const endDay = endFull.replace(/\\s+\\d{1,2}:\\d{2}\\s*[AP]M$/i, "");
  const end = start.startsWith(endDay) ? endFull.slice(endDay.length).trim() : endFull;
  return { startTs: Date.parse(start + " " + new Date().getFullYear()), homes: (+m[3].replace(/,/g,"")).toLocaleString(),
    meta: "Starts <b>" + esc(start) + "</b> · ends <b>" + esc(end) + "</b>" +
      (m[4] ? " · " + esc(m[4].trim()) : "") };
}
async function loadProvince(fly){
  const seq = ++provinceSeq, modeAtStart = mode;
  let d;
  try { const r = await fetch("/outages/province"); if (!r.ok) throw 0; d = await r.json(); }
  catch { showToast("⚠️ Couldn't load SaskPower areas — try again"); return; }
  if (seq !== provinceSeq || modeAtStart !== mode) return; // stale mode switch
  provinceData = d; provinceLoadedMode = mode; provinceShown = [];
  provinceLayer.clearLayers();
  const bounds = [];
  let active = 0;
  for (const o of d.outages){
    if (/restored/i.test(o.latest)) continue;
    const planned = /^planned$/i.test(o.planned);
    if (mode === "scheduled" ? !planned : planned) continue;
    active++; provinceShown.push(o);
    for (const poly of o.polygons){
    const provPoly = L.polygon(poly, { pane:"provincePane", color: planned ? "#93c5fd" : "#fca5a5", weight:1.2,
      dashArray:"5 4", opacity:.75, fillColor: planned ? "#60a5fa" : "#f87171", fillOpacity: planned ? .10 : .07 });
    provPoly._baseFill = planned ? .10 : .07; provPoly._region = o.region;
    provPoly
      .bindPopup((() => { const ps = planned ? plannedSummary(o) : null;
        return "<b>" + esc(o.region) + "</b>" + (ps ? " · " + ps.homes + " homes<br>" + ps.meta
          : "<br>" + esc(fmtNums(o.latest))) +
          "<br><i>SaskPower, updated " + esc(o.updated) + "</i>"; })())
      .addTo(provinceLayer);
    bounds.push(...poly);
    }
  }
  provinceLayer.eachLayer(l => l.setStyle && l.setStyle({ fillOpacity: map.getZoom() >= 14 ? .03 : (l._baseFill ?? .07) }));
  if (!chronoActive) provinceLayer.addTo(map);
  if (fly && bounds.length) flyCamera(bounds);
  if (fly) showToast(active + " SaskPower areas out across Saskatchewan");
  updateHeaderCounts(); appendProvinceCards(); tryFit();
}
async function load(){
  const a = document.getElementById("auto"); if (a) a.classList.add("busy");
  try { return await loadInner(); } catch(e){ showToast('⚠️ Could not refresh — showing last data'); }
  finally { if (a) a.classList.remove("busy"); }
}
async function loadInner(){
  const seq = ++loadSeq, modeAtStart = mode;
  const res = await fetch("/outages/api?mode=" + mode);
  if (!res.ok) throw new Error("api " + res.status);
  const data = await res.json();
  if (seq !== loadSeq || modeAtStart !== mode) return; // stale mode switch
  lastCases = data.cases; cityLoadedMode = mode; cityTotals = data.totals;
  updateHeaderCounts();
  const stillOut = data.totals.customersStillOut;
  window._fetchedAt = Date.parse(data.fetchedAt); tickUpdated();
  // Unchanged data (most 60s polls): skip full polygon/card rebuild —
  // the main-thread cost on dumb devices. Header/verdict still refresh.
  const sig = mode + "|" + chronoActive + "|" + JSON.stringify(data.cases);
  if (sig === window._renderSig && shapes.size){
    if (checkedPoint && !chronoActive) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
    return;
  }
  window._renderSig = sig;

  const changedAt = (c) => {
    const rt = c.curCust === 0 && c.restoreTime ? parseCityTime(c.restoreTime).getTime() : 0;
    const ot = parseCityTime(c.outTime).getTime() || 0;
    return Math.max(rt || 0, ot);
  };
  const shown = mode === "current" && !chronoActive ? data.cases.filter(c => c.curCust > 0) : data.cases;
  const cases = [...shown].sort((a,b)=> mode === "scheduled" ? (parseCityTime(a.outTime)-parseCityTime(b.outTime)) : (changedAt(b)-changedAt(a) || b.curCust-a.curCust));
  layer.clearLayers(); shapes.clear();
  if (!chronoActive && !map.hasLayer(layer)) layer.addTo(map);
  // Live-view unification: one flat-fill path per colour bucket (all rings
  // as subpaths, winding normalised) so overlaps never double-darken and
  // internal borders vanish. Per-case rings below become invisible
  // hit/highlight layers, so popups and drawer sync are untouched.
  // Chronological view stays per-case (red/green/pocket states matter).
  const unifyLive = mode === "current" && !chronoActive;
  if (unifyLive){
    const buckets = new Map();
    for (const c of cases) for (const {ring,t} of ringPairs(c)){
      if (t === "1" && c.curCust > 0) continue; // restored pocket: timeline only
      const rc = t === "1" ? "#4ade80" : t === "2" ? "#f87171" : colorOf(c);
      const rout = t === "2" ? true : t === "1" ? false : isOut(c);
      const key = rc + "|" + (rout ? .32 : .10);
      if (!buckets.has(key)) buckets.set(key, { rc, op: rout ? .32 : .10, rings: [] });
      buckets.get(key).rings.push(normRing(ring));
    }
    for (const b of buckets.values())
      L.polygon(b.rings, { renderer: L.svg(), stroke:false, fillColor:b.rc,
        fillOpacity:b.op, fillRule:"nonzero", interactive:false }).addTo(layer);
  }
  const list = document.getElementById("list");
  const savedScroll = list.scrollTop;
  list.innerHTML = cases.length ? "" : '<div class="empty">' + (mode === "scheduled" ? "No scheduled outages." : "No outages right now. 🎉") + '</div>';
  let lastGroup = null;

  for (const c of cases){
    const color = colorOf(c), out = isOut(c);
    const isSched = c.status === "scheduled" || c.status === "planned";
    const popup = "<b>" + headlinePopup(c) + "</b>" + (isSched
      ? "<br>Starts " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
        "<br>Ends " + fmtTime(c.restoreTime) +
        "<br><b>" + c.initCust.toLocaleString() + "</b> homes affected"
      : "<br>Out since " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
        (c.initCust > c.curCust ? "<br><b>" + c.curCust.toLocaleString() + "</b> still out of " + c.initCust.toLocaleString() + " affected" : "") +
        (c.restoreTime ? "<br>Est. restore: " + fmtTime(c.restoreTime) : "")) +
      (c.cause && c.cause.toLowerCase() !== "unknown" ? "<br>Cause: " + esc(c.cause) : "") +
      (c.message ? "<br>" + esc(c.message) : "");
    let shape = null;
    const pairs = currentPairs(c);
    if (pairs.length){
      shape = L.layerGroup();
      pairs.forEach(({ring,t})=>{
        const rc = t === "1" ? "#4ade80" : t === "2" ? "#f87171" : color;
        const rout = t === "2" ? true : t === "1" ? false : out;
        L.polygon(ring, unifyLive
          ? { stroke:false, color: rc, weight:3, fillColor: rc, fillOpacity:0.001, opacity:0.95 }
          : { color: rc, weight: rout?2.5:1.5, fillColor: rc,
              fillOpacity: rout?0.32:0.10, opacity: rout?0.95:0.55 }).addTo(shape);
      });
      shape.getBounds = () => L.latLngBounds(pairs.map(p=>p.ring).flat());
      shape.setStyle = (st) => shape.eachLayer(l => l.setStyle && l.setStyle(
        unifyLive ? { stroke: (st.weight || 0) >= 5, weight:3 } : st));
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
          if (on) scrollCardIntoList(el);
        });
      });
    }

    const card = document.createElement("article");
    card.className = "card"; card.dataset.serial = c.serial; card.dataset.start = parseCityTime(c.outTime).getTime() || ""; card.style.borderLeftColor = color; if (!out && c.status !== "scheduled" && c.status !== "planned") card.style.opacity = "0.55";
    const headline = out ? c.curCust.toLocaleString() + " homes without power"
      : (c.status === "scheduled" || c.status === "planned") ? "Planned outage · " + c.initCust.toLocaleString() + " homes"
      : "Power restored";
    const isSchedCard = c.status === "scheduled" || c.status === "planned";
    const restore = c.restoreTime ? (isSchedCard ? " · ends <b>" : " · back by <b>") + fmtTime(c.restoreTime) + "</b>" : "";
    const when = isSchedCard ? 'Starts <b>' + fmtTime(c.outTime) + "</b> (" + ago(c.outTime) + ")"
      : out ? 'Since <b>' + playTime(parseCityTime(c.outTime).getTime()) + "</b> · " + durShort(Date.now() - parseCityTime(c.outTime))
      : 'Was out from <b>' + fmtTime(c.outTime) + "</b>";
    card.innerHTML = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + headline + "</h2>" +
      '<div class="meta">' + when + restore +
      (c.cause && c.cause.toLowerCase() !== "unknown" ? " · cause: " + esc(c.cause) : "") +
      (c.message ? "<br>" + esc(c.message) : "") + "</div>";
    const activate = () => {
      shrinkDrawerForCentering();
      selectedSerial = c.serial;
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      scrollCardIntoList(card);
      for (const [serial, sh] of shapes)
        if (sh.setStyle) sh.setStyle({ weight: serial === c.serial ? 5 : 2.5 });
      const s = shapes.get(c.serial);
      if (chronoActive){ renderChrono();
        const pairs = currentPairs(c);
        if (pairs.length) fitCamera(L.latLngBounds(pairs.map(p=>p.ring).flat()).pad(0.25), { maxZoom: 16 });
      } else if (s){ if (s.getBounds) fitCamera(s.getBounds().pad(0.25), { maxZoom: 16 }); else centerPoint(s.getLatLng().lat, s.getLatLng().lng, 15); s.openPopup(); }
    };
    card.onclick = activate;
    list.appendChild(card);
  }
  appendProvinceCards();
  list.scrollTop = savedScroll;
  // Playbar first: tryFit pads for drawer+playbar, and buildTimeline is
  // what unhides the playbar. Fitting first framed outages under it.
  buildTimeline();
  positionPlaybar();
  tryFit();
  if (checkedPoint && !chronoActive) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
}
function updateHeaderCounts(){
  if (!cityTotals) return;
  const sched = mode === "scheduled";
  const prov = provinceLoadedMode === mode ? provinceShown.length : 0;
  document.getElementById("s-outages").textContent = sched ? cityTotals.outages + prov : cityTotals.outages;
  document.getElementById("s-still").textContent = sched ? prov : cityTotals.customersStillOut.toLocaleString();
  document.getElementById("s-affected").textContent = sched ? cityTotals.customersAffected.toLocaleString() : cityTotals.customersAffected.toLocaleString();
  document.getElementById("s-outages-l").textContent = sched ? "planned" : "outages";
  document.getElementById("s-still-l").textContent = sched ? "SaskPower areas" : "without power";
  document.getElementById("s-affected-l").textContent = sched ? "city homes" : "affected";
  document.querySelector(".stat.hot").style.setProperty("--hot", sched ? "#60a5fa" : "#f87171");
}
// SaskPower planned areas get drawer cards too (Scheduled only): without
// them the map showed 13 blue areas the list/counts pretended didn't exist.
function appendProvinceCards(){
  const list = document.getElementById("list");
  list.querySelectorAll(".province-card").forEach(el => el.remove());
  if (mode !== "scheduled" || provinceLoadedMode !== mode || cityLoadedMode !== mode) return;
  const empty = list.querySelector(".empty"); if (empty && provinceShown.length) empty.remove();
  for (const o of provinceShown){
    const card = document.createElement("article");
    card.className = "card province-card"; card.style.borderLeftColor = "#60a5fa";
    const ps = plannedSummary(o);
    card.dataset.start = (ps && ps.startTs) || "";
    card.innerHTML = '<h2><span class="dot c-60a5fa"></span>Planned · ' + esc(o.region) +
      (ps ? " · " + ps.homes + " homes" : "") + "</h2>" +
      '<div class="meta">' + (ps ? ps.meta : esc(fmtNums(o.latest))) +
      "<br><i>SaskPower, updated " + esc(o.updated) + "</i></div>";
    card.onclick = () => {
      shrinkDrawerForCentering();
      selectedSerial = null;
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      scrollCardIntoList(card);
      provinceLayer.eachLayer(l => l.setStyle && l.setStyle(l._region === o.region ? { weight:3.5, opacity:1 } : { weight:1.2, opacity:.75 }));
      const pts = o.polygons.flat();
      if (pts.length) fitCamera(L.latLngBounds(pts).pad(0.15), { maxZoom: 13 });
    };
    list.appendChild(card);
  }
  // Soonest first across BOTH feeds: city cards and SaskPower cards
  // interleaved by start time, not city-then-province blocks.
  [...list.querySelectorAll(".card")]
    .sort((a,b) => (parseFloat(a.dataset.start)||Infinity) - (parseFloat(b.dataset.start)||Infinity))
    .forEach(el => list.appendChild(el));
}
// Fit only once BOTH city + province data for the CURRENT mode are in:
// fitting mid-switch used the previous mode's province bounds (whole
// province in Current, Saskatoon-only in Scheduled) — the framing bug.
let firstFit = true;
function tryFit(){
  if (fittedOnce) { updateResetToast(); return; }
  if (cityLoadedMode !== mode || provinceLoadedMode !== mode) return;
  fittedOnce = true;
  // Initial view = whole map: every active polygon/case in frame, plus the
  // visitor's cf-location point when in Saskatchewan (location informs the
  // fit, never crops it). Cropped polygons read as a rendering bug.
  const includeMe = firstFit && _cfInSK;
  firstFit = false;
  fitToOutages(false, includeMe);
}
function fitToOutages(full = true, includeMe = false){
  const cityBounds = [];
  for (const s of shapes.values()) if (s.getBounds) cityBounds.push(s.getBounds());
  const bounds = [...cityBounds];
  if (provinceLoadedMode === mode)
    provinceLayer.eachLayer(l => { if (l.getBounds) bounds.push(l.getBounds()); });
  if (!bounds.length){ fitBoundsCache = null; fitShapeBounds = []; updateResetToast(); return; }
  fitShapeBounds = bounds;
  // extend() mutates: union into a clone, or cityBounds[0] silently becomes
  // the whole-province bounds and the city framing fits that instead.
  const union = (arr) => arr.reduce((a,x)=>a.extend(x),
    L.latLngBounds(arr[0].getSouthWest(), arr[0].getNorthEast()));
  const b = union(bounds);
  fitBoundsCache = b;
  if (includeMe) b.extend([+CF_LOC.lat, +CF_LOC.lng]);
  // Whole map: city + province together, padded for drawer/playbar so no
  // polygon is cropped by the sheet.
  fitCamera(b, { maxZoom: 15, minZoom: 6 });
  positionResetToast();
}
let fitBoundsCache = null;
function positionResetToast(){
  const toast = document.getElementById("reset-toast");
  if (window.innerWidth > 760){ toast.style.bottom = ""; return; }
  const bar = document.getElementById("playbar");
  const sheetH = document.getElementById("sheet").getBoundingClientRect().height;
  toast.style.bottom = (sheetH + (bar.hidden ? 12 : 24 + bar.getBoundingClientRect().height)) + "px";
}
function updateResetToast(){
  const toast = document.getElementById("reset-toast");
  positionResetToast();
  if (!fitBoundsCache){ toast.hidden = true; return; }
  const view = map.getBounds();
  // Hide when already framed on all outages (province-wide fit included —
  // the old zoom>=11 rule could never hide it there), or zoomed in on any
  // shown outage. Show when panned/zoomed away from every outage.
  const framedAll = view.contains(fitBoundsCache);
  const atOutage = map.getZoom() >= 9 && fitShapeBounds.some(b => view.intersects(b));
  const framedWide = map.getZoom() <= 7 && view.intersects(fitBoundsCache);
  toast.hidden = framedAll || atOutage || framedWide;
}
map.on("moveend zoomend", updateResetToast);
map.on("zoomend", () => provinceLayer.eachLayer(l => l.setStyle &&
  l.setStyle({ fillOpacity: map.getZoom() >= 14 ? .03 : (l._baseFill ?? .07) })));
document.getElementById("reset-toast").onclick = () => { clearAddressForNavigation(); fitToOutages(); };

document.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => {
  mode = b.dataset.mode; fittedOnce = false;
  sheet.classList.remove("collapsed","expanded");
  document.getElementById("list").style.maxHeight = ""; drawerState = "peek";
  positionPlaybar();
  stopPlayback(); exitChrono(false);
  syncReportVisibility();
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  if (map.hasLayer(layer)) map.removeLayer(layer);
  document.querySelectorAll("[data-mode]").forEach(x=>x.setAttribute("aria-pressed", x===b));
  load(); loadProvince().catch(()=>{});
  if (checkedPoint) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
});
let addrBusy = false;
async function checkAddress(q, hit){
  if (addrBusy) return;
  addrBusy = true;
  const btn = document.getElementById("addr-check");
  btn.disabled = true; btn.textContent = "…";
  hideSuggest();
  try {
    let h = hit;
    if (!h){
      const r = await fetch("/outages/geocode?v=4&q=" + encodeURIComponent(q));
      const hits = await r.json();
      h = hits && hits[0];
    }
    if (!h){
      clearChecked(false);
      setVerdict("warn", "Not found — check the address");
      return;
    }
    const lat = +h.lat, lng = +h.lon;
    checkedPoint = { lat, lng }; checkedQuery = q; checkedLabel = q;
    syncReportVisibility();
    document.getElementById("report-note").innerHTML = "Reporting for <b>" + esc(q) + "</b>";
    markPoint(lat, lng);
    await showVerdict(lat, lng, q);
    shrinkDrawerForCentering();
    centerPoint(lat, lng, 15);
  } catch { clearChecked(false); setVerdict("warn", "Address lookup failed — try again"); }
  finally { addrBusy = false; btn.disabled = false; btn.textContent = "Check"; }
}
document.getElementById("addr-form").onsubmit = (e) => {
  e.preventDefault();
  const q = document.getElementById("addr").value.trim();
  if (!q) return;
  document.getElementById("addr").blur();
  checkAddress(q);
};
let reportLayer = L.layerGroup();
// Personal reports are CURRENT power state: they belong only in the live
// Current view. Hidden in Scheduled (future planned work) and in the
// chronological view (a report stamped "now" would lie about the past).
// The Report button follows the same rule, or a report filed from
// Scheduled would thank the user for a dot they cannot see.
function syncReportVisibility(){
  const show = mode === "current" && !chronoActive;
  if (show && !map.hasLayer(reportLayer)) reportLayer.addTo(map);
  if (!show && map.hasLayer(reportLayer)) map.removeLayer(reportLayer);
  const btn = document.getElementById("report-btn");
  const addrEl = document.getElementById("addr");
  const hasCheckedAddress = !!(checkedPoint && checkedQuery &&
    addrEl && addrEl.value.trim() === checkedQuery);
  if (btn) btn.hidden = !(show && hasCheckedAddress);
  if (!show) document.querySelectorAll(".menu").forEach(m => m.hidden = true);
}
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
    syncReportVisibility();
  } catch {}
}
let checkedPoint = null, checkedQuery = null, checkedLabel = "";
function setVerdict(kind, html){
  const out = document.getElementById("addr-result");
  out.className = "v-" + kind;
  out.innerHTML = '<span class="vdot" aria-hidden="true"></span><span>' + html + "</span>";
  out.hidden = false;
}
function clearChecked(fit){
  checkedPoint = null; checkedQuery = null; checkedLabel = "";
  document.getElementById("addr-result").hidden = true;
  document.getElementById("report-btn").hidden = true;
  document.querySelectorAll(".menu").forEach(m => m.hidden = true);
  if (window._meMarker){ map.removeLayer(window._meMarker); window._meMarker = null; }
  if (window._meRing){ map.removeLayer(window._meRing); window._meRing = null; }
  if (fit) fitToOutages();
}
function markPoint(lat, lng, accuracy){
  if (window._meMarker) map.removeLayer(window._meMarker);
  if (window._meRing) map.removeLayer(window._meRing);
  window._meRing = accuracy && accuracy > 30
    ? L.circle([lat,lng], { pane:"meRingPane", radius: Math.min(accuracy, 150), color:"#60a5fa", weight:1,
        opacity:.35, fillColor:"#60a5fa", fillOpacity:.06, interactive:false }).addTo(map) : null;
  // divIcon at exact pixel size: constant screen size at every zoom, no
  // circleMarker ballooning mid-flyTo. iconSize == dot size, anchor centred.
  window._meMarker = L.marker([lat,lng], { pane:"mePane", zIndexOffset:1000,
    icon: L.divIcon({ className:"me-dot-wrap",
    html:'<span class="me-dot"></span>', iconSize:[20,20], iconAnchor:[10,10] }),
    interactive:false, keyboard:false }).addTo(map);
}
// One verdict for address check, locate, and dropped pin. label = short
// address, or null for "you". Returns nothing; renders into the status row.
async function showVerdict(lat, lng, label){
  const ptAtStart = checkedPoint;
  if (!provinceData) await loadProvince().catch(()=>{});
  if (ptAtStart && checkedPoint !== ptAtStart) return; // cleared while loading
  const inside = (lastCases||[]).filter(c => inCase(lat,lng,c) &&
    (mode === "scheduled" ? (c.status === "scheduled" || c.status === "planned") : c.curCust > 0));
  const spIn = provinceData ? provinceData.outages.filter(o => !/restored/i.test(o.latest) &&
    (mode === "scheduled" ? /^planned$/i.test(o.planned) : !/^planned$/i.test(o.planned)) &&
    o.polygons.some(p => pointInPolygon(lat,lng,p))) : [];
  const at = label ? " at <b>" + esc(label) + "</b>" : " where you are";
  if (mode === "scheduled"){
    if (inside.length) setVerdict("warn", "Planned outage" + at + " · starts " + fmtTime(inside[0].outTime));
    else if (spIn.length) setVerdict("warn", "SaskPower planned outage" + at + " · " + esc(spIn[0].region));
    else setVerdict("ok", "No planned outage" + at);
  } else if (inside.length){
    setVerdict("out", (label ? "Outage" + at : "You're in an outage") + " · " +
      inside[0].curCust.toLocaleString() + " homes still out");
  } else if (spIn.length){
    setVerdict("out", "SaskPower outage" + at + " · " + esc(spIn[0].region));
  } else {
    setVerdict("ok", "No outage" + at);
  }
}
function toggleMenu(id){
  for (const m of document.querySelectorAll(".menu"))
    m.hidden = (m.id !== id) ? true : !m.hidden;
  document.getElementById("report-btn").setAttribute("aria-expanded", !document.getElementById("report-menu").hidden);
  
}
document.getElementById("report-btn").onclick = () => { map.closePopup(); toggleMenu("report-menu"); };

document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".menu-wrap")){
    document.querySelectorAll(".menu").forEach(m => m.hidden = true);
    document.getElementById("report-btn").setAttribute("aria-expanded", "false");
  }
});
async function sendReport(kind, lat, lng){
  try {
    const r = await fetch("/outages/report", { method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ lat, lng, kind }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok){
      setVerdict("ok", "Reported — thank you. Fades over 6 hours.");
      loadReports(); shrinkDrawerForCentering(); centerPoint(lat, lng, Math.max(map.getZoom(), 15));
    } else setVerdict("warn", esc(d.error || "Report failed — try again"));
  } catch { setVerdict("warn", "Report failed — try again"); }
}
document.querySelectorAll("[data-report]").forEach(b => b.onclick = () => {
  const kind = b.dataset.report;
  document.querySelectorAll(".menu").forEach(m => m.hidden = true);
  const out = document.getElementById("addr-result");
  if (checkedPoint){ sendReport(kind, checkedPoint.lat, checkedPoint.lng); return; }
  setVerdict("info", "Getting your location…");
  navigator.geolocation.getCurrentPosition(
    (pos) => sendReport(kind, pos.coords.latitude, pos.coords.longitude),
    () => { setVerdict("warn", "Location unavailable — check your address first"); },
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
  if (r.ok) setVerdict("ok", "Feedback received — thank you.");
  else setVerdict("warn", esc(d.error || "Feedback failed"));
};
const sheet = document.getElementById("sheet");
const handle = document.getElementById("handle");
let drag = null;
let drawerState = "peek"; // collapsed | peek | expanded | custom
function drawerList(){ return document.getElementById("list"); }
function drawerMaxH(){
  const bar = document.getElementById("playbar");
  const barH = bar && !bar.hidden ? bar.getBoundingClientRect().height + 12 : 0;
  const mr = map.getContainer().getBoundingClientRect();
  // Leave a usable map strip (seg + ~90px) above playbar+drawer.
  return Math.max(120, mr.height - 28 - barH - 150);
}
function peekH(){ return Math.round(window.innerHeight * 0.30); }
function expandedH(){ return Math.round(window.innerHeight - 300); }
// Keep the geo point at the centre of the VISIBLE strip fixed when the
// drawer grows/shrinks: visible centre moves delta/2, so pan content by
// the same amount. Without this, expanding the drawer buried whatever
// was centred under the sheet+playbar.
function panForDrawerDelta(oldSheetH, newSheetH){
  const delta = newSheetH - oldSheetH;
  if (window.innerWidth > 760 || Math.abs(delta) < 2) return;
  markProgrammaticMove();
  map.panBy([0, delta / 2], { animate:false });
}
function setDrawer(state, px, pan = true){
  const oldH = sheet.getBoundingClientRect().height;
  const list = drawerList();
  sheet.classList.remove("collapsed","expanded");
  if (state === "collapsed"){ list.style.maxHeight = "0px"; sheet.classList.add("collapsed"); }
  else if (state === "peek"){ list.style.maxHeight = ""; }
  else if (state === "expanded"){ list.style.maxHeight = expandedH() + "px"; sheet.classList.add("expanded"); }
  else { list.style.maxHeight = Math.max(0, Math.min(drawerMaxH(), Math.round(px))) + "px"; }
  drawerState = state;
  handle.setAttribute("aria-expanded", String(state !== "collapsed"));
  positionPlaybar();
  if (pan) panForDrawerDelta(oldH, sheet.getBoundingClientRect().height);
}
// Centering a target under a tall drawer frames it into a sliver.
// Shrink to peek first (standard map behaviour), then frame in the
// real visible strip. No pan: the fit/centre that follows supersedes it.
function shrinkDrawerForCentering(){
  if (window.innerWidth > 760) return;
  if (drawerList().getBoundingClientRect().height > peekH() + 24)
    setDrawer("peek", null, false);
}
handle.addEventListener("pointerdown", (e) => {
  if (window.innerWidth > 760) return;
  drag = { startY: e.clientY, startH: drawerList().getBoundingClientRect().height,
           startSheetH: sheet.getBoundingClientRect().height, moved:false };
  handle.setPointerCapture(e.pointerId);
});
handle.addEventListener("pointermove", (e) => {
  if (!drag) return;
  const dy = drag.startY - e.clientY;
  if (Math.abs(dy) > 6) drag.moved = true;
  if (!drag.moved) return;
  // Continuum: list follows the finger 1:1, playbar rides the live
  // height, map pans so the visible centre stays on the same ground.
  const oldSheetH = sheet.getBoundingClientRect().height;
  drawerList().style.maxHeight =
    Math.max(0, Math.min(drawerMaxH(), drag.startH + dy)) + "px";
  drawerState = "custom";
  sheet.classList.remove("collapsed","expanded");
  positionPlaybar();
  panForDrawerDelta(oldSheetH, sheet.getBoundingClientRect().height);
});
function endDrag(cancelled){
  if (!drag) return;
  const wasDrag = drag;
  drag = null;
  if (!wasDrag.moved && !cancelled){
    // Tap cycles collapsed -> peek -> expanded -> collapsed. From a
    // custom height, continue the cycle from the nearest named stop.
    let cur = drawerState;
    if (cur === "custom"){
      const h = drawerList().getBoundingClientRect().height;
      cur = h < peekH() * 0.6 ? "collapsed" : h > (peekH() + expandedH()) / 2 ? "expanded" : "peek";
    }
    setDrawer(cur === "collapsed" ? "peek" : cur === "peek" ? "expanded" : "collapsed");
  } else if (wasDrag.moved){
    // Release stays exactly where dropped (clamped to min/max only).
    const h = drawerList().getBoundingClientRect().height;
    if (h <= 2) setDrawer("collapsed", null, false);
    else { drawerState = "custom"; handle.setAttribute("aria-expanded","true"); positionPlaybar(); }
  }
  // The tap/drag's synthesized click lands on whatever the resized drawer
  // just revealed under the finger (a card -> fly+popup, or a polygon).
  const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
  document.addEventListener("click", eat, { capture:true, once:true });
  setTimeout(() => document.removeEventListener("click", eat, { capture:true }), 350);
}
handle.addEventListener("pointercancel", () => endDrag(true));
handle.addEventListener("pointerup", () => endDrag(false));
handle.addEventListener("keydown", (e) => {
  if (window.innerWidth > 760) return;
  const h = drawerList().getBoundingClientRect().height;
  if (e.key === "ArrowUp"){ e.preventDefault(); setDrawer("custom", h + 48); }
  else if (e.key === "ArrowDown"){ e.preventDefault(); setDrawer("custom", h - 48); }
  else if (e.key === "Enter" || e.key === " "){ e.preventDefault(); drag = { moved:false }; endDrag(false); }
});
function positionPlaybar(){
  const bar = document.getElementById("playbar");
  if (window.innerWidth > 760){ bar.style.bottom = ""; return; }
  // Sit just above the drawer whatever height it is: never buried under an
  // expanded sheet, never floating mid-map when collapsed.
  bar.style.bottom = (sheet.getBoundingClientRect().height + 12) + "px";
  // Expanded drawer lifts the playbar into the Legend chip, burying
  // prev/play under it. Hide the chip while they'd overlap.
  const lb = document.getElementById("legend-btn");
  if (lb && !bar.hidden){
    const overlap = bar.getBoundingClientRect().top < lb.getBoundingClientRect().bottom + 8;
    lb.style.visibility = overlap ? "hidden" : "";
    if (overlap) document.getElementById("legend-panel").classList.remove("open");
  } else if (lb) lb.style.visibility = "";
  if (typeof positionResetToast === "function") positionResetToast();
}
window.addEventListener("resize", () => {
  if (drawerState === "custom"){
    const list = drawerList();
    const h = parseFloat(list.style.maxHeight) || 0;
    if (h > drawerMaxH()) list.style.maxHeight = drawerMaxH() + "px";
  } else if (drawerState === "expanded"){
    drawerList().style.maxHeight = expandedH() + "px";
  }
  positionPlaybar();
});
function showToast(msg){
  let t = document.getElementById("toast");
  if (!t){ t = document.createElement("div"); t.id = "toast"; document.body.appendChild(t); }
  t.textContent = msg; t.className = "show";
  if (window.innerWidth <= 760){
    const bar = document.getElementById("playbar");
    const sheetH = document.getElementById("sheet").getBoundingClientRect().height;
    t.style.bottom = (sheetH + (bar.hidden ? 16 : 24 + bar.getBoundingClientRect().height)) + "px";
  } else t.style.bottom = "";
  clearTimeout(t._h); t._h = setTimeout(() => t.className = "", 4000);
}
let timeline = [], playTimer = null;
const PLAY_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
// Chronological view: changed polygons (restored green, re-outed red,
// partially-restored pockets) are shown ONLY here, coloured as they were at
// the playhead time. Current view never draws them (see currentPairs).
function ensureHistory(){
  if (historyBySerial || historyPromise) return historyPromise;
  historyPromise = (async () => {
    const out = {};
    try {
      const ids = (lastCases||[]).map(c => c.serial).join(",");
      const r = await fetch("/outages/history?serials=" + encodeURIComponent(ids));
      if (r.ok){ const d = await r.json(); Object.assign(out, d.histories || {}); }
    } catch {}
    historyBySerial = out;
    buildTimeline(); // rebuild with real change events; playhead time preserved
  })();
  return historyPromise;
}
// Archived SaskPower snapshots (cron, write-on-change): real province
// history for the scrubber instead of the updated-stamp heuristic.
function ensureProvHistory(){
  if (provHistory || provHistoryPromise) return provHistoryPromise;
  provHistoryPromise = (async () => {
    try {
      const r = await fetch("/outages/province-history");
      if (r.ok){ const d = await r.json(); if (Array.isArray(d.regions)) provHistory = d; }
    } catch {}
    buildTimeline();
    if (chronoActive) renderChrono();
  })();
  return provHistoryPromise;
}
function buildTimeline(){
  const range = document.getElementById("play-range");
  const bar = document.getElementById("playbar");
  if (mode !== "current"){ // timeline is the current-outage chronology only
    timeline = []; bar.hidden = true; return;
  }
  const prevValue = +range.value, prevMax = +range.max;
  const prevT = timeline[prevValue] ? timeline[prevValue].t : null;
  const wasAtEnd = prevMax === 0 || prevValue >= prevMax;
  timeline = [];
  for (const c of (lastCases||[])){
    if (c.status === "scheduled" || c.status === "planned") continue;
    const t = parseCityTime(c.outTime).getTime();
    if (Number.isFinite(t)) timeline.push({ t, c, kind:"out", count: c.initCust || c.curCust });
    const hist = historyBySerial && historyBySerial[c.serial];
    if (hist && hist.length){
      // Archived snapshots give every real change: red->green restorations,
      // green->red re-outages, and partial drops, at their observed times.
      for (let i = 1; i < hist.length; i++){
        if (hist[i].curCust === hist[i-1].curCust) continue;
        timeline.push({ t: hist[i].ts, c,
          kind: hist[i].curCust === 0 ? "restored" : "change", count: hist[i].curCust });
      }
    } else if (c.curCust === 0 && c.restoreTime){
      const rt = parseCityTime(c.restoreTime).getTime();
      if (Number.isFinite(rt) && rt > t && rt <= Date.now())
        timeline.push({ t: rt, c, kind:"restored", count: 0 });
    }
  }
  if (provHistory) for (const entry of provHistory.regions){
    let prev = null;
    for (const h of entry.history){
      const restoredNow = (/restored/i.test(h.latest) && !(prev && /restored/i.test(prev.latest))) ||
        (!h.present && prev && prev.present);
      if (restoredNow && !/^planned$/i.test(h.planned))
        timeline.push({ t: h.ts, c: null, kind: "prov-restored", label: entry.region });
      prev = h;
    }
  } else if (provinceData) for (const o of provinceData.outages){
    if (/^planned$/i.test(o.planned) || !/restored/i.test(o.latest)) continue;
    const upd = parseProvUpdated(o.updated, Date.now());
    if (upd !== null && upd <= Date.now())
      timeline.push({ t: upd, c: null, kind: "prov-restored", label: o.region });
  }
  timeline.sort((a,b)=>a.t-b.t);
  bar.hidden = timeline.length < 2;
  range.max = Math.max(0, timeline.length-1);
  // Refresh/history arrival must not teleport the playhead: live stays at the
  // end, chronological stays at the same moment in time.
  if (wasAtEnd && !playTimer) range.value = range.max;
  else if (prevT !== null){
    let idx = 0;
    timeline.forEach((ev,i)=>{ if (ev.t <= prevT) idx = i; });
    range.value = idx;
  } else range.value = Math.min(prevValue, +range.max);
  updatePlayLabel();
  positionPlaybar();
}
// State of one case at time t: null before it went out, else its rings with
// the colour they had then. Geometry is the latest snapshot (the feed gives
// no historical shapes); counts/colours come from archive + out/restore times.

// Homes out for one case at time t (null = not out yet). Same source the
// chronological polygons use, so drawer cards and map always agree.
function countAt(c, t){
  const outT = parseCityTime(c.outTime).getTime();
  if (!Number.isFinite(outT) || t < outT) return null;
  const hist = historyBySerial && historyBySerial[c.serial];
  let count = null;
  if (hist) for (const h of hist){ if (h.ts <= t) count = h.curCust; else break; }
  if (count === null){
    if (hist && hist.length) count = c.initCust || c.curCust; // before archiving began
    else {
      const rt = c.curCust === 0 && c.restoreTime ? parseCityTime(c.restoreTime).getTime() : NaN;
      count = Number.isFinite(rt) && t >= rt ? 0 : (c.curCust > 0 ? c.curCust : (c.initCust || 0));
    }
  }
  return count;
}
// Drawer cards rewind with the playhead: headline/dot/border/opacity show
// the state AT that moment, not the final state. Updated in place (only
// when the text actually changes) so scroll position never jitters.
function refreshChronoCards(t){
  for (const c of (lastCases||[])){
    if (c.status === "scheduled" || c.status === "planned") continue;
    const card = document.querySelector('.card[data-serial="' + c.serial + '"]');
    if (!card) continue;
    const count = countAt(c, t);
    let color, headline, meta, opacity;
    if (count === null){
      color = "#fbbf24"; opacity = "0.45";
      headline = "Not out yet";
      meta = 'Goes out <b>' + fmtTime(c.outTime) + "</b>";
    } else if (count > 0){
      color = c.status === "unverified" ? "#c084fc" : "#f87171"; opacity = "";
      headline = count.toLocaleString() + " homes without power";
      meta = 'Since <b>' + playTime(parseCityTime(c.outTime).getTime()) + "</b> · " + durShort(t - parseCityTime(c.outTime)) +
        (c.initCust > count ? " · of " + c.initCust.toLocaleString() + " affected" : "") +
        (c.cause && c.cause.toLowerCase() !== "unknown" ? " · cause: " + esc(c.cause) : "");
    } else {
      color = "#4ade80"; opacity = "0.55";
      headline = "Power restored";
      meta = 'Was out from <b>' + fmtTime(c.outTime) + "</b>";
    }
    const html = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + headline + "</h2>" +
      '<div class="meta">' + meta + "</div>";
    if (card._chronoHtml !== html){ card._chronoHtml = html; card.innerHTML = html; }
    card.style.borderLeftColor = color;
    card.style.opacity = opacity;
  }
}
function stateAt(c, t){
  if (c.status === "scheduled" || c.status === "planned") return null;
  const outT = parseCityTime(c.outTime).getTime();
  if (!Number.isFinite(outT) || t < outT) return null;
  const pairs = ringPairs(c);
  const count = countAt(c, t);
  if (count === 0) return pairs.map(p => ({ ...p, color:"#4ade80", out:false, count }));
  const partial = count < (c.initCust || count);
  const allRestoredRings = pairs.length && pairs.every(p => p.t === "1");
  return pairs.map(p => {
    const restoredPart = partial && p.t === "1" && !allRestoredRings;
    return { ...p, count, out: !restoredPart,
      color: restoredPart ? "#4ade80" : p.t === "2" ? "#f87171"
        : c.status === "unverified" ? "#c084fc" : "#f87171" };
  });
}
// "Dec 11 21:26" in Regina time (UTC-6) -> epoch ms, year from playhead.
function parseProvUpdated(s, refT){
  const m = /^([A-Z][a-z]{2}) (\\d{1,2}) (\\d{1,2}):(\\d{2})$/.exec(String(s || "").trim());
  if (!m) return null;
  const mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"].indexOf(m[1]);
  if (mon < 0) return null;
  const year = new Date(refT).getUTCFullYear();
  let t = Date.UTC(year, mon, +m[2], +m[3] + 6, +m[4]);
  if (t - refT > 86400000 * 180) t = Date.UTC(year - 1, mon, +m[2], +m[3] + 6, +m[4]);
  return t;
}
function renderChrono(){
  const ev = timeline[+document.getElementById("play-range").value];
  chronoLayer.clearLayers();
  if (!ev) return;
  refreshChronoCards(ev.t);
  const when = new Date(ev.t).toLocaleString("en-CA",
    { timeZone:"America/Regina", month:"short", day:"numeric", hour:"numeric", minute:"2-digit" });
  // SaskPower: archived snapshots (cron) give real as-of-playhead state
  // once the playhead reaches the archive start -- including areas since
  // restored/removed. Before that, fall back to per-area "updated": show
  // areas already reported by the playhead, never forward-fill today's
  // areas into the past. Popup carries the updated stamp either way.
  const provArchived = provHistory && provHistory.since !== null && ev.t >= provHistory.since;
  const provPoly = (polys, restored, popup) => { for (const poly of polys)
    L.polygon(poly, { pane:"provincePane", color: restored ? "#4ade80" : "#fca5a5", weight:1.2, dashArray:"5 4",
      opacity:.8, fillColor: restored ? "#4ade80" : "#f87171", fillOpacity: restored ? .14 : .07 })
      .bindPopup(popup).addTo(chronoLayer); };
  if (provArchived) for (const entry of provHistory.regions){
    let st = null, wasPresent = false;
    for (const h of entry.history){ if (h.ts <= ev.t){ if (h.present) wasPresent = true; st = h; } else break; }
    if (!st || /^planned$/i.test(st.planned)) continue;
    const restored = /restored/i.test(st.latest) || (!st.present && wasPresent);
    if (!st.present && !restored) continue;
    provPoly(entry.polygons, restored, "<b>" + esc(entry.region) + "</b><br>" +
      (restored ? "Power restored" : esc(fmtNums(st.latest))) +
      "<br><i>SaskPower, updated " + esc(st.updated) + "</i>");
  }
  else if (provinceData) for (const o of provinceData.outages){
    if (/^planned$/i.test(o.planned)) continue;
    const upd = parseProvUpdated(o.updated, ev.t);
    const restoredText = /restored/i.test(o.latest);
    if (!restoredText && upd !== null && upd > ev.t) continue;
    const restored = restoredText && (upd === null || upd <= ev.t);
    provPoly(o.polygons, restored, "<b>" + esc(o.region) + "</b><br>" +
      (restored ? "Power restored" : esc(fmtNums(o.latest))) +
      "<br><i>SaskPower, updated " + esc(o.updated) + "</i>");
  }
  for (const c of (lastCases||[])){
    const st = stateAt(c, ev.t);
    if (!st) continue;
    const hl = c.serial === (ev.c && ev.c.serial) || c.serial === selectedSerial;
    const count = st.length ? st[0].count : 0;
    const popup = "<b>" + (count > 0 ? count.toLocaleString() + " homes without power" : "Power restored") +
      "</b><br>" + when + "<br>Out since " + fmtTime(c.outTime);
    if (!st.length){
      if (Number.isFinite(c.lat) && Number.isFinite(c.lng))
        L.circleMarker([c.lat,c.lng], { radius:9, weight: hl?4:2,
          color: count > 0 ? "#f87171" : "#4ade80",
          fillColor: count > 0 ? "#f87171" : "#4ade80", fillOpacity:.5 })
          .bindPopup(popup).addTo(chronoLayer);
      continue;
    }
    for (const p of st)
      L.polygon(p.ring, { color:p.color, weight: hl ? 4 : p.out ? 2.5 : 1.5,
        fillColor:p.color, fillOpacity: p.out ? .32 : .14, opacity: p.out ? .95 : .65 })
        .bindPopup(popup).addTo(chronoLayer);
  }
}
function enterChrono(){
  if (mode !== "current") return;
  const was = chronoActive;
  chronoActive = true;
  if (!was) load(); // drawer gains restored cards so every event can scroll
  if (map.hasLayer(layer)) map.removeLayer(layer);
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  syncReportVisibility();
  if (!map.hasLayer(chronoLayer)) chronoLayer.addTo(map);
  ensureHistory(); ensureProvHistory();
  renderChrono();
}
function exitChrono(reload = true){
  const was = chronoActive;
  chronoActive = false;
  lastChronoSerial = null;
  if (was && reload) load(); // drawer back to still-out only
  chronoLayer.clearLayers();
  if (map.hasLayer(chronoLayer)) map.removeLayer(chronoLayer);
  if (!map.hasLayer(layer)) layer.addTo(map);
  if (provinceData && provinceLoadedMode === mode && !map.hasLayer(provinceLayer)) provinceLayer.addTo(map);
  syncReportVisibility();
}
// Drawer follows the playhead: smooth-scroll the list (never the page) to
// the card for the event at the playhead, unless the user just scrolled
// the drawer by hand (then highlight only, for a few seconds).
let lastChronoSerial = null, lastManualListScroll = 0, autoScrollUntil = 0, selectedSerial = null;
function scrollCardIntoList(card){
  const list = document.getElementById("list");
  const lr = list.getBoundingClientRect(), cr = card.getBoundingClientRect();
  const target = list.scrollTop + (cr.top - lr.top) - Math.max(0, (lr.height - cr.height) / 2);
  if (Math.abs(target - list.scrollTop) < 4) return;
  autoScrollUntil = Date.now() + 700;
  list.scrollTo({ top: Math.max(0, target), behavior: "smooth" });
}
function followPlayheadCard(ev){
  if (!chronoActive || !ev || !ev.c){ if (!ev || !ev.c) lastChronoSerial = null; return; }
  const card = document.querySelector('.card[data-serial="' + ev.c.serial + '"]');
  if (!card) return; // drawer still rebuilding; retry on next label update
  if (ev.c.serial === lastChronoSerial){
    const lr = document.getElementById("list").getBoundingClientRect(), cr = card.getBoundingClientRect();
    if (cr.top >= lr.top - 4 && cr.bottom <= lr.bottom + 4) return; // already in view
  }
  lastChronoSerial = ev.c.serial;
  if (Date.now() - lastManualListScroll < 2500) return;
  scrollCardIntoList(card);
}
function durShort(ms){
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return m + " min";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h";
  return Math.floor(h / 24) + "d " + (h % 24) + "h";
}
function playTime(ts){
  const tz = "America/Regina", d = new Date(ts);
  const day = d.toLocaleDateString("en-CA", { timeZone:tz, month:"short", day:"numeric" });
  const today = new Date().toLocaleDateString("en-CA", { timeZone:tz, month:"short", day:"numeric" });
  const hm = d.toLocaleTimeString("en-CA", { timeZone:tz, hour:"numeric", minute:"2-digit" })
    .replace(" p.m.", "p").replace(" a.m.", "a");
  return (day === today ? "" : day + " ") + hm;
}
function updatePlayLabel(){
  const range = document.getElementById("play-range");
  const i = +range.value;
  const ev = timeline[i];
  const lbl = document.getElementById("play-label");
  if (!chronoActive){
    lbl.textContent = timeline.length
      ? playTime(timeline[0].t) + " – now" : "";
  } else if (ev){
    lbl.textContent = playTime(ev.t) +
      (ev.kind === "prov-restored" ? " · SaskPower restored"
       : ev.kind === "restored" ? " · restored" : " · " + (ev.count ?? ev.c.curCust).toLocaleString() + " out");
  } else lbl.textContent = "";
  range.style.setProperty("--pct", (+range.max ? (+range.value / +range.max * 100) : 100) + "%");
  document.querySelectorAll(".card").forEach(el =>
    el.classList.toggle("active", chronoActive && !!ev && ((!!ev.c && el.dataset.serial === ev.c.serial) || el.dataset.serial === selectedSerial)));
  followPlayheadCard(ev);
  document.getElementById("play-prev").disabled = i <= 0;
  document.getElementById("play-next").disabled = i >= +range.max;
  // Back-to-live shows whenever the chronological view is on screen, even at
  // the final change, so the last restored state can be seen before exiting.
  const lv = document.getElementById("play-live");
  lv.classList.toggle("scrubbed", chronoActive);
  lv.textContent = chronoActive ? "↺ Live" : "● Live";
  lv.setAttribute("aria-label", chronoActive ? "Back to live" : "Live");
  if (chronoActive) renderChrono();
}
// Scrubbing enters the chronological view; the camera never moves.
// Coalesce to one render per frame: rebuilding every polygon at input-event
// rate is what made scrubbing feel (and look) rough.
let scrubRaf = 0;
const onScrub = () => {
  enterChrono();
  if (scrubRaf) return;
  scrubRaf = requestAnimationFrame(() => { scrubRaf = 0; updatePlayLabel(); });
};
document.getElementById("play-range").addEventListener("input", onScrub);
document.getElementById("play-range").addEventListener("change", onScrub);
// Scrolling the drawer highlights the polygon for the card at the top:
// swipe through the list, swipe through the outages in time order.
let listScrollRaf = null;
for (const evName of ["touchstart","wheel","pointerdown"])
  document.getElementById("list").addEventListener(evName,
    () => { lastManualListScroll = Date.now(); autoScrollUntil = 0; }, { passive:true });
document.getElementById("list").addEventListener("scroll", () => {
  if (Date.now() < autoScrollUntil) return; // our own playhead-follow scroll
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
function stopPlayback(){
  if (playTimer){ clearInterval(playTimer); playTimer = null;
    document.getElementById("play-btn").innerHTML = PLAY_SVG; }
}
function stepTimeline(delta){
  stopPlayback();
  const range = document.getElementById("play-range");
  range.value = Math.max(0, Math.min(+range.max, +range.value + delta));
  enterChrono(); updatePlayLabel();
}
document.getElementById("play-prev").onclick = () => stepTimeline(-1);
document.getElementById("play-next").onclick = () => stepTimeline(1);
document.getElementById("play-live").onclick = () => {
  stopPlayback();
  const range = document.getElementById("play-range");
  range.value = range.max;
  exitChrono(); updatePlayLabel();
};
document.getElementById("play-btn").onclick = (e) => {
  if (playTimer){ stopPlayback(); return; }
  const range = document.getElementById("play-range");
  if (+range.value >= +range.max) range.value = 0;
  enterChrono(); updatePlayLabel();
  e.currentTarget.innerHTML = PAUSE_SVG;
  playTimer = setInterval(() => {
    if (+range.value >= +range.max){ stopPlayback(); return; }
    range.value = +range.value + 1; updatePlayLabel();
    if (+range.value >= +range.max) stopPlayback(); // park on final change; Live exits
  }, 1400);
};
function tickUpdated(){
  if (!window._fetchedAt) return;
  const s = Math.max(0, Math.round((Date.now()-window._fetchedAt)/1000));
  const t = s < 60 ? s + "s ago" : Math.floor(s/60) + "m ago";
  const el = document.getElementById("updated"); if (el.textContent !== t) el.textContent = t;
}
setInterval(() => { if (!document.hidden) tickUpdated(); }, 1000);
load();
loadReports();
loadProvince().catch(()=>{});
const addrInput = document.getElementById("addr");
const addrClear = document.getElementById("addr-clear");
const suggestBox = document.getElementById("addr-suggest");
function hideSuggest(){ suggestBox.hidden = true; suggestBox.innerHTML = ""; }
let suggestSeq = 0, suggestTimer = null;
addrInput.addEventListener("input", () => {
  const q = addrInput.value.trim();
  addrClear.hidden = !q;
  // Editing after a check invalidates it: never report the old address.
  if (checkedPoint && q !== checkedQuery) clearChecked(false);
  clearTimeout(suggestTimer);
  if (q.length < 4 || q === checkedQuery){ hideSuggest(); return; }
  const seq = ++suggestSeq;
  suggestTimer = setTimeout(async () => {
    try {
      const r = await fetch("/outages/geocode?v=4&limit=5&q=" + encodeURIComponent(q));
      const hits = await r.json();
      if (seq !== suggestSeq || document.activeElement !== addrInput) return;
      const seen = new Set(), rows = [];
      for (const h of hits || []){
        const label = (h.display_name || "").split(",").slice(0, 3).join(",").trim();
        if (!label || seen.has(label)) continue;
        seen.add(label); rows.push({ label, h });
        if (rows.length >= 4) break;
      }
      if (!rows.length){ hideSuggest(); return; }
      suggestBox.innerHTML = "";
      for (const { label, h } of rows){
        const b = document.createElement("button");
        b.type = "button"; b.setAttribute("role", "option"); b.textContent = label;
        b.onclick = () => {
          const parts = label.split(",").map(x => x.trim());
          const short = (/^\d+$/.test(parts[1] || "") ? parts.slice(0, 3) : parts.slice(0, 2)).join(", ");
          addrInput.value = short; addrClear.hidden = false; addrInput.blur();
          checkAddress(short, h);
        };
        suggestBox.appendChild(b);
      }
      suggestBox.hidden = false;
    } catch { hideSuggest(); }
  }, 400);
});
addrInput.addEventListener("keydown", (e) => { if (e.key === "Escape") hideSuggest(); });
addrInput.addEventListener("blur", () => setTimeout(hideSuggest, 150));
addrClear.onclick = () => {
  addrInput.value = ""; addrClear.hidden = true; hideSuggest();
  clearChecked(true); addrInput.focus();
};
// Paul's rule: the address bar clears only when cleared explicitly (✕ /
// editing) or when the user navigates the map themselves (pan / zoom).
// Programmatic camera moves (check centering, card taps, fits, popup
// autopan) must NOT clear it — they mark programmaticMoveUntil, and
// dragstart/wheel/pinch/keyboard are user gestures by definition.
function clearAddressForNavigation(){
  if (!checkedPoint && !addrInput.value) return;
  addrInput.value = ""; addrClear.hidden = true; hideSuggest();
  clearChecked(false);
}
map.on("dragstart", clearAddressForNavigation);
map.on("zoomstart", () => {
  if (Date.now() > programmaticMoveUntil) clearAddressForNavigation();
});
map.getContainer().addEventListener("wheel", clearAddressForNavigation, { passive:true });
map.getContainer().addEventListener("dblclick", clearAddressForNavigation);
map.getContainer().addEventListener("touchmove", (e) => {
  if (e.touches.length >= 2) clearAddressForNavigation(); // pinch zoom
}, { passive:true });
map.getContainer().addEventListener("keydown", (e) => {
  if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight","+","-","=","_"].includes(e.key))
    clearAddressForNavigation();
});
document.getElementById("addr-locate").onclick = () => {
  const btn = document.getElementById("addr-locate");
  if (btn.classList.contains("busy")) return;
  if (!navigator.geolocation){
    setVerdict("warn", "Location unavailable — type your address");
    addrInput.focus(); return;
  }
  btn.classList.add("busy");
  setVerdict("info", "Getting your location…");
  navigator.geolocation.getCurrentPosition(async (pos) => {
    btn.classList.remove("busy");
    const { latitude: lat, longitude: lng, accuracy } = pos.coords;
    checkedPoint = { lat, lng }; checkedQuery = "Your location"; checkedLabel = "";
    addrInput.value = "Your location"; addrClear.hidden = false; hideSuggest();
    syncReportVisibility();
    document.getElementById("report-note").textContent = "Reporting for: your location";
    markPoint(lat, lng, accuracy);
    await showVerdict(lat, lng, null);
    shrinkDrawerForCentering();
    centerPoint(lat, lng, 15);
    try {
      const r = await fetch("/outages/geocode?lat=" + lat + "&lng=" + lng);
      const d = await r.json();
      if (d.display_name && checkedPoint && checkedPoint.lat === lat && checkedPoint.lng === lng
          && (addrInput.value.trim() === checkedQuery)){
        const short = d.display_name.split(",").slice(0,2).join(",").trim();
        addrInput.value = short; addrClear.hidden = false;
        checkedQuery = short; checkedLabel = short;
        document.getElementById("report-note").innerHTML = "Reporting for <b>" + esc(short) + "</b>";
        syncReportVisibility();
      }
    } catch {}
  }, () => {
    btn.classList.remove("busy");
    clearChecked(false);
    setVerdict("warn", "Location blocked — type your address");
    addrInput.focus();
  }, { enableHighAccuracy:false, timeout:8000, maximumAge:60000 });
};
map.on("contextmenu", async (e) => {
  const { lat, lng } = e.latlng;
  checkedPoint = { lat, lng }; checkedQuery = "Dropped pin"; checkedLabel = "";
  addrInput.value = "Dropped pin"; addrClear.hidden = false; hideSuggest();
  syncReportVisibility();
  document.getElementById("report-note").textContent = "Reporting for: dropped pin";
  markPoint(lat, lng);
  await showVerdict(lat, lng, null);
  try {
    const r = await fetch("/outages/geocode?lat=" + lat + "&lng=" + lng);
    const d = await r.json();
    if (d.display_name && checkedPoint && checkedPoint.lat === lat && checkedPoint.lng === lng
        && !addrInput.value.trim()){
      const short = d.display_name.split(",").slice(0,2).join(",").trim();
      addrInput.value = short; addrClear.hidden = false;
      checkedQuery = short; checkedLabel = short;
      document.getElementById("report-note").innerHTML = "Reporting for <b>" + esc(short) + "</b>";
      syncReportVisibility();
    }
  } catch {}
});let suppressLogoClick = false;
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
positionPlaybar();
setTimeout(() => { map.invalidateSize(); positionPlaybar(); }, 300);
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
setInterval(() => { if (!document.hidden && mode === "current" && !chronoActive && document.getElementById("auto").getAttribute("aria-pressed") === "true") loadReports(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && document.getElementById("auto").getAttribute("aria-pressed") === "true"){ load(); loadReports(); } });
</script>
</body>
</html>`;
