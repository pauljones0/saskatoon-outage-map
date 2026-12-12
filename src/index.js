// Saskatoon outage map — better front end on the City's own data feed.
// Upstream: POST https://outages.saskatoon.ca/Outages/Home/UpdatePushpin
//   (no params = current, ?M=s = scheduled, ?M=t = last 24 hours)
// Returns XML <NewDataSet><OMSCASES>…</OMSCASES></NewDataSet>, no auth.
// Deploy on any route you like, e.g. example.com/outages*

const UPSTREAM = "https://outages.saskatoon.ca/Outages/Home/UpdatePushpin";
const MODES = { current: "", scheduled: "?M=s", last24: "?M=t" };

// KV write budget (free tier: 1,000 puts/day; exceeded 2026-12-12, puts
// blocked till the daily reset). Every REPORTS.put path, sustained-storm
// worst case per day:
//   city churn case puts   hard cap 2 per 15-min window        = 192
//   city material/vanish   <=3 transitions/case x 50 cases     = 150
//     (new, restore/zero-cross, vanish; dedupe-skip stops repeats
//      while the index write is still coalescing)
//   cron:state index       1 merged key (active+timeline+
//     recent), at most every 5 min material / 15 min churn     = 288
//   prov:history           every 15 min, state-change only
//     (geometry/prune-only changes ride the next real change)  =  96
//   cron:guard             1 per collapse streak, assumed <=20  =  20
//   neighbour reports      2 puts each, assumed <=50/day       = 100
//   feedback               1 put each, assumed <=10/day        =  10
//   reports:index backfill one-time legacy only, 0 steady      =   0
//   total                                                       <=856
// Quiet days write ~nothing (all paths are write-on-change). Residuals
// no design on this tier can hard-bound: a case flip-flopping status
// >3x/day, upstream collapse flapping, or viral report volume.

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
  const cases = []; const bySerial = new Map();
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
    const existing = bySerial.get(serial0);
    if (existing) { existing.polygons.push(polygon); existing.types.push(type0); continue; }
    const nc = {
      polygons: [polygon], types: [type0],
      serial: serial0,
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
    };
    if (!nc.cause) delete nc.cause;
    if (!nc.message) delete nc.message;
    if (!nc.restoreTime) delete nc.restoreTime;
    cases.push(nc); bySerial.set(serial0, nc);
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
const _inflight = {};
async function api(mode, env) {
  const hit = _memo["api:"+mode]; if (hit && Date.now()-hit.ts < 45000) return new Response(hit.body, { headers: hit.headers });
  if (_inflight["api:"+mode]) return _inflight["api:"+mode].then(r => r.clone());
  const p = apiInner(mode, env).finally(() => delete _inflight["api:"+mode]);
  _inflight["api:"+mode] = p;
  return p.then(r => r.clone());
}
async function apiInner(mode, env) {
  const hit = _memo["api:"+mode];
  let res;
  try {
    res = await fetch(UPSTREAM + (MODES[mode] ?? ""), {
      method: "POST", signal: AbortSignal.timeout(8000),
      headers: { "Content-Length": "0", "User-Agent": "saskatoon-outage-map (open-source front end)" },
    });
  } catch { res = null; }
  if (!res || !res.ok) {
    if (hit) return new Response(hit.body, { headers: hit.headers }); // stale-if-error
    return new Response(JSON.stringify({ error: "City feed unavailable — try again" }), {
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
      // Recent-restored index lives in the merged cron:state key (one KV
      // put for all three cron indexes); legacy recent:index is the
      // pre-merge fallback until the cron writes its first state.
      const state = await env.REPORTS.get("cron:state", "json");
      const idx = (state && Array.isArray(state.recent) ? state.recent
        : await env.REPORTS.get("recent:index", "json")) || [];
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
  const mkey = "parcels:" + mode + ":" + serial;
  const mhit = _memo[mkey]; if (mhit && Date.now()-mhit.ts < 300000) return new Response(mhit.body, { headers: mhit.headers });
  let res;
  try { res = await fetch(UPSTREAM + (MODES[mode] ?? ""), {
    method: "POST", headers: { "Content-Length": "0" }, signal: AbortSignal.timeout(8000),
  }); } catch { res = null; }
  if (!res || !res.ok) {
    const stale = _memo[mkey];
    if (stale) return new Response(stale.body, { headers: stale.headers });
    return json({ error: "City feed unavailable — try again" }, 502);
  }
  const cases = parseCases(await res.text());
  const c = cases.find((x) => x.serial === serial);
  if (!c || !c.polygons[0] || c.polygons[0].length < 3)
    return new Response(JSON.stringify({ error: "case not found" }), { status: 404, headers: { "Content-Type": "application/json" } });
  const rings = c.polygons.filter((p,i)=>c.types[i]!=="1").map(p=>p.map(([lat, lng]) => [lng, lat]));
  const body = new URLSearchParams({
    geometry: JSON.stringify({ rings, spatialReference: { wkid: 4326 } }),
    geometryType: "esriGeometryPolygon",
    spatialRel: "esriSpatialRelIntersects",
    outFields: "FullAddress,StreetName,StreetNumber,StreetSuff,StreetPostDir",
    returnGeometry: "false", f: "json", resultRecordCount: "4000",
  });
  let r;
  try { r = await fetch("https://gisext.saskatoon.ca/arcgisod/rest/services/OD/LandSurface/MapServer/1/query", {
    method: "POST", body, signal: AbortSignal.timeout(10000),
    headers: { "User-Agent": "Mozilla/5.0 (saskatoon-outage-map)" },
  }); } catch { r = null; }
  if (!r || !r.ok) return json({ error: "parcel lookup unavailable" }, 502);
  const d = await r.json().catch(() => ({}));
  if (d.exceededTransferLimit) d._truncated = true;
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
  const pbody = JSON.stringify({
    serial, desc: c.desc, customersStillOut: c.curCust, customersAffected: c.initCust,
    parcelsInPolygon: feats.length, truncated: !!d._truncated,
    streets: Object.values(streets).sort((a, b) => b.parcels - a.parcels),
  });
  const pheaders = { "Content-Type": "application/json", "Cache-Control": "public, max-age=120, s-maxage=300, stale-while-revalidate=300" };
  _memo[mkey] = { ts: Date.now(), body: pbody, headers: pheaders };
  return new Response(pbody, { headers: pheaders });
}

async function ipHash(request, env) {
  if (!env.REPORT_SALT) throw new Error("REPORT_SALT secret not set");
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip + ":" + env.REPORT_SALT));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
async function readJsonCapped(request) {
  const len = +(request.headers.get("Content-Length") || 0);
  if (len > 4096) return null;
  const txt = await request.text().catch(() => "");
  if (txt.length > 4096) return null;
  try { return JSON.parse(txt); } catch { return null; }
}
async function submitReport(request, env) {
  const body = await readJsonCapped(request);
  if (!body) return json({ error: "That report didn't go through — try again" }, 400);
  const lat = Math.round(+body.lat * 1000) / 1000;
  const lng = Math.round(+body.lng * 1000) / 1000;
  const kind = ["out", "back", "light"].includes(body.kind) ? body.kind : null;
  if (!kind || !Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < 49.0 || lat > 60.0 || lng < -110.0 || lng > -101.0)
    return json({ error: "That spot is outside Saskatchewan" }, 400);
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
  if (grief) { delete _memo.reports; return json({ ok: true }); } // never publish grief-triggering report
  // No separate report:<hash> put: the index shard below is the record
  // listing reads, so a second put per report was pure quota burn.
  // Index so listing is a few KV reads, not list + N gets. Sharded by hash
  // (8 shards): one shared index key meant two reports landing in the same
  // second read-modify-wrote over each other and one silently vanished
  // from the map. Concurrent writers now almost always touch different
  // shards; listing merges shards + the legacy unsharded index (entries
  // there age out within 6h) and dedupes by hash.
  try {
    const shard = "reports:index:" + (parseInt(hash.slice(0, 2), 16) % 8);
    const idx = (await env.REPORTS.get(shard, "json")) || [];
    const kept = idx.filter(r => r.hash !== hash && now - r.ts < 21600000);
    kept.push({ hash, lat, lng, kind, ts: now });
    await env.REPORTS.put(shard, JSON.stringify(kept.slice(-500)));
  } catch {}
  delete _memo.reports;
  return json({ ok: true });
}
function spRestored(latest) {
  const t = (latest || "").toLowerCase();
  if (/expected|will be|estimated|still out|not yet/.test(t)) return false;
  return /repairs have been completed|power (has been )?restored|all customers.*restored/.test(t);
}
async function fetchProvinceOutages(fresh) {
  const cf = fresh ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 300, cacheEverything: true };
  const [jr, kr] = await Promise.all([
    fetch("https://www.saskpower.com/api/sitecore/Content/GetOutageJsonFile", { headers: { "User-Agent": "Mozilla/5.0" }, cf, signal: AbortSignal.timeout(10000) }),
    fetch("https://www.saskpower.com/api/sitecore/Content/GetOutageKmlFile", { headers: { "User-Agent": "Mozilla/5.0" }, cf, signal: AbortSignal.timeout(10000) }),
  ]);
  if (!jr.ok) throw new Error("saskpower json " + jr.status);
  const j = await jr.json();
  const kml = kr.ok ? await kr.text() : "";
  const norm = (x) => decodeEntities(String(x || "")).trim().toLowerCase().replace(/\s+/g, " ");
  const polys = {};
  for (const m of kml.matchAll(/<Placemark(?:\s[^>]*)?>([\s\S]*?)<\/Placemark>/g)) {
    const name = norm((m[1].match(/<name>([^<]*)<\/name>/) || [])[1] || "");
    if (!name) continue;
    for (const cm of m[1].matchAll(/<coordinates>([\s\S]*?)<\/coordinates>/g)) {
      let pts = cm[1].trim().split(/\s+/).map(p => { const [lng, lat] = p.split(",").map(Number); return [Math.round(lat*1e5)/1e5, Math.round(lng*1e5)/1e5]; })
        .filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[0] >= 49 && p[0] <= 60 && p[1] >= -110 && p[1] <= -101);
      if (pts.length < 3) continue;
      if (pts.length > 60) {
        const dec = pts.filter((_, i) => i % 3 === 0);
        if (dec[dec.length-1] !== pts[pts.length-1]) dec.push(pts[pts.length-1]); // keep closure
        pts = dec;
      }
      (polys[name] = polys[name] || []).push(pts);
    }
  }
  const seen = new Set();
  return (j.Outages || []).filter(o => {
    const alerts = [...(o.Alerts || [])].sort((a,b) => String(b.CreateDate||"").localeCompare(String(a.CreateDate||"")));
    o._latest = alerts[0] ? String(alerts[0].Message || "").trim() : "";
    o._updated = alerts[0] ? alerts[0].CreateDate : "";
    const k = o.Region + "|" + o.Planned + "|" + o._latest;
    return !seen.has(k) && seen.add(k);
  }).map(o => ({
    id: o.OutageId, region: o.Region, planned: o.Planned,
    plannedBool: /^planned$/i.test(String(o.Planned)) || o.Planned === true,
    restoredBool: spRestored(o._latest),
    latest: o._latest, updated: o._updated,
    polygons: polys[norm(o.Region)] || [],
  }));
}
async function province() {
  const hit = _memo.province; if (hit && Date.now()-hit.ts < 300000) return new Response(hit.body, { headers: hit.headers });
  if (_inflight.province) return _inflight.province.then(r => r.clone());
  const p = provinceInner().finally(() => delete _inflight.province);
  _inflight.province = p;
  return p.then(r => r.clone());
}
async function provinceInner() {
  const hit = _memo.province;
  let outages;
  try { outages = await fetchProvinceOutages(); }
  catch {
    if (hit) return new Response(hit.body, { headers: hit.headers });
    return json({ error: "SaskPower feed unavailable — try again" }, 502);
  }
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
  const store = (await env.REPORTS.get("prov:history", "json")) || { regions: {} };
  // Upstream hiccup must not archive a mass-restore: an empty or collapsed
  // response is skipped unless it persists across 4 runs (15 min), which
  // is a genuine all-restored province, not a glitch. Same guard key and
  // streak logic as the city archiver in scheduled().
  const present = Object.values(store.regions).filter(e => {
    const l = e.history[e.history.length - 1]; return l && l.present;
  }).length;
  const collapsed = present > 0 && (outages.length === 0 ||
    (present >= 8 && outages.length < present / 2));
  if (collapsed) {
    const guard = (await env.REPORTS.get("cron:guard", "json")) || {};
    const age = guard.provSince ? now - guard.provSince : null;
    // Archiver runs every 15 min: accept a collapse still present on the
    // next run (aged 12-40 min); older than that is a stale streak.
    if (age === null || age > 2400000) {
      guard.provSince = now;
      await env.REPORTS.put("cron:guard", JSON.stringify(guard), { expirationTtl: 3600 });
      return;
    }
    if (age < 720000) return;
  }
  let changed = false;
  const seen = new Set();
  for (const o of outages) {
    seen.add(o.region);
    let entry = store.regions[o.region];
    if (!entry) { entry = store.regions[o.region] = { region: o.region, polygons: o.polygons, history: [] }; }
    const last = entry.history[entry.history.length - 1];
    // Geometry-only change does not trigger a put (quota): polygons
    // refresh on the next state change; the live map uses live geometry,
    // archived geometry only feeds the scrubber.
    if (!last || !last.present || last.planned !== o.planned ||
        last.latest !== o.latest || last.updated !== o.updated) {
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
  // Pruning alone never triggers a put (quota): it rides the next real
  // change. Growth is bounded by state changes, so deferring is safe.
  const cutoff = now - 7 * 86400000;
  for (const [region, entry] of Object.entries(store.regions)) {
    const keepFrom = entry.history.findIndex(h => h.ts >= cutoff);
    if (keepFrom > 1) entry.history = entry.history.slice(keepFrom - 1);
    const last = entry.history[entry.history.length - 1];
    if (last && !last.present && last.ts < cutoff) delete store.regions[region];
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
  const idxKeys = ["reports:index",
    ...Array.from({ length: 8 }, (_, i) => "reports:index:" + i)];
  const idxParts = await Promise.all(idxKeys.map(k => env.REPORTS.get(k, "json").catch(() => null)));
  if (idxParts.some(Array.isArray)) {
    const byHash = new Map();
    for (const part of idxParts) if (Array.isArray(part))
      for (const r of part)
        if (Date.now() - r.ts < 21600000 &&
            (!byHash.has(r.hash) || byHash.get(r.hash).ts < r.ts))
          byHash.set(r.hash, r);
    reports = [...byHash.values()]
      .map(({ hash, ...r }) => ({ ...r, lat: Math.round(r.lat*1000)/1000, lng: Math.round(r.lng*1000)/1000 }));
  } else {
    // One-time fallback for reports stored before the index existed.
    const list = await env.REPORTS.list({ prefix: "report:", limit: 500 });
    reports = [];
    const backfill = [];
    for (const k of list.keys) {
      const v = await env.REPORTS.get(k.name);
      if (v) { const r = JSON.parse(v); reports.push(r); backfill.push({ hash: k.name.slice(7), ...r }); }
    }
    // Only backfill when there is something to backfill: writing an
    // empty index on every list call (no reports ever) burned quota.
    if (backfill.length)
      try { await env.REPORTS.put("reports:index", JSON.stringify(backfill)); } catch {}
  }
  reports = reports.map(r => ({ ...r, lat: Math.round(r.lat*1000)/1000, lng: Math.round(r.lng*1000)/1000 }));
  const rbody = JSON.stringify({ reports: reports.sort((a, b) => b.ts - a.ts) });
  const rheaders = { "Content-Type": "application/json", "Cache-Control": "public, max-age=15, s-maxage=30, stale-while-revalidate=60" };
  _memo.reports = { ts: Date.now(), body: rbody, headers: rheaders };
  return new Response(rbody, { headers: rheaders });
}
async function geocode(url) {
  const ua = { "User-Agent": "SaskatchewanOutages/1.0 (https://example.com/outages)" };
  const q = (url.searchParams.get("q") || "").trim().replace(/\s+/g, " ").slice(0, 200);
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
    const area = url.searchParams.get("area") === "1";
    const rlat = Math.round(lat * (area ? 1000 : 100000)) / (area ? 1000 : 100000);
    const rlng = Math.round(lng * (area ? 1000 : 100000)) / (area ? 1000 : 100000);
    upstream = "https://nominatim.openstreetmap.org/reverse?format=json&addressdetails=1" +
      (area ? "&zoom=14" : "") + "&lat=" + rlat + "&lon=" + rlng;
  }
  let r;
  try { r = await fetch(upstream, { headers: ua, cf: { cacheTtl: 86400, cacheEverything: true }, signal: AbortSignal.timeout(8000) }); }
  catch { r = null; }
  if (!r || !r.ok) return json({ error: "geocoder unavailable" }, 502);
  const txt = await r.text();
  const empty = txt.trim() === "[]" || txt.includes('"error"');
  return new Response(txt, { headers: {
    "Content-Type": "application/json",
    "Cache-Control": empty ? "public, max-age=300, s-maxage=300" : "public, max-age=86400, s-maxage=86400" } });
}
// Best-effort per-IP rate limit via Cache API (no KV writes): protects
// the geocode/parcels upstreams and the free-tier request budget from a
// single hammering client. Generous enough for suggestions + area names.
// Counter lives in the Cache API (shared across isolates in a colo —
// in-isolate memory alone never tripped, isolates rotate per request).
// Racy under parallel bursts, exact enough for sequential hammering.
async function rateLimited(request, route, limit) {
  try {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const minute = Math.floor(Date.now() / 60000);
    const key = new Request("https://ratelimit.invalid/" + route + "/" +
      encodeURIComponent(ip) + "/" + minute);
    const hit = await caches.default.match(key);
    const count = hit ? parseInt(await hit.text(), 10) || 0 : 0;
    if (count >= limit) return true;
    await caches.default.put(key, new Response(String(count + 1),
      { headers: { "Cache-Control": "max-age=120" } }));
    return false;
  } catch { return false; }
}
function tooMany() {
  return new Response(JSON.stringify({ error: "too many requests — slow down" }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } });
}
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" } });
}

