// Saskatoon outage map — better front end on the City's own data feed.
// Upstream: POST https://outages.saskatoon.ca/Outages/Home/UpdatePushpin
//   (no params = current, ?M=s = scheduled, ?M=t = last 24 hours)
// Returns XML <NewDataSet><OMSCASES>…</OMSCASES></NewDataSet>, no auth.
// This Worker is routed ONLY on pauljones0.uk/outages* and is not linked
// from anywhere on the main site.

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
      headers: { "Content-Length": "0", "User-Agent": "pauljones0.uk/outages (personal map)" },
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

// Header counters, split by question:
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
    headers: { "User-Agent": "Mozilla/5.0 (pauljones0.uk/outages)" },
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
  const ua = { "User-Agent": "SaskatchewanOutages/1.0 (https://pauljones0.uk/outages)" };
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
<meta property="og:url" content="https://pauljones0.uk/outages"><meta property="og:image" content="https://pauljones0.uk/outages/og.jpg?v=3"><meta property="og:image:secure_url" content="https://pauljones0.uk/outages/og.jpg?v=3"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="Saskatchewan outage map">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="Saskatchewan Outages — is your power out?">
<meta name="twitter:description" content="Check your address, see who is still out, and report power on or off.">
<meta name="twitter:image" content="https://pauljones0.uk/outages/og.jpg?v=3"><meta name="twitter:image:alt" content="Saskatchewan outage map">
<meta name="theme-color" content="#0d1117">
<meta name="cf-loc" content="__CF_LOC__">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 48 48%27%3E%3Crect width=%2748%27 height=%2748%27 rx=%2710%27 fill=%27%2314532d%27/%3E%3Cpath d=%27M6 34 Q24 20 42 34%27 stroke=%27%23fbbf24%27 stroke-width=%273%27 fill=%27none%27/%3E%3Cpath d=%27M24 6 l3 7 h-6 z%27 fill=%27%23fde68a%27/%3E%3C/svg%3E">
<link rel="preconnect" href="https://server.arcgisonline.com">
<meta name="robots" content="noindex, nofollow">
<title>Saskatchewan Outages</title>
<link rel="stylesheet" href="/outages/leaflet-1.9.4.css">
<style>
  :root {
    color-scheme:dark; --bg:#080d14; --panel:#0e1621; --raised:#141f2d;
    --line:rgba(148,163,184,.16); --text:#f4f7fb; --muted:#94a3b8;
    --red:#fb7185; --green:#34d399; --blue:#60a5fa; --amber:#fbbf24; --purple:#c084fc;
    --compact-layout:mobile;
  }
  * { box-sizing:border-box; }
  html,body { width:100%; height:100dvh; overflow:hidden; overscroll-behavior:none; }
  body { margin:0; display:flex; flex-direction:column; background:var(--bg); color:var(--text);
    font:15px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
  button,input,textarea { font:inherit; }
  button { min-height:40px; cursor:pointer; -webkit-tap-highlight-color:transparent; }
  button:disabled { cursor:default; }
  [hidden] { display:none !important; }
  :focus-visible { outline:3px solid #7dd3fc; outline-offset:3px; }

  header { position:relative; z-index:1100; display:grid; grid-template-columns:auto minmax(0,1fr) auto;
    align-items:center; gap:12px 24px; padding:10px 16px; background:linear-gradient(120deg,#101a27,#0c131d);
    border-bottom:1px solid var(--line); }
  #logo-title { grid-column:1; grid-row:1; display:flex; align-items:center; min-width:0; min-height:44px;
    margin:0; color:var(--text); font-size:20px; font-weight:720; letter-spacing:-.035em;
    white-space:nowrap; cursor:pointer; }
  .logo { flex:0 0 auto; width:34px; height:34px; margin-right:10px; }
  .brand-short { display:none; }
  .city-pulse { grid-column:2; grid-row:1; display:flex; align-items:center; justify-content:center;
    gap:20px; min-width:0; }
  .feed-label { flex:0 1 auto; min-width:0; color:#c6d2e2; font-size:12px; font-weight:650; line-height:1.35; }
  .feed-label > span:first-child { display:flex; align-items:center; gap:7px; color:var(--text); }
  .feed-name-short { display:none; }
  .feed-detail { display:block; margin-top:2px; color:var(--muted); font-size:11px; font-weight:500; }
  .live-dot { display:inline-block; flex:0 0 auto; width:7px; height:7px; border-radius:50%;
    background:var(--green); box-shadow:0 0 0 4px rgba(52,211,153,.1); }
  body.scrubbing .live-dot,body.scheduled .live-dot { background:var(--amber); box-shadow:0 0 0 4px rgba(251,191,36,.1); }
  .stats { display:grid; grid-template-columns:repeat(3,minmax(76px,1fr)); gap:8px; min-width:300px; }
  .stat { min-width:0; padding:4px 10px; text-align:left; border-left:1px solid var(--line); }
  .stat b { display:block; color:var(--text); font-size:22px; line-height:1.05; font-variant-numeric:tabular-nums;
    letter-spacing:-.035em; }
  .stat.hot b { color:var(--hot,var(--red)); }
  .stat span { display:block; margin-top:4px; color:var(--muted); font-size:10px; line-height:1.2;
    font-weight:650; letter-spacing:.055em; text-transform:uppercase; overflow-wrap:normal; }
  .head-right { grid-column:3; grid-row:1; display:flex; align-items:center; justify-content:flex-end;
    gap:4px; white-space:nowrap; }
  #updated { display:block; margin-top:2px; color:var(--muted); font-size:10px; font-weight:500;
    font-variant-numeric:tabular-nums; white-space:nowrap; }
  .head-right > * { display:flex; align-items:center; justify-content:center; }
  .gh-link,#feedback-btn,#auto { width:44px; height:44px; min-width:44px; min-height:44px; border:0;
    border-radius:12px; background:transparent; color:var(--muted); }
  .gh-link:hover,#feedback-btn:hover,#auto:hover { background:rgba(255,255,255,.06); color:var(--text); }
  #auto[aria-pressed="true"] { color:var(--green); }
  #auto[aria-pressed="false"] { color:var(--muted); }
  #auto.busy svg { animation:spin .8s linear infinite; }
  #auto svg { display:block; margin:auto; }
  @keyframes spin { to { transform:rotate(360deg); } }

  .toolbar { position:relative; z-index:1050; display:grid; grid-template-columns:minmax(280px,1fr) auto;
    align-items:center; gap:10px 16px; padding:10px 16px; background:#0e1621;
    border-bottom:1px solid var(--line); box-shadow:0 8px 28px rgba(0,0,0,.18); }
  #addr-form { min-width:0; width:100%; max-width:660px; }
  .addr-wrap { position:relative; display:flex; min-width:0; }
  #addr { width:100%; min-width:0; height:48px; padding:0 124px 0 50px; border:1px solid #2b3a4d;
    border-radius:14px; outline:0; background:#151f2c; color:var(--text); font-size:16px;
    box-shadow:inset 0 1px 0 rgba(255,255,255,.025); }
  #addr::placeholder { color:#8392a7; }
  #addr:focus { border-color:#60a5fa; box-shadow:0 0 0 3px rgba(96,165,250,.14); }
  #addr::-webkit-search-cancel-button { appearance:none; }
  #addr-locate,#addr-clear,#addr-check { position:absolute; top:50%; transform:translateY(-50%);
    display:flex; align-items:center; justify-content:center; border:0; color:var(--text); }
  #addr-locate { left:4px; width:40px; height:40px; min-height:40px; border-radius:11px;
    background:rgba(96,165,250,.12); color:#8ec5ff; }
  #addr-locate:hover { background:rgba(96,165,250,.22); }
  #addr-locate.busy svg { animation:spin .8s linear infinite; }
  #addr-clear { right:80px; width:40px; height:40px; min-height:40px; border-radius:11px;
    background:transparent; color:var(--muted); font-size:17px; }
  #addr-clear:hover { background:rgba(255,255,255,.07); color:var(--text); }
  #addr-check { right:4px; min-width:72px; height:40px; min-height:40px; padding:0 16px;
    border-radius:11px; background:#2774e6; font-weight:750; }
  #addr-check:hover { background:#3783f2; }
  #addr-check:disabled { opacity:.65; cursor:wait; }
  #addr-suggest { position:absolute; top:calc(100% + 8px); left:0; right:0; z-index:1400;
    display:flex; flex-direction:column; gap:3px; padding:6px; overflow:hidden; border:1px solid #34465d;
    border-radius:16px; background:rgba(14,22,33,.985); box-shadow:0 20px 60px rgba(0,0,0,.65); }
  #addr-suggest::before { content:"SUGGESTED ADDRESSES"; padding:7px 10px 4px; color:var(--muted);
    font-size:10px; font-weight:750; letter-spacing:.09em; }
  #addr-suggest button { width:100%; min-height:44px; padding:10px 12px; overflow:hidden; border:0;
    border-radius:10px; background:transparent; color:var(--text); text-align:left; white-space:nowrap;
    text-overflow:ellipsis; }
  #addr-suggest button:hover,#addr-suggest button:focus-visible,#addr-suggest button[aria-selected="true"] {
    background:rgba(96,165,250,.15); }
  .toolbar-controls { display:flex; align-items:center; justify-content:flex-end; gap:10px; min-width:0; }
  .seg { display:flex; flex:0 0 auto; padding:3px; border:1px solid #2a394b; border-radius:13px;
    background:#111b28; }
  .seg button { min-height:40px; padding:0 16px; border:0; border-radius:10px; background:transparent;
    color:#aab8ca; font-size:13px; font-weight:700; white-space:nowrap; }
  .seg button[aria-pressed="true"] { background:#2774e6; color:#fff; box-shadow:0 2px 8px rgba(39,116,230,.3); }
  #region-focus { display:flex; align-items:center; justify-content:center; gap:7px; min-height:44px;
    padding:0 13px; border:1px solid #2a394b; border-radius:13px; background:#111b28; color:#d5dfeb;
    font-size:12px; font-weight:700; white-space:nowrap; }
  #region-focus:hover { border-color:#47617e; background:#182536; }
  #region-focus svg { color:#8ec5ff; }
  .verdict-row { grid-column:1/-1; display:flex; align-items:stretch; gap:10px; min-width:0; }
  .verdict-row:has(#addr-result[hidden]) { display:none; }
  #addr-result { flex:1; display:flex; align-items:flex-start; gap:11px; min-width:0; padding:12px 14px;
    border:1px solid #2b3a4d; border-radius:16px; background:linear-gradient(115deg,rgba(21,32,46,.98),rgba(15,23,34,.98));
    color:var(--text); font-size:13px; line-height:1.4; }
  #addr-result .vdot { flex:0 0 auto; width:11px; height:11px; margin-top:5px; border-radius:50%;
    background:var(--muted); box-shadow:0 0 0 5px rgba(148,163,184,.08); }
  #addr-result.v-out { border-color:rgba(251,113,133,.38); background:linear-gradient(115deg,rgba(76,29,40,.42),rgba(19,27,39,.98)); }
  #addr-result.v-out .vdot { background:var(--red); box-shadow:0 0 0 5px rgba(251,113,133,.12); }
  #addr-result.v-ok { border-color:rgba(52,211,153,.32); }
  #addr-result.v-ok .vdot { background:var(--green); box-shadow:0 0 0 5px rgba(52,211,153,.1); }
  #addr-result.v-warn { border-color:rgba(251,191,36,.35); }
  #addr-result.v-warn .vdot { background:var(--amber); }
  #addr-result.v-info .vdot { background:var(--blue); }
  .verdict-copy { flex:1; min-width:0; }
  .verdict-kicker { margin-bottom:3px; color:#a8bad0; font-size:10px; font-weight:800;
    letter-spacing:.085em; text-transform:uppercase; }
  .verdict-title { display:block; font-size:18px; line-height:1.25; letter-spacing:-.015em; }
  .verdict-place { margin-top:2px; color:#c2cfde; }
  .verdict-facts { display:flex; flex-wrap:wrap; gap:6px; margin-top:9px; }
  .verdict-fact { padding:5px 8px; border:1px solid rgba(148,163,184,.14); border-radius:8px;
    background:rgba(255,255,255,.035); color:#c2cfde; font-size:12px; }
  .verdict-fact b { color:#fff; font-variant-numeric:tabular-nums; }
  .verdict-note { margin-top:8px; color:#c2cfde; font-size:12px; }
  .verdict-reports { margin-top:7px; color:#c8a7ef; font-size:11px; }
  .verdict-actions { display:flex; flex-wrap:wrap; gap:7px; margin-top:10px; }
  .verdict-actions a { display:inline-flex; align-items:center; min-height:40px; padding:7px 11px;
    border:1px solid rgba(255,255,255,.16); border-radius:10px; color:#fff; background:rgba(255,255,255,.06);
    font-size:12px; font-weight:750; text-decoration:none; }
  .verdict-actions a:hover { background:rgba(255,255,255,.12); }
  .menu-wrap { position:relative; flex:0 0 auto; align-self:flex-start; }
  #report-btn { min-height:44px; padding:0 16px; border:1px solid #d97706; border-radius:13px;
    background:#b45309; color:#fff; font-weight:800; white-space:nowrap; }
  #report-btn:hover { background:#c2610c; }
  .menu { position:absolute; top:calc(100% + 8px); right:0; z-index:1450; display:flex; flex-direction:column;
    width:min(300px,calc(100vw - 24px)); padding:6px; overflow:hidden; border:1px solid #34465d;
    border-radius:16px; background:rgba(14,22,33,.99); box-shadow:0 20px 60px rgba(0,0,0,.68); }
  .menu button { min-height:46px; padding:10px 12px; border:0; border-radius:10px; background:transparent;
    color:var(--text); text-align:left; font-weight:700; }
  .menu button:hover,.menu button:focus-visible { background:rgba(96,165,250,.15); }
  .menu-note { padding:8px 12px 10px; border-bottom:1px solid var(--line); color:var(--muted); font-size:12px; }
  .menu-note b { color:var(--text); }

  main { position:relative; display:grid; grid-template-columns:340px minmax(0,1fr); flex:1; min-height:0; }
  #map { grid-column:2; grid-row:1; min-width:0; min-height:0; background:#111820; }
  #sheet { grid-column:1; grid-row:1; display:flex; flex-direction:column; min-width:0; min-height:0;
    overflow:hidden; border-right:1px solid var(--line); background:#0c131d; }
  .sheet-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:16px 16px 12px;
    border-bottom:1px solid var(--line); }
  .sheet-head strong { display:block; font-size:15px; }
  .eyebrow { display:block; margin-bottom:3px; color:var(--muted); font-size:9px; font-weight:800;
    letter-spacing:.12em; }
  #list-count { padding:4px 8px; border:1px solid var(--line); border-radius:999px; color:#c2cfde;
    font-size:11px; font-variant-numeric:tabular-nums; white-space:nowrap; }
  #handle { display:none; }
  #list { flex:1; min-height:0; padding:0 0 24px; overflow-y:auto; overscroll-behavior:contain;
    scroll-padding-top:52px; scroll-padding-bottom:20px;
    scrollbar-color:#334155 transparent; scrollbar-width:thin; }
  #credit { display:none; flex:0 0 14px; height:14px; padding:0 10px; overflow:hidden;
    border-top:1px solid var(--line); background:#0c131d;
    color:#8292a7; font-size:10px; line-height:12px; text-align:right; white-space:nowrap; }
  #credit .leaflet-control-attribution { padding:0 !important; background:none !important;
    color:#8292a7 !important; font-size:10px !important; line-height:12px !important; backdrop-filter:none; }
  #credit .leaflet-control-attribution a { color:#8b9db2 !important; }
  .group { position:sticky; top:0; z-index:3; display:flex; align-items:center; justify-content:space-between;
    gap:10px; min-height:48px; padding:11px 15px 9px; border-bottom:1px solid var(--line);
    background:rgba(12,19,29,.97); backdrop-filter:blur(12px); }
  .group b { color:#dce6f2; font-size:11px; letter-spacing:.055em; text-transform:uppercase; }
  .group span { color:var(--muted); font-size:10px; text-align:right; }
  .group.province-group { margin-top:8px; border-top:1px solid var(--line); }
  .card { position:relative; min-height:76px; padding:14px 15px 14px 17px; border:0; border-bottom:1px solid rgba(148,163,184,.09);
    border-left:3px solid transparent; background:transparent; color:var(--text); cursor:pointer;
    transition:background .15s ease; }
  .card:hover { background:rgba(255,255,255,.035); }
  .card.active { background:linear-gradient(90deg,rgba(39,116,230,.17),rgba(39,116,230,.055));
    box-shadow:inset 0 0 0 1px rgba(96,165,250,.14); }
  .card h2 { display:flex; align-items:flex-start; gap:9px; margin:0 0 6px; font-size:14px; line-height:1.35;
    letter-spacing:-.005em; }
  .card h2 .dot { flex:0 0 auto; margin-top:4px; }
  .dot { display:inline-block; width:9px; height:9px; border-radius:50%; }
  .c-f87171 { background:var(--red); } .c-4ade80 { background:var(--green); }
  .c-60a5fa { background:var(--blue); } .c-fbbf24 { background:var(--amber); }
  .c-c084fc { background:var(--purple); }
  .meta { color:#a8b7c9; font-size:12px; line-height:1.5; }
  .meta b { color:#e7edf5; font-weight:650; }
  .meta i { color:#8192a8; }
  .province-card { background:rgba(96,165,250,.025); }
  .province-card h2 { color:#e6edf7; }
  .empty { margin:14px; padding:18px 15px; border:1px dashed #314155; border-radius:14px;
    color:#b5c2d1; text-align:left; font-size:13px; }
  .empty strong { display:block; margin-bottom:5px; color:var(--text); font-size:15px; }
  .empty span { display:block; margin-top:8px; color:var(--muted); font-size:12px; }
  body.quiet .empty { margin:4px 10px; padding:6px 9px; border-radius:10px; }
  body.quiet .empty strong { margin:0; font-size:12px; line-height:1.3; }
  body.quiet .empty span,body.quiet .city-group { display:none; }
  body.quiet .province-group { min-height:34px; margin-top:0; padding:5px 12px; }
  body.quiet .province-group span { font-size:10px; }

  #playbar { position:absolute; left:356px; right:16px; bottom:16px; z-index:900; display:grid;
    grid-template-columns:40px 40px 40px minmax(70px,1fr) auto;
    grid-template-areas:"prev play next track live" "label label label label label";
    align-items:center; gap:3px 5px; padding:7px 10px 8px; border:1px solid rgba(148,163,184,.22);
    border-radius:17px; background:rgba(12,19,29,.94); backdrop-filter:blur(18px) saturate(1.25);
    box-shadow:0 12px 34px rgba(0,0,0,.45); }
  #play-prev { grid-area:prev; } #play-btn { grid-area:play; } #play-next { grid-area:next; }
  #play-btn,.play-nav { display:flex; align-items:center; justify-content:center; width:40px; height:40px;
    min-height:40px; padding:0; border:0; border-radius:11px; background:transparent; color:#e8eef6; }
  #play-btn { background:#223146; }
  #play-btn:hover,.play-nav:hover { background:#2b3d53; }
  .play-nav:disabled { opacity:.28; background:transparent; }
  .play-track-wrap { grid-area:track; position:relative; min-width:0; height:40px; }
  #play-range { width:100%; min-width:0; height:40px; margin:0; padding:0; appearance:none;
    background:transparent; cursor:pointer; }
  #play-range::-webkit-slider-runnable-track { height:4px; border-radius:4px;
    background:linear-gradient(to right,#7dd3fc 0 var(--pct,100%),#36465a var(--pct,100%) 100%); }
  #play-range::-webkit-slider-thumb { appearance:none; width:22px; height:22px; margin-top:-9px;
    border:3px solid #d9f3ff; border-radius:50%; background:#2774e6; box-shadow:0 2px 8px rgba(0,0,0,.6); }
  #play-range::-moz-range-track { height:4px; border-radius:4px; background:#36465a; }
  #play-range::-moz-range-progress { height:4px; border-radius:4px; background:#7dd3fc; }
  #play-range::-moz-range-thumb { width:18px; height:18px; border:3px solid #d9f3ff; border-radius:50%;
    background:#2774e6; }
  #play-ticks { position:absolute; left:11px; right:11px; bottom:2px; height:12px; display:flex;
    align-items:flex-end; gap:1px; pointer-events:none; }
  .tickb { flex:1 1 0; min-width:1px; height:2px; border-radius:1px 1px 0 0; background:#8292a7; }
  #play-label { grid-area:label; min-width:0; padding:0 3px; color:#a9b8ca; font-size:11px; line-height:16px;
    text-align:center; font-variant-numeric:tabular-nums; }
  #play-live { grid-area:live; min-width:70px; min-height:40px; padding:0 12px; border:1px solid rgba(52,211,153,.38);
    border-radius:12px; background:rgba(52,211,153,.1); color:#6ee7b7; font-size:12px; font-weight:800;
    white-space:nowrap; }
  #play-live.scrubbed { border-color:rgba(251,113,133,.45); background:rgba(251,113,133,.12); color:#fda4af; }

  .leaflet-bar { overflow:hidden; border:1px solid rgba(148,163,184,.2) !important; border-radius:13px !important;
    box-shadow:0 8px 24px rgba(0,0,0,.42) !important; }
  .leaflet-bar a { width:44px !important; height:44px !important; border:0 !important; background:rgba(12,19,29,.94) !important;
    color:#e6edf5 !important; line-height:44px !important; font-size:20px !important; }
  .leaflet-bar a:first-child { border-bottom:1px solid rgba(148,163,184,.16) !important; }
  .leaflet-control-attribution { padding:3px 6px !important; background:rgba(8,13,20,.84) !important;
    color:#8292a7 !important; font-size:9px !important; backdrop-filter:blur(8px); }
  .leaflet-control-attribution a { color:#9aabc0 !important; }
  .leaflet-bottom,.leaflet-top.leaflet-right { z-index:500 !important; }
  .legend,#legend-panel { border:1px solid rgba(148,163,184,.22); background:rgba(12,19,29,.96);
    color:#e7edf5; box-shadow:0 14px 40px rgba(0,0,0,.48); backdrop-filter:blur(18px); }
  .legend { padding:12px 14px; border-radius:15px; font-size:12px; line-height:1.55; }
  .leaflet-bottom .leaflet-control.legend { margin-bottom:102px; }
  body.scheduled .leaflet-bottom .leaflet-control.legend { margin-bottom:20px; }
  .lg-i { display:flex; align-items:center; gap:.45rem; min-height:22px; }
  .legend i,#legend-panel i { display:inline-block; flex:0 0 12px; width:12px; height:12px; margin:0;
    border-radius:3px; }
  .sw-out { background:var(--red); } .sw-back { background:var(--green); } .sw-plan { background:var(--amber); }
  .sw-prov { border:1px dashed #fda4af; background:rgba(251,113,133,.14); }
  .sw-provplan { background:var(--blue); }
  .sw-unv { position:relative; border:1px dashed var(--purple); border-radius:50% !important; background:rgba(192,132,252,.12); }
  .sw-unv::after { content:""; position:absolute; inset:3px; border-radius:50%; background:var(--purple); }
  .legend-note { max-width:240px; margin-top:8px; color:#9aabc0; font-size:11px; line-height:1.45; }
  #legend-btn { display:none; position:absolute; top:12px; left:12px; z-index:950; align-items:center; gap:7px;
    min-height:44px; padding:0 13px; border:1px solid rgba(148,163,184,.24); border-radius:13px;
    background:rgba(12,19,29,.94); color:#e7edf5; box-shadow:0 6px 20px rgba(0,0,0,.3); font-size:12px;
    font-weight:750; backdrop-filter:blur(16px); }
  #legend-panel { display:none; position:absolute; top:66px; left:12px; z-index:940; width:min(180px,calc(50vw - 24px));
    padding:10px 11px; overflow-y:auto; border-radius:16px; font-size:11px; line-height:1.45; }
  #legend-panel.open { display:block; }
  #legend-panel .legend-note { margin-top:9px; font-size:10px; }
  #legend-panel .lg-i { align-items:flex-start; padding:2px 0; }
  #legend-panel .lg-i i { margin-top:2px; }
  #glance { position:absolute; top:12px; left:356px; right:70px; z-index:930; display:block;
    max-width:420px; min-height:44px; margin:0 auto; padding:8px 14px; border:1px solid rgba(52,211,153,.42);
    border-radius:14px; background:rgba(10,24,25,.96); color:#d9f8e9; box-shadow:0 10px 28px rgba(0,0,0,.42);
    backdrop-filter:blur(16px); text-align:center; }
  #glance b { display:block; color:#6ee7b7; font-size:13px; line-height:1.25; }
  #glance span { display:block; margin-top:2px; color:#b8cac5; font-size:11px; line-height:1.3; }
  body.legend-open #glance { visibility:hidden; }
  .leaflet-popup-content-wrapper { border:1px solid rgba(148,163,184,.25); border-radius:16px;
    background:rgba(14,22,33,.98); color:var(--text); box-shadow:0 18px 50px rgba(0,0,0,.62); }
  .leaflet-popup-content { max-height:230px; margin:14px 16px; overflow-y:auto; font:13px/1.5 system-ui,sans-serif; }
  .leaflet-popup-content b { color:#fff; }
  .leaflet-popup-tip { background:rgba(14,22,33,.98); }
  .leaflet-popup-close-button { width:40px !important; height:40px !important; color:#b8c5d5 !important;
    font-size:22px !important; line-height:40px !important; }
  .popup-source { display:block; margin-bottom:4px; color:#8ec5ff; font-size:9px; font-weight:800;
    letter-spacing:.08em; text-transform:uppercase; }
  .me-dot-wrap { border:0; background:none; pointer-events:none; }
  .me-dot { display:block; width:20px; height:20px; border:3px solid #fff; border-radius:50%;
    background:#2774e6; box-shadow:0 0 0 5px rgba(39,116,230,.22),0 2px 8px rgba(0,0,0,.65); }
  .city-cluster-wrap { border:0; background:none; }
  .city-cluster { display:flex; align-items:center; gap:7px; min-width:44px; height:44px; padding:4px 10px 4px 5px;
    border:1px solid rgba(251,113,133,.75); border-radius:999px; background:rgba(36,18,27,.95);
    color:#fff; box-shadow:0 0 0 5px rgba(251,113,133,.12),0 8px 22px rgba(0,0,0,.55); }
  .city-cluster b { display:flex; align-items:center; justify-content:center; min-width:32px; height:32px;
    border-radius:50%; background:var(--red); color:#250b12; font-size:14px; font-variant-numeric:tabular-nums; }
  .city-cluster span { font-size:10px; font-weight:800; letter-spacing:.04em; text-transform:uppercase; }

  #reset-toast,#toast { position:fixed; left:50%; z-index:1200; max-width:calc(100vw - 24px);
    transform:translateX(-50%); border:1px solid rgba(125,211,252,.35); background:rgba(15,29,44,.96);
    color:#e8f6ff; box-shadow:0 12px 34px rgba(0,0,0,.55); backdrop-filter:blur(16px); }
  #reset-toast { bottom:100px; min-height:44px; padding:0 16px; border-radius:999px; font-weight:750;
    white-space:nowrap; }
  #toast { bottom:108px; padding:10px 15px; border-radius:13px; opacity:0; pointer-events:none;
    text-align:center; font-size:13px; font-weight:650; transition:opacity .2s ease,transform .2s ease;
    transform:translateX(-50%) translateY(10px); }
  #toast.show { opacity:1; transform:translateX(-50%) translateY(0); }
  #pull-ind { position:fixed; top:8px; left:50%; z-index:1500; padding:8px 14px; transform:translateX(-50%) translateY(-180%);
    border:1px solid var(--line); border-radius:999px; background:#152234; pointer-events:none;
    white-space:nowrap; font-weight:650; transition:transform .18s ease; }
  #pull-ind.show { transform:translateX(-50%) translateY(0); }

  dialog { width:min(500px,calc(100vw - 28px)); max-height:calc(100dvh - 28px); padding:20px;
    overflow-y:auto; border:1px solid #34465d; border-radius:20px; background:#101a27; color:var(--text);
    box-shadow:0 28px 90px rgba(0,0,0,.75); }
  dialog::backdrop { background:rgba(2,6,12,.76); backdrop-filter:blur(5px); }
  dialog h2 { margin:0 0 7px; font-size:20px; letter-spacing:-.02em; }
  .dialog-intro { margin:0 0 14px; color:var(--muted); font-size:13px; }
  #feedback-text { width:100%; min-height:130px; padding:12px; resize:vertical; border:1px solid #34465d;
    border-radius:12px; background:#0b121c; color:var(--text); font-size:16px; }
  #feedback-error { margin:8px 0 0; color:#fda4af; }
  .dialog-actions { display:flex; justify-content:flex-end; gap:9px; margin-top:16px; }
  .dialog-actions button { min-height:44px; padding:0 16px; border:1px solid #34465d; border-radius:11px;
    background:#182536; color:var(--text); font-weight:700; }
  .dialog-actions .primary { border-color:#2774e6; background:#2774e6; }

  @media (min-width:1200px) {
    main { grid-template-columns:360px minmax(0,1fr); }
    #playbar,#glance { left:376px; }
  }
  @media (max-width:1050px) and (min-height:600px) {
    header { gap:10px 14px; padding:8px 12px; }
    #logo-title { font-size:17px; }
    .logo { width:30px; height:30px; margin-right:8px; }
    .gh-link { display:none; }
    .city-pulse { gap:10px; }
    .feed-label { display:flex; flex:0 0 118px; flex-direction:column; justify-content:center;
      min-width:0; padding:3px 6px; border:1px solid var(--line); border-radius:10px;
      background:rgba(255,255,255,.025); font-size:10px; line-height:1.25; }
    .feed-label > span:first-child { gap:5px; white-space:nowrap; }
    .feed-name-full { display:none; } .feed-name-short { display:inline; }
    .feed-detail { margin-top:3px; font-size:10px; white-space:nowrap; }
    #updated { display:block; margin-top:2px; font-size:10px; }
    .stats { min-width:240px; }
    .toolbar { padding:8px 12px; }
    .toolbar-controls { gap:7px; }
    .seg button { padding:0 12px; }
    #region-focus { padding:0 10px; }
    #playbar { right:12px; }
  }
  @media (min-width:768px) and (max-width:1050px) and (min-height:600px) {
    .brand-full { display:none; } .brand-short { display:inline; }
    .legend { display:none; }
    #legend-btn { display:flex; left:352px; }
    #legend-panel { left:352px; width:230px; }
    #glance { left:470px; right:70px; max-width:none; }
  }
  @media (max-width:767px), (max-height:599px) {
    header { grid-template-columns:minmax(0,1fr) auto; gap:5px 10px; padding:6px 10px 8px; }
    #logo-title { grid-column:1; grid-row:1; font-size:17px; }
    .logo { width:29px; height:29px; margin-right:8px; }
    .head-right { grid-column:2; grid-row:1; }
    .gh-link { display:none; }
    .city-pulse { grid-column:1/-1; grid-row:2; display:grid;
      grid-template-columns:minmax(118px,.9fr) minmax(0,2.1fr); gap:8px; align-items:stretch; }
    .feed-label { display:flex; flex-direction:column; justify-content:center; padding:4px 7px;
      border:1px solid var(--line); border-radius:10px; background:rgba(255,255,255,.025);
      font-size:10px; line-height:1.25; }
    .feed-label > span:first-child { gap:5px; white-space:nowrap; }
    .feed-name-full { display:none; } .feed-name-short { display:inline; }
    .feed-detail { margin-top:3px; font-size:10px; white-space:nowrap; }
    #updated { display:block; margin-top:2px; font-size:10px; }
    .stats { grid-template-columns:repeat(3,minmax(0,1fr)); min-width:0; width:100%; gap:6px; }
    .stat { padding:3px 9px 4px; border:1px solid var(--line); border-radius:10px;
      background:rgba(255,255,255,.025); }
    .stat b { font-size:20px; }
    .stat span { margin-top:2px; font-size:9px; }
    .toolbar { grid-template-columns:minmax(0,1fr); gap:6px; padding:6px 10px; }
    #addr-form { max-width:none; }
    #addr { height:44px; }
    .seg { padding:1px; }
    .verdict-place { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .toolbar-controls { justify-content:space-between; flex-wrap:wrap; gap:8px; }
    .seg { flex:1; }
    .seg button { flex:1; min-height:40px; }
    #region-focus { flex:0 0 auto; }
    .verdict-row { gap:8px; }
    #addr-result { padding:8px 12px; font-size:12px; }
    .verdict-kicker { margin-bottom:2px; font-size:9px; }
    .verdict-title { font-size:17px; }
    .verdict-place { margin-top:0; font-size:11px; line-height:1.25; }
    .verdict-facts { flex-wrap:wrap; gap:5px 12px; margin-top:5px; }
    .verdict-fact { padding:0; border:0; border-radius:0; background:none; font-size:11px; white-space:nowrap; }
    .verdict-note { display:-webkit-box; margin-top:4px; overflow:hidden; -webkit-box-orient:vertical;
      -webkit-line-clamp:2; font-size:11px; line-height:1.35; }
    .verdict-reports { margin-top:4px; font-size:10px; line-height:1.35; }
    .verdict-actions { gap:6px; margin-top:5px; }
    .verdict-actions a { min-height:40px; padding:6px 10px; font-size:11px; }
    #report-btn { padding:0 11px; font-size:12px; }
    #region-focus { padding:0 10px; font-size:11px; }
    .seg button { padding:0 11px; font-size:12px; }
    main { display:block; }
    #map { position:absolute; inset:0; height:100%; }
    #sheet { position:absolute; left:0; right:0; bottom:0; z-index:1000; display:flex; max-height:none;
      border:0; border-top:1px solid rgba(148,163,184,.22); border-radius:19px 19px 0 0;
      background:rgba(12,19,29,.97); box-shadow:0 -14px 38px rgba(0,0,0,.46); backdrop-filter:blur(18px); }
    .sheet-head { display:none; }
    #handle { position:relative; display:flex; flex:0 0 48px; align-items:center; justify-content:space-between;
      gap:8px; height:48px; padding:10px 16px 5px; touch-action:none; cursor:grab; color:#dce6f2; }
    #handle::before { content:""; position:absolute; top:7px; left:50%; width:42px; height:4px;
      transform:translateX(-50%); border-radius:4px; background:#52647b; }
    .handle-title { padding-top:7px; font-size:12px; font-weight:750; }
    .handle-hint { padding-top:7px; color:var(--muted); font-size:10px; }
    #list { position:static; flex:0 1 auto; width:100%; max-height:clamp(84px,14dvh,132px); min-height:0;
      padding:0 0 24px; border:0; background:transparent; }
    #sheet.collapsed #list { padding:0; }
    #sheet.collapsed #credit { position:absolute; top:17px; right:10px; z-index:2; max-width:62%; height:14px; pointer-events:none; }
    #sheet.collapsed #credit,#sheet.collapsed #credit * { pointer-events:none !important; user-select:none; }
    #sheet.collapsed #handle .handle-hint { display:none; }
    #credit { display:block; }
    .legend { display:none; }
    #legend-btn { display:flex; }
    #legend-panel { width:min(270px,calc(100vw - 84px)); padding:9px 12px; font-size:11px; line-height:1.35; }
    #legend-panel .lg-i { min-height:20px; padding:1px 0; }
    #legend-panel .legend-note { margin-top:6px; font-size:10px; line-height:1.35; }
    #glance { top:64px; left:10px; right:64px; max-width:none; padding:7px 10px; }
    #playbar { left:10px; right:10px; bottom:150px; }
    #reset-toast,#toast { bottom:240px; }
    .card { min-height:72px; padding:12px 14px 12px 15px; }
    .group { min-height:45px; padding:10px 14px 8px; }
    .leaflet-popup-content { max-height:130px; font-size:12px; }
  }
  @media (min-width:600px) and (max-height:599px) {
    :root { --compact-layout:landscape; }
    header { grid-template-columns:auto minmax(0,1fr) auto; align-items:center; gap:8px 14px; padding:4px 10px; }
    #logo-title { grid-column:1; font-size:16px; }
    .city-pulse { grid-column:2; grid-row:1; grid-template-columns:minmax(124px,auto) minmax(0,1fr); gap:7px; }
    .feed-label { padding:3px 6px; }
    .stats { grid-template-columns:repeat(3,minmax(55px,1fr)); max-width:360px; margin:auto; }
    .stat { display:block; padding:3px 5px; border:0; border-left:1px solid var(--line);
      border-radius:0; background:transparent; text-align:center; }
    .stat b { font-size:18px; }
    .stat span { margin:2px 0 0; font-size:9px; letter-spacing:.02em; }
    .head-right { grid-column:3; }
    #feedback-btn,#auto { width:40px; height:40px; min-width:40px; min-height:40px; }
    .toolbar { grid-template-columns:minmax(250px,1fr) auto; gap:6px 10px; padding:6px 10px; }
    #addr { height:44px; }
    .toolbar-controls { gap:7px; }
    .seg button { min-height:40px; padding:0 12px; }
    #region-focus { min-height:40px; }
    .verdict-row { grid-column:1/-1; }
    #addr-result { padding:8px 11px; }
    .verdict-facts { margin-top:6px; }
    .verdict-note { margin-top:5px; }
    main { display:grid; grid-template-columns:minmax(0,1fr) 280px; }
    #map { position:relative; grid-column:1; grid-row:1; height:auto; }
    #sheet { position:relative; left:auto; right:auto; bottom:auto; grid-column:2; grid-row:1; height:100%;
      border:0; border-left:1px solid var(--line); border-radius:0; box-shadow:none; }
    #handle { display:none; }
    #list { flex:1; max-height:none !important; height:auto; padding-bottom:10px; }
    #legend-btn { top:10px; left:10px; }
    #legend-panel { top:62px; left:10px; width:230px; }
    #glance { top:12px; left:122px; right:354px; padding:6px 9px; }
    #glance b { font-size:12px; } #glance span { font-size:10px; }
    #playbar { left:10px; right:290px; bottom:10px; padding:5px 8px 6px; }
    #play-label { font-size:10px; }
    .card { min-height:0; padding:10px 12px; }
    .group { min-height:40px; padding:8px 11px; }
    .group span { display:none; }
    .leaflet-popup-content { max-height:130px; font-size:12px; }
    #addr-result { align-items:center; padding:7px 10px; }
    #addr-result .vdot { margin-top:0; }
    .verdict-copy { display:flex; align-items:center; flex-wrap:wrap; gap:5px 10px; }
    .verdict-kicker,.verdict-note,.verdict-reports { display:none; }
    .verdict-place { flex:0 1 auto; max-width:100%; }
    .verdict-title { font-size:14px; }
    .verdict-facts { flex-wrap:nowrap; gap:5px; margin:0; }
    .verdict-fact { padding:3px 6px; font-size:10px; white-space:nowrap; }
    .verdict-fact:nth-child(n+3) { display:none; }
    .verdict-actions { flex-wrap:nowrap; gap:5px; margin:0; }
    .verdict-actions a { min-height:40px; padding:5px 8px; font-size:10px; white-space:nowrap; }
  }
  @media (max-width:700px) and (min-width:600px) and (max-height:599px) {
    .brand-full { display:none; } .brand-short { display:inline; }
    .city-pulse { grid-template-columns:minmax(118px,auto) minmax(0,1fr); }
    #glance { left:108px; right:340px; }
    #legend-panel { width:210px; }
  }
  @media (max-width:380px) {
    header { padding-left:8px; padding-right:8px; }
    .brand-full { display:none; } .brand-short { display:inline; }
    #logo-title { font-size:16px; }
    .city-pulse { grid-template-columns:minmax(118px,.9fr) minmax(0,2.1fr); gap:6px; }
    .feed-label { padding-left:5px; padding-right:5px; }
    .feed-detail,#updated { font-size:10px; }
    .stat { padding-left:3px; padding-right:3px; }
    .stat b { font-size:18px; }
    .stat span { font-size:8px; letter-spacing:0; }
    .toolbar { padding:7px 8px; }
    .toolbar-controls { flex-wrap:nowrap; gap:5px; }
    .seg button { padding:0 8px; font-size:11px; }
    #region-focus { gap:4px; padding:0 7px; font-size:11px; }
    #region-focus-label { font-size:0; }
    #region-focus-label::after { content:"Province"; font-size:10px; }
    body.province-view #region-focus-label::after { content:"City"; }
    #report-btn { padding:0 9px; font-size:11px; }
    #glance { right:58px; }
    #addr { padding-right:116px; }
    #addr-check { min-width:66px; padding:0 12px; }
    #addr-clear { right:74px; }
    #playbar { left:7px; right:7px; grid-template-columns:40px 40px 40px minmax(50px,1fr) auto; gap:3px;
      padding-left:6px; padding-right:6px; }
    #play-live { min-width:62px; padding:0 8px; font-size:11px; }
    .verdict-row { flex-wrap:wrap; }
    .menu-wrap { margin-left:0; }
    #report-btn { min-height:40px; }
    .handle-hint { display:none; }
  }
  @media (max-width:599px) and (max-height:650px) {
    #handle { flex-basis:40px; height:40px; padding-top:6px; padding-bottom:3px; }
    #handle::before { top:5px; }
    .handle-title,.handle-hint { padding-top:5px; }
    #list { max-height:62px; }
    .group { min-height:30px; padding:5px 10px 4px; }
    .group b { font-size:10px; }
    .group span { display:none; }
    #credit { flex-basis:12px; height:12px; }
    #playbar { padding-top:4px; padding-bottom:5px; gap:2px 3px; }
  }
  @media (max-width:767px) and (orientation:portrait) {
    #legend-panel { top:auto; right:10px; bottom:10px; left:10px; width:auto; padding:10px 14px; }
    body.legend-open #playbar,body.legend-open #sheet { visibility:hidden; pointer-events:none; }
  }
  @media (prefers-reduced-motion:reduce) {
    *,*::before,*::after { scroll-behavior:auto !important; animation-duration:.001ms !important;
      animation-iteration-count:1 !important; transition-duration:.001ms !important; }
  }
</style>
</head>
<body>
<header>
  <h1 id="logo-title" title="Refresh outage data" role="button" tabindex="0" aria-label="Saskatchewan Outages — refresh"><svg class="logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="12" fill="#14532d"/><path d="M6 34 Q24 20 42 34" stroke="#fbbf24" stroke-width="3" fill="none"/><path d="M10 34v-8M18 34V22M26 34V20M34 34v-9M40 34v-6" stroke="#e6edf3" stroke-width="2"/><path d="M24 6 l3 7 h-6 z" fill="#fde68a"/><path d="M24 13v7" stroke="#fde68a" stroke-width="2"/></svg><span class="brand-full">Saskatchewan Outages</span><span class="brand-short">Sask Outages</span></h1>
  <section class="city-pulse" aria-label="Saskatoon Light and Power summary">
    <div class="feed-label sources" aria-label="Data sources and freshness"><span><i class="live-dot" aria-hidden="true"></i><span class="feed-name-full">Saskatoon Light &amp; Power</span><span class="feed-name-short">SL&amp;P · live</span></span><span class="feed-detail">SaskPower · regional · 2–3h</span><span id="updated" role="status" aria-live="off" title="Time since the city feed was fetched"></span></div>
    <div class="stats">
      <div class="stat"><b id="s-outages">–</b><span id="s-outages-l">city outages</span></div>
      <div class="stat hot"><b id="s-still">–</b><span id="s-still-l">homes out</span></div>
      <div class="stat"><b id="s-affected">–</b><span id="s-affected-l">affected</span></div>
    </div>
  </section>
  <div class="head-right"><a href="https://github.com/pauljones0/saskatoon-outage-map" target="_blank" rel="noopener" title="Source code on GitHub" aria-label="Source code on GitHub" class="gh-link"><svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg></a><button id="feedback-btn" type="button" title="Suggest an improvement" aria-label="Suggest an improvement"><svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7a8.5 8.5 0 1 1 16.1-3.8z"/></svg></button><button id="auto" type="button" aria-pressed="true" title="Auto-update on — tap to pause" aria-label="Auto-update on, tap to pause"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></button></div>
</header>
<div class="toolbar">
  <form id="addr-form">
    <div class="addr-wrap">
      <input id="addr" type="search" aria-label="Enter your address" placeholder="Address or place" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="search" role="combobox" aria-expanded="false" aria-controls="addr-suggest" aria-autocomplete="list">
      <button type="button" id="addr-locate" title="Use my location" aria-label="Use my location"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
      <button type="button" id="addr-clear" hidden aria-label="Clear address" title="Clear">×</button>
      <button type="submit" id="addr-check">Check</button>
      <div id="addr-suggest" hidden role="listbox" aria-label="Address suggestions"></div>
    </div>
  </form>
  <div class="toolbar-controls">
    <div class="seg" role="group" aria-label="Outage type">
      <button data-mode="current" aria-pressed="true">Current</button>
      <button data-mode="scheduled" aria-pressed="false">Scheduled</button>
    </div>
    <button id="region-focus" type="button" aria-label="Show all Saskatchewan outage areas" title="Switch between Saskatoon and the province"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 6l5-2 6 2 5-2v14l-5 2-6-2-5 2zM9 4v14M15 6v14"/></svg><span id="region-focus-label">View province</span></button>
    <div class="menu-wrap">
      <button id="report-btn" type="button" hidden aria-haspopup="menu" aria-expanded="false" aria-controls="report-menu">Report</button>
      <div class="menu" id="report-menu" hidden role="menu" aria-label="Report power at this location">
        <div class="menu-note" id="report-note">Uses your checked address or location.</div>
        <button data-report="out" type="button" role="menuitem">My power is OFF</button>
        <button data-report="back" type="button" role="menuitem">My power is back ON</button>
      </div>
    </div>
  </div>
  <div class="verdict-row">
    <div id="addr-result" hidden role="status" aria-live="polite" aria-atomic="true"></div>
  </div>
</div>
<main>
  <div id="playbar" hidden>
    <button id="play-prev" class="play-nav" type="button" aria-label="Previous change"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h2.5v14H6zM20 5v14L9.5 12z"/></svg></button>
    <button id="play-btn" type="button" aria-label="Play timeline"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></button>
    <button id="play-next" class="play-nav" type="button" aria-label="Next change"><svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M15.5 5H18v14h-2.5zM4 5v14l10.5-7z"/></svg></button>
    <div class="play-track-wrap"><input id="play-range" type="range" min="0" max="100" value="100" aria-label="Outage history timeline"><div id="play-ticks" aria-hidden="true"></div></div>
    <span id="play-label"></span>
    <button id="play-live" type="button" aria-label="Live">● Live</button>
  </div>
  <button id="legend-btn" type="button" aria-expanded="false" aria-controls="legend-panel"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>Legend</button>
  <div id="legend-panel" role="note" aria-label="Map legend"></div>
  <button id="glance" type="button" hidden aria-label="View Saskatchewan outage areas"></button>
  <button id="reset-toast" type="button" hidden>Back to outage areas</button>
  <div id="sheet" aria-label="Outage details">
    <div class="sheet-head"><div><span class="eyebrow">TWO UTILITIES · ONE MAP</span><strong>Outage centres</strong></div><span id="list-count">Loading</span></div>
    <div id="handle" role="button" aria-label="Resize outage list" aria-controls="list" aria-expanded="true" tabindex="0"><span class="handle-title">Outage list</span><span class="handle-hint">Drag to resize</span></div>
    <section id="list" aria-label="Outage list"></section>
    <div id="credit" aria-label="Map attribution"></div>
  </div>
  <section id="map" aria-label="Outage map"></section>
</main>
<dialog id="feedback-dialog" aria-labelledby="feedback-title">
  <form id="feedback-form">
    <h2 id="feedback-title">Help improve this map</h2>
    <p class="dialog-intro">Tell us what was unclear or did not work.</p>
    <textarea id="feedback-text" rows="5" maxlength="1000" aria-label="Feedback" placeholder="What happened?"></textarea>
    <p id="feedback-error" hidden role="alert"></p>
    <div class="dialog-actions"><button type="button" id="feedback-cancel">Cancel</button><button type="submit" class="primary">Send feedback</button></div>
  </form>
</dialog>

<script src="/outages/leaflet-1.9.4.js"></script>
<script>
const CF_LOC = JSON.parse(document.querySelector('meta[name="cf-loc"]').content);
const _cfInSK = CF_LOC.lat && +CF_LOC.lat > 49 && +CF_LOC.lat < 60 && +CF_LOC.lng > -110 && +CF_LOC.lng < -101;
const map = L.map("map", { preferCanvas:true, zoomControl:false })
  .setView(_cfInSK ? [+CF_LOC.lat, +CF_LOC.lng] : [52.1332,-106.6700], _cfInSK && CF_LOC.city !== "Saskatoon" ? 10 : 12);
const MQ_COMPACT = window.matchMedia("(max-width: 767px), (max-height: 599px)");
const MQ_SHORT_PORTRAIT = window.matchMedia("(max-width: 599px) and (max-height: 650px)");
function pageLayout(){
  if (!MQ_COMPACT.matches) return "desktop";
  return getComputedStyle(document.documentElement).getPropertyValue("--compact-layout").trim() || "mobile";
}
function overlaysDrawer(){ return pageLayout() === "mobile"; }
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
  { attribution:"Esri, HERE, Garmin, © OpenStreetMap", maxZoom:16 }).addTo(map);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
  { maxZoom:16 }).addTo(map);

if (window.ResizeObserver){
  let lastW = 0, lastH = 0;
  new ResizeObserver(entries => {
    const r = entries[0].contentRect;
    const w = Math.round(r.width), h = Math.round(r.height);
    if (w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    map.invalidateSize({ pan:false });
    requestAnimationFrame(positionPlaybar);
  }).observe(map.getContainer());
}

// Camera padding follows the live drawer, playbar, attribution and compact
// map controls so framing and popup autopan share the same visible rectangle.
function cameraPadding(extra = 16){
  const mr = map.getContainer().getBoundingClientRect();
  const layout = pageLayout();
  let top = layout === "desktop" ? extra : Math.max(64, extra);
  let bottom = extra;
  const bar = document.getElementById("playbar");
  const barVisible = bar && !bar.hidden && bar.getBoundingClientRect().height > 0;
  if (overlaysDrawer()){
    const sr = document.getElementById("sheet").getBoundingClientRect();
    let coverTop = sr.top;
    if (barVisible) coverTop = Math.min(coverTop, bar.getBoundingClientRect().top);
    bottom = Math.max(bottom, mr.bottom - coverTop + extra);
  } else if (barVisible){
    const br = bar.getBoundingClientRect();
    if (br.top < mr.bottom) bottom = Math.max(bottom, mr.bottom - br.top + extra);
  }
  const minVisible = Math.min(150, mr.height * .42);
  bottom = Math.min(bottom, Math.max(extra, mr.height - top - minVisible));
  return { paddingTopLeft:[extra, Math.round(top)],
    paddingBottomRight:[layout === "desktop" ? extra : 56, Math.round(bottom)] };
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
// Popups use measured free space and explicit map nudges so they remain
// readable above the drawer, playbar, chips, and zoom controls.
const POPUP_OPTS = { autoPan:false, maxWidth:262, minWidth:190 };
function bottomStackTop(){
  const mr = map.getContainer().getBoundingClientRect();
  let top = mr.bottom;
  const bar = document.getElementById("playbar");
  if (bar && !bar.hidden && bar.getBoundingClientRect().height)
    top = Math.min(top, bar.getBoundingClientRect().top);
  if (overlaysDrawer()) top = Math.min(top, document.getElementById("sheet").getBoundingClientRect().top);
  return top;
}
function popupFreeStrip(el){
  const mr = map.getContainer().getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const overlapsX = (a,b) => a.left < b.right && a.right > b.left;
  let top = mr.top + 12;
  for (const sel of ["#legend-btn", "#glance", ".leaflet-control-zoom"]){
    const control = document.querySelector(sel);
    if (!control) continue;
    const cr = control.getBoundingClientRect();
    if (cr.width && cr.height && getComputedStyle(control).visibility !== "hidden" &&
        cr.bottom > mr.top && cr.top < mr.bottom && overlapsX(cr, box))
      top = Math.max(top, cr.bottom + 8);
  }
  const bottom = Math.min(mr.bottom, bottomStackTop()) - 10;
  return { left:mr.left + 12, right:mr.right - 12, top, bottom, height:bottom - top };
}
let activePopup = null;
function placeActivePopup(){
  if (!activePopup || !activePopup.isOpen()) return;
  const el = activePopup.getElement();
  if (!el) return;
  let strip = popupFreeStrip(el);
  if (strip.height < 74) return;
  const content = el.querySelector(".leaflet-popup-content");
  if (content){
    const chrome = Math.max(26, el.getBoundingClientRect().height - content.offsetHeight);
    const want = Math.max(56, Math.round(strip.height - chrome - 8));
    content.style.maxHeight = Math.min(overlaysDrawer() ? 168 : 210, want) + "px";
    strip = popupFreeStrip(el);
  }
  const r = el.getBoundingClientRect();
  let dx = 0, dy = 0;
  if (r.right > strip.right) dx = r.right - strip.right;
  if (r.left - dx < strip.left) dx = r.left - strip.left;
  if (r.bottom > strip.bottom) dy = r.bottom - strip.bottom;
  if (r.top - dy < strip.top) dy = r.top - strip.top;
  if ((Math.abs(dx) >= 1 || Math.abs(dy) >= 1) && Math.abs(dy) < strip.height + 120){
    markProgrammaticMove();
    map.panBy([Math.round(dx), Math.round(dy)], { animate:false });
  }
}
map.on("popupopen", e => {
  activePopup = e.popup;
  markProgrammaticMove();
  placeActivePopup();
  requestAnimationFrame(placeActivePopup);
  [90,380].forEach(ms => setTimeout(placeActivePopup, ms));
});
map.on("popupclose", () => { activePopup = null; });
function openPopupWhenSettled(opener){
  let fired = false;
  const go = () => {
    if (fired) return;
    fired = true;
    clearTimeout(timer);
    map.off("moveend", go); map.off("zoomend", go);
    opener();
  };
  const timer = setTimeout(go, 420);
  map.on("moveend", go); map.on("zoomend", go);
}
const legend = L.control({ position:"bottomright" });
const LEGEND_ITEMS = [
  ["sw-out", "City outage"],
  ["sw-back", "Restored · history"],
  ["sw-plan", "City planned work"],
  ["sw-prov", "SaskPower area"],
  ["sw-provplan", "SaskPower planned"],
  ["sw-unv", "Neighbour · unverified"],
];
const LEGEND_HTML = LEGEND_ITEMS.map(([cls, text]) =>
  '<div class="lg-i"><i class="' + cls + '"></i><span>' + text + '</span></div>').join("") +
  '<div class="legend-note"><b>Saskatoon:</b> street-level areas, customer counts and a live city feed.</div>' +
  '<div class="legend-note"><b>SaskPower:</b> regional areas updated every 2–3 hours. Outages under 25 properties may not appear.</div>' +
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
    txt += ". Last 24h touched ~" + Number(st.odds.pctAffectedLast24).toFixed(1) +
      "% of Saskatoon Light & Power customers; ~" + Number(st.odds.pctHavePowerNow).toFixed(1) + "% have power now.";
  document.querySelectorAll(".stats-note").forEach(el => { el.textContent = txt; el.hidden = false; });
}).catch(() => {});
function setLegendOpen(open, restoreFocus = false){
  legendPanel.classList.toggle("open", open);
  document.body.classList.toggle("legend-open", open);
  legendBtn.setAttribute("aria-expanded", String(open));
  if (open) map.closePopup();
  positionPlaybar();
  if (restoreFocus) legendBtn.focus();
}
legendBtn.onclick = (e) => {
  e.stopPropagation();
  setLegendOpen(!legendPanel.classList.contains("open"));
};
document.addEventListener("click", (e) => {
  if (legendPanel.classList.contains("open") && !legendPanel.contains(e.target)) setLegendOpen(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && legendPanel.classList.contains("open")) setLegendOpen(false, true);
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
let regionView = "city";
const cityCluster = L.marker([52.1332,-106.6700], {
  interactive:true, keyboard:true, title:"Saskatoon outages — focus city", alt:"Focus Saskatoon outages",
  icon:L.divIcon({ className:"city-cluster-wrap", html:'<span class="city-cluster"><b>0</b><span>Saskatoon</span></span>',
    iconSize:[112,44], iconAnchor:[56,22] })
});
cityCluster.on("click", () => { regionView = "city"; syncRegionFocus(); fitToOutages(); });
function updateCityCluster(){
  const count = cityTotals && mode === "current" && !chronoActive ? cityTotals.outages : 0;
  if (cityCluster._count !== count){
    cityCluster._count = count;
    cityCluster.setIcon(L.divIcon({ className:"city-cluster-wrap",
      html:'<span class="city-cluster"><b>' + count + '</b><span>Saskatoon</span></span>',
      iconSize:[112,44], iconAnchor:[56,22] }));
  }
  if (count > 0 && map.getZoom() <= 9 && !map.hasLayer(cityCluster)) cityCluster.addTo(map);
  else if ((count <= 0 || map.getZoom() > 9) && map.hasLayer(cityCluster)) map.removeLayer(cityCluster);
}
map.on("zoomend", updateCityCluster);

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
function isOut(c){ return c.curCust > 0; }
function ringPairs(c){ return (c.polygons||[]).map((ring,i)=>({ ring, t:String((c.types||[])[i] ?? "") })).filter(p=>p.ring.length>=3); }
// Same winding for every ring, else nonzero fill cancels overlaps into holes.
function normRing(ring){
  let a = 0;
  for (let i=0, j=ring.length-1; i<ring.length; j=i++)
    a += (ring[j][1] + ring[i][1]) * (ring[j][0] - ring[i][0]);
  return a > 0 ? [...ring].reverse() : ring;
}
// A TYPE=1 ring is a restored pocket only beside a separate TYPE=2 still-out
// ring. A single TYPE=1 ring with customers out is the active outage itself.
function hasPocketRing(c){ return ringPairs(c).some(p => p.t === "2"); }
function ringLook(c, t){
  if (t === "1" && hasPocketRing(c)) return { color:"#4ade80", out:false };
  return { color:t === "2" ? "#f87171" : colorOf(c), out:isOut(c) };
}
function currentPairs(c){
  const pairs = ringPairs(c);
  if (mode !== "current" || c.curCust <= 0 || !hasPocketRing(c)) return pairs;
  return pairs.filter(p => p.t !== "1");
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
    const mm = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\\d{1,2}) (\\d{1,2}):(\\d{2})\\s*([AP]M)$/i.exec(txt.trim());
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
  catch { showToast("Couldn't load SaskPower areas — try again"); return; }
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
        return '<span class="popup-source">SaskPower · regional area</span><b>' + esc(o.region) + "</b>" +
          (ps ? "<br>" + ps.homes + " properties affected<br>" + ps.meta : "<br>" + esc(fmtNums(o.latest))) +
          "<br><i>Updated " + esc(o.updated) + " · new feed every 2–3 hours</i>"; })(), POPUP_OPTS)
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
    catch(e){ _loadFails++; showToast('Could not refresh — showing last data'); }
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
      const look = ringLook(c, t);
      if (!look.out && hasPocketRing(c) && c.curCust > 0) continue;
      const rc = look.color, rout = look.out;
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
  const groupDetail = mode === "scheduled" ? "planned work" : chronoActive ? "history at selected time" : "live feed · customer counts";
  list.innerHTML = '<div class="group city-group"><b>Saskatoon Light &amp; Power</b><span>' + groupDetail + '</span></div>';
  if (!cases.length){
    const quietCity = mode === "current" && !chronoActive && cityTotals &&
      cityTotals.outages === 0 && cityTotals.customersStillOut === 0;
    list.innerHTML += quietCity ? '<div class="empty"><strong>No Saskatoon outages reported</strong></div>' :
      '<div class="empty"><strong>' + (mode === "scheduled" ? "No city maintenance scheduled" : "No Saskatoon outages reported") +
      '</strong>Saskatoon Light &amp; Power shows no active ' + (mode === "scheduled" ? "planned work." : "outage areas.") +
      '<span>SaskPower regional areas are separate below. Neighbour reports never change official totals.</span></div>';
  }

  for (const c of cases){
    const color = colorOf(c), out = isOut(c);
    const isSched = c.status === "scheduled" || c.status === "planned";
    const popup = '<span class="popup-source">Saskatoon Light &amp; Power · ' + (isSched ? "planned work" : "city feed") + '</span>' +
      (areaCache[areaKey(c)] ? "<b>" + esc(areaCache[areaKey(c)]) + "</b><br>" : "") +
      "<b>" + headlinePopup(c) + "</b>" + (isSched
      ? "<br>Starts " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
        "<br>Ends " + fmtTime(c.restoreTime) +
        "<br><b>" + c.initCust.toLocaleString() + "</b> homes affected"
      : "<br>Out since " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
        (c.initCust > c.curCust ? "<br><b>" + c.curCust.toLocaleString() + "</b> still out of " + c.initCust.toLocaleString() + " affected" : "") +
        (c.restoreTime ? "<br>Estimated restoration: " + fmtTime(c.restoreTime) : "<br>Restoration estimate not provided")) +
      (c.cause && c.cause.toLowerCase() !== "unknown" ? "<br>Cause: " + esc(c.cause) : "") +
      (c.message ? "<br>" + esc(c.message) : "");
    let shape = null;
    const pairs = currentPairs(c);
    if (pairs.length){
      shape = L.layerGroup();
      pairs.forEach(({ring,t})=>{
        const look = ringLook(c, t), rc = look.color, rout = look.out;
        L.polygon(ring, unifyLive
          ? { stroke:false, color: rc, weight:3, fillColor: rc, fillOpacity:0.001, opacity:0.95 }
          : { color: rc, weight: rout?2.5:1.5, fillColor: rc,
              fillOpacity: rout?0.32:0.10, opacity: rout?0.95:0.55 }).addTo(shape);
      });
      shape.getBounds = () => L.latLngBounds(pairs.map(p=>p.ring).flat());
      shape.setStyle = (st) => shape.eachLayer(l => l.setStyle && l.setStyle(
        unifyLive ? { stroke: (st.weight || 0) >= 5, weight:3 } : st));
      shape.openPopup = (latlng) => { const f = shape.getLayers()[0];
        if (f) f.openPopup(latlng || shape.getBounds().getCenter()); };
      shape.bindPopup = (p) => { shape.eachLayer(l=>l.bindPopup(p, POPUP_OPTS)); return shape; };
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
      } else if (s){
        if (s.getBounds) fitCamera(s.getBounds().pad(0.25), { maxZoom: 16 });
        else centerPoint(s.getLatLng().lat, s.getLatLng().lng, 15);
        openPopupWhenSettled(() => s.openPopup());
      }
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
function chronoTotals(t){
  let out = 0, homes = 0, affected = 0;
  for (const c of timelineCases()){
    if (c.status === "scheduled" || c.status === "planned") continue;
    const n = countAt(c, t);
    if (n === null) continue;
    affected += c.initCust || n || 0;
    if (n > 0){ out++; homes += n; }
  }
  let prov = 0;
  for (const entry of chronoProvinceEntries()){
    const st = provStateAt(entry, t);
    if (st && st.state === "out") prov++;
  }
  return { out, homes, affected, prov };
}
function updateHeaderCounts(){
  if (!cityTotals) return;
  const sched = mode === "scheduled";
  let prov = provinceLoadedMode === mode ? provinceShown.length : 0;
  let cityCount = cityTotals.outages;
  let still = cityTotals.customersStillOut;
  let affected = cityTotals.customersAffected;
  const ev = chronoActive ? timeline[+document.getElementById("play-range").value] : null;
  const then = ev ? chronoTotals(ev.t) : null;
  if (then){
    cityCount = then.out;
    still = then.homes;
    affected = then.affected;
    prov = then.prov;
  }
  document.getElementById("s-outages").textContent = cityCount.toLocaleString();
  document.getElementById("s-still").textContent = (sched ? prov : still).toLocaleString();
  document.getElementById("s-affected").textContent = affected.toLocaleString();
  document.getElementById("s-outages-l").textContent = then ?
    (cityCount === 1 ? "area out then" : "areas out then") : sched ? "city planned" : "outages";
  document.getElementById("s-still-l").textContent = then ? "homes out then" : sched ? "regional planned" : "homes out";
  document.getElementById("s-affected-l").textContent = then ? "affected then" : sched ? "city homes" :
    cityCount === 0 && still === 0 ? "recently affected" : "affected";
  const stillOut = then ? then.homes : sched ? prov : still;
  document.querySelector(".stat.hot").style.setProperty("--hot", sched ? "#60a5fa" : stillOut === 0 ? "#34d399" : "#fb7185");
  document.body.classList.toggle("quiet", !sched && !chronoActive && cityCount === 0 && still === 0);
  const countLabel = cityCount + " city · " + prov + " regional" + (then ? " · then" : "");
  document.getElementById("list-count").textContent = countLabel;
  document.querySelector(".handle-title").textContent = countLabel;
  document.querySelector(".feed-name-short").textContent = sched ? "SL&P · planned" : chronoActive ? "SL&P · history" : "SL&P · live";
  document.querySelector(".feed-detail").textContent = "SaskPower " + prov + " · 2–3h";
  document.querySelector(".feed-label").setAttribute("aria-label", (sched ? "Saskatoon Light and Power planned work" :
    chronoActive ? "Saskatoon Light and Power historical view" : "Saskatoon Light and Power live city feed") +
    "; SaskPower " + prov + " regional areas, updates every 2 to 3 hours");
  updateCityCluster();
  updateGlance();
  tickUpdated();
}
function updateGlance(){
  const el = document.getElementById("glance");
  const ready = provinceLoadedMode === mode && cityLoadedMode === mode;
  const quiet = ready && mode === "current" && !chronoActive && cityTotals &&
    cityTotals.outages === 0 && cityTotals.customersStillOut === 0;
  if (!quiet){ el.hidden = true; el.innerHTML = ""; return; }
  const prov = provinceShown.length;
  const action = regionView === "province" ? "Focus Saskatoon" : "View province";
  const status = prov ? prov + (prov === 1 ? " SaskPower area" : " SaskPower areas") + " active (2–3h updates)" :
    "No SaskPower areas reported";
  el.innerHTML = "<b>All clear in Saskatoon</b><span>" + status + " · " + action + "</span>";
  el.setAttribute("aria-label", "All clear in Saskatoon. " + status + ". " + action + ".");
  el.hidden = false;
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
  if (entries.length) list.insertAdjacentHTML("beforeend", '<div class="group province-group"><b>SaskPower</b><span>regional history</span></div>');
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
      if (hit) openPopupWhenSettled(() => hit.layer.openPopup());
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
  list.querySelectorAll(".province-card,.province-group").forEach(el => el.remove());
  if (chronoActive){ appendChronoProvinceCards(list); return; }
  if (provinceLoadedMode !== mode || cityLoadedMode !== mode) return;
  if (provinceShown.length) list.insertAdjacentHTML("beforeend",
    '<div class="group province-group"><b>SaskPower</b><span>regional · updates every 2–3h</span></div>');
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
      "<i>Regional area · updated " + esc(o.updated) + " · feed every 2–3h</i></div>";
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
      if (target) openPopupWhenSettled(() => target.openPopup());
    };
    card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); card.onclick(); } };
    list.appendChild(card);
  }
  if (mode === "scheduled"){
    const byStart = (a,b) => (parseFloat(a.dataset.start)||Infinity) - (parseFloat(b.dataset.start)||Infinity);
    const provinceGroup = list.querySelector(".province-group");
    [...list.querySelectorAll(".card:not(.province-card)")].sort(byStart)
      .forEach(el => provinceGroup ? list.insertBefore(el, provinceGroup) : list.appendChild(el));
    [...list.querySelectorAll(".province-card")].sort(byStart).forEach(el => list.appendChild(el));
  }
}
// Fit only once BOTH city + province data for the CURRENT mode are in:
// fitting mid-switch used the previous mode's province bounds (whole
// province in Current, Saskatoon-only in Scheduled) — the framing bug.
let firstFit = true;
function syncRegionFocus(){
  const province = regionView === "province";
  document.body.classList.toggle("province-view", province);
  document.getElementById("region-focus-label").textContent = province ? "Saskatoon view" : "View province";
  document.getElementById("region-focus").setAttribute("aria-label", province ?
    "Focus Saskatoon outage areas" : "Show all Saskatchewan outage areas");
  updateGlance();
}
document.getElementById("region-focus").onclick = () => {
  regionView = regionView === "city" ? "province" : "city";
  syncRegionFocus();
  fitToOutages();
};
document.getElementById("glance").onclick = () => {
  regionView = regionView === "province" ? "city" : "province";
  syncRegionFocus();
  fitToOutages();
};
function unionBounds(bounds){
  return bounds.reduce((a,x) => a.extend(x),
    L.latLngBounds(bounds[0].getSouthWest(), bounds[0].getNorthEast()));
}
function tryFit(){
  if (fittedOnce) { updateResetToast(); return; }
  if (cityLoadedMode !== mode || provinceLoadedMode !== mode) return;
  fittedOnce = true;
  (window._fittedModes = window._fittedModes || {})[mode] = true;
  if (checkedPoint){ centerPoint(checkedPoint.lat, checkedPoint.lng, 15); return; }
  const hasCityGeometry = [...shapes.values()].some(s => s.getBounds);
  if (firstFit){
    regionView = _cfInSK && CF_LOC.city && CF_LOC.city !== "Saskatoon" ? "province" : hasCityGeometry ? "city" : "province";
    firstFit = false;
  }
  if (mode === "current" && !hasCityGeometry && regionView === "city") regionView = "province";
  syncRegionFocus();
  fitToOutages(false, false);
}
function fitToOutages(full = true, includeMe = false){
  const cityBounds = [];
  for (const s of shapes.values()) if (s.getBounds) cityBounds.push(s.getBounds());
  const provinceBounds = [];
  if (provinceLoadedMode === mode)
    provinceLayer.eachLayer(l => { if (l.getBounds) provinceBounds.push(l.getBounds()); });
  const bounds = regionView === "province" ? [...cityBounds,...provinceBounds] : cityBounds;
  if (!bounds.length){
    fitShapeBounds = provinceBounds;
    fitBoundsCache = L.latLngBounds([[52.06,-106.81],[52.21,-106.53]]);
    centerPoint(52.1332,-106.6700,11,false);
    fitBoundsCache = map.getBounds();
    updateResetToast();
    return;
  }
  fitShapeBounds = bounds;
  const b = unionBounds(bounds);
  fitBoundsCache = b;
  if (includeMe && regionView === "province" && _cfInSK) b.extend([+CF_LOC.lat, +CF_LOC.lng]);
  fitCamera(b, regionView === "province" ? { maxZoom:13, minZoom:6 } : { maxZoom:13, minZoom:10 });
  positionResetToast();
}
let fitBoundsCache = null;
function positionResetToast(){
  const toast = document.getElementById("reset-toast");
  const bar = document.getElementById("playbar");
  const barH = bar.hidden ? 0 : bar.getBoundingClientRect().height;
  if (overlaysDrawer()){
    const sheetH = document.getElementById("sheet").getBoundingClientRect().height;
    toast.style.left = "50%";
    toast.style.bottom = (sheetH + (barH ? barH + 28 : 14)) + "px";
  } else if (pageLayout() === "landscape"){
    toast.style.left = "calc((100% - 280px) / 2)";
    toast.style.bottom = (barH ? barH + 24 : 16) + "px";
  } else {
    toast.style.left = "calc(50% + 170px)";
    toast.style.bottom = (barH ? barH + 28 : 18) + "px";
  }
}
function updateResetToast(){
  const toast = document.getElementById("reset-toast");
  positionResetToast();
  if (!fitBoundsCache){ toast.hidden = true; return; }
  const view = map.getBounds();
  // Hide while the selected city/province frame or a visible outage remains
  // in view; offer a reset after the user pans away from every outage.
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
  regionView = "city"; syncRegionFocus();
  document.body.classList.toggle("scheduled", mode === "scheduled");
  sheet.classList.remove("collapsed","expanded");
  document.getElementById("list").style.maxHeight = ""; document.getElementById("list").scrollTop = 0; drawerState = "peek";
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
  if (!show || (btn && btn.hidden)){
    document.querySelectorAll(".menu").forEach(m => m.hidden = true);
    if (btn) btn.setAttribute("aria-expanded","false");
  }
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
      const color = rep.kind === "back" ? "#34d399" : rep.kind === "light" ? "#fbbf24" : "#c084fc";
      const label = rep.kind === "back" ? "Power back" : rep.kind === "light" ? "Traffic light out" : "Power out";
      L.circle([rep.lat, rep.lng], { radius:60, color, weight:2, dashArray:"3 4", fillColor:color,
        fillOpacity:.12*opacity, opacity })
        .bindPopup('<span class="popup-source">Neighbour report · unverified</span><b>' + label + "</b><br>Reported " +
          Math.max(0,Math.round(ageH*60)) + " min ago<br>Community corroboration only; official totals are unchanged.", POPUP_OPTS)
        .addTo(reportLayer);
    }
    syncReportVisibility();
  } catch {}
}
let checkedPoint = null, checkedQuery = null, checkedLabel = "";
function setVerdict(kind, html){
  const out = document.getElementById("addr-result");
  out.className = "v-" + kind;
  out.innerHTML = '<span class="vdot" aria-hidden="true"></span><div class="verdict-copy">' + html + "</div>";
  out.hidden = false;
}
function nearbyReportCounts(lat,lng){
  const near = { out:0, back:0 };
  for (const r of lastReports){
    if (Date.now() - r.ts > 6 * 3600000 || !["out","back"].includes(r.kind)) continue;
    const dy = (r.lat - lat) * 111320;
    const dx = (r.lng - lng) * 111320 * Math.cos(lat * Math.PI / 180);
    if (Math.hypot(dx,dy) > 600) continue;
    near[r.kind]++;
  }
  return near;
}
function richVerdict(kind, opts){
  const facts = (opts.facts || []).map(f => '<span class="verdict-fact"><b>' + esc(f.value) + '</b> ' +
    esc(f.label) + '</span>').join("");
  const phone = opts.phone === "city" ? '<a href="tel:3069752414">Call SL&amp;P · 306-975-2414</a>' :
    opts.phone === "province" ? '<a href="tel:3102220">Call SaskPower · 310-2220</a>' :
    opts.phone === "both" ? '<a href="tel:3069752414">SL&amp;P · 306-975-2414</a><a href="tel:3102220">SaskPower · 310-2220</a>' : "";
  let community = "";
  if (mode === "current" && !chronoActive){
    const near = nearbyReportCounts(opts.lat,opts.lng);
    community = near.out ? near.out + (near.out === 1 ? " neighbour report nearby" : " neighbour reports nearby") +
      " · unverified, not in official totals" : "No neighbour reports nearby · not in official totals";
    if (near.back) community += ". " + near.back + " report power back";
  }
  setVerdict(kind, '<div class="verdict-kicker">' + esc(opts.source) + '</div>' +
    '<strong class="verdict-title">' + esc(opts.title) + '</strong>' +
    (opts.place ? '<div class="verdict-place">' + esc(opts.place) + '</div>' : "") +
    (facts ? '<div class="verdict-facts">' + facts + '</div>' : "") +
    (opts.note ? '<div class="verdict-note">' + esc(opts.note) + '</div>' : "") +
    (community ? '<div class="verdict-reports">' + esc(community) + '</div>' : "") +
    (phone ? '<div class="verdict-actions">' + phone + '</div>' : ""));
}
function clearChecked(fit){
  checkedPoint = null; checkedQuery = null; checkedLabel = "";
  document.getElementById("addr-result").hidden = true;
  document.getElementById("report-btn").hidden = true;
  document.getElementById("report-btn").setAttribute("aria-expanded","false");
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
  if (ptAtStart && checkedPoint !== ptAtStart) return;
  if (cityLoadedMode !== mode || !provinceData){
    setVerdict("warn", "Could not check yet — outage data is still loading. Try again in a moment.");
    return;
  }
  const rough = checkedAccuracy && checkedAccuracy > 300 ? " Location accuracy is approximate." : "";
  const place = label || (checkedQuery === "Dropped pin" ? "Dropped pin" : "Your location");
  const inside = (lastCases||[]).filter(c => inCase(lat,lng,c) &&
    (mode === "scheduled" ? (c.status === "scheduled" || c.status === "planned") : c.curCust > 0));
  const spIn = provinceData.outages.filter(o => !(o.restoredBool ?? /restored/i.test(o.latest)) &&
    (mode === "scheduled" ? ((o.plannedBool ?? /^planned$/i.test(o.planned)) && !plannedExpired(o)) : !(o.plannedBool ?? /^planned$/i.test(o.planned))) &&
    o.polygons.some(p => pointInPolygon(lat,lng,p)));
  if (mode === "scheduled"){
    if (inside.length){
      const c = inside[0];
      richVerdict("warn", { lat, lng, source:"Saskatoon Light & Power · planned work",
        title:"Planned outage at this address", place,
        facts:[{ value:fmtTime(c.outTime), label:"starts" },{ value:fmtTime(c.restoreTime), label:"ends" },
          { value:homes(c.initCust), label:"affected" }],
        note:(c.cause && c.cause.toLowerCase() !== "unknown" ? "Work: " + c.cause + ". " : "") +
          "Plan for the full published window.", phone:"city" });
    } else if (spIn.length){
      const o = spIn[0], ps = plannedSummary(o);
      richVerdict("warn", { lat, lng, source:"SaskPower · regional planned work",
        title:"Planned SaskPower outage in this area", place:place + " · " + o.region,
        facts:ps ? [{ value:ps.homes, label:"properties affected" },{ value:o.updated, label:"feed update" }] :
          [{ value:o.updated, label:"feed update" }],
        note:o.latest, phone:"province" });
    } else richVerdict("ok", { lat, lng, source:"Both utilities · planned work",
      title:"No planned outage reported here", place,
      note:"Switch to Current to check active outages. Planned work can change; confirm with your utility.", phone:"both" });
  } else if (inside.length){
    const c = [...inside].sort((a,b) => b.curCust - a.curCust)[0];
    const area = areaCache[areaKey(c)];
    richVerdict("out", { lat, lng, source:"Saskatoon Light & Power · live city feed",
      title:"Power is out at this location", place:place + (area && !String(place).includes(area) ? " · " + area : ""),
      facts:[{ value:homes(c.curCust), label:"still out" },
        { value:c.restoreTime ? fmtTime(c.restoreTime) : "Not provided", label:"estimated restore" },
        { value:playTime(parseCityTime(c.outTime).getTime()), label:"started" }],
      note:(c.cause && c.cause.toLowerCase() !== "unknown" ? c.cause + " · " : "") +
        (c.message || "The city has confirmed this outage area.") + rough, phone:"city" });
  } else if (spIn.length){
    const o = spIn[0];
    richVerdict("out", { lat, lng, source:"SaskPower · regional outage",
      title:"SaskPower outage in this area", place:place + " · " + o.region,
      facts:[{ value:o.updated, label:"last feed update" },{ value:"2–3 hours", label:"update cadence" },
        { value:"Not published", label:"customer count" }],
      note:o.latest + rough, phone:"province" });
  } else {
    richVerdict("ok", { lat, lng, source:"Saskatoon Light & Power + SaskPower",
      title:"No utility outage reported here", place,
      note:"If your power is out, check your breaker first. Still out? Contact your utility below." + rough,
      phone:"both" });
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
      setVerdict("ok", "<strong>Report received — thank you.</strong><br>Your unverified neighbour report fades over 6 hours. Official totals are unchanged.");
      const reportedPoint = checkedPoint;
      setTimeout(() => { if (reportedPoint && checkedPoint === reportedPoint && !chronoActive)
        showVerdict(reportedPoint.lat, reportedPoint.lng, checkedLabel || null); }, 3200);
      loadReports();
    } else setVerdict("warn", esc(d.error || "Report failed — try again"));
  } catch { setVerdict("warn", "Report failed — try again"); }
  finally { _reportBusy = false; }
}
document.querySelectorAll("[data-report]").forEach(b => b.onclick = () => {
  const kind = b.dataset.report;
  document.querySelectorAll(".menu").forEach(m => m.hidden = true);
  document.getElementById("report-btn").setAttribute("aria-expanded","false");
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
  const handleH = handle.getBoundingClientRect().height || 48;
  return Math.max(140, mr.height - handleH - barH - 120);
}
function peekH(){
  const mh = map.getContainer().getBoundingClientRect().height;
  const h = MQ_SHORT_PORTRAIT.matches ? 62 : Math.min(132, Math.max(84, mh * .2));
  return Math.min(h, drawerMaxH());
}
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
  if (!overlaysDrawer() || Math.abs(delta) < 2) return;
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
  else if (px <= 24){ list.style.maxHeight = "0px"; sheet.classList.add("collapsed"); state = "collapsed"; }
  else { list.style.maxHeight = Math.max(0, Math.min(drawerMaxH(), Math.round(px))) + "px"; }
  drawerState = state;
  handle.setAttribute("aria-expanded", String(state !== "collapsed"));
  positionPlaybar();
  if (pan) panForDrawerDelta(oldH, sheet.getBoundingClientRect().height);
}
// Selecting a location or card prioritizes the map: collapse the mobile
// drawer to its summary handle before fitting and opening the popup.
function shrinkDrawerForCentering(){
  if (!overlaysDrawer()) return;
  if (drawerList().getBoundingClientRect().height > 0) setDrawer("collapsed", null, false);
}
handle.addEventListener("pointerdown", (e) => {
  if (!overlaysDrawer()) return;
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
    // Read the requested list height before its bottom padding. A fully shut
    // drag must enter the named collapsed state and update aria-expanded.
    const h = parseFloat(drawerList().style.maxHeight) || 0;
    if (h <= 24) setDrawer("collapsed", null, false);
    else { drawerState = "custom"; handle.setAttribute("aria-expanded","true"); positionPlaybar(); }
  }
  requestAnimationFrame(placeActivePopup);
  // The tap/drag's synthesized click lands on whatever the resized drawer
  // just revealed under the finger (a card -> fly+popup, or a polygon).
  const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
  document.addEventListener("click", eat, { capture:true, once:true });
  setTimeout(() => document.removeEventListener("click", eat, { capture:true }), 350);
}
handle.addEventListener("pointercancel", () => endDrag(true));
handle.addEventListener("pointerup", () => endDrag(false));
handle.addEventListener("keydown", (e) => {
  if (!overlaysDrawer()) return;
  const h = drawerList().getBoundingClientRect().height;
  if (e.key === "ArrowUp"){ e.preventDefault(); setDrawer("custom", h + 48); }
  else if (e.key === "ArrowDown"){ e.preventDefault(); setDrawer("custom", h - 48); }
  else if (e.key === "Enter" || e.key === " "){ e.preventDefault(); drag = { moved:false }; endDrag(false); }
});
function placeAttribution(){
  const attr = document.querySelector(".leaflet-control-attribution");
  const corner = document.querySelector(".leaflet-bottom.leaflet-right");
  const credit = document.getElementById("credit");
  if (!attr || !corner || !credit) return;
  (MQ_COMPACT.matches ? credit : corner).appendChild(attr);
}
function positionPlaybar(){
  const bar = document.getElementById("playbar");
  const lb = document.getElementById("legend-btn");
  const panel = document.getElementById("legend-panel");
  const layout = pageLayout();
  if (layout === "desktop"){
    bar.style.bottom = "";
    lb.style.visibility = "";
    if (getComputedStyle(lb).display !== "none"){
      const mr = map.getContainer().getBoundingClientRect();
      const bottomLimit = !bar.hidden ? bar.getBoundingClientRect().top : mr.bottom;
      panel.style.maxHeight = Math.max(100, bottomLimit - (mr.top + 66) - 10) + "px";
    } else panel.style.maxHeight = "";
    positionResetToast();
    return;
  }
  if (layout === "landscape"){
    bar.style.bottom = "10px";
    lb.style.visibility = "";
  } else {
    const sheetH = sheet.getBoundingClientRect().height;
    bar.style.bottom = (sheetH + 10) + "px";
    const overlap = !bar.hidden && bar.getBoundingClientRect().top < lb.getBoundingClientRect().bottom + 8;
    lb.style.visibility = overlap ? "hidden" : "";
    if (overlap){
      panel.classList.remove("open");
      document.body.classList.remove("legend-open");
      lb.setAttribute("aria-expanded","false");
    }
  }
  const mr = map.getContainer().getBoundingClientRect();
  const panelTop = mr.top + (layout === "landscape" ? 62 : 66);
  const bottomLimit = !bar.hidden ? bar.getBoundingClientRect().top : overlaysDrawer() ? sheet.getBoundingClientRect().top : mr.bottom;
  panel.style.maxHeight = layout === "mobile" ? Math.min(340, Math.max(0, mr.height - 86)) + "px" :
    Math.min(340, Math.max(0, bottomLimit - panelTop - 10)) + "px";
  positionResetToast();
}
let lastLayout = pageLayout();
window.addEventListener("resize", () => {
  const layout = pageLayout();
  if (layout !== lastLayout){
    drag = null;
    drawerState = "peek";
    sheet.classList.remove("collapsed","expanded");
    drawerList().style.maxHeight = ""; drawerList().scrollTop = 0;
    handle.setAttribute("aria-expanded","true");
    legendPanel.classList.remove("open");
    document.body.classList.remove("legend-open");
    legendBtn.setAttribute("aria-expanded","false");
    map.closePopup();
    lastLayout = layout;
    requestAnimationFrame(() => {
      map.invalidateSize({ pan:false });
      if (!checkedPoint && !userCamera) fitToOutages(false, false);
      else placeActivePopup();
    });
  }
  if (drawerState === "custom"){
    const list = drawerList();
    const h = parseFloat(list.style.maxHeight) || 0;
    if (h > drawerMaxH()) list.style.maxHeight = drawerMaxH() + "px";
  } else if (drawerState === "expanded") drawerList().style.maxHeight = expandedH() + "px";
  placeAttribution();
  positionPlaybar();
});
function showToast(msg){
  let t = document.getElementById("toast");
  if (!t){ t = document.createElement("div"); t.id = "toast"; t.setAttribute("role","status"); t.setAttribute("aria-live","polite"); document.body.appendChild(t); }
  t.textContent = msg; t.className = "show";
  positionResetToast();
  const reset = document.getElementById("reset-toast");
  t.style.bottom = reset.style.bottom;
  t.style.left = reset.style.left;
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
// Time-proportional event density: bin position encodes time, bar height
// encodes how many changes occurred, and colour shows the dominant kind.
const TICK_BINS = 26;
let _ticksSig = "";
function renderPlayTicks(){
  const box = document.getElementById("play-ticks");
  if (!box) return;
  const sig = timeline.map(ev => ev.t + ":" + ev.kind).join("|");
  if (sig === _ticksSig) return;
  _ticksSig = sig;
  box.innerHTML = "";
  if (timeline.length < 2) return;
  const t0 = timeline[0].t, t1 = timeline[timeline.length - 1].t;
  const span = Math.max(1, t1 - t0);
  const bins = new Array(TICK_BINS).fill(null);
  for (const ev of timeline){
    const i = Math.min(TICK_BINS - 1, Math.max(0, Math.floor((ev.t - t0) / span * TICK_BINS)));
    const bin = bins[i] || (bins[i] = { n:0, kinds:{} });
    bin.n++; bin.kinds[ev.kind] = (bin.kinds[ev.kind] || 0) + 1;
  }
  const max = Math.max(1, ...bins.map(bin => bin ? bin.n : 0));
  const frag = document.createDocumentFragment();
  for (const bin of bins){
    const bar = document.createElement("span");
    bar.className = "tickb";
    if (bin){
      let kind = "out", count = -1;
      for (const key in bin.kinds) if (bin.kinds[key] > count){ count = bin.kinds[key]; kind = key; }
      bar.style.background = kind === "restored" ? "#4ade80" : kind === "prov-restored" ? "#2dd4bf" :
        kind === "change" ? "#fbbf24" : "#f87171";
      bar.style.height = Math.round(2 + bin.n / max * 10) + "px";
      bar.style.opacity = ".95";
    } else bar.style.opacity = ".2";
    frag.appendChild(bar);
  }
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
      const layer = w.make(); layer.setStyle(w.style); layer.bindPopup(w.popup, POPUP_OPTS);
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
  document.body.classList.add("scrubbing");
  if (was) return; // onScrub's rAF renders once per frame; don't double-render per input event
  load(); // drawer gains restored cards so every event can scroll
  if (map.hasLayer(layer)) map.removeLayer(layer);
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  syncReportVisibility();
  document.getElementById("addr-result").hidden = true; // live verdict is stale at a past playhead
  if (!map.hasLayer(chronoLayer)) chronoLayer.addTo(map);
  ensureHistory(); ensureProvHistory();
  updateHeaderCounts();
  renderChrono();
}
function exitChrono(reload = true){
  const was = chronoActive;
  chronoActive = false;
  document.body.classList.remove("scrubbing");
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
  const group = list.querySelector(".group");
  const topPad = group ? group.getBoundingClientRect().height : 0;
  const target = list.scrollTop + (cr.top - lr.top) - topPad;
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
      ? "History · " + playTime(timeline[0].t) + " → now" : "";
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
  updateHeaderCounts();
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
  const el = document.getElementById("updated");
  if (chronoActive && timeline.length){
    const t = timeline[+document.getElementById("play-range").value]?.t;
    const text = "history · " + playTime(t ?? Date.now());
    if (el.textContent !== text) el.textContent = text;
    el.title = "Historical playhead time";
    return;
  }
  el.title = "Time since the city feed was fetched";
  if (!window._fetchedAt) return;
  const s = Math.max(0, Math.round((Date.now()-window._fetchedAt)/1000));
  const t = "City " + (s < 60 ? s + "s ago" : Math.floor(s/60) + "m ago");
  if (el.textContent !== t) el.textContent = t;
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
          const short = (/^\\d+$/.test(parts[1] || "") ? parts.slice(0, 3) : parts.slice(0, 2)).join(", ");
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
// The address clears only on explicit edits or user map navigation.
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
placeAttribution();
positionPlaybar();
if (window.visualViewport) visualViewport.addEventListener("resize", () => {
  requestAnimationFrame(() => { positionPlaybar(); positionResetToast(); });
});
window.addEventListener("offline", () => showToast("You're offline — showing last data"));
window.addEventListener("online", () => { showToast("Back online — refreshing"); load(); });
window.addEventListener("orientationchange", () => setTimeout(() => { placeAttribution(); positionPlaybar(); }, 300));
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