async function submitFeedback(request, env) {
  const body = await readJsonCapped(request);
  if (!body) return json({ error: "That feedback didn't go through — try again" }, 400);
  const text = String(body.text || "").trim().slice(0, 1000);
  if (text.length < 3) return json({ error: "feedback too short" }, 400);
  const hash = await ipHash(request, env);
  // One put, not gate+record: the hour-bucketed key is both the
  // one-per-IP-per-hour gate and the feedback record.
  const fbKey = "feedback:" + Math.floor(Date.now() / 3600000) + ":" + hash;
  if (await env.REPORTS.get(fbKey))
    return json({ error: "one feedback per IP per hour" }, 429);
  await env.REPORTS.put(fbKey,
    JSON.stringify({ text, ts: Date.now() }), { expirationTtl: 86400 * 90 });
  return json({ ok: true });
}

// City-dropped cases: once a case leaves the feed it used to vanish from
// the timeline entirely, even though the KV archive had its full history.
// The cron maintains a timeline index in cron:state (dropped/restored
// cases, 7 days, with
// geometry) so the scrubber can include them; geometry is archived from
// now on (older entries may only have history, no rings/coords).
function cityTimeString(ts) {
  const d = new Date(ts - 6 * 3600000); // Regina = UTC-6 year-round
  let h = d.getUTCHours(); const ap = h >= 12 ? "PM" : "AM"; h = h % 12 || 12;
  const pad = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + pad(d.getUTCMonth()+1) + "-" + pad(d.getUTCDate()) +
    " " + pad(h) + ":" + pad(d.getUTCMinutes()) + " " + ap;
}
function geomSig(c) {
  const g = JSON.stringify([c.polygons || [], c.types || [], c.lat, c.lng]);
  let h = 2166136261;
  for (let i = 0; i < g.length; i++){ h ^= g.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + "-" + g.length;
}
function archivedCase(e) {
  if (!e || !e.serial || !Array.isArray(e.history) || !e.history.length) return null;
  const first = e.history[0], last = e.history[e.history.length - 1];
  const restoredAt = e.restoredAt || e.vanishedAt || null;
  return {
    serial: e.serial, desc: e.desc || "", planned: 0, status: "restored",
    polygons: e.polygons || [], types: e.types || [],
    lat: Number.isFinite(e.lat) ? e.lat : null, lng: Number.isFinite(e.lng) ? e.lng : null,
    outTime: first.outTime || cityTimeString(e.firstSeen || first.ts),
    initCust: Math.max(...e.history.map(h => h.initCust || 0)),
    curCust: 0,
    restoreTime: last.restoreTime || (restoredAt ? cityTimeString(restoredAt) : ""),
    cause: last.cause || first.cause || "",
    restoredAt, vanishedAt: e.vanishedAt || null, archived: true,
    history: e.history,
  };
}
async function history(env, serial, serials, dropped) {
  if (dropped) {
    const state = await env.REPORTS.get("cron:state", "json");
    const idx = (state && Array.isArray(state.timeline) ? state.timeline
      : await env.REPORTS.get("timeline:index", "json")) || [];
    const cutoff = Date.now() - 7 * 86400000;
    const cases = idx.filter(c => (c.restoredAt || c.vanishedAt || 0) >= cutoff)
      .sort((a,b) => (b.restoredAt||0) - (a.restoredAt||0)).slice(0, 100);
    return new Response(JSON.stringify({ cases }), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" } });
  }
  if (serials) {
    const list = serials.split(",").map(x => x.trim().slice(0,32)).filter(Boolean).slice(0,60);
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
  // Paginate: a single list(limit:1000) silently truncated stats once the
  // archive passed 1000 cases. Cap the scan so one request stays bounded.
  const keys = [];
  let cursor, truncated = false;
  do {
    const page = await env.REPORTS.list({ prefix: "case:", limit: 1000, cursor });
    keys.push(...page.keys.map(k => k.name));
    cursor = page.list_complete ? null : page.cursor;
    if (keys.length >= 5000 && cursor) { truncated = true; break; }
  } while (cursor);
  const done = [];
  let excluded = 0;
  // Odds denominator: Saskatoon Light & Power customers inside the 1958
  // franchise boundary only (SaskPower serves the rest of the city, and
  // its feed carries no customer counts, so no whole-city odds exist).
  // City annual report: 60,554 customers in 2015; ~65,000 is the current
  // estimate. Last-24h window so the share stays meaningful as the
  // archive grows (cumulative would double-count repeat customers).
  const SLP_CUSTOMERS_EST = 65000;
  const dayAgo = Date.now() - 86400000;
  let archiveSince = null, last24Cases = 0, last24Affected = 0, stillOut = 0;
  const entries = [];
  for (let i = 0; i < keys.length; i += 50)
    entries.push(...await Promise.all(keys.slice(i, i + 50).map(k => env.REPORTS.get(k, "json").catch(() => null))));
  for (const e of entries) {
    if (e && e.serial && Array.isArray(e.history) && e.history.length) {
      if (e.firstSeen) archiveSince = archiveSince === null ? e.firstSeen : Math.min(archiveSince, e.firstSeen);
      const start = parseOutTime(e.history[0].outTime) ?? e.firstSeen ?? e.history[0].ts;
      if (start >= dayAgo) {
        last24Cases++;
        last24Affected += Math.max(...e.history.map(h => h.initCust || 0));
        if (!e.restoredAt && !e.vanishedAt) stillOut += e.history[e.history.length - 1].curCust || 0;
      }
    }
    if (e && e.restoredAt && Array.isArray(e.history) && e.history.length && e.history[e.history.length-1].curCust === 0) {
      // Already restored when archiving first saw it: the true restore
      // moment is unknown, so it cannot count toward durations.
      if (e.history[0].curCust === 0) { excluded++; continue; }
      const start = parseOutTime(e.history[0].outTime) ?? e.history[0].ts;
      const durationMin = Math.round((e.restoredAt - start) / 60000);
      if (durationMin < 0) { excluded++; continue; }
      done.push({ serial: e.serial, desc: e.desc, durationMin, restoredAt: e.restoredAt,
        maxOut: Math.max(...e.history.map(h => h.initCust)), cause: e.history[0].cause, estimated: !!e.vanishedAt });
    }
  }
  const durations = done.map(d => d.durationMin).sort((a, b) => a - b);
  const mid = Math.floor(durations.length / 2);
  const median = !durations.length ? null
    : durations.length % 2 ? durations[mid]
    : Math.round((durations[mid - 1] + durations[mid]) / 2);
  done.sort((a, b) => b.restoredAt - a.restoredAt);
  const pct = (n) => Math.round(n / SLP_CUSTOMERS_EST * 100000) / 1000;
  const body = JSON.stringify({ restoredCases: done.length, excludedAlreadyRestored: excluded,
    scannedCases: keys.length, truncated, archiveSince,
    last24: { cases: last24Cases, customersAffected: last24Affected, customersStillOut: stillOut },
    odds: { slpCustomersEstimate: SLP_CUSTOMERS_EST,
      pctAffectedLast24: pct(last24Affected), pctUnaffectedLast24: Math.round((100 - pct(last24Affected)) * 1000) / 1000,
      pctStillOut: pct(stillOut), pctHavePowerNow: Math.round((100 - pct(stillOut)) * 1000) / 1000 },
    medianDurationMin: median, cases: done.slice(0, 50) });
  const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=300" };
  _memo.stats = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
}

export default {
  async scheduled(event, env) {
    const res = await fetch(UPSTREAM, { method: "POST", headers: { "Content-Length": "0" } });
    if (!res.ok) return;
    const xml = await res.text();
    if (!xml.includes("<OMSCASES>") && !xml.includes("<NewDataSet")) return;
    const cases = parseCases(xml);
    const now = Date.now();
    const recentIdx = new Map();
    // Single merged cron:state key ({active, timeline, recent}) instead
    // of three index keys: one put covers all three (see budget at top).
    // Legacy case:active/timeline:index/recent:index are read only until
    // the first merged state lands. Index holds last-seen summary per
    // serial; full case entries are only read/written on real change.
    const cronState = await env.REPORTS.get("cron:state", "json");
    let active = (cronState && cronState.active) ||
      await env.REPORTS.get("case:active", "json");
    const storedRecent = (cronState && Array.isArray(cronState.recent))
      ? cronState.recent
      : await env.REPORTS.get("recent:index", "json");
    if (!active) { // one-time backfill from existing case entries
      active = {};
      try {
        const list = await env.REPORTS.list({ prefix: "case:", limit: 1000 });
        for (const k of list.keys) {
          if (k.name === "case:active") continue;
          const e = await env.REPORTS.get(k.name, "json");
          if (!e || !e.history.length) continue;
          const lastH = e.history[e.history.length - 1];
          active[e.serial] = { curCust: lastH.curCust, initCust: Math.max(...e.history.map(h => h.initCust || 0)),
            status: lastH.status, restoredAt: e.restoredAt || null, vanishedAt: e.vanishedAt || null,
            persistedAt: now, persistedCust: lastH.curCust, persistedGeomSig: null };
        }
      } catch {}
    }
    const activeCount = Object.keys(active).length;
    // Valid-but-empty/partial upstream response must not mass-restore every
    // active case (archiveProvince has the same guard). City keeps restored
    // cases in the feed, so a one-minute collapse is an upstream hiccup,
    // not reality. But a collapse sustained 5 minutes is real (storm over,
    // feed legitimately empty): accept it then, or the guard deadlocks the
    // archiver forever. Guard key is only written on the first collapsed
    // minute; continuity is judged from its timestamp.
    const collapsed = activeCount > 0 && (cases.length === 0 ||
      (activeCount >= 8 && cases.length < activeCount / 2));
    if (collapsed) {
      try {
        const guard = (await env.REPORTS.get("cron:guard", "json")) || {};
        const age = guard.citySince ? now - guard.citySince : null;
        // Accept a collapse aged 4-7 minutes (5th minutely run): older
        // than that is a stale streak from an earlier incident, not this
        // one, so it restarts instead of instantly accepting.
        if (age === null || age > 420000) {
          guard.citySince = now;
          await env.REPORTS.put("cron:guard", JSON.stringify(guard), { expirationTtl: 3600 });
          return;
        }
        if (age < 240000) return;
      } catch { return; }
    }
    let timelineIdx = (cronState && Array.isArray(cronState.timeline))
      ? cronState.timeline
      : await env.REPORTS.get("timeline:index", "json");
    let timelineChanged = false;
    if (!Array.isArray(timelineIdx)) { // one-time backfill from case archive
      timelineIdx = [];
      try {
        const seenNow = new Set(cases.map(c => c.serial));
        const list = await env.REPORTS.list({ prefix: "case:", limit: 1000 });
        for (const k of list.keys) {
          if (k.name === "case:active") continue;
          const e = await env.REPORTS.get(k.name, "json");
          if (!e || seenNow.has(e.serial)) continue;
          if (!(e.restoredAt || e.vanishedAt)) continue;
          const ac = archivedCase(e);
          if (ac) timelineIdx.push(ac);
        }
      } catch {}
      timelineChanged = true;
    }
    const timelineBySerial = new Map(timelineIdx.map(c => [c.serial, c]));
    let activeChanged = false;
    const seen = new Set();
    // Per-case KV writes are the storm-fragility: in a big storm dozens of
    // cases wiggle curCust every minute, and a put per wiggle blows the KV
    // free-tier write budget (1k/day; exceeded 2026-12-12). Material
    // changes (new case, status change, hitting or leaving 0) persist
    // immediately; churn (partial-count wiggles, geometry jitter)
    // coalesces to at most one write per case per 15 minutes, hard-capped
    // at 2 churn writes per 15-min window across all cases (oldest
    // persisted first, so cases rotate). persisted* fields make a
    // skipped/deferred/failed write retry on a later run instead of
    // being lost; dedupe-skip in the job stops repeat puts while the
    // merged index write is still coalescing. Puts run in parallel
    // batches, not one awaited round-trip per case.
    const jobs = [];
    let materialAny = false;
    const minute = Math.floor(now / 60000);
    const indexMinute = minute % 15 === 0;
    const runJobs = async (list) => {
      for (let i = 0; i < list.length; i += 10)
        await Promise.allSettled(list.slice(i, i + 10).map(fn => fn()));
    };
    for (const c of cases) {
      seen.add(c.serial);
      const prev = active[c.serial];
      const gs = geomSig(c);
      if (timelineBySerial.delete(c.serial)) timelineChanged = true; // back in feed
      const material = !prev || !prev.persistedAt || prev.status !== c.status ||
        (c.curCust === 0) !== (prev.curCust === 0);
      const churnDue = now - (prev?.persistedAt || 0) >= 900000;
      const drifted = !prev || prev.persistedCust !== c.curCust ||
        prev.persistedGeomSig !== gs || prev.status !== c.status;
      const summaryChanged = !prev || prev.curCust !== c.curCust ||
        prev.status !== c.status || prev.geomSig !== gs || prev.timelineArchived;
      const a = prev || (active[c.serial] = {});
      a.curCust = c.curCust;
      a.initCust = Math.max(c.initCust, a.initCust || 0);
      a.status = c.status; a.geomSig = gs; a.vanishedAt = null;
      a.timelineArchived = false;
      if (c.curCust === 0 && !a.restoredAt) a.restoredAt = now;
      if (c.curCust > 0) a.restoredAt = null;
      if (summaryChanged || material) activeChanged = true;
      if (material) materialAny = true;
      if (material || (indexMinute && churnDue && drifted)) { // churn only on 15-min windows, so persisted* lands with the index
        activeChanged = true;
        jobs.push({ material, persistedAt: prev?.persistedAt || 0, fn: async () => {
          try {
            const key = "case:" + c.serial;
            const stored = await env.REPORTS.get(key, "json");
            const entry = stored ||
              { serial: c.serial, desc: c.desc, firstSeen: now, history: [] };
            const lastH = entry.history[entry.history.length - 1];
            // Dedupe-skip the put itself: while the merged index write
            // coalesces (up to 5 min), stored persisted* stays stale and
            // the same material change re-detects every minute. If the
            // stored entry already says exactly this, writing it again
            // is pure quota burn.
            if (stored && lastH && lastH.curCust === c.curCust &&
                lastH.status === c.status && geomSig(entry) === gs &&
                !entry.vanishedAt &&
                (c.curCust > 0 ? !entry.restoredAt : !!entry.restoredAt)) {
              a.persistedAt = now; a.persistedCust = c.curCust; a.persistedGeomSig = gs;
              return;
            }
            // Dedupe: an overlapping cron run or a retried write must not
            // append the same state twice.
            if (!lastH || lastH.curCust !== c.curCust || lastH.status !== c.status)
              entry.history.push({ ts: now, curCust: c.curCust, initCust: c.initCust, status: c.status, cause: c.cause, outTime: c.outTime, restoreTime: c.restoreTime });
            // Bound history growth on a case that churns for days: thin
            // the middle, keep both endpoints (stats reads them).
            while (entry.history.length > 400)
              entry.history = entry.history.filter((h, i, arr) =>
                i === 0 || i === arr.length - 1 || i % 2 === 0);
            entry.lastSeen = now; entry.desc = c.desc; entry.changedAt = now;
            entry.polygons = c.polygons; entry.types = c.types; entry.lat = c.lat; entry.lng = c.lng;
            if (c.curCust === 0 && !entry.restoredAt) entry.restoredAt = a.restoredAt || now;
            if (c.curCust > 0) entry.restoredAt = null;
            entry.vanishedAt = null;
            await env.REPORTS.put(key, JSON.stringify(entry), { expirationTtl: 86400 * 90 });
            a.persistedAt = now; a.persistedCust = c.curCust; a.persistedGeomSig = gs;
          } catch {} // persisted* stay stale: retried next run
        } });
      }
    }
    // Storm caps: material at most 30 writes/minute (burst spread),
    // churn hard-capped at 2 per 15-min window, oldest persisted first
    // so cases rotate through windows. Deferred cases keep stale
    // persisted* in the stored index, so a later run retries them;
    // nothing is lost, writes just spread under the daily budget.
    const materialJobs = jobs.filter(j => j.material).slice(0, 30);
    const churnJobs = jobs.filter(j => !j.material)
      .sort((a, b) => a.persistedAt - b.persistedAt).slice(0, 2);
    await runJobs([...materialJobs, ...churnJobs].map(j => j.fn));
    for (const c of cases) {
      if (c.curCust === 0) {
        const rt = parseOutTime(c.restoreTime) ?? active[c.serial].restoredAt ?? now;
        if (now - rt < 6 * 3600000)
          recentIdx.set(c.serial, { serial: c.serial, initCust: c.initCust, restoredAt: rt });
      }
    }
    // Cases that vanish from the feed without a 0 snapshot: vanish time is
    // approximate restoration (flagged in stats). Restored/vanished cases
    // stay in the recent-index until their 6h window ends, then prune.
    const unseen = Object.entries(active).filter(([serial]) => !seen.has(serial));
    const vanishJobs = [];
    if (unseen.some(([, a]) => a.curCust > 0 && !a.vanishedAt)) materialAny = true;
    for (const [serial, a] of unseen) {
      if (a.timelineArchived && !(a.curCust > 0 && !a.vanishedAt)) continue;
      vanishJobs.push(async () => {
        try {
          const e = await env.REPORTS.get("case:" + serial, "json");
          if (e && e.history.length) {
            // Stored entry already restored (index write still
            // coalescing, so a.curCust is stale >0): not a vanish,
            // no put — just the timeline snapshot below.
            const alreadyRestored = e.history[e.history.length - 1].curCust === 0;
            if (a.curCust > 0 && !e.vanishedAt && !alreadyRestored) {
              const lastH = e.history[e.history.length - 1];
              e.vanishedAt = now;
              if (!e.restoredAt) e.restoredAt = now;
              if (lastH.status !== "vanished")
                e.history.push({ ts: now, curCust: 0, initCust: lastH.initCust, status: "vanished", cause: lastH.cause, outTime: lastH.outTime, restoreTime: "" });
              await env.REPORTS.put("case:" + serial, JSON.stringify(e), { expirationTtl: 86400 * 90 });
            }
            // First minute absent: snapshot into the timeline index so the
            // scrubber keeps it after case:active prunes it at 6h.
            if (!a.timelineArchived) {
              const ac = archivedCase(e);
              if (ac) { timelineBySerial.set(serial, ac); timelineChanged = true; }
            }
            a.restoredAt = e.restoredAt || a.restoredAt || now;
            if (alreadyRestored) a.curCust = 0;
          } else if (a.curCust > 0) {
            a.restoredAt = a.restoredAt || now;
          }
        } catch { return; } // leave flags set: retried next run
        if (a.curCust > 0) { a.vanishedAt = a.vanishedAt || now; a.curCust = 0; }
        a.timelineArchived = true;
        activeChanged = true;
      });
    }
    await runJobs(vanishJobs);
    for (const [serial, a] of unseen) {
      const rt = a.restoredAt ?? a.vanishedAt;
      if (rt && now - rt < 6 * 3600000)
        recentIdx.set(serial, { serial, initCust: a.initCust || 0, restoredAt: rt });
      else if (a.curCust === 0) { delete active[serial]; activeChanged = true; }
    }
    // One merged index write (cron:state = active+timeline+recent),
    // coalesced: material changes land within 5 minutes, churn-only
    // within 15. Previously three keys with material-immediate writes
    // could put case:active alone up to 1,440x/day. A skipped write is
    // recomputed next run from the stored state (dedupe-skip above
    // stops repeat case puts meanwhile), so it lands at the next due
    // minute, not lost. Readers filter timeline/recent by age, so the
    // 90-day TTL on the merged key is safe.
    const cutoff = now - 7 * 86400000;
    const keptTimeline = [...timelineBySerial.values()]
      .filter(c => (c.restoredAt || c.vanishedAt || 0) >= cutoff)
      .sort((a,b) => (b.restoredAt||0) - (a.restoredAt||0)).slice(0, 100);
    if (keptTimeline.length !== timelineBySerial.size) timelineChanged = true;
    const recentArr = [...recentIdx.values()]
      .filter(r => now - r.restoredAt < 6 * 3600000)
      .sort((a, b) => a.serial.localeCompare(b.serial)).slice(-500);
    const recentChanged =
      JSON.stringify(recentArr) !== JSON.stringify(storedRecent || []);
    const indexDue = indexMinute || (materialAny && minute % 5 === 0);
    if (indexDue && (activeChanged || timelineChanged || recentChanged)) {
      try {
        await env.REPORTS.put("cron:state", JSON.stringify({
          active, timeline: keptTimeline, recent: recentArr, updatedAt: now,
        }), { expirationTtl: 86400 * 90 });
      } catch {} // rebuilt next run; writes are idempotent
    }
    try {
      const schedMin = new Date(event.scheduledTime || now).getUTCMinutes();
      if (schedMin % 15 === 0) await archiveProvince(env, now);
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
    if (url.pathname === "/outages/geocode") { if (await rateLimited(request, "geocode", 90)) return tooMany(); return geocode(url); }
    if (url.pathname === "/outages/feedback" && request.method === "POST") {
      const sfs = request.headers.get("Sec-Fetch-Site");
      if (sfs && sfs !== "same-origin") return new Response("forbidden", { status: 403 });
      return submitFeedback(request, env);
    }
    if (url.pathname === "/outages/history") return withEtag(request, await history(env, url.searchParams.get("serial") || "", url.searchParams.get("serials"), url.searchParams.get("dropped") === "1"));
    if (url.pathname === "/outages/stats") { if (await rateLimited(request, "stats", 30)) return tooMany(); return withEtag(request, await stats(env)); }
    if (url.pathname === "/outages/leaflet-1.9.4.js" || url.pathname === "/outages/leaflet-1.9.4.css") {
      // Self-hosted Leaflet from static assets (not the Worker bundle):
      // versioned filename, so immutable caching is safe.
      if (env.ASSETS) {
        const asset = await env.ASSETS.fetch(new URL(url.pathname.slice(8), request.url));
        if (asset.ok) return new Response(asset.body, { headers: {
          "Content-Type": url.pathname.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
          "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable" } });
      }
      return new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/outages/og.jpg") {
      // Served from Workers static assets (public/og.jpg), not the bundle.
      if (env.ASSETS) {
        const asset = await env.ASSETS.fetch(new URL("/og.jpg", request.url));
        if (asset.ok) return new Response(asset.body, { headers: {
          "Content-Type": "image/jpeg",
          "Cache-Control": "public, max-age=86400, s-maxage=86400, immutable" } });
      }
      return new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/outages/province") return withEtag(request, await province());
    if (url.pathname === "/outages/province-history") return withEtag(request, await provinceHistory(env));
    if (url.pathname === "/outages/parcels") {
      if (await rateLimited(request, "parcels", 20)) return tooMany();
      return withEtag(request, await parcels(["current","scheduled","last24"].includes(url.searchParams.get("mode")) ? url.searchParams.get("mode") : "current", (url.searchParams.get("serial") || "").slice(0,32)));
    }
    if (url.pathname === "/outages/api") {
      return withEtag(request, await api(["current","scheduled","last24"].includes(url.searchParams.get("mode")) ? url.searchParams.get("mode") : "current", env));
    }
    if (url.pathname === "/outages" || url.pathname === "/outages/") {
      const cf = request.cf || {};
      const socialBot = /Twitterbot|facebookexternalhit|Discordbot|Slackbot|LinkedInBot|WhatsApp|TelegramBot/i.test(request.headers.get("User-Agent") || "");
      const locJson = JSON.stringify({lat: cf.latitude||null, lng: cf.longitude||null, city: cf.city||null})
        .replace(/"/g, "&quot;");
      // Hash-based CSP (memoized) instead of a per-request nonce, so the
      // HTML is deterministic per cf-location variant and can ETag/304.
      if (!_memo.csp) {
        const hash = async (txt) => "sha256-" + btoa(String.fromCharCode(
          ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(txt)))));
        const style = PAGE.match(/<style>([\s\S]*?)<\/style>/)[1];
        const script = PAGE.match(/<script>\n([\s\S]*?)<\/script>/)[1];
        // Leaflet is self-hosted from static assets (public/leaflet-1.9.4.*,
        // SRI-verified against the old unpkg pins before vendoring), so the
        // CSP needs no third-party script/style/img origin at all.
        _memo.csp = "default-src 'self'; script-src 'self' '" + await hash("\n" + script) +
          "'; style-src 'self' '" + await hash(style) +
          "'; img-src 'self' data: https://server.arcgisonline.com; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
        _memo.pageHash = await hash(PAGE);
      }
      const etag = '"' + _memo.pageHash.slice(7, 23) + "-" +
        [...locJson].reduce((a,c)=>((a*31 + c.charCodeAt(0))>>>0), 7).toString(36) +
        (socialBot ? "-s" : "") + '"';
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, max-age=0, must-revalidate",
        "ETag": etag,
        ...(socialBot ? {} : { "X-Robots-Tag": "noindex, nofollow" }),
        "X-Frame-Options": "DENY", "Permissions-Policy": "geolocation=(self)",
        "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Strict-Transport-Security": "max-age=31536000",
        "Content-Security-Policy": _memo.csp,
      };
      if ((request.headers.get("If-None-Match") || "").includes(etag))
        return new Response(null, { status: 304, headers });
      let page = PAGE.replace("__CF_LOC__", locJson);
      if (socialBot) page = page.replace('<meta name="robots" content="noindex, nofollow">', "");
      return new Response(page, { headers });
    }
    return new Response("Not found", { status: 404 });
  },
};

const PAGE = `<!doctype html>
<html lang="en-CA">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Is your power out in Saskatchewan? Check your address, see how many neighbours are still out, and report power on or off.">
<meta property="og:type" content="website">
<meta property="og:title" content="Saskatchewan Outages — is your power out?">
<meta property="og:description" content="Check your address, see who is still out, and report power on or off. Saskatoon and SaskPower outages on one clearer map.">
<meta property="og:url" content="https://example.com/outages"><meta property="og:image" content="https://example.com/outages/og.jpg?v=3"><meta property="og:image:secure_url" content="https://example.com/outages/og.jpg?v=3"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Saskatchewan outage map">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Saskatchewan Outages — is your power out?">
<meta name="twitter:description" content="Check your address, see who is still out, and report power on or off.">
<meta name="twitter:image" content="https://example.com/outages/og.jpg?v=3"><meta name="twitter:image:alt" content="Saskatchewan outage map">
<meta name="theme-color" content="#0d1117">
<meta name="cf-loc" content="__CF_LOC__">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 48 48%27%3E%3Crect width=%2748%27 height=%2748%27 rx=%2710%27 fill=%27%2314532d%27/%3E%3Cpath d=%27M6 34 Q24 20 42 34%27 stroke=%27%23fbbf24%27 stroke-width=%273%27 fill=%27none%27/%3E%3Cpath d=%27M24 6 l3 7 h-6 z%27 fill=%27%23fde68a%27/%3E%3C/svg%3E">
<link rel="preconnect" href="https://server.arcgisonline.com">
<meta name="robots" content="noindex, nofollow">
<title>Saskatchewan Outages</title>
<link rel="stylesheet" href="/outages/leaflet-1.9.4.css">
<style>
  :root { color-scheme: dark; --bg:#0c0f14; --panel:#12161e; --line:#232b38; --text:#e8ecf2; --dim:#8d99ab; }
  * { box-sizing:border-box; }
  html,body { height:100dvh; overflow:hidden; overscroll-behavior:none; }
  .head-right { grid-row:1; grid-column:3; }
  #pull-ind { position:fixed; left:50%; top:8px; transform:translateX(-50%) translateY(-160%); z-index:1300;
    background:rgba(22,28,38,.92); border:1px solid rgba(255,255,255,.16); border-radius:999px;
    padding:.45rem 1rem; font-weight:600; transition:transform .18s ease; pointer-events:none; white-space:nowrap; }
  #pull-ind.show { transform:translateX(-50%) translateY(0); }
  @media (max-width:760px){ #updated { display:none; } }
  @media (max-width:380px){
    header { padding:.45rem .6rem; gap:.15rem .55rem; }
    #logo-title { font-size:.92rem; }
    .stats { gap:.55rem !important; }
    .stat b { font-size:1rem; }
    .stat span { font-size:.6rem; letter-spacing:.03em; }
    .toolbar { padding:.45rem .6rem; }
    .toolbar input { padding-right:8.4rem !important; }
    .seg { max-width:calc(100vw - 76px); overflow-x:auto; scrollbar-width:none; }
    .seg::-webkit-scrollbar { display:none; }
    .seg button { padding:.45rem .55rem; min-height:40px; white-space:normal; max-width:calc(100vw - 24px); text-align:center; }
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
  .toolbar input { flex:1; min-width:0; font-size:1rem; padding:.62rem 1rem .62rem 3.15rem; width:100%; box-sizing:border-box; }
  .addr-wrap { position:relative; flex:1; min-width:0; display:flex; }
  #addr-locate { position:absolute; left:4px; top:50%; transform:translateY(-50%);
    width:40px; height:40px; border:none; background:rgba(96,165,250,.16); color:#93c5fd;
    padding:0; min-height:0; display:flex; align-items:center; justify-content:center;
    border-radius:999px; cursor:pointer; }
  #addr-locate:hover { background:rgba(96,165,250,.28); }
  #addr-locate.busy svg { animation:spin 1s linear infinite; }
  #addr-clear { position:absolute; right:5.3rem; top:50%; transform:translateY(-50%);
    width:40px; height:40px; border:none; background:transparent; color:var(--dim);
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
    border:none; background:#2563eb; color:#fff; border-radius:999px; padding:.45rem .95rem; min-height:40px; font-weight:600; }
  .toolbar input { padding-right:8.4rem !important; }
  #addr-check:disabled { opacity:.65; cursor:wait; }
  .seg { position:absolute; z-index:800; left:12px; top:calc(100% + 10px); display:flex; background:rgba(22,28,38,.78) !important; backdrop-filter:blur(12px); background:#1a212d; border:1px solid #2e3949; border-radius:999px; padding:2px; }
  .seg button { border:none; background:transparent; padding:.45rem .9rem; min-height:40px; }
  .seg button[aria-pressed="true"] { background:#2563eb; color:#fff; }
  .primary { background:#b45309 !important; border-color:#b45309 !important; color:#fff !important; font-weight:700; }
  .menu-wrap { position:relative; }
  .menu { position:absolute; max-width:calc(100vw - 24px); left:0; top:calc(100% + 6px); z-index:900; display:flex; flex-direction:column;
          gap:.15rem; background:var(--panel); border:1px solid var(--line); border-radius:14px;
          padding:.5rem; box-shadow:0 12px 40px rgba(0,0,0,.6); min-width:210px; max-width:calc(100vw - 24px); }
  .menu[hidden] { display:none; }
  .menu button { text-align:left; border:none; background:transparent; border-radius:10px; padding:.55rem .7rem; min-height:44px; }
  .menu button:hover, .menu button[aria-pressed="true"] { background:rgba(255,255,255,.09); }
  .menu { background:rgba(17,23,33,.97); backdrop-filter:blur(14px) saturate(1.4);
          border:1px solid rgba(255,255,255,.14); border-radius:16px; padding:.35rem;
          left:auto; right:0; width:min(300px, calc(100vw - 24px)); }
  .menu .menu-note { order:-1; font-size:.85rem; color:#a7b3c4; padding:.45rem .7rem .3rem; }
  .menu .menu-note b { color:var(--text); }
  .leaflet-bar { border:none !important; border-radius:12px !important; overflow:hidden;
          box-shadow:0 4px 18px rgba(0,0,0,.5) !important; }
  .leaflet-bar a { background:rgba(22,28,38,.82) !important; color:#e6edf3 !important;
          backdrop-filter:blur(14px); border:none !important; width:40px !important; height:40px !important;
          line-height:40px !important; font-size:18px !important; }
  .leaflet-bar a:first-child { border-bottom:1px solid rgba(255,255,255,.12) !important; }
  .leaflet-control-attribution { background:rgba(13,17,23,.7) !important; color:#8b98a9 !important; font-size:10px !important; }
  .leaflet-control-attribution a { color:#8b98a9 !important; }
  .legend-note { margin-top:.45rem; max-width:210px; color:var(--dim); font-size:.72rem; line-height:1.35; }
  @media (max-width:760px){ .leaflet-bottom.leaflet-right { bottom:calc(30dvh + 64px); } }
  .menu-note { font-size:.78rem; color:var(--dim); padding:.2rem .4rem; }
  dialog { background:var(--panel); color:var(--text); border:1px solid var(--line); border-radius:18px;
           padding:1.2rem; width:min(480px, calc(100vw - 32px)); box-shadow:0 24px 80px rgba(0,0,0,.7); }
  dialog::backdrop { background:rgba(0,0,0,.6); backdrop-filter:blur(3px); }
  dialog h2 { margin:0 0 .8rem; font-size:1.1rem; }
  #feedback-error { color:#f87171; margin:.5rem 0 0; }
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
  .head-right { margin-left:auto; display:flex; align-items:center; gap:.1rem; white-space:nowrap; height:40px; } .head-right > * { display:flex; align-items:center; justify-content:center; height:40px; min-width:40px; }
  #feedback-btn { border:none; background:transparent; font-size:1.15rem; padding:.2rem; width:40px; height:40px; min-height:40px; }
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
  #auto { border:none; background:transparent; color:#4ade80; font-size:1.15rem; padding:0; width:40px; height:40px; min-height:40px; line-height:40px; text-align:center; transform-origin:50% 50%;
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
    border-radius:999px; padding:.45rem .75rem; font-size:.75rem; font-weight:700; min-height:40px;
    white-space:nowrap; cursor:pointer; }
  #play-live.scrubbed { border-color:rgba(248,113,113,.6); background:rgba(248,113,113,.16); color:#f87171; }
  .play-track-wrap { grid-area:track; position:relative; min-width:0; height:40px; }
  #play-ticks { position:absolute; left:11px; right:11px; top:50%; height:0; pointer-events:none; }
  .play-tick { position:absolute; top:-5px; width:2px; height:10px; margin-left:-1px; border-radius:1px;
    background:#8b98a9; opacity:.75; }
  .play-tick.t-out { background:#f87171; height:12px; top:-6px; }
  .play-tick.t-restored { background:#4ade80; height:12px; top:-6px; }
  .play-tick.t-change { background:#fbbf24; }
  .play-tick.t-prov-restored { background:#2dd4bf; }
  #play-range { width:100%; min-width:0; height:40px; margin:0; padding:0;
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
  .gh-link { display:flex; width:40px; height:40px; align-items:center; justify-content:center; } #auto svg { display:block; margin:auto; }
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
  @media (min-width:761px){
    #sheet { display:flex; flex-direction:column; min-height:0; overflow:hidden; }
    #sheet #list { flex:1; min-height:0; }
    #handle { display:none; }
  }
  @media (max-width:380px){
    .stats { gap:.55rem; } .stat { font-size:.68rem; } .stat b { font-size:.92rem; }
    #updated { display:none; }
    header h1 { font-size:.92rem; }
  }
  @media (max-height:500px) and (min-width:761px){
    header { padding:.3rem .8rem; } .stats { font-size:.8rem; }
  }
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
            padding:.55rem .8rem; font-size:.8rem; line-height:1.7; color:var(--text);
            }
  .leaflet-bottom .leaflet-control.legend { margin-bottom:104px; /* clear playbar */ }
  body.scheduled .leaflet-bottom .leaflet-control.legend { margin-bottom:24px; }
  .legend i { display:inline-block; width:12px; height:12px; border-radius:3px; margin-right:.45rem; vertical-align:-1px; }
  #legend-btn { display:none; position:absolute; top:64px; left:12px; z-index:950; align-items:center; gap:.35rem;
    background:rgba(22,28,38,.85); backdrop-filter:blur(14px); color:var(--text);
    border:1px solid rgba(255,255,255,.14); border-radius:999px; padding:.4rem .8rem;
    font-size:.82rem; font-weight:600; min-height:40px; cursor:pointer; }
  #legend-panel { display:none; position:absolute; top:112px; left:12px; z-index:850; /* under playbar: controls stay usable */ max-width:min(240px,calc(100vw - 24px)); max-height:calc(100dvh - 480px); min-height:120px; overflow-y:auto;
    background:rgba(18,22,30,.94); backdrop-filter:blur(14px); border:1px solid var(--line);
    border-radius:12px; padding:.6rem .85rem; font-size:.83rem; line-height:1.75; color:var(--text);
    box-shadow:0 8px 28px rgba(0,0,0,.5); }
  #legend-panel i { display:inline-block; width:12px; height:12px; border-radius:3px; margin-right:.45rem; vertical-align:-1px; }
  .leaflet-popup-content { font:14px/1.45 system-ui,sans-serif; margin:.7rem .9rem; }
  .leaflet-popup-content-wrapper { background:rgba(18,24,34,.96); color:var(--text);
    border:1px solid rgba(255,255,255,.14); border-radius:14px; box-shadow:0 12px 36px rgba(0,0,0,.6); }
  .leaflet-popup-tip { background:rgba(18,24,34,.96); }
  .leaflet-popup-close-button { color:#a7b3c4 !important; width:40px !important; height:40px !important; font-size:20px !important; line-height:40px !important; }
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
    #handle { height:40px; flex:0 0 40px; cursor:grab; touch-action:none; position:relative; }
    #handle::after { content:""; position:absolute; left:50%; top:17px; transform:translateX(-50%);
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
  <h1 id="logo-title" title="Refresh" role="button" tabindex="0" aria-label="Saskatchewan Outages — refresh"><svg class="logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="10" fill="#14532d"/><path d="M6 34 Q24 20 42 34" stroke="#fbbf24" stroke-width="3" fill="none"/><path d="M10 34v-8M18 34V22M26 34V20M34 34v-9M40 34v-6" stroke="#e6edf3" stroke-width="2"/><path d="M24 6 l3 7 h-6 z" fill="#fde68a"/><path d="M24 13v7" stroke="#fde68a" stroke-width="2"/></svg> Saskatchewan Outages</h1>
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
      <input id="addr" type="search" aria-label="Enter your address" placeholder="Enter your address…" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="search" role="combobox" aria-expanded="false" aria-controls="addr-suggest" aria-autocomplete="list">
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
    <div class="menu" id="report-menu" hidden role="menu">
      <button data-report="out" type="button" role="menuitem">Power is OFF here</button>
      <button data-report="back" type="button" role="menuitem">Power is ON here</button>
      <div class="menu-note" id="report-note">Uses your location, or the address you checked.</div>
    </div>
  </div>
  <div id="addr-result" hidden role="status" aria-live="polite"></div>
<dialog id="feedback-dialog">
  <form id="feedback-form">
    <h2>How could this map be better?</h2>
    <textarea id="feedback-text" rows="5" maxlength="1000" placeholder="What confused you, what's missing, what broke…"></textarea>
    <p id="feedback-error" hidden role="alert"></p>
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
    <div class="play-track-wrap"><input id="play-range" type="range" min="0" max="100" value="100" aria-label="Timeline"><div id="play-ticks" aria-hidden="true"></div></div>
    <span id="play-label"></span>
    <button id="play-live" type="button" aria-label="Back to live">● Live</button>
  </div>
  <button id="legend-btn" type="button" aria-expanded="false" aria-controls="legend-panel">Legend</button>
  <div id="legend-panel" role="note" aria-label="Map legend"></div>
  <div id="sheet"><div id="handle" role="button" aria-label="Resize outage list" tabindex="0"></div><section id="list" aria-label="Outage list"></section></div>
  <section id="map" aria-label="Outage map"></section>
</main>

<script src="/outages/leaflet-1.9.4.js"></script>
<script>
const CF_LOC = JSON.parse(document.querySelector('meta[name="cf-loc"]').content);
const _cfInSK = CF_LOC.lat && +CF_LOC.lat > 49 && +CF_LOC.lat < 60 && +CF_LOC.lng > -110 && +CF_LOC.lng < -101;
const map = L.map("map", { preferCanvas:true, zoomControl:false })
  .setView(_cfInSK ? [+CF_LOC.lat, +CF_LOC.lng] : [52.1332,-106.6700], _cfInSK && CF_LOC.city !== "Saskatoon" ? 10 : 12);
// Share state in the URL, nothing more: ?mode=scheduled, ?t=<epoch seconds>
// for a scrubbed timeline moment, ?lat=&lng=&z= after the user moves the
// camera by hand. Live Current at the fitted view is the clean bare URL.
// Everything is validated/clamped on load; junk params are dropped by the
// first sync. replaceState only, so sharing never spams history.
const SHARE = (() => {
  const q = new URLSearchParams(location.search);
  const out = { mode: q.get("mode") === "scheduled" ? "scheduled" : "current",
    t: null, cam: null };
  let t = Number(q.get("t"));
  if (Number.isFinite(t) && t > 0){
    if (t > 1e12) t = Math.floor(t / 1000); // tolerate epoch ms
    const nowS = Date.now() / 1000;
    if (t >= nowS - 8 * 86400 && t <= nowS + 300) out.t = t;
  }
  const lat = Number(q.get("lat")), lng = Number(q.get("lng")), z = Number(q.get("z"));
  if (q.has("lat") && q.has("lng") && q.has("z") &&
      lat >= 49 && lat <= 60 && lng >= -110 && lng <= -101 &&
      Number.isInteger(z) && z >= 5 && z <= 16)
    out.cam = { lat, lng, z };
  return out;
})();
let userCamera = false;      // URL carries lat/lng/z only for a hand-moved camera
let pendingShareT = SHARE.mode === "current" ? SHARE.t : null;
const pendingShareDeadline = Date.now() + 12000; // history/province settle or give up
if (SHARE.cam){ map.setView([SHARE.cam.lat, SHARE.cam.lng], SHARE.cam.z); userCamera = true; }
let _syncTimer = 0;
function syncUrl(){
  clearTimeout(_syncTimer); _syncTimer = 0;
  const q = new URLSearchParams();
  if (mode === "scheduled") q.set("mode", "scheduled");
  if (chronoActive){
    const ev = timeline[+document.getElementById("play-range").value];
    if (ev) q.set("t", String(Math.floor(ev.t / 1000)));
  }
  if (userCamera){
    const c = map.getCenter();
    q.set("lat", c.lat.toFixed(5)); q.set("lng", c.lng.toFixed(5));
    q.set("z", String(map.getZoom()));
  }
  const qs = q.toString();
  const next = location.pathname + (qs ? "?" + qs : "");
  if (next !== location.pathname + location.search)
    history.replaceState(null, "", next);
}
function scheduleSyncUrl(){ // scrubbing/panning fire per frame; settle first
  if (pendingShareT) return; // never strip ?t= before the timeline applies it
  clearTimeout(_syncTimer);
  _syncTimer = setTimeout(syncUrl, 400);
}
// A camera move we did not program (drag, wheel, zoom buttons) is the
// user's framing: it belongs in the share URL. Programmatic fits clear it
// again (fitCamera/flyCamera/centerPoint), so the URL never claims a
// centre the map has since left.
map.on("moveend", () => {
  if (fittedOnce && Date.now() > programmaticMoveUntil){
    userCamera = true;
    scheduleSyncUrl();
  }
});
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
  if (userCamera){ userCamera = false; scheduleSyncUrl(); }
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
  if (userCamera){ userCamera = false; scheduleSyncUrl(); }
  map.flyToBounds(bounds, { ...opts, ...cameraPadding() });
}
// Centre a point in the VISIBLE part of the map (above the drawer /
// playbar, below the seg), not the geometric centre under the sheet.
function centerPoint(lat, lng, zoom, fly = true){
  markProgrammaticMove();
  if (userCamera){ userCamera = false; scheduleSyncUrl(); }
  const p = cameraPadding();
  const offset = L.point((p.paddingTopLeft[0] - p.paddingBottomRight[0]) / 2,
                         (p.paddingTopLeft[1] - p.paddingBottomRight[1]) / 2);
  const centre = map.unproject(map.project([lat,lng], zoom).subtract(offset), zoom);
  // Big zoom jumps fly through scaled-canvas polygon floods; jump instead.
  if (fly && !_reducedMotion && Math.abs(map.getZoom() - zoom) <= 2) map.flyTo(centre, zoom, { duration:.6 });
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
  '<i class="sw-provplan"></i>SaskPower planned<br><i class="sw-unv"></i>Unverified' +
  '<div class="legend-note">SaskPower updates every 2–3 hours; areas under 25 customers may not show.</div>' +
  '<div class="legend-note stats-note" hidden></div>';
legend.onAdd = () => { const d = L.DomUtil.create("div","legend");
  d.innerHTML = LEGEND_HTML;
  return d; };
legend.addTo(map);
// Mobile legend: chip over the map (top-left), panel below it — reachable
// without opening the drawer that buries the bottom-right control.
const legendBtn = document.getElementById("legend-btn");
const legendPanel = document.getElementById("legend-panel");
legendPanel.innerHTML = LEGEND_HTML;
// Minimal stats UI: one cached /stats fetch fills the legend line in both
// the desktop control and the mobile panel. No drawer space spent on it.
fetch("/outages/stats").then(r => r.ok ? r.json() : null).then(st => {
  if (!st || st.medianDurationMin == null || !st.restoredCases) return;
  const m = st.medianDurationMin;
  const dur = m >= 60 ? Math.floor(m/60) + "h" + (m%60 ? " " + (m%60) + "m" : "") : m + "m";
  let txt = "Typical restore: " + dur + " · " + st.restoredCases +
    (st.restoredCases === 1 ? " restored case" : " restored cases") + " archived";
  if (st.odds && st.last24 && st.last24.cases)
    txt += ". Last 24h touched ~" + st.odds.pctAffectedLast24 +
      "% of Saskatoon Light & Power customers; ~" + st.odds.pctHavePowerNow + "% have power now.";
  document.querySelectorAll(".stats-note").forEach(el => { el.textContent = txt; el.hidden = false; });
}).catch(() => {});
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
const chronoCache = new Map(); // key -> {layer, sig} reused across scrub frames
let historyBySerial = null, historyPromise = null;
let archivedCases = []; // City-dropped cases from KV archive (timeline only)
function timelineCases(){
  const feed = new Set((lastCases||[]).map(c => c.serial));
  return [...(lastCases||[]), ...archivedCases.filter(c => !feed.has(c.serial))];
}
let provHistory = null, provHistoryPromise = null;
let mode = SHARE.mode, shapes = new Map(), lastCases = [], fittedOnce = !!SHARE.cam;
if (SHARE.cam) (window._fittedModes = {})[mode] = true; // shared camera wins over the initial fit
document.body.classList.toggle("scheduled", mode === "scheduled");
document.querySelectorAll("[data-mode]").forEach(x =>
  x.setAttribute("aria-pressed", String(x.dataset.mode === mode)));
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
const _fmtTimeFmt = new Intl.DateTimeFormat("en-CA",{timeZone:"America/Regina",month:"short",day:"numeric",hour:"numeric",minute:"2-digit"});
function fmtTime(s) {
  if (!s) return "not given";
  const d = parseCityTime(s);
  return isNaN(d) ? s : _fmtTimeFmt.format(d);
}
function homes(n){ return n === 1 ? "1 home" : n.toLocaleString() + " homes"; }
const _reducedMotion = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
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
function headlinePopup(c){ return c.curCust > 0 ? homes(c.curCust) + " without power" : (c.status==="scheduled"||c.status==="planned") ? "Planned outage" : c.status==="momentary" ? "Momentary outage" : "Power restored"; }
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
  // No year in the feed text: assume this year, but a January date seen in
  // December is next year (not 11 months expired), and vice versa.
  const yr = new Date().getFullYear(), now = Date.now();
  const parseSK = (txt) => {
    const mm = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{1,2}) (\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(txt.trim());
    if (!mm) return NaN;
    const months = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
    let h = +mm[3] % 12; if (/pm/i.test(mm[5])) h += 12;
    return Date.UTC(yr, months[mm[1].toLowerCase()], +mm[2], h + 6, +mm[4]);
  };
  let startTs = parseSK(start), endTs = parseSK(endFull);
  if (startTs < now - 182*864e5){ startTs += 365*864e5; endTs += 365*864e5; }
  if (endTs < startTs) endTs += 365*864e5;
  const ongoing = startTs <= now && now < endTs;
  return { startTs, endTs, ongoing, homes: (+m[3].replace(/,/g,"")).toLocaleString(),
    meta: (ongoing ? "Started <b>" : "Starts <b>") + esc(start) + "</b> · ends <b>" + esc(end) + "</b>" +
      (m[4] ? " · " + esc(m[4].trim()) : "") };
}
function plannedExpired(o){ const ps = plannedSummary(o); return !!(ps && ps.endTs && ps.endTs < Date.now()); }
// Card area names: reverse-geocode the case centroid to its neighbourhood
// (City Park, Caswell Hill…) via our cached proxy. Cached in localStorage
// by ~110m grid cell; fetched lazily after render, shown cases only.
const areaCache = (() => { try { return JSON.parse(localStorage.getItem("areaNames") || "{}"); } catch { return {}; } })();
function areaKey(c){ return Number.isFinite(c.lat) && Number.isFinite(c.lng) ? c.lat.toFixed(3) + "," + c.lng.toFixed(3) : ""; }
function areaPrefix(c){
  const a = areaKey(c) && areaCache[areaKey(c)];
  return a ? "<b>" + esc(a) + "</b> · " : "";
}
let areaFetchSeq = 0;
function enrichAreaNames(cases){
  const seq = ++areaFetchSeq;
  const todo = cases.filter(c => Number.isFinite(c.lat) && Number.isFinite(c.lng) && !(areaKey(c) in areaCache));
  if (!todo.length) return;
  (async () => {
    for (const c of todo){
      if (seq !== areaFetchSeq) return;
      try {
        const r = await fetch("/outages/geocode?area=1&lat=" + c.lat + "&lng=" + c.lng);
        if (r.ok){
          const d = await r.json();
          const a = d && d.address || {};
          areaCache[areaKey(c)] = (a.neighbourhood || a.suburb || a.city_district || a.town || a.village || "").replace(/Husdson/g, "Hudson");
          try { localStorage.setItem("areaNames", JSON.stringify(areaCache)); } catch {}
          const card = document.querySelector('.card[data-serial="' + c.serial + '"]');
          const meta = card && card.querySelector(".meta");
          if (meta && areaCache[areaKey(c)] && !meta.dataset.areaDone){
            meta.dataset.areaDone = "1";
            meta.innerHTML = areaPrefix(c) + meta.innerHTML;
          }
          if (chronoActive) refreshChronoCards(timeline[+document.getElementById("play-range").value]?.t ?? Date.now());
        }
      } catch {}
      await new Promise(r2 => setTimeout(r2, 120));
    }
  })();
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
    if (o.restoredBool ?? /restored/i.test(o.latest)) continue;
    const planned = o.plannedBool ?? /^planned$/i.test(o.planned);
    if (mode === "scheduled" ? !planned : planned) continue;
    if (planned && plannedExpired(o)) continue; // feed keeps ended planned areas listed
    active++; provinceShown.push(o);
    for (const poly of o.polygons){
    const provPoly = L.polygon(poly, { pane:"provincePane", color: planned ? "#60a5fa" : "#fca5a5", weight: planned ? 2 : 1.2,
      dashArray:"6 4", opacity: planned ? .95 : .75, fillColor: planned ? "#60a5fa" : "#f87171", fillOpacity: planned ? .22 : .07 });
    provPoly._baseFill = planned ? .22 : .07; provPoly._region = o.region;
    provPoly
      .bindPopup((() => { const ps = planned ? plannedSummary(o) : null;
        return "<b>" + esc(o.region) + "</b>" + (ps ? " · " + ps.homes + " homes<br>" + ps.meta
          : "<br>" + esc(fmtNums(o.latest))) +
          "<br><i>SaskPower, updated " + esc(o.updated) + "</i>"; })())
      .addTo(provinceLayer);
    provPoly.on("popupopen", () => {
      document.querySelectorAll(".card").forEach(el => {
        const on = el.dataset.region === o.region;
        el.classList.toggle("active", on);
        if (on) scrollCardIntoList(el);
      });
    });
    bounds.push(...poly);
    }
  }
  provinceLayer.eachLayer(l => l.setStyle && l.setStyle({ fillOpacity: map.getZoom() >= 14 ? Math.min(.08, l._baseFill ?? .07) : (l._baseFill ?? .07) }));
  if (!chronoActive) provinceLayer.addTo(map);
  if (fly && bounds.length) flyCamera(bounds);
  if (fly) showToast(active + " SaskPower areas out across Saskatchewan");
  updateHeaderCounts(); appendProvinceCards(); tryFit();
}
let _loadInFlight = null, _loadFails = 0;
async function load(){
  if (_loadInFlight) return _loadInFlight;
  const a = document.getElementById("auto"); if (a) a.classList.add("busy");
  _loadInFlight = (async () => {
    try { const r = await loadInner(); _loadFails = 0; return r; }
    catch(e){ _loadFails++; showToast('⚠️ Could not refresh — showing last data'); }
    finally { if (a) a.classList.remove("busy"); _loadInFlight = null; }
  })();
  return _loadInFlight;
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
  const sig = mode + "|" + chronoActive + "|" + JSON.stringify(data.cases) + "|" +
    (chronoActive ? archivedCases.map(c => c.serial).join(",") : "");
  if (sig === window._renderSig && shapes.size){
    if (checkedPoint && !chronoActive) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
    return;
  }
  window._renderSig = sig;

  const changedAt = (c) => {
    const rt = c.curCust === 0 && c.restoreTime ? parseCityTime(c.restoreTime).getTime() : (c.restoredAt || 0);
    const ot = parseCityTime(c.outTime).getTime() || 0;
    return Math.max(rt || 0, ot);
  };
  const shown = mode === "current" && !chronoActive ? data.cases.filter(c => c.curCust > 0)
    : chronoActive ? timelineCases() : data.cases;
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
    const popup = "<b>" + headlinePopup(c) + "</b>" + (areaCache[areaKey(c)] ? "<br>" + esc(areaCache[areaKey(c)]) : "") + (isSched
      ? "<br>Starts " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
        "<br>Ends " + fmtTime(c.restoreTime) +
        "<br><b>" + c.initCust.toLocaleString() + "</b> homes affected"
      : "<br>Out since " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
        (c.initCust > c.curCust ? "<br><b>" + c.curCust.toLocaleString() + "</b> still out of " + c.initCust.toLocaleString() + " affected" : "") +
        (c.restoreTime ? "<br>Est. restore: " + fmtTime(c.restoreTime) : "<br>No restore estimate yet")) +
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
    const headline = out ? homes(c.curCust) + " without power"
      : (c.status === "scheduled" || c.status === "planned") ? "Planned outage" + (c.initCust ? " · " + homes(c.initCust) : "")
      : c.status === "momentary" ? "Momentary outage" : "Power restored";
    const isSchedCard = c.status === "scheduled" || c.status === "planned";
    const restore = c.restoreTime ? (isSchedCard ? " · ends <b>" : " · back by <b>") + fmtTime(c.restoreTime) + "</b>" : "";
    const when = isSchedCard ? 'Starts <b>' + fmtTime(c.outTime) + "</b> (" + ago(c.outTime) + ")"
      : out ? 'Since <b>' + playTime(parseCityTime(c.outTime).getTime()) + "</b> · " + durShort(Date.now() - parseCityTime(c.outTime))
      : 'Was out from <b>' + fmtTime(c.outTime) + "</b>" + (c.restoreTime ? " · back <b>" + fmtTime(c.restoreTime) + "</b> · " + durShort(parseCityTime(c.restoreTime) - parseCityTime(c.outTime)) : "");
    card.innerHTML = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + headline + "</h2>" +
      '<div class="meta">' + areaPrefix(c) + when + restore +
      (c.cause && c.cause.toLowerCase() !== "unknown" ? " · cause: " + esc(c.cause) : "") +
      (c.message ? "<br>" + esc(c.message) : "") + "</div>";
    const activate = () => {
      shrinkDrawerForCentering();
      selectedSerial = c.serial; selectedRegion = null;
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
    card.tabIndex = 0; card.setAttribute("role","button");
    card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); activate(); } };
    list.appendChild(card);
  }
  appendProvinceCards();
  enrichAreaNames(cases);
  list.scrollTop = savedScroll;
  // Playbar first: tryFit pads for drawer+playbar, and buildTimeline is
  // what unhides the playbar. Fitting first framed outages under it.
  buildTimeline();
  positionPlaybar();
  tryFit();
  // Feed membership changed (case dropped/restored): refresh archive so
  // the timeline gains dropped cases without waiting for re-entry.
  if (mode === "current" && (!historyBySerial ||
      historyBySerial._ids !== (lastCases||[]).map(c => c.serial).sort().join(","))) ensureHistory();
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
  document.getElementById("s-affected-l").textContent = sched ? "city homes" : (chronoActive ? "affected · live" : "affected");
  document.querySelector(".stat.hot").style.setProperty("--hot", sched ? "#60a5fa" : "#f87171");
}
// SaskPower state at playhead time, shared by chrono polygons and drawer
// cards so they always agree. Archived regions use real snapshots;
// pre-archive falls back to the updated-stamp heuristic.
function provStateAt(entry, t){
  // entry: merged {region, polygons, history?, live?}; archived snapshots
  // once they exist, updated-stamp heuristic before archive start.
  if (Array.isArray(entry.history) &&
      (!provHistory || provHistory.since === null || t >= provHistory.since)){
    let st = null, wasPresent = false;
    for (const h of entry.history){ if (h.ts <= t){ if (h.present) wasPresent = true; st = h; } else break; }
    if (!st || /^planned$/i.test(st.planned)) return null;
    const restored = /restored/i.test(st.latest) || (!st.present && wasPresent);
    if (!st.present && !restored) return { state:"notyet", latest:"", updated:st.updated };
    return { state: restored ? "restored" : "out", latest: st.latest, updated: st.updated };
  }
  if (!entry.live && Array.isArray(entry.history)){
    // Archived-only region (dropped from live feed), playhead before
    // archive start: earliest snapshot is the best evidence available.
    const h0 = entry.history.find(h => h.present) || entry.history[0];
    if (!h0 || /^planned$/i.test(h0.planned)) return null;
    const upd0 = parseProvUpdated(h0.updated, t);
    const restored0 = /restored/i.test(h0.latest) && (upd0 === null || upd0 <= t);
    return { state: restored0 ? "restored" : "out",
      latest: restored0 ? h0.latest : (/restored/i.test(h0.latest) ? "" : h0.latest),
      updated: h0.updated };
  }
  const live = entry.live || entry;
  if (live.plannedBool ?? /^planned$/i.test(live.planned)) return null;
  const upd = parseProvUpdated(live.updated, t);
  const restoredText = live.restoredBool ?? /restored/i.test(live.latest);
  if (!restoredText && upd !== null && upd > t)
    return { state:"notyet", latest:"", updated: live.updated };
  const restored = restoredText && (upd === null || upd <= t);
  return { state: restored ? "restored" : "out", latest: live.latest, updated: live.updated };
}
function chronoProvinceEntries(){
  const byRegion = new Map();
  if (provHistory && Array.isArray(provHistory.regions))
    for (const e of provHistory.regions)
      if (e.history.some(h => h.present && !/^planned$/i.test(h.planned)))
        byRegion.set(e.region, { region: e.region, polygons: e.polygons, history: e.history });
  for (const o of (provinceData ? provinceData.outages : [])){
    if (o.plannedBool ?? /^planned$/i.test(o.planned)) continue;
    const cur = byRegion.get(o.region) || { region: o.region, polygons: o.polygons };
    cur.live = o; if (!cur.polygons || !cur.polygons.length) cur.polygons = o.polygons;
    byRegion.set(o.region, cur);
  }
  return [...byRegion.values()];
}
// Chronological drawer includes SaskPower areas (they were map-only, so a
// prov-restored timeline stop had no card to scroll to). Cards rewind
// with the playhead like city cards.
function appendChronoProvinceCards(list){
  const entries = chronoProvinceEntries();
  const empty = list.querySelector(".empty"); if (empty && entries.length) empty.remove();
  for (const entry of entries){
    const card = document.createElement("article");
    card.className = "card province-card chrono-province-card";
    card.dataset.region = entry.region;
    card.tabIndex = 0; card.setAttribute("role","button");
    card.innerHTML = '<h2><span class="dot c-f87171"></span>SaskPower outage · ' + esc(entry.region) + "</h2>" +
      '<div class="meta"></div>';
    card.onclick = () => {
      shrinkDrawerForCentering();
      selectedRegion = entry.region; selectedSerial = null;
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      scrollCardIntoList(card);
      renderChrono();
      const pts = (entry.polygons || []).flat();
      if (pts.length) fitCamera(L.latLngBounds(pts).pad(0.15), { maxZoom: 13 });
      const hit = chronoCache.get("prov:" + entry.region + ":0");
      if (hit) setTimeout(() => hit.layer.openPopup(), 380);
    };
    card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); card.onclick(); } };
    list.appendChild(card);
  }
  const ev = timeline[+document.getElementById("play-range").value];
  refreshChronoProvinceCards(ev ? ev.t : Date.now());
}
function refreshChronoProvinceCards(t){
  if (!chronoActive) return;
  const byRegion = new Map(chronoProvinceEntries().map(e => [e.region, e]));
  document.querySelectorAll(".chrono-province-card").forEach(card => {
    const entry = byRegion.get(card.dataset.region);
    if (!entry) return;
    const st = provStateAt(entry, t);
    let color, headline, meta, opacity;
    if (!st || st.state === "notyet"){
      color = "#fbbf24"; opacity = "0.45";
      headline = "Not out yet · " + entry.region;
      meta = "SaskPower area appears later in the timeline";
    } else if (st.state === "restored"){
      color = "#4ade80"; opacity = "0.55";
      headline = "Power restored · " + entry.region;
      meta = "SaskPower, updated <b>" + esc(st.updated) + "</b>";
    } else {
      color = "#f87171"; opacity = "";
      headline = "SaskPower outage · " + entry.region;
      const nums = esc(fmtNums(st.latest)); meta = (nums ? nums + "<br>" : "") + "<i>SaskPower, updated " + esc(st.updated) + "</i>";
    }
    const html = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + esc(headline) + "</h2>" +
      '<div class="meta">' + meta + "</div>";
    if (card._chronoHtml !== html){ card._chronoHtml = html; card.innerHTML = html; }
    card.style.borderLeftColor = color;
    card.style.opacity = opacity;
  });
}
// SaskPower planned areas get drawer cards too (Scheduled only): without
// them the map showed 13 blue areas the list/counts pretended didn't exist.
function appendProvinceCards(){
  const list = document.getElementById("list");
  list.querySelectorAll(".province-card").forEach(el => el.remove());
  if (chronoActive){ appendChronoProvinceCards(list); return; }
  if (provinceLoadedMode !== mode || cityLoadedMode !== mode) return;
  const empty = list.querySelector(".empty"); if (empty && provinceShown.length) empty.remove();
  for (const o of provinceShown){
    const card = document.createElement("article");
    const isPlanned = mode === "scheduled";
    card.className = "card province-card"; card.style.borderLeftColor = isPlanned ? "#60a5fa" : "#f87171"; card.dataset.region = o.region;
    card.tabIndex = 0; card.setAttribute("role","button");
    const ps = isPlanned ? plannedSummary(o) : null;
    card.dataset.start = (ps && ps.startTs) || "";
    card.innerHTML = '<h2><span class="dot ' + (isPlanned ? "c-60a5fa" : "c-f87171") + '"></span>' +
      (isPlanned ? "Planned · " : "SaskPower outage · ") + esc(o.region) +
      (ps ? " · " + ps.homes + " homes" : "") + "</h2>" +
      '<div class="meta">' + (ps ? ps.meta + "<br>" : (fmtNums(o.latest) ? esc(fmtNums(o.latest)) + "<br>" : "")) +
      "<i>SaskPower, updated " + esc(o.updated) + "</i></div>";
    card.onclick = () => {
      shrinkDrawerForCentering();
      selectedSerial = null; selectedRegion = o.region;
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      scrollCardIntoList(card);
      provinceLayer.eachLayer(l => l.setStyle && l.setStyle(l._region === o.region ? { weight:4, opacity:1 } : { weight:2, opacity:.95 }));
      const pts = o.polygons.flat();
      if (pts.length) fitCamera(L.latLngBounds(pts).pad(0.15), { maxZoom: 13 });
      let target = null;
      provinceLayer.eachLayer(l => { if (!target && l._region === o.region) target = l; });
      if (target) setTimeout(() => target.openPopup(), 380);
    };
    card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); card.onclick(); } };
    list.appendChild(card);
  }
  if (mode === "scheduled")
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
  (window._fittedModes = window._fittedModes || {})[mode] = true;
  if (checkedPoint){ centerPoint(checkedPoint.lat, checkedPoint.lng, 15); return; }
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
  fitCamera(b, { maxZoom: 13, minZoom: 6 });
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
  pendingShareT = null;
  mode = b.dataset.mode; fittedOnce = false; // refit per switch: returning to Current must not keep Scheduled province framing
  document.body.classList.toggle("scheduled", mode === "scheduled");
  sheet.classList.remove("collapsed","expanded");
  document.getElementById("list").style.maxHeight = ""; drawerState = "peek";
  positionPlaybar();
  stopPlayback(); exitChrono(false);
  syncReportVisibility();
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  if (map.hasLayer(layer)) map.removeLayer(layer);
  document.querySelectorAll("[data-mode]").forEach(x=>x.setAttribute("aria-pressed", x===b));
  load(); loadProvince().catch(()=>{});
  syncUrl();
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
    window._locateSeq = (window._locateSeq || 0) + 1; checkedAccuracy = null;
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
let checkedAccuracy = null;
async function showVerdict(lat, lng, label){
  const ptAtStart = checkedPoint;
  if (!provinceData) await loadProvince().catch(()=>{});
  if (ptAtStart && checkedPoint !== ptAtStart) return; // cleared while loading
  if (cityLoadedMode !== mode || !provinceData){
    setVerdict("warn", "Couldn't check yet — data still loading, try again in a moment");
    return;
  }
  const rough = checkedAccuracy && checkedAccuracy > 300 ? " · location is rough" : "";
  const inside = (lastCases||[]).filter(c => inCase(lat,lng,c) &&
    (mode === "scheduled" ? (c.status === "scheduled" || c.status === "planned") : c.curCust > 0));
  const spIn = provinceData ? provinceData.outages.filter(o => !(o.restoredBool ?? /restored/i.test(o.latest)) &&
    (mode === "scheduled" ? ((o.plannedBool ?? /^planned$/i.test(o.planned)) && !plannedExpired(o)) : !(o.plannedBool ?? /^planned$/i.test(o.planned))) &&
    o.polygons.some(p => pointInPolygon(lat,lng,p))) : [];
  const at = label ? " at <b>" + esc(label) + "</b>" : " where you are";
  if (mode === "scheduled"){
    if (inside.length) setVerdict("warn", "Planned outage" + at + " · starts " + fmtTime(inside[0].outTime));
    else if (spIn.length) setVerdict("warn", "SaskPower planned outage" + at + " · " + esc(spIn[0].region));
    else setVerdict("ok", "No planned outage" + at + rough);
  } else if (inside.length){
    setVerdict("out", (label ? "Outage" + at : "You're in an outage") + " · " +
      homes(inside[0].curCust) + " still out" + rough);
  } else if (spIn.length){
    setVerdict("out", "SaskPower outage" + at + " · " + esc(spIn[0].region));
  } else {
    setVerdict("ok", "No outage" + at + rough + " · if your power is out, check your breaker");
  }
}
function toggleMenu(id){
  for (const m of document.querySelectorAll(".menu"))
    m.hidden = (m.id !== id) ? true : !m.hidden;
  document.getElementById("report-btn").setAttribute("aria-expanded", !document.getElementById("report-menu").hidden);
  
}
document.getElementById("report-btn").onclick = () => { map.closePopup(); toggleMenu("report-menu"); if (!document.getElementById("report-menu").hidden) document.querySelector("#report-menu [data-report]")?.focus(); };

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const m = document.getElementById("report-menu");
  if (m && !m.hidden){ m.hidden = true;
    document.getElementById("report-btn").setAttribute("aria-expanded", "false");
    document.getElementById("report-btn").focus(); }
});
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".menu-wrap")){
    document.querySelectorAll(".menu").forEach(m => m.hidden = true);
    document.getElementById("report-btn").setAttribute("aria-expanded", "false");
  }
});
let _reportBusy = false;
async function sendReport(kind, lat, lng){
  if (_reportBusy) return; _reportBusy = true;
  try {
    const r = await fetch("/outages/report", { method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ lat, lng, kind }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok){
      setVerdict("ok", "Reported — thank you. Fades over 6 hours.");
      loadReports();
    } else setVerdict("warn", esc(d.error || "Report failed — try again"));
  } catch { setVerdict("warn", "Report failed — try again"); }
  finally { _reportBusy = false; }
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
  const fbErr = document.getElementById("feedback-error");
  if (text.length < 3){ fbErr.textContent = "Add a few words first."; fbErr.hidden = false;
    document.getElementById("feedback-text").focus(); return; }
  fbErr.hidden = true;
  try {
    const r = await fetch("/outages/feedback", { method:"POST", headers:{"Content-Type":"application/json"},
      body: JSON.stringify({ text }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok){ fbDialog.close(); document.getElementById("feedback-text").value = "";
      setVerdict("ok", "Feedback received — thank you."); }
    else { fbErr.textContent = d.error || "Feedback failed — your text is kept, try again"; fbErr.hidden = false; }
  } catch { fbErr.textContent = "Feedback failed — your text is kept, try again"; fbErr.hidden = false; }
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
  const handleH = handle.getBoundingClientRect().height || 40;
  return Math.max(120, mr.height - handleH - barH - 150);
}
function peekH(){ return Math.min(Math.round(window.innerHeight * 0.30), drawerMaxH()); }
// Expanded tap state == max drag height: previously tap-expanded used
// innerHeight-300 while dragging capped far lower, so the two disagreed
// and expanded could bury the seg/playbar.
function expandedH(){ return drawerMaxH(); }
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
  else if (px <= 2){ list.style.maxHeight = "0px"; sheet.classList.add("collapsed"); state = "collapsed"; }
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
  const attr = document.querySelector(".leaflet-bottom.leaflet-right");
  if (window.innerWidth > 760){ bar.style.bottom = ""; if (attr) attr.style.bottom = ""; return; }
  if (attr) attr.style.bottom = (sheet.getBoundingClientRect().height +
    (bar.hidden ? 8 : bar.getBoundingClientRect().height + 20)) + "px";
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
  if (!t){ t = document.createElement("div"); t.id = "toast"; t.setAttribute("role","status"); t.setAttribute("aria-live","polite"); document.body.appendChild(t); }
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
  const idsNow = (lastCases||[]).map(c => c.serial).sort().join(",");
  if (historyBySerial && historyBySerial._ids === idsNow) return historyPromise;
  if (historyPromise && historyPromise._ids === idsNow) return historyPromise;
  historyBySerial = null;
  historyPromise = (async () => {
    const out = {};
    try {
      const ids = (lastCases||[]).map(c => c.serial).join(",");
      const [r, rd] = await Promise.all([
        fetch("/outages/history?serials=" + encodeURIComponent(ids)),
        fetch("/outages/history?dropped=1"),
      ]);
      if (r.ok){ const d = await r.json(); Object.assign(out, d.histories || {}); }
      if (rd.ok){
        const dd = await rd.json();
        archivedCases = Array.isArray(dd.cases) ? dd.cases : [];
        for (const c of archivedCases) if (Array.isArray(c.history)) out[c.serial] = c.history;
      }
    } catch {}
    out._ids = idsNow;
    historyBySerial = out;
    buildTimeline(); // rebuild with real change events; playhead time preserved
    if (chronoActive) load(); // drawer gains dropped-case cards
  })();
  historyPromise._ids = idsNow;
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
    if (chronoActive){ appendProvinceCards(); renderChrono(); }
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
  for (const c of timelineCases()){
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
  renderPlayTicks();
  updatePlayLabel();
  positionPlaybar();
  // Shared ?t= link: land on the last change at or before that moment,
  // once the timeline is real. No timeline (nothing to scrub) drops it.
  if (pendingShareT){
    // Timeline builds in stages (city, then history, then province).
    // Consuming ?t= on the first partial build landed links hours early
    // and rewrote the URL to the wrong moment. Re-apply on every build
    // until all sources settle (or the deadline), syncing only then.
    const settled = !!(historyBySerial && provHistory && provinceLoadedMode === mode) ||
      Date.now() > pendingShareDeadline;
    if (timeline.length >= 2){
      const target = pendingShareT * 1000;
      let idx = 0;
      timeline.forEach((ev, i) => { if (ev.t <= target + 999) idx = i; }); // ?t= is whole seconds; event ms must not drop same-second stops
      range.value = idx;
      enterChrono();
      updatePlayLabel();
      if (settled){ pendingShareT = null; syncUrl(); }
    } else if (settled && cityLoadedMode === "current"){
      pendingShareT = null;
      scheduleSyncUrl();
    }
  }
}
// Event ticks on the play track: one per timeline stop, coloured by kind,
// so scrubbing shows where changes cluster before you drag.
let _ticksSig = "";
function renderPlayTicks(){
  const box = document.getElementById("play-ticks");
  if (!box) return;
  const sig = timeline.length + "|" + (timeline[0]?.t || 0) + "|" + (timeline[timeline.length-1]?.t || 0);
  if (sig === _ticksSig) return;
  _ticksSig = sig;
  box.innerHTML = "";
  if (timeline.length < 2) return;
  const frag = document.createDocumentFragment();
  timeline.forEach((ev, i) => {
    const tick = document.createElement("span");
    tick.className = "play-tick t-" + ev.kind;
    tick.style.left = (i / (timeline.length - 1) * 100) + "%";
    frag.appendChild(tick);
  });
  box.appendChild(frag);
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
  for (const c of timelineCases()){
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
      '<div class="meta">' + areaPrefix(c) + meta + "</div>";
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
  if (!ev){ for (const [k,v] of chronoCache){ chronoLayer.removeLayer(v.layer); chronoCache.delete(k); } return; }
  refreshChronoCards(ev.t);
  const when = new Date(ev.t).toLocaleString("en-CA",
    { timeZone:"America/Regina", month:"short", day:"numeric", hour:"numeric", minute:"2-digit" });
  // Incremental: build the desired set, reuse existing Leaflet layers,
  // restyle only when signature changes, remove only vanished keys.
  // Scrubbing used to clearLayers()+rebuild every polygon per frame.
  const want = new Map();
  const add = (key, make, style, popup) => want.set(key, { make, style, popup,
    sig: JSON.stringify(style) + "|" + popup });
  const provPoly = (id, polys, restored, popup) => polys.forEach((poly, i) => {
    const hl = id === selectedRegion || id === ev.label;
    add("prov:" + id + ":" + i,
      () => L.polygon(poly, { pane:"provincePane" }),
      { color: restored ? "#4ade80" : "#fca5a5", weight: hl ? 3.5 : 1.2, dashArray:"5 4",
        opacity: hl ? 1 : .8, fillColor: restored ? "#4ade80" : "#f87171", fillOpacity: restored ? .14 : .07 },
      popup);
  });
  // Archived snapshots once they exist; before archive start, heuristic.
  const provEntries = chronoProvinceEntries();
  for (const entry of provEntries){
    const st = provStateAt(entry, ev.t);
    if (!st || st.state === "notyet") continue;
    const restored = st.state === "restored";
    provPoly(entry.region, entry.polygons || [], restored, "<b>" + esc(entry.region) + "</b><br>" +
      (restored ? "Power restored" : esc(fmtNums(st.latest))) +
      "<br><i>SaskPower, updated " + esc(st.updated) + "</i>");
  }
  refreshChronoProvinceCards(ev.t);
  for (const c of timelineCases()){
    const st = stateAt(c, ev.t);
    if (!st) continue;
    const hl = c.serial === (ev.c && ev.c.serial) || c.serial === selectedSerial;
    const count = st.length ? st[0].count : 0;
    const popup = "<b>" + (count > 0 ? count.toLocaleString() + " homes without power" : "Power restored") +
      "</b><br>" + when + "<br>Out since " + fmtTime(c.outTime);
    if (!st.length){
      if (Number.isFinite(c.lat) && Number.isFinite(c.lng))
        add("case:" + c.serial + ":dot",
          () => L.circleMarker([c.lat,c.lng], { radius:9 }),
          { weight: hl?4:2, color: count > 0 ? "#f87171" : "#4ade80",
            fillColor: count > 0 ? "#f87171" : "#4ade80", fillOpacity:.5 },
          popup);
      continue;
    }
    st.forEach((pp, i) => add("case:" + c.serial + ":" + i + ":" + pp.ring.length,
      () => L.polygon(pp.ring, {}),
      { color:pp.color, weight: hl ? 4 : pp.out ? 2.5 : 1.5,
        fillColor:pp.color, fillOpacity: pp.out ? .32 : .14, opacity: pp.out ? .95 : .65 },
      popup));
  }
  for (const [k, v] of chronoCache) if (!want.has(k)){
    chronoLayer.removeLayer(v.layer); chronoCache.delete(k); }
  for (const [k, w] of want){
    const hit = chronoCache.get(k);
    if (!hit){
      const layer = w.make(); layer.setStyle(w.style); layer.bindPopup(w.popup);
      layer.addTo(chronoLayer); chronoCache.set(k, { layer, sig: w.sig });
    } else if (hit.sig !== w.sig){
      hit.layer.setStyle(w.style); hit.layer.setPopupContent(w.popup); hit.sig = w.sig;
    }
  }
}
function enterChrono(){
  if (mode !== "current") return;
  const was = chronoActive;
  chronoActive = true;
  if (was) return; // onScrub's rAF renders once per frame; don't double-render per input event
  load(); // drawer gains restored cards so every event can scroll
  if (map.hasLayer(layer)) map.removeLayer(layer);
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  syncReportVisibility();
  document.getElementById("addr-result").hidden = true; // live verdict is stale at a past playhead
  if (!map.hasLayer(chronoLayer)) chronoLayer.addTo(map);
  ensureHistory(); ensureProvHistory();
  document.getElementById("s-affected-l").textContent = "affected · live";
  renderChrono();
}
function exitChrono(reload = true){
  const was = chronoActive;
  chronoActive = false;
  if (was) scheduleSyncUrl(); // back to live: ?t= leaves the URL
  if (was) updateHeaderCounts();
  lastChronoSerial = null;
  if (was && reload) load(); // drawer back to still-out only
  chronoLayer.clearLayers(); chronoCache.clear();
  if (map.hasLayer(chronoLayer)) map.removeLayer(chronoLayer);
  if (!map.hasLayer(layer)) layer.addTo(map);
  if (provinceData && provinceLoadedMode === mode && !map.hasLayer(provinceLayer)) provinceLayer.addTo(map);
  syncReportVisibility();
  if (was && checkedPoint) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
}
// Drawer follows the playhead: smooth-scroll the list (never the page) to
// the card for the event at the playhead, unless the user just scrolled
// the drawer by hand (then highlight only, for a few seconds).
let lastChronoSerial = null, lastManualListScroll = 0, autoScrollUntil = 0, selectedSerial = null, selectedRegion = null;
function scrollCardIntoList(card){
  const list = document.getElementById("list");
  const lr = list.getBoundingClientRect(), cr = card.getBoundingClientRect();
  const target = list.scrollTop + (cr.top - lr.top) - Math.max(0, (lr.height - cr.height) / 2);
  if (Math.abs(target - list.scrollTop) < 4) return;
  autoScrollUntil = Date.now() + 700;
  list.scrollTo({ top: Math.max(0, target), behavior: _reducedMotion ? "auto" : "smooth" });
}
function followPlayheadCard(ev){
  if (!chronoActive || !ev){ lastChronoSerial = null; return; }
  if (!ev.c && ev.label){ // SaskPower stop: follow its drawer card
    const card = document.querySelector('.chrono-province-card[data-region="' + CSS.escape(ev.label) + '"]');
    if (card && Date.now() - lastManualListScroll >= 2500) scrollCardIntoList(card);
    lastChronoSerial = null;
    return;
  }
  if (!ev.c){ lastChronoSerial = null; return; }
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
       : ev.kind === "restored" ? " · restored"
       : " · " + (ev.count ?? ev.c.curCust).toLocaleString() + " homes here");
  } else lbl.textContent = "";
  range.style.setProperty("--pct", (+range.max ? (+range.value / +range.max * 100) : 100) + "%");
  range.setAttribute("aria-valuetext", lbl.textContent || "Live");
  document.querySelectorAll(".card").forEach(el =>
    el.classList.toggle("active", chronoActive && !!ev && ((!!ev.c && el.dataset.serial === ev.c.serial) ||
      el.dataset.serial === selectedSerial ||
      (!!el.dataset.region && (el.dataset.region === ev.label || el.dataset.region === selectedRegion)))));
  followPlayheadCard(ev);
  document.getElementById("play-prev").disabled = i <= 0;
  document.getElementById("play-next").disabled = i >= +range.max;
  // Back-to-live shows whenever the chronological view is on screen, even at
  // the final change, so the last restored state can be seen before exiting.
  const lv = document.getElementById("play-live");
  lv.classList.toggle("scrubbed", chronoActive);
  lv.textContent = chronoActive ? "↺ Live" : "● Live";
  lv.setAttribute("aria-label", chronoActive ? "Back to live" : "Live");
  if (chronoActive){ renderChrono(); scheduleSyncUrl(); }
}
// Scrubbing enters the chronological view; the camera never moves.
// Coalesce to one render per frame: rebuilding every polygon at input-event
// rate is what made scrubbing feel (and look) rough.
let scrubRaf = 0;
const onScrub = () => {
  pendingShareT = null; // the user's hand beats the shared moment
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
    if (!best || best === window._scrollBest) return;
    document.querySelectorAll(".card.active").forEach(el => el.classList.remove("active"));
    best.classList.add("active");
    const prevSerial = window._scrollBest && window._scrollBest.dataset.serial;
    window._scrollBest = best;
    for (const serial of [prevSerial, best.dataset.serial]){
      const sh = serial && shapes.get(serial);
      if (sh && sh.setStyle) sh.setStyle({ weight: serial === best.dataset.serial ? 5 : 2.5 });
    }
  });
}, { passive:true });
function stopPlayback(){
  if (playTimer){ clearInterval(playTimer); playTimer = null;
    const b = document.getElementById("play-btn");
    b.innerHTML = PLAY_SVG; b.setAttribute("aria-label", "Play timeline"); }
}
function stepTimeline(delta){
  pendingShareT = null;
  stopPlayback();
  const range = document.getElementById("play-range");
  range.value = Math.max(0, Math.min(+range.max, +range.value + delta));
  enterChrono(); updatePlayLabel(); syncUrl();
}
document.getElementById("play-prev").onclick = () => stepTimeline(-1);
document.getElementById("play-next").onclick = () => stepTimeline(1);
document.getElementById("play-live").onclick = () => {
  pendingShareT = null;
  stopPlayback();
  const range = document.getElementById("play-range");
  range.value = range.max;
  exitChrono(); updatePlayLabel(); syncUrl();
};
document.getElementById("play-btn").onclick = (e) => {
  pendingShareT = null;
  if (playTimer){ stopPlayback(); syncUrl(); return; }
  const range = document.getElementById("play-range");
  if (+range.value >= +range.max) range.value = 0;
  enterChrono(); updatePlayLabel();
  e.currentTarget.innerHTML = PAUSE_SVG;
  e.currentTarget.setAttribute("aria-label", "Pause timeline");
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
scheduleSyncUrl(); // strip junk params; held while a shared ?t= is pending
// Preload timeline history so the slider range is real from the start —
// otherwise it loads as a fake 0..20 and first Prev teleports mid-timeline.
setTimeout(() => { ensureHistory(); ensureProvHistory(); }, 1500);
const addrInput = document.getElementById("addr");
const addrClear = document.getElementById("addr-clear");
const suggestBox = document.getElementById("addr-suggest");
let suggestIdx = -1;
function hideSuggest(){ suggestBox.hidden = true; suggestBox.innerHTML = ""; suggestIdx = -1;
  addrInput.setAttribute("aria-expanded", "false"); addrInput.removeAttribute("aria-activedescendant"); }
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
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase()); rows.push({ label, h });
        if (rows.length >= 4) break;
      }
      if (!rows.length){ hideSuggest(); return; }
      suggestBox.innerHTML = "";
      for (const { label, h } of rows){
        const b = document.createElement("button");
        b.type = "button"; b.setAttribute("role", "option"); b.textContent = label;
        b.id = "addr-opt-" + suggestBox.children.length;
        b.setAttribute("aria-selected", "false"); b.tabIndex = -1;
        b.onclick = () => {
          const parts = label.split(",").map(x => x.trim());
          const short = (/^\d+$/.test(parts[1] || "") ? parts.slice(0, 3) : parts.slice(0, 2)).join(", ");
          addrInput.value = short; addrClear.hidden = false; addrInput.blur();
          checkAddress(short, h);
        };
        suggestBox.appendChild(b);
      }
      suggestBox.hidden = false; suggestIdx = -1;
      addrInput.setAttribute("aria-expanded", "true");
    } catch { hideSuggest(); }
  }, 400);
});
addrInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape"){ hideSuggest(); return; }
  const opts = [...suggestBox.querySelectorAll("button")];
  if (suggestBox.hidden || !opts.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp"){
    e.preventDefault();
    suggestIdx = e.key === "ArrowDown"
      ? Math.min(opts.length - 1, suggestIdx + 1)
      : Math.max(0, suggestIdx - 1);
    opts.forEach((o, i) => { o.setAttribute("aria-selected", String(i === suggestIdx));
      o.style.background = i === suggestIdx ? "rgba(96,165,250,.16)" : ""; });
    addrInput.setAttribute("aria-activedescendant", opts[suggestIdx].id);
  } else if (e.key === "Enter" && suggestIdx >= 0){
    e.preventDefault(); opts[suggestIdx].click();
  }
});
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
  const locateSeq = ++window._locateSeq || (window._locateSeq = 1);
  const pointAtStart = checkedPoint;
  navigator.geolocation.getCurrentPosition(async (pos) => {
    btn.classList.remove("busy");
    if (window._locateSeq !== locateSeq || checkedPoint !== pointAtStart) return; // newer check won
    const { latitude: lat, longitude: lng, accuracy } = pos.coords;
    checkedAccuracy = accuracy;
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
        if (!chronoActive) showVerdict(lat, lng, short);
      }
    } catch {}
  }, () => {
    btn.classList.remove("busy");
    clearChecked(false);
    setVerdict("warn", "Location blocked — type your address");
    addrInput.focus();
  }, { enableHighAccuracy:false, timeout:8000, maximumAge:60000 });
};
let _lpTimer = null, _lpStart = null;
map.getContainer().addEventListener("touchstart", (e) => {
  if (e.touches.length !== 1) return;
  const t = e.touches[0]; _lpStart = { x:t.clientX, y:t.clientY };
  clearTimeout(_lpTimer);
  _lpTimer = setTimeout(() => {
    const r = map.getContainer().getBoundingClientRect();
    map.fire("contextmenu", { latlng: map.containerPointToLatLng([t.clientX - r.left, t.clientY - r.top]) });
  }, 550);
}, { passive:true });
for (const evn of ["touchmove","touchend","touchcancel"])
  map.getContainer().addEventListener(evn, () => clearTimeout(_lpTimer), { passive:true });
map.on("contextmenu", async (e) => {
  const { lat, lng } = e.latlng;
  window._locateSeq = (window._locateSeq || 0) + 1; checkedAccuracy = null;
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
        && addrInput.value.trim() === "Dropped pin"){
      const short = d.display_name.split(",").slice(0,2).join(",").trim();
      addrInput.value = short; addrClear.hidden = false;
      checkedQuery = short; checkedLabel = short;
      document.getElementById("report-note").innerHTML = "Reporting for <b>" + esc(short) + "</b>";
      syncReportVisibility();
      if (!chronoActive) showVerdict(lat, lng, short);
    }
  } catch {}
});let suppressLogoClick = false;
document.getElementById("logo-title").onclick = () => { if (!suppressLogoClick) location.reload(); };
document.getElementById("logo-title").onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); location.reload(); } };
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
    load(); loadReports(); loadProvince().catch(()=>{});
    showToast("↻ Refreshed");
  }
});
positionPlaybar();
setTimeout(() => { map.invalidateSize(); positionPlaybar(); }, 300);
let _resizeT = null;
window.addEventListener("resize", () => { clearTimeout(_resizeT); _resizeT = setTimeout(() => map.invalidateSize(), 150); });
if (window.visualViewport) visualViewport.addEventListener("resize", () => {
  clearTimeout(_resizeT);
  _resizeT = setTimeout(() => { map.invalidateSize(); positionPlaybar(); positionResetToast(); }, 100);
});
window.addEventListener("offline", () => showToast("⚠️ You're offline — showing last data"));
window.addEventListener("online", () => { showToast("Back online — refreshing"); load(); });
window.addEventListener("orientationchange", () => setTimeout(() => map.invalidateSize(), 300));
let autoTick = 0;
function autoRefresh(){ if (document.hidden) return; load(); if (++autoTick % 5 === 0) loadProvince().catch(()=>{}); }
let autoTimer = null;
function scheduleAuto(){
  clearTimeout(autoTimer);
  const backoff = Math.min(240000, 60000 * Math.pow(2, Math.min(_loadFails, 2)));
  autoTimer = setTimeout(() => { autoRefresh(); scheduleAuto(); }, backoff + (Math.random() * 10000 - 5000));
}
scheduleAuto();
document.getElementById("auto").onclick = (e) => {
  const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
  e.currentTarget.setAttribute("aria-pressed", on);
  e.currentTarget.title = on ? "Auto-update on — tap to pause" : "Auto-update off — tap to resume";
  e.currentTarget.setAttribute("aria-label", on ? "Auto-update on, tap to pause" : "Auto-update paused, tap to resume");
  clearTimeout(autoTimer);
  if (on){ load(); loadProvince().catch(()=>{}); scheduleAuto(); }
};
setInterval(() => { if (!document.hidden && mode === "current" && !chronoActive && document.getElementById("auto").getAttribute("aria-pressed") === "true") loadReports(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && document.getElementById("auto").getAttribute("aria-pressed") === "true"){ load(); loadReports(); } });
</script>
</body>
</html>`;
