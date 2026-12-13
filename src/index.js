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
  if (env.ARCHIVE) {
    try {
      await env.ARCHIVE.prepare("INSERT INTO community_reports (ts, lat, lng, kind) VALUES (?, ?, ?, ?)").bind(now, lat, lng, kind).run();
    } catch {}
  }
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
    if (fresh) {
      o._alerts = [...alerts].reverse().map(a => ({
        updated: String(a.CreateDate || ""),
        text: String(a.Message || "").trim(),
      })).filter(a => a.text || a.updated);
    }
    const k = o.Region + "|" + o.Planned + "|" + o._latest;
    return !seen.has(k) && seen.add(k);
  }).map(o => ({
    id: o.OutageId, region: o.Region, planned: o.Planned,
    plannedBool: /^planned$/i.test(String(o.Planned)) || o.Planned === true,
    restoredBool: spRestored(o._latest),
    latest: o._latest, updated: o._updated,
    polygons: polys[norm(o.Region)] || [],
    ...(fresh ? { alerts: o._alerts || [] } : {}),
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
  if (env && env.ARCHIVE) {
    try {
      const db = env.ARCHIVE;
      const { results: activeRows } = await db.prepare(
        "SELECT id, region, outage_id, planned, started_at, update_count, last_alert_updated, last_alert_text, geom_hash FROM saskpower_incidents WHERE active = 1"
      ).all();
      const activeByRegion = new Map((activeRows || []).map(r => [r.region, r]));
      const d1Stmts = [];
      const seenRegions = new Set();
      const pushGeom = (region, polygons, ts) => {
        const gh = polyHash("saskpower", polygons);
        if (!gh) return "";
        const bb = bboxOf(polygons);
        d1Stmts.push(
          db.prepare("INSERT OR IGNORE INTO geometries (geom_hash, source, area_key, min_lat, min_lng, max_lat, max_lng, polygons_json, first_seen) VALUES (?, 'saskpower', ?, ?, ?, ?, ?, ?, ?)")
            .bind(gh, region, bb?.minLat ?? null, bb?.minLng ?? null, bb?.maxLat ?? null, bb?.maxLng ?? null, JSON.stringify(polygons || []), ts)
        );
        return gh;
      };
      for (const o of outages) {
        seenRegions.add(o.region);
        const cur = activeByRegion.get(o.region);
        const planned = toPlannedInt(o.planned);
        const gh = pushGeom(o.region, o.polygons, now);
        const rawAlerts = Array.isArray(o.alerts) && o.alerts.length
          ? o.alerts
          : [{ updated: String(o.updated || ""), text: String(o.latest || "") }];
        const dedupAl = []; const seenAl = new Set();
        for (const a of rawAlerts) {
          const ak = String(a.updated || "") + "\0" + String(a.text || "");
          if (!seenAl.has(ak)) { seenAl.add(ak); dedupAl.push({ updated: String(a.updated || ""), text: String(a.text || "") }); }
        }
        if (!cur) {
          d1Stmts.push(
            db.prepare("INSERT OR IGNORE INTO saskpower_incidents (region, outage_id, planned, started_at, update_count, last_alert_updated, last_alert_text, geom_hash, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)")
              .bind(o.region, String(o.id || ""), planned, now, dedupAl.length, String(o.updated || ""), String(o.latest || ""), gh)
          );
          for (let i = 0; i < dedupAl.length; i++) {
            const al = dedupAl[i];
            d1Stmts.push(
              db.prepare("INSERT OR IGNORE INTO saskpower_events (incident_id, outage_id, region, ts, present, planned, restored, alert_updated, alert_text, geom_hash) VALUES ((SELECT id FROM saskpower_incidents WHERE region = ? AND started_at = ?), ?, ?, ?, 1, ?, ?, ?, ?, ?)")
                .bind(o.region, now, String(o.id || ""), o.region, now, planned, spRestored(al.text) ? 1 : 0, al.updated, al.text, i === dedupAl.length - 1 ? gh : "")
            );
          }
        } else {
          const newAlerts = dedupAl.filter(a => {
            if (cur.last_alert_updated && a.updated) {
              const cmp = a.updated.localeCompare(String(cur.last_alert_updated));
              if (cmp > 0) return true;
              if (cmp === 0 && a.text !== cur.last_alert_text) return true;
              return false;
            }
            return a.updated !== cur.last_alert_updated || a.text !== cur.last_alert_text;
          });
          const geomChanged = Boolean(gh && gh !== (cur.geom_hash || ""));
          const plannedChanged = planned !== (cur.planned || 0);
          const idStr = String(o.id || "");
          if (newAlerts.length || geomChanged || plannedChanged || (idStr && idStr !== (cur.outage_id || ""))) {
            const addEvents = newAlerts.length ? newAlerts : [{ updated: String(o.updated || ""), text: String(o.latest || "") }];
            for (let i = 0; i < addEvents.length; i++) {
              const al = addEvents[i];
              d1Stmts.push(
                db.prepare("INSERT OR IGNORE INTO saskpower_events (incident_id, outage_id, region, ts, present, planned, restored, alert_updated, alert_text, geom_hash) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)")
                  .bind(cur.id, idStr || String(cur.outage_id || ""), o.region, now, planned, spRestored(al.text) ? 1 : 0, al.updated, al.text, i === addEvents.length - 1 ? gh : "")
              );
            }
            d1Stmts.push(
              db.prepare("UPDATE saskpower_incidents SET outage_id = CASE WHEN ? != '' THEN ? ELSE outage_id END, planned = ?, update_count = update_count + ?, last_alert_updated = ?, last_alert_text = ?, geom_hash = CASE WHEN ? != '' THEN ? ELSE geom_hash END WHERE id = ?")
                .bind(idStr, idStr, planned, addEvents.length, String(o.updated || ""), String(o.latest || ""), gh, gh, cur.id)
            );
          }
        }
      }
      for (const [region, cur] of activeByRegion.entries()) {
        if (seenRegions.has(region)) continue;
        const dur = Math.max(0, Math.round((now - cur.started_at) / 60000));
        d1Stmts.push(db.prepare("UPDATE saskpower_incidents SET ended_at = ?, duration_min = ?, active = 0 WHERE id = ?").bind(now, dur, cur.id));
        d1Stmts.push(
          db.prepare("INSERT OR IGNORE INTO saskpower_events (incident_id, outage_id, region, ts, present, planned, restored, alert_updated, alert_text, geom_hash) VALUES (?, ?, ?, ?, 0, ?, 1, ?, '', '')")
            .bind(cur.id, String(cur.outage_id || ""), region, now, cur.planned || 0, String(cur.last_alert_updated || ""))
        );
      }
      await d1Batch(db, d1Stmts);
    } catch {}
  }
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
function polyHash(source, polygons, types) {
  if (!Array.isArray(polygons) || !polygons.length || !polygons.some(p => Array.isArray(p) && p.length)) return "";
  const s = source === "city" ? JSON.stringify({ polygons, types: types || [] }) : JSON.stringify(polygons);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + "-" + s.length;
}
function bboxOf(polygons) {
  let minLat = Infinity, minLng = Infinity, maxLat = -Infinity, maxLng = -Infinity;
  for (const ring of polygons || []) {
    if (!Array.isArray(ring)) continue;
    for (const pt of ring) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const lat = +pt[0], lng = +pt[1];
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      if (lat < minLat) minLat = lat; if (lng < minLng) minLng = lng;
      if (lat > maxLat) maxLat = lat; if (lng > maxLng) maxLng = lng;
    }
  }
  return Number.isFinite(minLat) ? { minLat, minLng, maxLat, maxLng } : null;
}
function toPlannedInt(p) {
  return /^planned$/i.test(String(p)) || p === true || p === 1 || p === "1" ? 1 : 0;
}
async function d1Batch(db, stmts) {
  if (!db || !stmts.length) return;
  for (let i = 0; i < stmts.length; i += 80) await db.batch(stmts.slice(i, i + 80));
}
function calcPctiles(vals) {
  const s = vals.filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (!s.length) return { median: null, p90: null };
  const mid = s.length >> 1;
  const median = s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
  const p90 = s[Math.min(s.length - 1, Math.ceil(s.length * 0.9) - 1)];
  return { median, p90 };
}
function archiveSinceParam(url) {
  const raw = (url.searchParams.get("days") || "all").trim().toLowerCase();
  if (raw === "all") return { days: "all", sinceMs: 0 };
  const n = Math.min(3650, Math.max(1, parseInt(raw, 10) || 30));
  return { days: String(n), sinceMs: Date.now() - n * 86400000 };
}
async function archiveSummary(env, url) {
  const { days, sinceMs } = archiveSinceParam(url);
  const mkey = "arch:sum:" + days;
  const hit = _memo[mkey];
  if (hit && Date.now() - hit.ts < 60000) return new Response(hit.body, { headers: hit.headers });
  if (!env || !env.ARCHIVE) {
    return json({ available: false, days, totals: {}, topCauses: [], storms: [], fetchedAt: new Date().toISOString() });
  }
  const db = env.ARCHIVE;
  const now = Date.now();
  const [cityRes, spIncRes, spEvRes, repRes] = await db.batch([
    db.prepare("SELECT serial, desc, planned, first_seen, out_ts, restored_at, vanished_at, duration_min, peak_cust, cause FROM city_cases WHERE COALESCE(out_ts, first_seen) >= ?").bind(sinceMs),
    db.prepare("SELECT id, region, planned, started_at, ended_at, duration_min, update_count, active FROM saskpower_incidents WHERE started_at >= ?").bind(sinceMs),
    db.prepare("SELECT incident_id, ts, alert_updated, alert_text FROM saskpower_events WHERE present = 1 AND ts >= ? ORDER BY incident_id, ts").bind(sinceMs),
    db.prepare("SELECT COUNT(*) AS n FROM community_reports WHERE ts >= ?").bind(sinceMs),
  ]);
  const cities = cityRes.results || [];
  const spIncs = spIncRes.results || [];
  const spEvs = spEvRes.results || [];
  const commCount = (repRes.results && repRes.results[0] ? repRes.results[0].n : 0) || 0;

  let minTs = null, maxTs = null;
  const touchRange = (a, b) => {
    if (Number.isFinite(a) && a > 0) minTs = minTs === null ? a : Math.min(minTs, a);
    if (Number.isFinite(b) && b > 0) maxTs = maxTs === null ? b : Math.max(maxTs, b);
  };
  const cityDurs = [];
  let cityPeak = 0;
  const causeMap = new Map();
  const cityItems = [];
  const spItems = [];

  for (const c of cities) {
    const start = c.out_ts || c.first_seen;
    const end = c.restored_at || c.vanished_at || (c.planned ? start : now);
    touchRange(start, end);
    if (!c.planned) {
      if ((c.peak_cust || 0) > cityPeak) cityPeak = c.peak_cust || 0;
      if (c.duration_min !== null && c.duration_min !== undefined) cityDurs.push(c.duration_min);
      const cause = (c.cause || "Unknown").trim() || "Unknown";
      const cm = causeMap.get(cause) || { cause, cases: 0, totalCustomers: 0, durs: [] };
      cm.cases++;
      cm.totalCustomers += c.peak_cust || 0;
      if (c.duration_min !== null && c.duration_min !== undefined) cm.durs.push(c.duration_min);
      causeMap.set(cause, cm);
      cityItems.push({ kind: "city", start, end: Math.max(start, end), peakCust: c.peak_cust || 0, cause, desc: c.desc || "" });
    }
  }

  const spDurs = [];
  for (const s of spIncs) {
    const end = s.ended_at || (s.active ? now : s.started_at);
    touchRange(s.started_at, end);
    if (!s.planned) {
      if (s.duration_min !== null && s.duration_min !== undefined) spDurs.push(s.duration_min);
      spItems.push({ kind: "sp", start: s.started_at, end: Math.max(s.started_at, end), region: s.region });
    }
  }

  // Avg interval between distinct SaskPower alert/state updates within an incident
  const updIntervals = [];
  let lastIncId = null, prevEv = null;
  for (const ev of spEvs) {
    if (ev.incident_id !== lastIncId) { lastIncId = ev.incident_id; prevEv = ev; continue; }
    if ((ev.alert_text !== prevEv.alert_text || ev.alert_updated !== prevEv.alert_updated) && ev.ts > prevEv.ts) {
      updIntervals.push((ev.ts - prevEv.ts) / 60000);
      prevEv = ev;
    }
  }
  const spAvgUpdMin = updIntervals.length
    ? Math.round((updIntervals.reduce((a, b) => a + b, 0) / updIntervals.length) * 10) / 10
    : null;

  // Segment city outages on true all-clear boundaries (all-clear gap > 60 min starts a new event)
  cityItems.sort((a, b) => a.start - b.start);
  const cityClusters = [];
  for (const it of cityItems) {
    const cur = cityClusters[cityClusters.length - 1];
    if (cur && it.start <= cur.cityEndTs + 60 * 60000 && it.start - cur.cityStartTs <= 72 * 3600000) {
      cur.cityEndTs = Math.max(cur.cityEndTs, it.end);
      cur.endTs = Math.max(cur.endTs, it.end);
      cur.items.push(it);
    } else {
      cityClusters.push({ cityStartTs: it.start, cityEndTs: it.end, startTs: it.start, endTs: it.end, items: [it] });
    }
  }
  // Attach concurrent SaskPower incidents to the best-overlapping city episode without mutating city all-clear bounds
  const orphanSp = [];
  for (const sp of spItems) {
    let best = null, bestOverlap = 0;
    for (const cl of cityClusters) {
      const ov = Math.min(cl.cityEndTs + 30 * 60000, sp.end) - Math.max(cl.cityStartTs - 30 * 60000, sp.start);
      if (ov > bestOverlap) { bestOverlap = ov; best = cl; }
    }
    if (best) {
      best.startTs = Math.min(best.startTs, sp.start);
      best.endTs = Math.max(best.endTs, sp.end);
      best.items.push(sp);
    } else {
      orphanSp.push(sp);
    }
  }
  orphanSp.sort((a, b) => a.start - b.start);
  const spClusters = [];
  for (const sp of orphanSp) {
    const cur = spClusters[spClusters.length - 1];
    if (cur && sp.start <= cur.endTs + 60 * 60000 && sp.start - cur.startTs <= 72 * 3600000) {
      cur.endTs = Math.max(cur.endTs, sp.end);
      cur.items.push(sp);
    } else {
      spClusters.push({ startTs: sp.start, endTs: sp.end, items: [sp] });
    }
  }
  const clusters = [...cityClusters, ...spClusters].sort((a, b) => a.startTs - b.startTs);
  const fmtStormTitle = (st, en, topCause, totalCity, totalSp, singleRegion) => {
    const fmt = (t) => {
      const d = new Date(t - 6 * 3600000);
      return ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getUTCMonth()] + " " + d.getUTCDate();
    };
    const sDate = fmt(st), eDate = fmt(en);
    const span = sDate === eDate ? sDate : `${sDate}–${eDate.split(" ")[1]}`;
    const cLabel = topCause && topCause !== "Unknown" ? topCause : (totalCity ? "City/Regional Outages" : "Provincial Outages");
    if (totalCity === 1 && totalSp === 0) return `${span} · ${cLabel} (1 outage)`;
    if (totalCity === 0 && totalSp === 1) return `${span} · ${singleRegion || cLabel} (1 SK outage)`;
    if (totalCity === 1 && totalSp === 1) return `${span} · ${cLabel} (1 city, 1 SK)`;
    return `${span} · ${cLabel} (${totalCity} city, ${totalSp} SK)`;
  };
  const storms = clusters.map((cl, idx) => {
    let cCount = 0, cPeak = 0, cAff = 0, spCount = 0;
    const spRegs = new Set();
    const causeCounts = new Map();
    for (const it of cl.items) {
      if (it.kind === "city") {
        cCount++; cPeak = Math.max(cPeak, it.peakCust); cAff += it.peakCust;
        causeCounts.set(it.cause, (causeCounts.get(it.cause) || 0) + 1);
      } else {
        spCount++; if (it.region) spRegs.add(it.region);
      }
    }
    const topCause = [...causeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "";
    const durH = Math.round(((cl.endTs - cl.startTs) / 3600000) * 10) / 10;
    const severity = (cAff >= 300 || cCount >= 5 || spRegs.size >= 15) ? "major"
      : (cAff >= 80 || cCount >= 2 || spRegs.size >= 5) ? "moderate" : "minor";
    const isSingle = cCount <= 1 && spCount <= 1;
    const singleRegion = spRegs.size === 1 ? [...spRegs][0] : "";
    return {
      id: `storm-${cl.startTs}-${idx}`,
      eventType: isSingle ? "outage" : "storm",
      title: fmtStormTitle(cl.startTs, cl.endTs, topCause, cCount, spCount, singleRegion),
      startTs: cl.startTs,
      endTs: cl.endTs,
      durationHours: durH,
      cityCases: cCount,
      cityPeakCustomers: cPeak,
      cityTotalAffected: cAff,
      saskPowerIncidents: spCount,
      saskPowerRegions: spRegs.size,
      topCause,
      severity,
    };
  }).sort((a, b) => b.startTs - a.startTs).slice(0, 50);

  const cityQ = calcPctiles(cityDurs);
  const spQ = calcPctiles(spDurs);
  const topCauses = [...causeMap.values()].map(c => ({
    cause: c.cause,
    cases: c.cases,
    totalCustomers: c.totalCustomers,
    medianDurationMin: calcPctiles(c.durs).median,
  })).sort((a, b) => b.cases - a.cases || b.totalCustomers - a.totalCustomers).slice(0, 12);

  const body = JSON.stringify({
    available: true,
    days,
    archiveSince: minTs,
    archiveUntil: maxTs,
    totals: {
      cityCases: cities.length,
      cityRestoredCases: cityDurs.length,
      cityPeakCustomers: cityPeak,
      cityMedianRestoreMin: cityQ.median,
      cityP90RestoreMin: cityQ.p90,
      saskPowerIncidents: spIncs.length,
      saskPowerCompleted: spDurs.length,
      saskPowerEvents: spEvs.length,
      saskPowerMedianDurationMin: spQ.median,
      saskPowerP90DurationMin: spQ.p90,
      saskPowerAvgUpdateIntervalMin: spAvgUpdMin,
      communityReports: commCount,
      segmentedEvents: storms.length,
    },
    topCauses,
    storms,
    fetchedAt: new Date().toISOString(),
  });
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" };
  _memo[mkey] = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
}

async function archiveHotspots(env, url) {
  const { days, sinceMs } = archiveSinceParam(url);
  const source = (url.searchParams.get("source") || "all").toLowerCase();
  const mkey = "arch:hot:" + days + ":" + source;
  const hit = _memo[mkey];
  if (hit && Date.now() - hit.ts < 60000) return new Response(hit.body, { headers: hit.headers });
  if (!env || !env.ARCHIVE) {
    return json({ available: false, days, cityAreas: [], saskPowerRegions: [], geometries: {}, fetchedAt: new Date().toISOString() });
  }
  const db = env.ARCHIVE;
  const wantCity = source === "all" || source === "city";
  const wantSp = source === "all" || source === "saskpower";
  const queries = [];
  if (wantCity) {
    queries.push(db.prepare("SELECT desc, duration_min, peak_cust, cause, out_ts, first_seen, lat, lng, geom_hash FROM city_cases WHERE planned = 0 AND COALESCE(out_ts, first_seen) >= ?").bind(sinceMs));
  }
  if (wantSp) {
    queries.push(db.prepare("SELECT id, region, started_at, ended_at, duration_min, update_count, geom_hash FROM saskpower_incidents WHERE planned = 0 AND started_at >= ?").bind(sinceMs));
    queries.push(db.prepare("SELECT incident_id, ts, alert_updated, alert_text FROM saskpower_events WHERE present = 1 AND ts >= ? ORDER BY incident_id, ts").bind(sinceMs));
  }
  const res = await db.batch(queries);
  let qi = 0;
  const cityRows = wantCity ? (res[qi++].results || []) : [];
  const spRows = wantSp ? (res[qi++].results || []) : [];
  const spEvRows = wantSp ? (res[qi++].results || []) : [];

  const cityMap = new Map();
  for (const r of cityRows) {
    const key = r.desc || "Unknown";
    const m = cityMap.get(key) || { area: key, outages: 0, totalCustomersAffected: 0, customerHours: 0, durs: [], causes: new Map(), lastOutageTs: 0, lat: null, lng: null, geomHash: "" };
    m.outages++;
    m.totalCustomersAffected += r.peak_cust || 0;
    if (r.duration_min !== null && r.duration_min !== undefined) {
      m.durs.push(r.duration_min);
      m.customerHours += ((r.peak_cust || 0) * r.duration_min) / 60;
    }
    if (r.cause) m.causes.set(r.cause, (m.causes.get(r.cause) || 0) + 1);
    const ts = r.out_ts || r.first_seen || 0;
    if (ts >= m.lastOutageTs) {
      m.lastOutageTs = ts;
      if (Number.isFinite(r.lat)) m.lat = r.lat;
      if (Number.isFinite(r.lng)) m.lng = r.lng;
      if (r.geom_hash) m.geomHash = r.geom_hash;
    }
    cityMap.set(key, m);
  }
  const cityAreas = [...cityMap.values()].map(m => {
    const q = calcPctiles(m.durs);
    return {
      area: m.area,
      outages: m.outages,
      restoredCount: m.durs.length,
      totalCustomersAffected: m.totalCustomersAffected,
      customerHours: Math.round(m.customerHours * 10) / 10,
      avgRestoreMin: m.durs.length ? Math.round(m.durs.reduce((a, b) => a + b, 0) / m.durs.length) : null,
      medianRestoreMin: q.median,
      p90RestoreMin: q.p90,
      topCause: [...m.causes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || "",
      lastOutageTs: m.lastOutageTs || null,
      lat: m.lat,
      lng: m.lng,
      bbox: null,
      geomHash: m.geomHash,
    };
  }).sort((a, b) => b.outages - a.outages || b.customerHours - a.customerHours || b.totalCustomersAffected - a.totalCustomersAffected).slice(0, 100);

  const incUpdByInc = new Map();
  let curInc = null, prevEv = null;
  for (const ev of spEvRows) {
    if (ev.incident_id !== curInc) { curInc = ev.incident_id; prevEv = ev; continue; }
    if ((ev.alert_text !== prevEv.alert_text || ev.alert_updated !== prevEv.alert_updated) && ev.ts > prevEv.ts) {
      const arr = incUpdByInc.get(ev.incident_id) || [];
      arr.push((ev.ts - prevEv.ts) / 60000);
      incUpdByInc.set(ev.incident_id, arr);
      prevEv = ev;
    }
  }
  const spMap = new Map();
  for (const r of spRows) {
    const m = spMap.get(r.region) || { region: r.region, incidents: 0, totalMin: 0, durs: [], updates: 0, updIntervals: [], lastIncidentTs: 0, geomHash: "" };
    m.incidents++;
    m.updates += r.update_count || 1;
    if (r.duration_min !== null && r.duration_min !== undefined) {
      m.durs.push(r.duration_min);
      m.totalMin += r.duration_min;
    }
    const uArr = incUpdByInc.get(r.id);
    if (uArr) m.updIntervals.push(...uArr);
    if ((r.started_at || 0) >= m.lastIncidentTs) {
      m.lastIncidentTs = r.started_at || 0;
      if (r.geom_hash) m.geomHash = r.geom_hash;
    }
    spMap.set(r.region, m);
  }
  const saskPowerRegions = [...spMap.values()].map(m => {
    const q = calcPctiles(m.durs);
    const avgUpdInt = m.updIntervals.length
      ? Math.round((m.updIntervals.reduce((a, b) => a + b, 0) / m.updIntervals.length) * 10) / 10
      : null;
    return {
      region: m.region,
      incidents: m.incidents,
      completedCount: m.durs.length,
      totalOutageHours: Math.round((m.totalMin / 60) * 10) / 10,
      avgDurationMin: m.durs.length ? Math.round(m.durs.reduce((a, b) => a + b, 0) / m.durs.length) : null,
      medianDurationMin: q.median,
      p90DurationMin: q.p90,
      avgUpdatesPerIncident: Math.round((m.updates / m.incidents) * 10) / 10,
      avgUpdateIntervalMin: avgUpdInt,
      lastIncidentTs: m.lastIncidentTs || null,
      bbox: null,
      geomHash: m.geomHash,
    };
  }).sort((a, b) => b.incidents - a.incidents || b.totalOutageHours - a.totalOutageHours).slice(0, 100);

  const hashes = [...new Set([...cityAreas.map(a => a.geomHash), ...saskPowerRegions.map(r => r.geomHash)].filter(Boolean))];
  const geometries = {};
  if (hashes.length) {
    const gByHash = new Map();
    for (let i = 0; i < hashes.length; i += 80) {
      const sub = hashes.slice(i, i + 80);
      const ph = sub.map(() => "?").join(",");
      const { results: gRows } = await db.prepare(
        `SELECT geom_hash, source, min_lat, min_lng, max_lat, max_lng, polygons_json FROM geometries WHERE geom_hash IN (${ph})`
      ).bind(...sub).all();
      for (const g of gRows || []) {
        let parsed = [];
        try { parsed = JSON.parse(g.polygons_json); } catch {}
        const bb = Number.isFinite(g.min_lat) ? [g.min_lat, g.min_lng, g.max_lat, g.max_lng] : null;
        gByHash.set(g.geom_hash, {
          bb,
          geom: g.source === "city"
            ? { source: "city", polygons: parsed.polygons || [], types: parsed.types || [] }
            : { source: "saskpower", polygons: Array.isArray(parsed) ? parsed : [] },
        });
        geometries[g.geom_hash] = gByHash.get(g.geom_hash).geom;
      }
    }
    for (const a of cityAreas) if (a.geomHash && gByHash.has(a.geomHash)) a.bbox = gByHash.get(a.geomHash).bb;
    for (const r of saskPowerRegions) if (r.geomHash && gByHash.has(r.geomHash)) r.bbox = gByHash.get(r.geomHash).bb;
  }

  const body = JSON.stringify({ available: true, days, cityAreas, saskPowerRegions, geometries, fetchedAt: new Date().toISOString() });
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" };
  _memo[mkey] = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
}

async function archiveReplay(env, url) {
  const now = Date.now();
  const maxSpan = 14 * 86400000;
  let from = Number(url.searchParams.get("from"));
  let to = Number(url.searchParams.get("to"));
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    if (env && env.ARCHIVE) {
      const mx = await env.ARCHIVE.prepare(
        "SELECT MAX(t) AS mx FROM (SELECT MAX(updated_at) AS t FROM city_cases UNION ALL SELECT MAX(COALESCE(ended_at, started_at)) AS t FROM saskpower_incidents)"
      ).first().catch(() => null);
      to = mx && Number.isFinite(mx.mx) ? mx.mx : now;
    } else {
      to = now;
    }
    from = to - 86400000;
  }
  if (from > to) { const tmp = from; from = to; to = tmp; }
  if (to - from > maxSpan) to = from + maxSpan;
  const mkey = "arch:rep:" + Math.floor(from / 60000) + ":" + Math.floor(to / 60000);
  const hit = _memo[mkey];
  if (hit && Date.now() - hit.ts < 60000) return new Response(hit.body, { headers: hit.headers });
  if (!env || !env.ARCHIVE) {
    return json({ available: false, from, to, cityCases: [], saskPowerIncidents: [], reports: [], geometries: {}, fetchedAt: new Date().toISOString() });
  }
  const db = env.ARCHIVE;
  const [cRes, spRes, repRes] = await db.batch([
    db.prepare("SELECT serial, desc, planned, first_seen, out_ts, restored_at, vanished_at, duration_min, peak_cust, cause, lat, lng, geom_hash FROM city_cases WHERE COALESCE(out_ts, first_seen) <= ? AND ((last_cust > 0 AND restored_at IS NULL AND vanished_at IS NULL) OR COALESCE(restored_at, vanished_at, updated_at, out_ts, first_seen) >= ?) ORDER BY COALESCE(out_ts, first_seen) LIMIT 400").bind(to, from),
    db.prepare("SELECT id, region, outage_id, planned, started_at, ended_at, duration_min, update_count, geom_hash, active FROM saskpower_incidents WHERE started_at <= ? AND (active = 1 OR COALESCE(ended_at, started_at) >= ?) ORDER BY started_at LIMIT 400").bind(to, from),
    db.prepare("SELECT ts, lat, lng, kind FROM community_reports WHERE ts >= ? AND ts <= ? ORDER BY ts LIMIT 1000").bind(from, to),
  ]);
  const cRows = cRes.results || [];
  const spRows = spRes.results || [];
  const repRows = repRes.results || [];

  const cEvMap = new Map();
  const geomSet = new Set();
  for (const c of cRows) if (c.geom_hash) geomSet.add(c.geom_hash);
  for (const s of spRows) if (s.geom_hash) geomSet.add(s.geom_hash);

  if (cRows.length) {
    const serials = cRows.map(c => c.serial);
    for (let i = 0; i < serials.length; i += 80) {
      const sub = serials.slice(i, i + 80);
      const ph = sub.map(() => "?").join(",");
      const { results: evs } = await db.prepare(
        `SELECT serial, ts, out_time, restore_time, status, init_cust, cur_cust, cause, message, geom_hash FROM city_events WHERE serial IN (${ph}) ORDER BY ts LIMIT 4000`
      ).bind(...sub).all();
      for (const e of evs || []) {
        if (e.geom_hash) geomSet.add(e.geom_hash);
        const arr = cEvMap.get(e.serial) || [];
        arr.push({ ts: e.ts, outTime: e.out_time, restoreTime: e.restore_time, status: e.status, initCust: e.init_cust, curCust: e.cur_cust, cause: e.cause, message: e.message, geomHash: e.geom_hash });
        cEvMap.set(e.serial, arr);
      }
    }
  }
  const spEvMap = new Map();
  if (spRows.length) {
    const ids = spRows.map(s => s.id);
    for (let i = 0; i < ids.length; i += 80) {
      const sub = ids.slice(i, i + 80);
      const ph = sub.map(() => "?").join(",");
      const { results: evs } = await db.prepare(
        `SELECT incident_id, ts, present, planned, restored, alert_updated, alert_text, geom_hash FROM saskpower_events WHERE incident_id IN (${ph}) ORDER BY ts LIMIT 4000`
      ).bind(...sub).all();
      for (const e of evs || []) {
        if (e.geom_hash) geomSet.add(e.geom_hash);
        const arr = spEvMap.get(e.incident_id) || [];
        arr.push({ ts: e.ts, present: !!e.present, planned: !!e.planned, restored: !!e.restored, updated: e.alert_updated, text: e.alert_text, geomHash: e.geom_hash });
        spEvMap.set(e.incident_id, arr);
      }
    }
  }
  const geometries = {};
  const ghList = [...geomSet];
  for (let i = 0; i < ghList.length; i += 80) {
    const sub = ghList.slice(i, i + 80);
    const ph = sub.map(() => "?").join(",");
    const { results: gRows } = await db.prepare(`SELECT geom_hash, source, polygons_json FROM geometries WHERE geom_hash IN (${ph})`).bind(...sub).all();
    for (const g of gRows || []) {
      let parsed = [];
      try { parsed = JSON.parse(g.polygons_json); } catch {}
      geometries[g.geom_hash] = g.source === "city"
        ? { source: "city", polygons: parsed.polygons || [], types: parsed.types || [] }
        : { source: "saskpower", polygons: Array.isArray(parsed) ? parsed : [] };
    }
  }

  const cityCases = cRows.map(c => ({
    serial: c.serial, desc: c.desc, planned: !!c.planned,
    outTs: c.out_ts || c.first_seen, restoredAt: c.restored_at || c.vanished_at || null,
    durationMin: c.duration_min, peakCust: c.peak_cust, cause: c.cause,
    lat: c.lat, lng: c.lng, geomHash: c.geom_hash, events: cEvMap.get(c.serial) || [],
  }));
  const saskPowerIncidents = spRows.map(s => ({
    id: s.id, region: s.region, outageId: s.outage_id, planned: !!s.planned,
    startedAt: s.started_at, endedAt: s.ended_at, durationMin: s.duration_min,
    updateCount: s.update_count, active: !!s.active, geomHash: s.geom_hash,
    events: spEvMap.get(s.id) || [],
  }));

  const body = JSON.stringify({
    available: true, from, to, cityCases, saskPowerIncidents, reports: repRows, geometries,
    fetchedAt: new Date().toISOString(),
  });
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=120" };
  _memo[mkey] = { ts: Date.now(), body, headers };
  return new Response(body, { headers });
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
    const d1Changed = [];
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
      if (summaryChanged || material) { activeChanged = true; d1Changed.push({ c, a }); }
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
    const d1Vanished = unseen.filter(([, a]) => a.curCust > 0 && !a.vanishedAt)
      .map(([serial, a]) => ({ serial, initCust: a.initCust || 0, restAt: a.restoredAt || now }));
    const vanishJobs = [];
    if (d1Vanished.length) materialAny = true;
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
    if (env && env.ARCHIVE && (d1Changed.length || d1Vanished.length)) {
      try {
        const db = env.ARCHIVE;
        const d1Stmts = [];
        for (const { c, a } of d1Changed) {
          const gh = polyHash("city", c.polygons, c.types);
          if (gh) {
            const bb = bboxOf(c.polygons);
            d1Stmts.push(
              db.prepare("INSERT OR IGNORE INTO geometries (geom_hash, source, area_key, min_lat, min_lng, max_lat, max_lng, polygons_json, first_seen) VALUES (?, 'city', ?, ?, ?, ?, ?, ?, ?)")
                .bind(gh, c.desc || c.serial, bb?.minLat ?? null, bb?.minLng ?? null, bb?.maxLat ?? null, bb?.maxLng ?? null, JSON.stringify({ polygons: c.polygons || [], types: c.types || [] }), now)
            );
          }
          const planned = toPlannedInt(c.planned) || (c.status === "planned" || c.status === "scheduled" ? 1 : 0);
          const outTs = parseOutTime(c.outTime) ?? now;
          const restoredAt = c.curCust === 0 ? (a.restoredAt || now) : null;
          d1Stmts.push(
            db.prepare("INSERT OR IGNORE INTO city_events (serial, ts, out_time, restore_time, desc, status, planned, init_cust, cur_cust, cause, message, geom_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
              .bind(c.serial, now, c.outTime || "", c.restoreTime || "", c.desc || "", c.status || "", planned, c.initCust || 0, c.curCust || 0, c.cause || "", c.message || "", gh)
          );
          d1Stmts.push(
            db.prepare("INSERT INTO city_cases (serial, desc, planned, first_seen, out_ts, restored_at, vanished_at, duration_min, peak_cust, last_cust, cause, last_status, lat, lng, geom_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(serial) DO UPDATE SET desc = excluded.desc, planned = CASE WHEN excluded.planned > 0 THEN excluded.planned ELSE city_cases.planned END, out_ts = COALESCE(city_cases.out_ts, excluded.out_ts), restored_at = CASE WHEN excluded.last_cust = 0 THEN COALESCE(city_cases.restored_at, excluded.restored_at) ELSE NULL END, vanished_at = NULL, duration_min = CASE WHEN excluded.last_cust > 0 THEN NULL WHEN COALESCE(city_cases.restored_at, excluded.restored_at) IS NOT NULL AND EXISTS (SELECT 1 FROM city_events ce WHERE ce.serial = city_cases.serial AND ce.cur_cust > 0) THEN MAX(0, CAST(ROUND((COALESCE(city_cases.restored_at, excluded.restored_at) - COALESCE(city_cases.out_ts, excluded.out_ts, city_cases.first_seen)) / 60000.0) AS INTEGER)) ELSE city_cases.duration_min END, peak_cust = MAX(city_cases.peak_cust, excluded.peak_cust), last_cust = excluded.last_cust, cause = CASE WHEN excluded.cause != '' THEN excluded.cause ELSE city_cases.cause END, last_status = excluded.last_status, lat = COALESCE(excluded.lat, city_cases.lat), lng = COALESCE(excluded.lng, city_cases.lng), geom_hash = CASE WHEN excluded.geom_hash != '' THEN excluded.geom_hash ELSE city_cases.geom_hash END, updated_at = excluded.updated_at")
              .bind(c.serial, c.desc || "", planned, now, outTs, restoredAt, c.initCust || 0, c.curCust || 0, c.cause || "", c.status || "", Number.isFinite(c.lat) ? c.lat : null, Number.isFinite(c.lng) ? c.lng : null, gh, now)
          );
        }
        for (const v of d1Vanished) {
          d1Stmts.push(
            db.prepare("INSERT OR IGNORE INTO city_events (serial, ts, out_time, restore_time, desc, status, planned, init_cust, cur_cust, cause, message, geom_hash) VALUES (?, ?, '', '', '', 'vanished', 0, ?, 0, '', '', '')")
              .bind(v.serial, now, v.initCust)
          );
          d1Stmts.push(
            db.prepare("UPDATE city_cases SET vanished_at = COALESCE(vanished_at, ?), restored_at = COALESCE(restored_at, ?), duration_min = CASE WHEN duration_min IS NOT NULL THEN duration_min WHEN EXISTS (SELECT 1 FROM city_events ce WHERE ce.serial = city_cases.serial AND ce.cur_cust > 0) THEN MAX(0, CAST(ROUND((COALESCE(restored_at, ?) - COALESCE(out_ts, first_seen)) / 60000.0) AS INTEGER)) ELSE NULL END, last_cust = 0, last_status = 'vanished', updated_at = ? WHERE serial = ?")
              .bind(now, v.restAt, v.restAt, now, v.serial)
          );
        }
        await d1Batch(db, d1Stmts);
      } catch {}
    }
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
    if (url.pathname === "/outages/archive/summary") { if (await rateLimited(request, "archive", 60)) return tooMany(); return withEtag(request, await archiveSummary(env, url)); }
    if (url.pathname === "/outages/archive/hotspots") { if (await rateLimited(request, "archive", 60)) return tooMany(); return withEtag(request, await archiveHotspots(env, url)); }
    if (url.pathname === "/outages/archive/replay") { if (await rateLimited(request, "archive", 60)) return tooMany(); return withEtag(request, await archiveReplay(env, url)); }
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
  /* ===================================================================
     HAIRLINE — one flat editorial surface language.

     Rules of the house:
       * No nested boxes. Chrome is a full-bleed band, not a stack of pills.
       * Separation comes from tone shifts and 1px hairlines, never shadows.
       * One gutter (--pad), one gap between controls (--gap = 12px): every
         button can breathe, and no two controls ever touch.
       * Numerals are tabular and heavy; labels are 10px caps and quiet.
     =================================================================== */
  :root{
    color-scheme:dark;
    --bg:#0a0d12;
    --s1:#0c1016;            /* identity band */
    --s2:#0e131a;            /* control band */
    --s3:#141a23;            /* floating surface */
    --s4:#1b2431;            /* pressed surface */
    --ink:#eef2f8;
    --dim:#8d9aad;
    --dim2:#69778b;
    --line:rgba(255,255,255,.075);
    --line2:rgba(255,255,255,.135);
    --hot:#ff6b6b; --ok:#3ad07d; --plan:#f5b544; --unv:#b98cf7; --blue:#4d94ff;
    --accent:#2f6fed;
    --pad:12px;              /* the one gutter */
    --gap:12px;              /* the one gap between controls */
    --tap:40px;              /* the one control height */
    --rail:clamp(302px,42vw,348px);
  }
  *,*::before,*::after{box-sizing:border-box}
  [hidden]{display:none!important}
  html{height:100%;overflow:hidden}
  body{
    margin:0;height:100dvh;overflow:hidden;overscroll-behavior:none;
    display:flex;flex-direction:column;background:var(--bg);color:var(--ink);
    font:14.5px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    -webkit-text-size-adjust:100%;-webkit-text-size-adjust:100%;-webkit-font-smoothing:antialiased;
    -webkit-tap-highlight-color:transparent;
  }
  button{font:inherit;color:inherit;cursor:pointer;min-height:var(--tap)}
  :focus-visible{outline:2px solid #7cb2ff;outline-offset:2px}
  @keyframes spin{to{transform:rotate(360deg)}}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
  @media (prefers-reduced-motion:reduce){
    *,*::before,*::after{animation-duration:.001ms!important;animation-iteration-count:1!important;
      transition-duration:.001ms!important}
  }

  /* ---------- identity band ---------- */
  header.appbar{
    position:relative;z-index:1200;flex:0 0 auto;
    background:var(--s1);border-bottom:1px solid var(--line);
  }
  .idrow{display:flex;align-items:center;gap:var(--gap);padding:0 var(--pad);min-width:0}
  #logo-title{
    margin:0;flex:1 1 auto;min-width:0;min-height:var(--tap);
    display:flex;align-items:center;gap:8px;
    font-size:14px;font-weight:700;letter-spacing:-.01em;white-space:nowrap;
    overflow:hidden;cursor:pointer;
  }
  .logo{width:22px;height:22px;flex:0 0 auto;border-radius:6px}
  #logo-title .ttl{min-width:0;overflow:hidden;text-overflow:ellipsis}
  #logo-title .ttl-sm{display:none}
  .hact{flex:0 0 auto;display:flex;align-items:center;gap:8px}
  .hact > *{
    display:inline-flex;align-items:center;justify-content:center;
    width:var(--tap);height:var(--tap);min-height:0;padding:0;
    border:0;border-radius:10px;background:transparent;color:var(--dim);
  }
  .hact > * svg{display:block}
  .hact > :hover{background:rgba(255,255,255,.06);color:var(--ink)}
  .gh-link{text-decoration:none}
  #auto{position:relative;color:#4fd694}
  #auto svg{display:block;opacity:.88}
  #auto::after{
    content:"";position:absolute;right:7px;top:7px;width:5px;height:5px;border-radius:50%;
    background:currentColor;box-shadow:0 0 0 1.5px var(--s1);
  }
  #auto[aria-pressed="false"]{color:var(--dim2)}
  #auto.busy::after{animation:pulse 1s ease-in-out infinite}

  /* Three numbers, one hairline grid: no boxes, no borders, no pill soup. */
  .stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:1px var(--pad) 4px}
  .stat{position:relative;display:flex;flex-direction:column;align-items:center;padding:0 2px;min-width:0;overflow:hidden}
  .stat + .stat::before{
    content:"";position:absolute;left:0;top:3px;bottom:2px;width:1px;background:var(--line);
  }
  .stat b{
    font-size:15.5px;line-height:15px;font-weight:750;letter-spacing:-.02em;
    font-variant-numeric:tabular-nums;
  }
  .stat span{
    display:block;max-width:100%;font-size:10px;line-height:11px;font-weight:600;
    letter-spacing:.02em;text-transform:uppercase;color:var(--dim2);white-space:nowrap;
  }
  .stat.hot b{color:var(--hot)}
  body.scrubbing header.appbar{box-shadow:inset 0 -2px 0 rgba(245,181,68,.5)}

  /* Provenance: which utility, how fresh, how precise. One quiet line. */
  .sources{
    display:flex;align-items:center;gap:10px;padding:1px var(--pad) 4px;
    font-size:10px;line-height:12px;font-weight:600;letter-spacing:.01em;
    color:var(--dim2);white-space:nowrap;overflow:hidden;
  }
  .src{display:inline-flex;align-items:center;gap:5px;min-width:0;flex:0 0 auto}
  .src i{width:5px;height:5px;border-radius:50%;flex:0 0 auto;background:var(--dim2)}
  .src.slp i{background:var(--hot)}
  .src.slp #s-src-state{color:#c9d4e2}
  .src.slp.hist i{background:var(--plan)}
  .src.slp.hist #s-src-state{color:var(--plan)}
  .src.slp.clear i{background:var(--ok)}
  .src.slp.clear #s-src-state{color:var(--ok)}
  .src.sp i{background:rgba(255,150,150,.75)}
  .src b{color:var(--dim);font-weight:700;font-variant-numeric:tabular-nums}
  .src.ts{margin-left:auto;color:var(--dim)}
  .src.ts i{display:none}
  .src .lg,.src .md,.src .sm{display:none}
  .src .lg{display:inline}
  body.scheduled .src.slp i{background:var(--plan)}
  body.scheduled .src.slp #s-src-state{color:var(--plan)}

  /* ---------- control band: one full-width search, then the verdict ---------- */
  .deck{
    position:relative;z-index:1150;flex:0 0 auto;
    padding:4px var(--pad) 5px;background:var(--s2);border-bottom:1px solid var(--line);
  }
  #addr-form{margin:0;position:relative}
  .addr-wrap{
    position:relative;display:flex;align-items:center;min-width:0;height:42px;padding:1px;
    background:#090d13;border-radius:10px;box-shadow:inset 0 0 0 1px var(--line2);
  }
  .addr-wrap:focus-within{box-shadow:inset 0 0 0 2px #3d68b8}
  #addr{
    flex:1 1 auto;min-width:0;width:100%;height:40px;
    font:inherit;font-size:15.5px;line-height:1.2;color:var(--ink);
    background:transparent;border:0;padding:0 6px;appearance:none;
  }
  #addr::placeholder{color:#5e6c80}
  #addr:focus{outline:none}
  #addr::-webkit-search-cancel-button{-webkit-appearance:none;appearance:none}
  #addr-locate{
    flex:0 0 auto;width:40px;height:40px;min-height:0;padding:0;border:0;border-radius:9px;
    display:flex;align-items:center;justify-content:center;
    background:transparent;color:#8fbdfa;
  }
  #addr-locate svg,#addr-clear svg{display:block}
  #addr-locate:hover{background:rgba(77,148,255,.16)}
  #addr-locate.busy svg{animation:spin 1s linear infinite}
  #addr-clear{
    flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;
    width:40px;height:40px;min-height:0;padding:0;border:0;border-radius:9px;
    background:transparent;color:var(--dim);
  }
  #addr-clear:hover{color:var(--ink);background:rgba(255,255,255,.08)}
  #addr-check{
    flex:0 0 auto;height:40px;min-height:40px;width:72px;padding:0;border:0;border-radius:9px;
    background:var(--accent);color:#fff;font-weight:700;font-size:13px;letter-spacing:.01em;
    display:inline-flex;align-items:center;justify-content:center;
  }
  #addr-check:hover{background:#3b7df5}
  #addr-check:disabled{opacity:.6;cursor:wait}
  #addr-suggest{
    position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:1400;
    display:flex;flex-direction:column;padding:5px;
    background:#0f141b;border-radius:12px;
    box-shadow:0 20px 46px rgba(0,0,0,.72),inset 0 0 0 1px var(--line2);
    max-height:min(300px,52dvh);overflow-y:auto;
  }
  #addr-suggest button{
    display:block;width:100%;text-align:left;border:0;border-radius:8px;background:transparent;
    color:var(--ink);padding:0 10px;font-size:14px;min-height:44px;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  #addr-suggest button:hover,#addr-suggest button:focus-visible{background:rgba(77,148,255,.16)}

  /* ---------- verdict: a toned status block, not a card in a card ---------- */
  #addr-result{
    margin-top:8px;padding:8px 12px 9px;border-radius:12px;
    background:#101720;font-size:13px;line-height:1.35;color:var(--ink);
  }
  #addr-result.v-out{background:rgba(255,107,107,.10)}
  #addr-result.v-ok{background:rgba(58,208,125,.09)}
  #addr-result.v-warn{background:rgba(245,181,68,.11)}
  #addr-result.v-info{background:rgba(77,148,255,.10)}
  .vrow{display:block;min-width:0}
  .vdot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:var(--dim);display:inline-block}
  .vbody{min-width:0}
  .vc-top{display:flex;flex-wrap:wrap;align-items:center;gap:2px 7px;margin:0 0 2px}
  .vc-kind{
    font-size:10.5px;line-height:14px;font-weight:800;letter-spacing:.085em;
    text-transform:uppercase;color:var(--hot);
  }
  .vc-util{font-size:10px;line-height:14px;font-weight:700;letter-spacing:.04em;
    text-transform:uppercase;color:#9fabbe;white-space:nowrap}
  .vc-big{font-size:15px;line-height:19px;font-weight:700;letter-spacing:-.01em;
    font-variant-numeric:tabular-nums}
  .vc-sub{font-weight:500;color:var(--dim);font-size:12.5px}
  .vc-facts{list-style:none;margin:3px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:1px 14px}
  .vc-facts li{font-size:11.5px;line-height:15px;color:#a6b3c6;min-width:0}
  .vc-facts li b{color:var(--ink);font-weight:600}
  .nw{white-space:nowrap}
  .vc-note{margin:2px 0 0;font-size:10.5px;line-height:13px;color:var(--dim)}
  .vc-note span{display:block}
  .vc-hist{
    margin-top:2px;padding-left:7px;border-left:2px solid rgba(245,181,68,.55);
    font-size:10.5px;line-height:13px;color:#b8c7db;font-variant-numeric:tabular-nums;
  }
  .vc-hist b{color:#ffd580;font-weight:700}
  .vc-act{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:5px}
  .vc-tel{
    flex:1 1 135px;display:inline-flex;align-items:center;justify-content:center;min-height:40px;
    padding:0 12px;border-radius:10px;
    background:rgba(77,148,255,.16);color:#c2dbff;
    font-size:12.5px;font-weight:650;text-decoration:none;white-space:nowrap;
  }
  .vc-tel:hover{background:rgba(77,148,255,.26)}
  #addr-result.v-out .vdot{background:var(--hot)}
  #addr-result.v-ok .vdot{background:var(--ok)}
  #addr-result.v-warn .vdot{background:var(--plan)}
  #addr-result.v-info .vdot{background:var(--blue)}
  #addr-result.v-ok .vc-kind{color:var(--ok)}
  #addr-result.v-warn .vc-kind{color:var(--plan)}
  #addr-result.v-info .vc-kind{color:var(--blue)}
  /* The report action is mounted into .vc-act by setVerdict(): the one place
     a person who has just been told they are out will look for it. */
  .menu-wrap{display:inline-flex;position:relative;flex:0 0 auto}
  .vc-act .menu-wrap{flex:1 1 116px}
  .vc-act #report-btn{width:100%}
  .deck > .menu-wrap,.menu-wrap:has(> #report-btn[hidden]){display:none}
  #report-btn{
    display:inline-flex;align-items:center;justify-content:center;gap:6px;
    min-height:40px;padding:0 13px;border:0;border-radius:10px;
    background:rgba(245,181,68,.18);color:#ffd79a;
    font-weight:700;font-size:12.5px;letter-spacing:.01em;white-space:nowrap;
  }
  #report-btn svg{display:block;flex:0 0 auto}
  #report-btn:hover{background:rgba(245,181,68,.28)}
  .menu{
    position:absolute;right:0;top:calc(100% + 8px);z-index:1450;
    display:flex;flex-direction:column;padding:6px;
    width:min(272px,calc(100vw - 32px));
    background:#0f141b;border-radius:12px;
    box-shadow:0 20px 46px rgba(0,0,0,.72),inset 0 0 0 1px var(--line2);
  }
  .menu button{
    display:flex;align-items:center;text-align:left;border:0;border-radius:8px;
    background:transparent;padding:0 10px;min-height:44px;font-size:14px;
  }
  .menu button:hover{background:rgba(255,255,255,.08)}
  .menu .menu-note{padding:2px 10px 4px;font-size:11px;line-height:1.35;color:#9aa7b9}

  /* ---------- map stage ---------- */
  main{position:relative;flex:1 1 auto;min-height:0;display:block;overflow:hidden}
  #map{position:absolute;inset:0;background:var(--bg);z-index:0}
  .map-chips{
    position:absolute;top:12px;left:12px;z-index:950;
    display:flex;align-items:center;gap:10px;
    width:max-content;max-width:calc(100% - 76px);
  }
  #scope-btn,#legend-btn{
    display:inline-flex;align-items:center;justify-content:center;gap:6px;height:40px;min-height:40px;
    padding:0 12px;border:0;border-radius:8px;
    background:rgba(20,26,35,.97);
    color:#dfe7f2;font-size:12.5px;font-weight:650;letter-spacing:.005em;white-space:nowrap;
    box-shadow:inset 0 0 0 1px var(--line2);
  }
  #scope-btn:hover,#legend-btn:hover{background:rgba(30,39,51,.96);color:#fff}
  #scope-btn svg,#legend-btn svg{display:block;flex:0 0 auto;opacity:.82}
  #scope-btn[data-scope="province"]{
    color:#dcecff;background:rgba(29,53,91,.95);
    box-shadow:inset 0 0 0 1px rgba(105,165,255,.38);
  }
  #legend-panel{
    position:absolute;left:12px;top:62px;z-index:900;display:none;
    width:min(196px,calc(100% - 24px));max-height:220px;overflow-y:auto;overflow-x:hidden;
    overscroll-behavior:contain;
    background:#0f141b;border-radius:12px;padding:10px 12px;
    font-size:11.5px;line-height:1.5;color:var(--ink);
    box-shadow:0 16px 38px rgba(0,0,0,.66),inset 0 0 0 1px var(--line2);
  }
  #legend-panel.open{display:block}
  #legend-panel .lg-i,.legend .lg-i{display:flex;align-items:center;gap:8px;white-space:nowrap}
  #legend-panel i,.legend i{
    display:inline-block;width:10px;height:10px;border-radius:2px;margin:0;flex:0 0 auto;
  }
  .legend-note{margin-top:6px;color:var(--dim);font-size:10.5px;line-height:1.4}
  #legend-panel .legend-note{font-size:10.5px;line-height:1.35;margin-top:5px}
  .sw-out{background:#ff6b6b}
  .sw-back{background:#3ad07d}
  .sw-plan{background:#f5b544}
  .sw-prov{background:rgba(252,165,165,.2);border:1px dashed #fca5a5}
  .sw-provplan{background:#60a5fa}
  .sw-unv{background:rgba(185,140,247,.18);border:1px dashed #b98cf7;border-radius:50%}

  /* The all-clear sentence lives in the drawer handle, where the eye already
     is. Announced, never drawn: a billboard over the middle of a 360px map
     hid the map it was describing. */
  #glance{
    position:absolute;width:1px;height:1px;margin:-1px;padding:0;border:0;overflow:hidden;
    clip-path:inset(50%);white-space:nowrap;
  }
  #reset-toast{
    position:absolute;left:50%;transform:translateX(-50%);z-index:940;
    display:inline-flex;align-items:center;min-height:40px;padding:0 14px;white-space:nowrap;
    background:rgba(17,23,31,.97);color:var(--ink);
    border:0;border-radius:10px;font-weight:650;font-size:12.5px;
    box-shadow:0 10px 26px rgba(0,0,0,.6),inset 0 0 0 1px var(--line2);
  }
  #toast{
    position:absolute;left:50%;bottom:0;z-index:1300;transform:translateX(-50%) translateY(16px);
    max-width:calc(100vw - 32px);padding:8px 14px;text-align:center;
    background:rgba(17,23,31,.97);color:var(--ink);
    border-radius:10px;font-weight:600;font-size:12.5px;
    box-shadow:0 10px 26px rgba(0,0,0,.6);opacity:0;pointer-events:none;
    transition:opacity .22s ease,transform .22s ease;
  }
  #toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
  #pull-ind{
    position:fixed;left:50%;top:6px;transform:translateX(-50%) translateY(-170%);z-index:1300;
    background:rgba(17,23,31,.96);border-radius:10px;padding:7px 14px;
    font-size:12px;font-weight:650;white-space:nowrap;pointer-events:none;
    box-shadow:0 8px 22px rgba(0,0,0,.55);transition:transform .18s ease;
  }
  #pull-ind.show{transform:translateX(-50%) translateY(0)}

  /* ---------- timeline playbar: one balanced 52px slab ---------- */
  #playbar{
    position:absolute;left:12px;right:12px;bottom:12px;z-index:900;overflow:hidden;
    display:flex;align-items:center;gap:2px;padding:4px 6px;
    background:rgba(13,17,23,.98);
    border-radius:10px;box-shadow:inset 0 0 0 1px var(--line2);
  }
  #play-btn,.play-nav{
    flex:0 0 auto;width:40px;height:40px;min-height:40px;padding:0;border:0;border-radius:9px;
    background:transparent;color:var(--ink);display:flex;align-items:center;justify-content:center;
  }
  #play-btn svg,.play-nav svg{display:block}
  #play-btn:hover,.play-nav:hover{background:rgba(255,255,255,.09)}
  #play-btn:active,.play-nav:active{background:rgba(255,255,255,.15)}
  .play-nav:disabled{opacity:.25;cursor:default}
  .play-mid{
    flex:1 1 auto;min-width:0;display:flex;flex-direction:column;justify-content:center;
    gap:2px;padding:0 4px;
  }
  #play-speed{
    flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;
    width:40px;height:40px;min-height:40px;padding:0;margin-left:2px;
    border:0;border-radius:9px;background:rgba(255,255,255,.06);color:#dfe7f2;
    font-size:11.5px;font-weight:750;font-variant-numeric:tabular-nums;white-space:nowrap;
  }
  #play-speed:hover{background:rgba(255,255,255,.12);color:#fff}
  #play-live{
    flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;gap:5px;
    height:40px;min-height:40px;padding:0 11px;margin-left:2px;
    border-radius:9px;border:0;background:rgba(58,208,125,.16);color:#5fe39c;
    font-size:11.5px;font-weight:800;line-height:1;letter-spacing:.03em;white-space:nowrap;
  }
  #play-live .live-dot{
    width:6px;height:6px;border-radius:50%;flex:0 0 auto;background:currentColor;
  }
  #play-live .live-ico{display:none;font-size:12px;line-height:1}
  #play-live.scrubbed{background:rgba(245,181,68,.18);color:#f5b544}
  #play-live.scrubbed .live-dot{display:none}
  #play-live.scrubbed .live-ico{display:inline}
  .play-track-wrap{position:relative;min-width:0;height:28px;display:flex;align-items:center;overflow:visible}
  #play-ticks{
    position:absolute;left:0;right:0;bottom:0;height:7px;display:flex;align-items:flex-end;
    gap:1px;pointer-events:none;opacity:.85;overflow:hidden;max-width:100%;
  }
  .tickb{flex:1 1 0;min-width:0;max-height:7px;border-radius:1px;background:#5d6c82}
  #play-range{
    position:relative;z-index:2;width:100%;min-width:0;height:40px;margin:-4px 0 -8px;padding:0 0 6px;
    -webkit-appearance:none;appearance:none;background:transparent;cursor:pointer;
  }
  #play-range::-webkit-slider-runnable-track{
    height:4px;border-radius:2px;
    background:linear-gradient(to right,#dbe4ef 0 var(--pct,100%),#2b3648 var(--pct,100%) 100%);
  }
  #play-range::-webkit-slider-thumb{
    -webkit-appearance:none;width:18px;height:18px;margin-top:-7px;border-radius:50%;
    background:#fff;box-shadow:0 1px 4px rgba(0,0,0,.6);
  }
  #play-range::-moz-range-track{height:4px;border-radius:2px;background:#2b3648}
  #play-range::-moz-range-progress{height:4px;border-radius:2px;background:#dbe4ef}
  #play-range::-moz-range-thumb{width:16px;height:16px;border:0;border-radius:50%;background:#fff}
  #play-label{
    display:block;height:11px;min-height:11px;line-height:11px;font-size:10px;color:#a4b1c3;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:center;
    font-variant-numeric:tabular-nums;
  }

  /* ---------- drawer: a native sheet with a true-centered grabber ---------- */
  #sheet{
    position:absolute;left:0;right:0;bottom:0;z-index:1000;
    display:flex;flex-direction:column;
    background:#0b0f15;border-top:1px solid var(--line2);
  }
  #sheet::before{
    content:"";position:absolute;left:50%;top:5px;transform:translateX(-50%);
    width:36px;height:3px;border-radius:2px;background:#475569;pointer-events:none;z-index:2;
  }
  .sheetbar{
    display:flex;align-items:center;gap:var(--gap);padding:0 var(--pad);
    height:42px;flex:0 0 auto;border-bottom:1px solid transparent;
  }
  #handle{
    position:relative;flex:1 1 auto;min-width:0;height:42px;min-height:40px;
    display:flex;align-items:center;cursor:grab;touch-action:none;user-select:none;
  }
  #handle:focus-visible{outline-offset:-4px;border-radius:8px}
  #handle::before{
    content:attr(data-sum);display:block;width:100%;padding-top:5px;
    font-size:12px;line-height:16px;color:#aab7c9;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  .rail-label{display:none}
  /* Mode switch: two flat tabs on an ink underline. */
  .seg{display:inline-flex;align-items:center;flex:0 0 auto;height:42px}
  .seg button{
    position:relative;display:inline-flex;align-items:center;justify-content:center;
    min-width:44px;padding:5px 2px 0;height:42px;min-height:40px;border:0;
    background:transparent;color:var(--dim2);font-weight:700;font-size:12.5px;
    letter-spacing:.005em;white-space:nowrap;
  }
  .seg button + button{margin-left:14px}
  .seg button:hover{color:var(--ink)}
  .seg button[aria-pressed="true"],
  .seg button[data-archive-toggle][aria-expanded="true"]{color:var(--ink)}
  .seg button[aria-pressed="true"]::after,
  .seg button[data-archive-toggle][aria-expanded="true"]::after{
    content:"";position:absolute;left:0;right:0;bottom:4px;height:2px;border-radius:2px;
    background:var(--accent);
  }
  body.scheduled .seg button[aria-pressed="true"]::after{background:var(--plan)}
  body.archive-open .seg button[data-mode][aria-pressed="true"]{color:var(--dim2)}
  body.archive-open .seg button[data-mode][aria-pressed="true"]::after{opacity:0}
  body.replaying .seg button[data-mode][aria-pressed="true"]{color:var(--dim2)}
  body.replaying .seg button[data-mode][aria-pressed="true"]::after{opacity:0}
  #archive-toggle svg{display:none;flex:0 0 auto}
  body.replaying #play-live{display:none!important}
  body.archive-open #list{display:none!important}
  body.archive-open #sheet::before{display:none}
  body.replaying #addr-form,body.replaying #addr-result,body.replaying .menu-wrap{display:none!important}
  body.replaying .deck{display:block;background:rgba(245,181,68,.11);border-bottom-color:rgba(245,181,68,.38)}
  body.replaying header.appbar{box-shadow:inset 0 -2px 0 rgba(245,181,68,.55)}
  body.replaying .src.slp i{background:var(--plan)}
  body.replaying .src.slp #s-src-state{color:var(--plan)}
  #list{
    max-height:190px;overflow-y:auto;overscroll-behavior:contain;
    -webkit-overflow-scrolling:touch;scrollbar-width:thin;padding-bottom:8px;
  }
  #sheet.collapsed #list{padding-bottom:0;padding-top:0;overflow-y:hidden}
  .group{
    position:relative;display:flex;align-items:center;gap:8px;
    padding:9px var(--pad) 5px;
    font-size:9.5px;line-height:12px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;
    color:#7f8da1;
  }
  .group .gn{
    font-size:12px;font-weight:650;letter-spacing:0;text-transform:none;color:#c3cede;
    white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  }
  .group .gdot{width:6px;height:6px;border-radius:50%;flex:0 0 auto}
  #list::-webkit-scrollbar{width:5px}
  #list::-webkit-scrollbar-thumb{background:#2e3a49;border-radius:3px}
  .card{
    display:block;width:100%;padding:9px var(--pad) 10px;border:0;
    border-left:3px solid transparent;border-bottom:1px solid var(--line);
    background:transparent;color:var(--ink);text-align:left;cursor:pointer;
  }
  .card:hover{background:rgba(255,255,255,.04)}
  .card.active{background:rgba(77,148,255,.12);border-left-color:#4d94ff}
  .card h2{
    display:flex;align-items:center;gap:8px;margin:0 0 2px;min-width:0;
    font-size:14px;line-height:18px;font-weight:700;letter-spacing:-.005em;
  }
  .card h2 .dot{flex:0 0 auto;margin:0}
  .card .meta{color:#98a5b8;font-size:11.5px;line-height:15px;font-variant-numeric:tabular-nums}
  .card .meta b{color:var(--ink);font-weight:700}
  .dot{display:inline-block;width:8px;height:8px;border-radius:50%}
  .c-f87171{background:#ff6b6b}
  .c-4ade80{background:#3ad07d}
  .c-60a5fa{background:#60a5fa}
  .c-fbbf24{background:#f5b544}
  .c-c084fc{background:#b98cf7}
  .empty{padding:28px 16px;color:var(--dim);text-align:center;font-size:13px}
  #credit{
    display:none;flex:0 0 auto;height:12px;padding:0 12px;text-align:right;
    background:#0b0f15;border-top:1px solid var(--line);
    font-size:10px;line-height:12px;color:#6a788b;pointer-events:none;overflow:hidden;white-space:nowrap;
  }
  /* ---------- feedback dialog ---------- */
  dialog{
    width:min(440px,calc(100vw - 32px));padding:18px;border:0;border-radius:14px;
    background:#0f141b;color:var(--ink);box-shadow:0 26px 70px rgba(0,0,0,.75),inset 0 0 0 1px var(--line2);
  }
  dialog::backdrop{background:rgba(0,0,0,.66)}
  dialog h2{margin:0 0 12px;font-size:15px;font-weight:700;letter-spacing:-.01em}
  dialog textarea{
    width:100%;min-height:104px;padding:10px;border:0;border-radius:10px;
    background:#080c12;color:var(--ink);font:inherit;font-size:14px;resize:vertical;
    box-shadow:inset 0 0 0 1px var(--line2);
  }
  .dialog-actions{display:flex;justify-content:flex-end;gap:var(--gap);margin-top:14px}
  .dialog-actions button{
    min-height:40px;padding:0 16px;border:0;border-radius:10px;
    background:var(--s4);color:var(--ink);font-weight:600;font-size:13px;
  }
  .dialog-actions button.primary{background:var(--accent);color:#fff;font-weight:700}
  #feedback-error{margin:8px 0 0;color:var(--hot);font-size:12.5px}
  @media (max-width:699.98px), (orientation:landscape) and (max-height:520px){
    .menu{position:fixed;left:12px;right:12px;top:auto;margin:0;width:auto;max-width:none}
    #credit{display:block}
    #credit .leaflet-control-attribution{
      background:none!important;color:#6a788b!important;font-size:10px!important;padding:0!important;
    }
    #credit .leaflet-control-attribution a{color:#7d8b9f!important;pointer-events:auto}
    dialog{
      position:fixed;inset:auto 10px 10px 10px;width:auto;max-width:440px;margin:0 auto;
      max-height:calc(100dvh - 130px);overflow-y:auto;padding:14px;border-radius:14px;
    }
    dialog h2{margin-bottom:10px;font-size:14px}
    dialog textarea{min-height:78px}
    .dialog-actions{margin-top:12px}
  }

  /* ---------- leaflet chrome ---------- */
  .leaflet-container{background:var(--bg);font:inherit}
  .leaflet-bar{border:0!important;border-radius:8px!important;overflow:hidden;
    box-shadow:inset 0 0 0 1px var(--line2)!important}
  .leaflet-bar a{
    display:flex!important;align-items:center!important;justify-content:center!important;
    width:40px!important;height:40px!important;line-height:1!important;padding:0!important;
    font-size:17px!important;background:rgba(20,26,35,.97)!important;color:#e2eaf4!important;border:0!important;
  }
  .leaflet-bar a svg{display:block}
  .leaflet-bar a:first-child{border-bottom:1px solid rgba(255,255,255,.1)!important}
  .leaflet-control-attribution{
    background:rgba(10,13,18,.72)!important;color:#8b98a9!important;font-size:10px!important;
    padding:0 4px!important;
  }
  .leaflet-control-attribution a{color:#8b98a9!important}
  .leaflet-top.leaflet-right,.leaflet-bottom{z-index:600!important}
  .leaflet-control-zoom{margin:12px!important}
  .legend{
    background:#0f141b;border-radius:12px;padding:10px 12px;
    font-size:11.5px;line-height:1.6;color:var(--ink);max-width:210px;
    box-shadow:0 12px 30px rgba(0,0,0,.55),inset 0 0 0 1px var(--line2);
  }
  .legend .legend-note{white-space:normal}
  /* One legend per screen: the chip opens the panel everywhere. A second
     corner legend was the baseline's duplicate-control debt. */
  .legend{display:none}
  .leaflet-popup-content-wrapper{
    background:#101620;color:var(--ink);border:0;border-radius:11px;
    box-shadow:0 16px 40px rgba(0,0,0,.7),inset 0 0 0 1px var(--line2);
  }
  .leaflet-popup-content{
    margin:9px 14px 10px;width:min(238px,calc(100vw - 132px))!important;
    max-height:148px;overflow-y:auto;font:12px/1.4 system-ui,sans-serif;
  }
  .leaflet-popup-content b{color:#fff}
  .leaflet-popup-content .pp-area{color:#c7d3e3;font-weight:600}
  .leaflet-popup-content .pp-note{color:#9aa7b9;font-size:11px}
  .leaflet-popup-content .pp-hist{
    display:block;margin-top:5px;padding-top:5px;border-top:1px solid rgba(255,255,255,.1);
    font-size:11px;line-height:1.35;color:#b4c2d4;
  }
  .leaflet-popup-content .pp-hist b{color:#ffe0a3;font-weight:650}
  .leaflet-popup-content .pp-hist-sub{display:block;color:#8a99ad;font-size:10.5px;margin-top:1px}
  .leaflet-popup-tip{background:#101620}
  .leaflet-popup-close-button{
    width:40px!important;height:40px!important;font-size:18px!important;line-height:40px!important;
    color:#a7b3c4!important;
  }
  .me-dot-wrap{background:none;border:0;pointer-events:none}
  .me-dot{
    display:block;width:20px;height:20px;border-radius:50%;
    background:#2f7bff;border:3px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.55);
  }

  /* ===================================================================
     PHONE PORTRAIT (360x580 · 375x553 · 390x664 · 390x844 · 430x932)
     One shell for every one of them. Only the drawer's spare height differs.
     =================================================================== */
  @media (max-width:699.98px){
    header.appbar{
      display:grid;
      grid-template-columns:40px minmax(0,1fr) auto;
      grid-template-rows:auto auto;
      align-items:center;
      column-gap:0;
      padding:2px 0 0;
    }
    .idrow{display:contents}
    #logo-title{
      grid-column:1;grid-row:1;flex:0 0 auto;
      width:40px;height:40px;min-height:40px;margin-left:0;padding-left:var(--pad);
      justify-content:flex-start;gap:0;
    }
    #logo-title .ttl{display:none}
    .logo{width:24px;height:24px}
    .hact{grid-column:3;grid-row:1;margin-right:0;gap:6px}
    #feedback-btn{justify-content:flex-end;padding-right:0}
    #auto{justify-content:flex-start;padding-left:8px}
    #auto::after{right:10px;top:7px}
    .gh-link{display:none}
    .stats{
      grid-column:2;grid-row:1;
      display:grid;grid-template-columns:auto auto auto;justify-content:center;align-items:center;
      padding:0 0 0 18px;
    }
    .stat{padding:0 5px}
    .stat + .stat::before{top:3px;bottom:2px}
    .stat b{font-size:15px;line-height:15px}
    .stat span{font-size:9px;line-height:11px;letter-spacing:.01em}
    .sources{grid-column:1 / -1;grid-row:2;padding:0 var(--pad) 4px}
    .src .lg,.src .md{display:none}
    .src .sm{display:inline}
    .src .cad{display:inline}
    .src .upd-l{display:none}
    .map-chips{top:10px;left:10px;gap:10px}
    #legend-panel{left:10px;top:60px}
    body:has(#addr-result:not([hidden])) header.appbar{padding:1px 0}
    body:has(#addr-result:not([hidden])) .stats{display:none}
    body:has(#addr-result:not([hidden])) .sources{
      grid-column:2;grid-row:1;
      display:grid;grid-template-columns:auto auto;justify-content:center;align-content:center;
      gap:2px 8px;padding:0 0 0 18px;font-size:9.5px;line-height:12px;
    }
    body:has(#addr-result:not([hidden])) .src{white-space:nowrap}
    body:has(#addr-result:not([hidden])) .src.sp{grid-column:1 / -1;grid-row:2}
    body:has(#addr-result:not([hidden])) .src.ts{margin-left:0}
    body:has(#addr-result:not([hidden])) .deck{padding:3px var(--pad) 4px}
    body:has(#addr-result:not([hidden])) .addr-wrap{height:40px;padding:0}
    #addr-result{margin-top:4px;padding:4px 10px 5px}
    .vc-top{margin:0}
    .vc-big{font-size:14.5px;line-height:16.5px}
    .vc-big .vc-sub{font-size:11px;white-space:nowrap}
    .vc-facts{gap:1px 10px;margin-top:1px}
    .vc-facts li{font-size:11px;line-height:13px}
    .vc-note{margin-top:2px;font-size:10px;line-height:12px}
    .vc-hist{margin-top:2px;font-size:10px;line-height:12.5px}
    .vc-act{gap:8px;margin-top:4px}
  }
  @media (max-width:380px){
    .stat{padding:0 4px}
    .stat b{font-size:14.5px;line-height:14px}
    .stat span{font-size:8.5px;line-height:10px;letter-spacing:0}
    .seg button + button{margin-left:10px}
  }
  @media (max-width:360px){
    :root{--pad:10px;--gap:10px}
    #addr-check{width:68px;font-size:12.5px}
    #playbar{left:10px;right:10px}
    .map-chips{left:10px;top:10px;gap:8px}
    #legend-panel{left:10px;top:60px}
    #scope-btn,#legend-btn{padding:0 10px;font-size:12px}
    #play-live{padding:0 9px;font-size:11px}
    .vc-tel{font-size:12px;padding:0 10px}
    .seg button + button{margin-left:6px}
  }
  @media (max-width:359.98px){
    #archive-toggle{min-width:40px;width:40px;padding:0}
    #archive-toggle svg{display:block}
    #archive-toggle .hist-lbl{display:none}
  }
  @media (max-width:340px){
    .stats{padding-left:12px}
    body:has(#addr-result:not([hidden])) .sources{padding-left:12px}
    .stat{padding:0 3px}
    .stat b{font-size:13.5px;line-height:13px}
    .stat span{font-size:8px;line-height:10px;letter-spacing:-.01em}
    .sheetbar{padding:0 8px;gap:6px}
    #handle::before{font-size:11.5px}
  }

  /* ===================================================================
     WIDE: portrait tablet + desktop share ONE crisp single-row header + list rail.
     =================================================================== */
  @media (min-width:700px) and (min-height:521px){
    header.appbar{
      display:flex;align-items:center;gap:12px;padding:0 16px;height:52px;
    }
    .idrow{display:contents}
    #logo-title{order:1;flex:0 0 auto;font-size:15px;min-height:44px}
    #logo-title .ttl-lg{display:none}
    #logo-title .ttl-sm{display:inline}
    .logo{width:23px;height:23px}
    .stats{order:3;flex:0 0 auto;display:flex;justify-content:flex-start;gap:0;padding:0}
    .stat{flex-direction:column;align-items:center;padding:0 10px}
    .stat + .stat::before{top:3px;bottom:3px;left:0}
    .stat b{font-size:15.5px;line-height:16px}
    .stat span{font-size:9px;line-height:11px}
    .sources{
      order:2;flex:1 1 auto;min-width:0;display:grid;grid-template-columns:auto auto;justify-content:start;align-content:center;
      gap:2px 8px;padding:0;font-size:10px;line-height:12px;
    }
    .src{white-space:nowrap}
    .src.sp{grid-column:1 / -1;grid-row:2}
    .src .lg,.src .sm{display:none}
    .src .md,.src .cad{display:inline}
    .src .upd-l{display:none}
    .src.sp .cad::after{content:none}
    .src.ts{margin-left:0}
    .hact{order:4;margin-left:auto;gap:6px}
    .hact > *{width:40px;height:40px}
    .deck{padding:7px 16px 8px}
    #addr-form{max-width:520px}
    #addr-check{width:82px}
    #addr-result{margin-top:8px;max-width:880px;padding:9px 14px}
    .vc-big{font-size:15.5px}
    .vc-facts li{font-size:12px}
    .vc-note{font-size:11.5px}
    main{display:grid;grid-template-columns:var(--rail) minmax(0,1fr);overflow:hidden}
    #map{position:relative;inset:auto;height:100%;grid-column:2;grid-row:1}
    #sheet{
      position:relative;left:auto;right:auto;bottom:auto;
      grid-column:1;grid-row:1;min-height:0;overflow:hidden;
      border-top:0;border-right:1px solid var(--line);
    }
    #sheet::before{display:none}
    #handle{display:none}
    .rail-label{
      display:flex;align-items:center;flex:1 1 auto;min-width:0;
      font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:#7f8da1;
    }
    .sheetbar{height:48px;padding:0 16px;border-bottom-color:var(--line)}
    .seg{align-self:center;height:40px}
    .seg button{height:40px;min-height:40px;padding:0 2px;font-size:12.5px}
    .seg button[aria-pressed="true"]::after,
    .seg button[data-archive-toggle][aria-expanded="true"]::after{bottom:2px}
    #list{flex:1 1 auto;min-height:0;max-height:none!important;padding-bottom:20px}
    .group{position:sticky;top:0;z-index:3;background:#0b0f15;padding:10px 16px 6px}
    .card{padding:10px 16px 11px}
    .card h2{font-size:14.5px}
    .card .meta{font-size:12px}
    #credit{height:16px;line-height:16px;font-size:10.5px;padding:0 16px}
    .map-chips{top:14px;left:calc(var(--rail) + 14px)}
    #map .leaflet-control-zoom{margin:14px!important}
    #legend-panel{left:calc(var(--rail) + 14px);top:64px;width:210px}
    #playbar{left:calc(var(--rail) + 14px);right:14px;bottom:22px}
    #reset-toast{bottom:108px}
  }
  @media (min-width:1024px) and (min-height:521px){
    header.appbar{gap:16px}
    #logo-title .ttl-sm{display:none}
    #logo-title .ttl-lg{display:inline}
    #logo-title{font-size:15.5px}
    .stat{flex-direction:row;align-items:baseline;gap:6px;padding:2px 14px}
    .stat + .stat::before{top:4px;bottom:4px}
    .stat b{font-size:16.5px;line-height:18px}
    .stat span{font-size:9.5px;line-height:12px}
    .sources{display:flex;flex-direction:row;align-items:center;gap:12px}
    .src{white-space:normal}
    .src .md{display:none}
    .src .lg{display:inline}
    .src.sp .cad::after{content:none}
    body.archive-open{--rail:456px}
  }
  /* ===================================================================
     SHORT LANDSCAPE PHONES (844x390): list becomes a side rail; header is one
     balanced 44px bar with actions anchored cleanly at right; verdict shares deck.
     =================================================================== */
  @media (orientation:landscape) and (max-height:520px){
    header.appbar{display:flex;flex-wrap:nowrap;align-items:center;gap:0 10px;padding:0 12px;height:44px}
    .idrow{display:contents}
    #logo-title{order:1;flex:0 0 auto;width:auto;height:auto;font-size:13.5px;min-height:44px;margin-left:0;padding-left:0;justify-content:flex-start;gap:8px}
    #logo-title .ttl-lg{display:none}
    #logo-title .ttl-sm{display:inline}
    .logo{width:20px;height:20px}
    .gh-link{display:none}
    .stats{order:2;flex:0 0 auto;display:flex;gap:0;padding:0 2px}
    .stat{flex-direction:row;align-items:baseline;gap:4px;padding:0 8px;overflow:visible}
    .stat + .stat::before{top:0;bottom:0}
    .stat b{font-size:14px;line-height:15px}
    .stat span{font-size:9px;line-height:11px;letter-spacing:.02em}
    .sources{order:3;display:flex;flex:1 1 auto;justify-content:flex-start;padding:0;font-size:9px;line-height:12px;gap:8px}
    .src .lg,.src .sm{display:none}
    .src .md,.src .cad{display:inline}
    .src .upd-l{display:none}
    .sources .src.ts{margin-left:auto}
    .hact{order:4;flex:0 0 auto;margin-left:auto;margin-right:0;gap:6px}
    .hact > *{width:40px;height:40px}
    #feedback-btn,#auto{justify-content:center;padding:0}
    #auto::after{right:7px;top:7px}
    .deck{
      display:grid;grid-template-columns:minmax(0,300px) minmax(0,1fr);
      grid-template-areas:"addr result";align-items:center;
      column-gap:var(--gap);padding:5px 12px;
    }
    #addr-form{grid-area:addr}
    #addr{height:40px;font-size:14.5px}
    #addr-check{height:40px;width:68px;font-size:12.5px}
    #addr-result{
      grid-area:result;margin:0;padding:5px 10px;display:flex;align-items:center;gap:8px;
    }
    #addr-result .vrow{width:100%}
    #addr-result .vbody{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px}
    #addr-result .vc-top{flex:0 0 auto;margin:0}
    #addr-result .vc-big{flex:0 0 auto;font-size:13px;line-height:16px}
    #addr-result .vc-facts{flex:1 1 160px;margin:0;gap:0 10px}
    #addr-result .vc-facts li{font-size:10.5px;line-height:14px}
    #addr-result .vc-note{
      flex:1 1 100%;margin:0;font-size:10px;line-height:12px;
      white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
    }
    #addr-result .vc-note span{display:inline}
    #addr-result .vc-note span + span::before{content:" · "}
    #addr-result .vc-hist{flex:1 1 100%;margin:0;padding:0;border-left:0;font-size:10px;line-height:13px}
    #addr-result .vc-act{flex:0 0 auto;margin:0;gap:8px}
    #addr-result .vc-tel{flex:0 0 auto;min-height:40px;font-size:11.5px;padding:0 10px}
    #addr-result .vc-act .menu-wrap{flex:0 0 auto}
    #report-btn{width:auto;min-height:40px;font-size:11.5px;padding:0 10px}
    main{display:grid;grid-template-columns:minmax(0,1fr) 280px;overflow:hidden}
    #map{position:relative;inset:auto;height:100%;grid-column:1;grid-row:1}
    #sheet{
      position:relative;left:auto;right:auto;bottom:auto;
      grid-column:2;grid-row:1;min-height:0;overflow:hidden;
      border-top:0;border-left:1px solid var(--line);
    }
    #sheet::before{display:none}
    #handle{display:none}
    .rail-label{
      display:flex;align-items:center;flex:1 1 auto;
      font-size:9.5px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:#7f8da1;
    }
    .sheetbar{height:44px;padding:0 12px}
    .seg{align-self:center;height:40px}
    .seg button{height:40px;min-height:40px;padding:0 2px;font-size:12px}
    .seg button[aria-pressed="true"]::after,
    .seg button[data-archive-toggle][aria-expanded="true"]::after{bottom:3px}
    .seg button + button{margin-left:10px}
    #list{flex:1 1 auto;min-height:0;max-height:none!important;padding-bottom:4px}
    .group{padding:7px 12px 4px}
    .card{padding:7px 12px 8px}
    .card h2{font-size:12.5px;line-height:16px}
    .card .meta{font-size:10.5px;line-height:14px}
    #credit{display:block;height:12px;line-height:12px;padding:0 12px}
    .map-chips{top:10px;left:10px;gap:10px}
    #legend-panel{left:10px;top:58px;width:min(200px,calc(100% - 20px))}
    #playbar{left:10px;right:290px;bottom:10px}
    #play-live{height:40px;min-height:40px;font-size:11px;padding:0 9px}
    #reset-toast{bottom:84px}
  }

  /* ---------- replay banner ---------- */
  .replay-banner{
    display:flex;align-items:center;gap:10px;min-height:40px;
  }
  .rb-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:1px}
  .rb-top{display:flex;align-items:center;flex-wrap:wrap;gap:3px 6px;min-width:0}
  .rb-pill{
    flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;
    padding:2px 6px;border-radius:5px;background:rgba(245,181,68,.22);color:#ffd580;
    font-size:9.5px;font-weight:800;letter-spacing:.07em;text-transform:uppercase;white-space:nowrap;
  }
  .rb-pill::before{content:"";width:5px;height:5px;border-radius:50%;background:var(--plan)}
  .rb-title{
    font-size:12.5px;line-height:15px;font-weight:700;color:var(--ink);min-width:0;
  }
  .rb-meta{
    font-size:11px;line-height:14px;color:#d6c6a5;font-variant-numeric:tabular-nums;
  }
  [data-replay-exit]{
    flex:0 0 auto;min-height:40px;height:40px;min-width:48px;padding:0 12px;border:0;border-radius:9px;
    background:rgba(245,181,68,.24);color:#ffe4ab;font-size:12.5px;font-weight:750;
    display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;
  }
  [data-replay-exit]:hover{background:rgba(245,181,68,.36);color:#fff}
  @media (max-width:430px){
    .re-long{display:none}
    [data-replay-exit]{padding:0 11px}
  }

  /* ---------- archive & vulnerability explorer ---------- */
  #archive-panel{
    display:flex;flex-direction:column;flex:1 1 auto;min-height:0;overflow:hidden;
    background:#0b0f15;
  }
  @media (max-width:699.98px){
    #archive-panel{flex:0 0 auto;height:clamp(268px,49dvh,360px)}
    .arch-bar{padding:2px var(--pad)!important;gap:6px!important}
    .arch-body{padding:5px var(--pad) 10px!important;gap:5px!important}
    .arch-filters{gap:6px!important}
    .arch-kpis{gap:6px!important}
    .arch-kpi{padding:5px 8px!important;border-radius:8px!important}
    .arch-kpi-h{font-size:9.5px!important;margin-bottom:1px!important}
    .arch-kpi-v{font-size:14px!important;line-height:16px!important}
    .arch-kpi-s{margin-top:1px!important;font-size:9.5px!important;line-height:11.5px!important}
    .arch-cov,.arch-trust{font-size:9.5px!important;line-height:12px!important}
    .arch-list{gap:6px!important}
    .arch-storm,.arch-hot{padding:7px 10px!important;gap:2px!important}
    .as-title,.ah-name{font-size:12.5px!important;line-height:16px!important}
    .as-meta,.ah-meta,.as-cta{font-size:11px!important;line-height:14px!important}
  }
  .arch-bar{
    display:flex;align-items:center;flex-wrap:wrap;justify-content:space-between;gap:8px;
    padding:4px var(--pad);border-bottom:1px solid var(--line);flex:0 0 auto;
    background:var(--s2);
  }
  .arch-tabs{display:flex;align-items:center;gap:4px;min-width:0}
  .arch-bar-right{display:flex;align-items:center;gap:4px;margin-left:auto;min-width:0}
  .arch-pills{display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}
  .arch-pill{
    min-height:40px;height:40px;min-width:40px;padding:0 10px;border:0;border-radius:8px;
    background:var(--s3);color:var(--dim);font-size:11.5px;font-weight:650;white-space:nowrap;
    box-shadow:inset 0 0 0 1px var(--line);
  }
  @media (max-width:355.98px){
    .arch-pill{min-width:36px;padding:0 8px}
    [data-archive-tab]{padding:0 9px;min-width:56px}
  }
  [data-archive-tab]{
    min-height:40px;height:40px;min-width:60px;padding:0 10px;border:0;border-radius:8px;
    background:transparent;color:var(--dim);font-size:12.5px;font-weight:700;white-space:nowrap;
  }
  [data-archive-tab]:hover{background:rgba(255,255,255,.05);color:var(--ink)}
  [data-archive-tab][aria-pressed="true"]{background:rgba(77,148,255,.16);color:#dcecff}
  .arch-close{
    flex:0 0 auto;width:40px;height:40px;min-height:40px;padding:0;border:0;border-radius:8px;
    display:inline-flex;align-items:center;justify-content:center;
    background:transparent;color:var(--dim);
  }
  .arch-close:hover{background:rgba(255,255,255,.06);color:var(--ink)}
  .arch-close svg{display:block}
  .arch-body{
    flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;
    -webkit-overflow-scrolling:touch;scrollbar-width:thin;
    padding:10px var(--pad) 14px;display:flex;flex-direction:column;gap:10px;
  }
  .arch-body::-webkit-scrollbar{width:5px}
  .arch-body::-webkit-scrollbar-thumb{background:#2e3a49;border-radius:3px}
  .arch-filters{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
  .arch-cov{
    font-size:10.5px;line-height:13.5px;color:#8e9db1;font-variant-numeric:tabular-nums;
  }
  .arch-cov b{color:#c9d6e7;font-weight:650}
  .arch-trust{
    font-size:10.5px;line-height:13.5px;color:var(--dim2);
  }
  .arch-kpi-u{font-size:11px;font-weight:600;color:var(--dim)}
  .arch-pill:hover{color:var(--ink);background:var(--s4)}
  .arch-pill[aria-pressed="true"]{
    background:rgba(77,148,255,.18);color:#dcecff;
    box-shadow:inset 0 0 0 1px rgba(105,165,255,.4);
  }
  .arch-kpis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
  @media (max-width:340px){.arch-kpis{grid-template-columns:minmax(0,1fr)}}
  .arch-kpi{
    padding:9px 10px;border-radius:10px;background:var(--s2);
    box-shadow:inset 0 0 0 1px var(--line);min-width:0;
  }
  .arch-kpi-h{
    display:flex;align-items:center;gap:6px;font-size:10px;font-weight:800;
    letter-spacing:.07em;text-transform:uppercase;color:var(--dim);margin-bottom:4px;
  }
  .arch-kpi-h i{width:6px;height:6px;border-radius:50%;flex:0 0 auto}
  .arch-kpi-v{
    font-size:16px;line-height:20px;font-weight:750;font-variant-numeric:tabular-nums;color:var(--ink);
  }
  .arch-kpi-s{
    margin-top:2px;font-size:11px;line-height:14px;color:var(--dim);font-variant-numeric:tabular-nums;
  }
  .arch-causes{
    padding:8px 10px;border-radius:10px;background:var(--s2);
    box-shadow:inset 0 0 0 1px var(--line);display:flex;flex-direction:column;gap:6px;
  }
  .arch-sec{
    font-size:10px;font-weight:800;letter-spacing:.09em;text-transform:uppercase;color:#7f8da1;
  }
  .cause-list{display:flex;flex-direction:column;gap:5px}
  .cause-row{display:flex;flex-direction:column;gap:2px}
  .cause-top{
    display:flex;align-items:baseline;justify-content:space-between;gap:8px;
    font-size:12px;line-height:15px;font-variant-numeric:tabular-nums;
  }
  .cause-top b{color:var(--ink);font-weight:650}
  .cause-top span{color:var(--dim);font-size:11px}
  .cause-bar{height:4px;border-radius:2px;background:rgba(255,255,255,.07);overflow:hidden}
  .cause-fill{height:100%;border-radius:2px;background:var(--blue)}
  .arch-list{display:flex;flex-direction:column;gap:8px}
  .arch-storm,.arch-hot{
    display:flex;flex-direction:column;align-items:stretch;gap:4px;width:100%;min-height:44px;
    padding:10px 12px;border:0;border-radius:10px;background:var(--s2);color:var(--ink);text-align:left;
    box-shadow:inset 0 0 0 1px var(--line);
  }
  .arch-storm:hover,.arch-hot:hover{background:var(--s3);box-shadow:inset 0 0 0 1px var(--line2)}
  .arch-hot.active{background:rgba(245,181,68,.12);box-shadow:inset 0 0 0 1px rgba(245,181,68,.45)}
  .as-top,.ah-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
  .as-title,.ah-name{font-size:13.5px;line-height:18px;font-weight:700;color:var(--ink);min-width:0}
  .as-sev{
    flex:0 0 auto;padding:2px 6px;border-radius:5px;font-size:9.5px;font-weight:800;
    letter-spacing:.06em;text-transform:uppercase;
  }
  .sev-single{background:rgba(58,208,125,.16);color:#7ceaa9}
  .sev-major{background:rgba(255,107,107,.2);color:#ff9494}
  .sev-moderate{background:rgba(245,181,68,.2);color:#ffd580}
  .sev-minor{background:rgba(77,148,255,.18);color:#9cc4ff}
  .as-meta,.ah-meta{font-size:11.5px;line-height:15px;color:#9aa8bc;font-variant-numeric:tabular-nums}
  .as-meta b,.ah-meta b{color:var(--ink);font-weight:650}
  .as-cta{
    display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:2px;
    font-size:11.5px;font-weight:700;color:#8cb8ff;
  }
  .ah-rank{
    flex:0 0 auto;font-size:11px;font-weight:800;color:var(--plan);font-variant-numeric:tabular-nums;
  }
  .ah-code{font-size:11px;color:var(--dim2);font-weight:500}
  .arch-empty{
    padding:20px 12px;border-radius:10px;background:var(--s2);color:var(--dim);
    text-align:center;font-size:12.5px;line-height:1.45;
  }
  .sw-focus{background:rgba(245,181,68,.3);border:1.5px solid #f5b544}
  .w-100{width:100%}
</style>
</head>
<body>
<header class="appbar">
  <div class="idrow">
    <h1 id="logo-title" title="Refresh live data" role="button" tabindex="0" aria-label="Saskatchewan Outages — refresh"><svg class="logo" viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="10" fill="#14532d"/><path d="M6 34 Q24 20 42 34" stroke="#fbbf24" stroke-width="3" fill="none"/><path d="M10 34v-8M18 34V22M26 34V20M34 34v-9M40 34v-6" stroke="#e6edf3" stroke-width="2"/><path d="M24 6 l3 7 h-6 z" fill="#fde68a"/><path d="M24 13v7" stroke="#fde68a" stroke-width="2"/></svg><span class="ttl ttl-lg">Saskatchewan Outages</span><span class="ttl ttl-sm">SK Outages</span></h1>
    <div class="hact">
      <a href="https://github.com/pauljones0/saskatoon-outage-map" target="_blank" rel="noopener" title="Source code on GitHub" aria-label="Source code on GitHub" class="gh-link"><svg width="18" height="18" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg></a>
      <button id="feedback-btn" type="button" title="Suggest an improvement" aria-label="Suggest an improvement"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.5 8.5 0 0 1-3.8-.9L3 21l1.9-5.7a8.5 8.5 0 1 1 16.1-3.8z"/></svg></button>
      <button id="auto" type="button" aria-pressed="true" title="Auto-update on — tap to pause" aria-label="Auto-update on, tap to pause"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v5h-5"/></svg></button>
    </div>
  </div>
  <div class="stats">
    <div class="stat"><b id="s-outages">–</b><span id="s-outages-l">outages</span></div>
    <div class="stat hot"><b id="s-still">–</b><span id="s-still-l">without power</span></div>
    <div class="stat"><b id="s-affected">–</b><span id="s-affected-l">affected</span></div>
  </div>
  <div class="sources">
    <span class="src slp"><i aria-hidden="true"></i><span class="lg">Saskatoon Light &amp; Power</span><span class="md">Saskatoon L&amp;P</span><span class="sm">SL&amp;P</span> · <span id="s-src-state">live</span></span>
    <span class="src sp"><i aria-hidden="true"></i>SaskPower · <b id="s-prov-n">–</b> <span id="s-prov-u">areas</span><span class="cad"> · 2–3 h</span></span>
    <span class="src ts" id="src-age"><span class="upd-l">updated&nbsp;</span><span id="updated" role="status" aria-live="off">–</span></span>
  </div>
</header>
<section class="deck" aria-label="Check your address">
  <form id="addr-form">
    <div class="addr-wrap">
      <button type="button" id="addr-locate" title="Use my location" aria-label="Use my location">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>
      </button>
      <input id="addr" type="search" aria-label="Enter your address" placeholder="Address or place" autocomplete="off" autocapitalize="words" spellcheck="false" enterkeyhint="search" role="combobox" aria-expanded="false" aria-controls="addr-suggest" aria-autocomplete="list">
      <button type="button" id="addr-clear" hidden aria-label="Clear address" title="Clear"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      <button type="submit" id="addr-check">Check</button>
      <div id="addr-suggest" hidden role="listbox" aria-label="Address suggestions"></div>
    </div>
  </form>
  <div id="replay-banner" class="replay-banner" data-replay-banner hidden role="region" aria-label="Historical storm replay">
    <div class="rb-main">
      <div class="rb-top"><span class="rb-pill">Replay</span><span class="rb-title" id="rb-title">Historical storm</span></div>
      <div class="rb-meta" id="rb-meta"></div>
    </div>
    <button type="button" id="replay-exit" data-replay-exit aria-label="Exit historical replay and return to live map">Exit<span class="re-long"> replay</span></button>
  </div>
  <div id="addr-result" hidden role="status" aria-live="polite"></div>
  <div class="menu-wrap">
    <button id="report-btn" type="button" hidden aria-haspopup="menu" aria-expanded="false" aria-label="Report power on or off here"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 21V3.5"/><path d="M6.5 4.6h11v7.4h-11z"/></svg><span class="rlabel">Report</span></button>
    <div class="menu" id="report-menu" hidden role="menu" aria-label="Report power state">
      <button data-report="out" type="button" role="menuitem">Power is OFF here</button>
      <button data-report="back" type="button" role="menuitem">Power is ON here</button>
      <div class="menu-note" id="report-note">Uses your location, or the address you checked.</div>
    </div>
  </div>
</section>
<main>
  <section id="map" aria-label="Outage map"></section>
  <div class="map-chips">
    <button id="legend-btn" type="button" aria-expanded="false" aria-controls="legend-panel"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>Legend</button>
    <button id="scope-btn" type="button" data-scope="city" aria-pressed="false"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2zM9 4v14M15 6v14"/></svg><span>City</span></button>
  </div>
  <div id="legend-panel" role="note" aria-label="Map legend"></div>
  <div id="glance" hidden role="status" aria-live="polite"></div>
  <div id="playbar" hidden>
    <button id="play-prev" class="play-nav" type="button" aria-label="Previous change"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 5h2.5v14H5zM19 5v14L8.5 12z"/></svg></button>
    <button id="play-btn" type="button" aria-label="Play timeline"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.5 5.5v13l10.5-6.5z"/></svg></button>
    <button id="play-next" class="play-nav" type="button" aria-label="Next change"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M16.5 5H19v14h-2.5zM5 5v14l10.5-7z"/></svg></button>
    <div class="play-mid">
      <div class="play-track-wrap"><input id="play-range" type="range" min="0" max="100" value="100" aria-label="Timeline"><div id="play-ticks" aria-hidden="true"></div></div>
      <span id="play-label"></span>
    </div>
    <button id="play-speed" type="button" hidden aria-label="Playback speed 1x">1×</button>
    <button id="play-live" type="button" aria-label="Live"><span class="live-dot" aria-hidden="true"></span><span class="live-ico" aria-hidden="true">↺</span><span>Live</span></button>
  </div>
  <button id="reset-toast" type="button" hidden>⌖ Back to outages</button>
  <div id="sheet">
    <div class="sheetbar">
      <div id="handle" role="button" tabindex="0" aria-label="Resize outage list" aria-expanded="true"></div>
      <span class="rail-label">Outages</span>
      <div class="seg" role="group" aria-label="Which outages to show">
        <button data-mode="current" aria-pressed="true" aria-label="Current outages">Now</button>
        <button data-mode="scheduled" aria-pressed="false" aria-label="Scheduled outages">Planned</button>
        <button type="button" id="archive-toggle" data-archive-toggle aria-expanded="false" aria-controls="archive-panel" aria-label="Historical outages and storm archive" title="History"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/></svg><span class="hist-lbl">History</span></button>
      </div>
    </div>
    <section id="archive-panel" data-archive-panel hidden aria-label="Historical outages and vulnerability explorer">
      <div class="arch-bar">
        <div class="arch-tabs" role="tablist" aria-label="Archive views">
          <button type="button" role="tab" data-archive-tab="storms" aria-selected="true" aria-pressed="true">Events</button>
          <button type="button" role="tab" data-archive-tab="hotspots" aria-selected="false" aria-pressed="false">Hotspots</button>
        </div>
        <div class="arch-bar-right">
          <div class="arch-pills" role="group" aria-label="Archive time window">
            <button type="button" class="arch-pill" data-arch-days="7" aria-pressed="false">7d</button>
            <button type="button" class="arch-pill" data-arch-days="30" aria-pressed="false">30d</button>
            <button type="button" class="arch-pill" data-arch-days="all" aria-pressed="true">All</button>
          </div>
          <button type="button" id="archive-close" class="arch-close" aria-label="Close archive explorer" title="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
          </button>
        </div>
      </div>
      <div class="arch-body" id="arch-body"></div>
    </section>
    <section id="list" aria-label="Outage list"></section>
    <div id="credit"></div>
  </div>
</main>
<dialog id="feedback-dialog" aria-label="Send feedback">
  <form id="feedback-form">
    <h2>How could this map be better?</h2>
    <textarea id="feedback-text" rows="4" maxlength="1000" aria-label="Your feedback" placeholder="What confused you, what's missing, what broke…"></textarea>
    <p id="feedback-error" hidden role="alert"></p>
    <div class="dialog-actions">
      <button type="button" id="feedback-cancel">Cancel</button>
      <button type="submit" class="primary">Send feedback</button>
    </div>
  </form>
</dialog>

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
{
  const zIn = document.querySelector(".leaflet-control-zoom-in");
  const zOut = document.querySelector(".leaflet-control-zoom-out");
  if (zIn) zIn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  if (zOut) zOut.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>';
}
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
  { attribution:"Esri, HERE, Garmin, OpenStreetMap contributors", maxZoom:16 }).addTo(map);
L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
  { maxZoom:16 }).addTo(map);

// One breakpoint, one source of truth: the overlay/drawer shell (same query
// as the CSS) instead of a bare width check that melted 844x390 landscape.
const MQ_COMPACT = window.matchMedia("(max-width:699.98px), (orientation:landscape) and (max-height:520px)");
// Short-landscape phones carry a right-hand list rail, not a bottom drawer:
// same query the CSS rail uses, so pixels and behaviour never disagree.
const MQ_RAIL = window.matchMedia("(orientation:landscape) and (max-height:520px)");
const MQ_NARROW = window.matchMedia("(max-width:389.98px)");
function isRail(){ return MQ_RAIL.matches; }
function isCompact(){ return MQ_COMPACT.matches && !MQ_RAIL.matches; }

// Leaflet caches its container size. The verdict card, the playbar and the
// drawer all move the map's top/bottom edge, so framing computed after one of
// those changes used a stale size and centred points tens of pixels off (a
// checked address could end up under the playbar).
if (window.ResizeObserver){
  let _lastW = 0, _lastH = 0;
  new ResizeObserver((entries) => {
    const r = entries[0].contentRect;
    const w = Math.round(r.width), h = Math.round(r.height);
    if (w === _lastW && h === _lastH) return;
    _lastW = w; _lastH = h;
    map.invalidateSize({ pan: false });
  }).observe(map.getContainer());
}

// Every camera move pads for what actually covers the map right now: the
// floating chips on top, and in the overlay shell the bottom drawer at its
// CURRENT height (peek/collapsed/expanded/dragged) plus the playbar above it.
// Measuring live rects, never a fixed viewport percentage.
function cameraPadding(extra = 14){
  const mr = map.getContainer().getBoundingClientRect();
  let top = extra, bottom = extra;
  // Anything floating over the top of the map (framing + legend chips, and
  // the mode pill on wide layouts) must never end up on top of a polygon or
  // a popup: pad the fit by its measured bottom edge.
  const chips = document.querySelector(".map-chips");
  if (chips){ const r = chips.getBoundingClientRect();
    if (r.bottom > mr.top && r.top < mr.bottom) top = Math.max(top, r.bottom - mr.top + extra); }
  const bar = document.getElementById("playbar");
  const barVisible = bar && !bar.hidden && bar.getBoundingClientRect().height > 0;
  if (isCompact()){
    const sheetEl = document.getElementById("sheet");
    const sr = sheetEl.getBoundingClientRect();
    // Cover = topmost edge of drawer/playbar stack, measured live: the
    // playbar rides just above the sheet, but during a drag its position can
    // be a frame stale.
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
// Popup framing is computed, never delegated to Leaflet's autopan: autopan
// skips itself while a fit animation is in flight, which is exactly how a
// popup ends up under the header chips or on the playbar. Each popup is
// measured, clamped to the free strip, and the map is nudged once.
const POPUP_OPTS = { autoPan: false, maxWidth: 262, minWidth: 190 };
function popupFreeStrip(el){
  const mr = map.getContainer().getBoundingClientRect();
  const box = el.getBoundingClientRect();
  const overlaps = (a, b) => a.left < b.right && a.right > b.left;
  let top = mr.top + 12;
  for (const sel of [".map-chips", ".leaflet-control-zoom"]){
    const c = document.querySelector(sel);
    if (!c) continue;
    const cr = c.getBoundingClientRect();
    if (cr.bottom > mr.top && cr.top < mr.bottom && overlaps(cr, box))
      top = Math.max(top, cr.bottom + 8);
  }
  const bottom = Math.min(mr.bottom, bottomStackTop()) - 10;
  return { top, bottom, height: bottom - top };
}
map.on("popupopen", (e) => {
  markProgrammaticMove(); // autopan is ours, not user navigation
  const place = () => {
    const el = e.popup.getElement();
    if (!el || !e.popup._map) return;
    let strip = popupFreeStrip(el);
    if (strip.height < 74) return;
    const content = el.querySelector(".leaflet-popup-content");
    if (content){
      // Shrink (and scroll) rather than overflow the chrome that is always on
      // screen — the headline stays visible.
      const chrome = Math.max(26, el.getBoundingClientRect().height - content.offsetHeight);
      const want = Math.max(56, Math.round(strip.height - chrome - 8));
      content.style.maxHeight = Math.min(190, want) + "px";
      strip = popupFreeStrip(el);
    }
    const mapR = map.getContainer().getBoundingClientRect();
    const r = el.getBoundingClientRect();
    let move = 0; // positive: nudge the box up
    if (r.bottom > strip.bottom) move = r.bottom - strip.bottom;
    if (r.top - move < strip.top) move = r.top - strip.top;
    // Horizontal clamp: a polygon near either edge opened its popup half off
    // the glass because only dy was ever corrected. Both axes, one nudge.
    const edge = 10;
    let moveX = 0; // positive: nudge the box left
    if (r.right > mapR.right - edge) moveX = r.right - (mapR.right - edge);
    else if (r.left < mapR.left + edge) moveX = r.left - (mapR.left + edge);
    const needY = Math.abs(move) >= 1 && Math.abs(move) < strip.height + 120;
    const needX = Math.abs(moveX) >= 1 && Math.abs(moveX) < mapR.width - 60;
    if (needY || needX){
      markProgrammaticMove();
      map.panBy([needX ? -Math.round(moveX) : 0, needY ? Math.round(move) : 0], { animate: false });
    }
  };
  place();
  [90, 380].forEach(ms => setTimeout(place, ms));
});
// Open a popup only after the framing move has landed, so Leaflet's autopan
// measures a settled map instead of skipping itself mid-animation.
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
  ["sw-out", "Still out · city"],
  ["sw-back", "Restored (timeline)"],
  ["sw-plan", "Planned / scheduled"],
  ["sw-prov", "SaskPower area"],
  ["sw-provplan", "SaskPower planned"],
  ["sw-unv", "Reported (unverified)"],
];
const LEGEND_HTML = LEGEND_ITEMS.map(([c, t]) =>
    '<div class="lg-i"><i class="' + c + '"></i>' + t + "</div>").join("") +
  '<div class="legend-note">SaskPower: regional, every 2–3 h. Areas under 25 customers may not show.</div>' +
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
// The panel is sized from real geometry, not a guessed max-height: it must
// stop above the playbar/drawer stack at every rotation and every playbar
// state, or it slides underneath them.
function fitLegendPanel(){
  if (!legendPanel.classList.contains("open")) return;
  const mr = map.getContainer().getBoundingClientRect();
  const pr = legendPanel.getBoundingClientRect();
  const bar = document.getElementById("playbar");
  let limit = mr.bottom;
  if (bar && !bar.hidden && bar.getBoundingClientRect().height > 0)
    limit = Math.min(limit, bar.getBoundingClientRect().top);
  const sheetEl = document.getElementById("sheet");
  const sr = sheetEl.getBoundingClientRect();
  if (sr.top > mr.top + 40) limit = Math.min(limit, sr.top);
  // Cap by the room above the bottom stack and by a readable height: the
  // panel is a reference, the map is the product.
  const room = Math.max(96, limit - pr.top - 10);
  // The panel is deliberately narrow enough to leave the map's centre clear, so
  // it can use nearly all the vertical room: no half-clipped bottom line.
  legendPanel.style.maxHeight = Math.round(Math.min(room, 340)) + "px";
}
function setLegendOpen(open, restoreFocus){
  legendPanel.classList.toggle("open", open);
  legendBtn.setAttribute("aria-expanded", String(open));
  const glance = document.getElementById("glance");
  if (glance) glance.style.visibility = open ? "hidden" : "";
  if (open) fitLegendPanel();
  // Escape closes the panel, so focus returns to the chip that opened it:
  // leaving it on <body> loses the keyboard user's place entirely.
  if (!open && restoreFocus && legendBtn.offsetParent) legendBtn.focus();
}
// Minimal stats UI: one cached /stats fetch fills the legend line in both
// the desktop control and the mobile panel. No drawer space spent on it.
fetch("/outages/stats").then(r => r.ok ? r.json() : null).then(st => {
  if (!st || st.medianDurationMin == null || !st.restoredCases) return;
  const m = st.medianDurationMin;
  const dur = m >= 60 ? Math.floor(m/60) + "h" + (m%60 ? " " + (m%60) + "m" : "") : m + "m";
  let txt = "Typical restore: " + dur + " · " + st.restoredCases +
    (st.restoredCases === 1 ? " restored case" : " restored cases") + " archived";
  if (st.odds && st.last24 && st.last24.cases){
    const p1 = (v) => (Math.round(Number(v) * 10) / 10).toFixed(1);
    txt += ". Last 24h touched ~" + p1(st.odds.pctAffectedLast24) +
      "% of Saskatoon Light & Power customers; ~" + p1(st.odds.pctHavePowerNow) + "% have power now.";
  }
  document.querySelectorAll(".stats-note").forEach(el => { el.textContent = txt; el.hidden = false; });
}).catch(() => {});
legendBtn.onclick = (e) => {
  e.stopPropagation();
  setLegendOpen(!legendPanel.classList.contains("open"));
};
document.addEventListener("click", (e) => {
  if (legendPanel.classList.contains("open") && !legendPanel.contains(e.target))
    setLegendOpen(false);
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
const _svgRenderer = L.svg();
let chronoLayer = L.layerGroup(), chronoActive = false;
let hotspotLayer = L.layerGroup();
let archiveOpen = false, replayActive = false, replaySeq = 0;
let replayStorm = null, replayData = null, replayTimeline = [];
const archiveSummaryCache = new Map();
const archiveHotspotCache = new Map();
let histAugmentData = null, histAugmentSig = "", histCityByArea = new Map(), histSpByRegion = new Map(), histAugmentAt = 0, histAugmentPromise = null;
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
  return isNaN(d) ? esc(String(s)) : _fmtTimeFmt.format(d);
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
// Current view = current state only: TYPE=1 rings are the restored portion of
// a partially-restored case (changed green); they belong to the chronological
// view only, never Current. Fall back to all rings if no still-out ring exists.
function currentPairs(c){
  const pairs = ringPairs(c);
  if (mode !== "current" || c.curCust <= 0) return pairs;
  const cur = pairs.filter(p => p.t !== "1");
  return cur.length ? cur : pairs;
}
// City feed TYPE codes: a case can carry a restored "pocket" ring beside its
// still-out ring. But a case with a single ring is simply out while it has
// customers out — the pocket reading only applies when a separate TYPE=2
// (still-out) ring exists in the same case. Reading it the other way painted
// every live outage green.
function hasPocketRing(c){ return ringPairs(c).some(p => p.t === "2"); }
function ringLook(c, t){
  if (t === "1" && hasPocketRing(c)) return { color: "#4ade80", out: false };
  return { color: t === "2" ? "#f87171" : colorOf(c), out: isOut(c) };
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
          const sh = shapes.get(c.serial);
          if (sh && areaCache[areaKey(c)]){
            const popHtml = cityPopupHtml(c);
            if (sh.eachLayer) sh.eachLayer(l => l.setPopupContent && l.setPopupContent(popHtml));
            else if (sh.setPopupContent) sh.setPopupContent(popHtml);
          }
          if (chronoActive) refreshChronoCards(timeline[+document.getElementById("play-range").value]?.t ?? Date.now());
        }
      } catch {}
      await new Promise(r2 => setTimeout(r2, 120));
    }
  })();
}
function cityPopupHtml(c){
  const isSched = c.status === "scheduled" || c.status === "planned";
  const hist = mode === "current" && !isSched && isOut(c) ? histCityMatch(c) : null;
  const hHtml = hist ? histCityContext(c, hist, "popup") : "";
  return "<b>" + headlinePopup(c) + "</b>" + (areaCache[areaKey(c)] ? "<br>" + esc(areaCache[areaKey(c)]) : "") + (isSched
    ? "<br>Starts " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
      "<br>Ends " + fmtTime(c.restoreTime) +
      "<br><b>" + c.initCust.toLocaleString() + "</b> homes affected"
    : "<br>Out since " + fmtTime(c.outTime) + " (" + ago(c.outTime) + ")" +
      (c.initCust > c.curCust ? "<br><b>" + c.curCust.toLocaleString() + "</b> still out of " + c.initCust.toLocaleString() + " affected" : "") +
      (c.restoreTime ? "<br>Est. restore: " + fmtTime(c.restoreTime) : "<br>No restore estimate yet")) +
    (c.cause && c.cause.toLowerCase() !== "unknown" ? "<br>Cause: " + esc(c.cause) : "") +
    (c.message ? "<br>" + esc(c.message) : "") +
    (hHtml ? '<span class="pp-hist">' + hHtml + "</span>" : "");
}
function provPopupHtml(o, planned){
  const ps = planned ? plannedSummary(o) : null;
  const hist = !planned && mode === "current" ? histSpMatch(o.region) : null;
  const hHtml = hist ? histSpContext(hist, "popup") : "";
  return "<b>" + esc(o.region) + "</b>" + (ps ? " · " + ps.homes + " homes<br>" + ps.meta
    : "<br>" + esc(fmtNums(o.latest))) +
    "<br><i>SaskPower, updated " + esc(o.updated) + "</i>" +
    (hHtml ? '<span class="pp-hist">' + hHtml + "</span>" : "");
}
async function loadProvince(fly){
  const seq = ++provinceSeq, modeAtStart = mode;
  let d;
  try { const r = await fetch("/outages/province"); if (!r.ok) throw 0; d = await r.json(); }
  catch { showToast("⚠️ Couldn't load SaskPower areas — try again"); return; }
  if (seq !== provinceSeq || modeAtStart !== mode || replayActive) return; // stale mode switch or replay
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
    const provPoly = L.polygon(poly, { pane:"provincePane", color: planned ? "#60a5fa" : "#fca5a5", weight: planned ? 2 : 1.5,
      dashArray:"6 4", opacity: planned ? .95 : .8, fillColor: planned ? "#60a5fa" : "#f87171", fillOpacity: planned ? .22 : .13 });
    provPoly._baseFill = planned ? .22 : .13; provPoly._region = o.region; provPoly._outage = o; provPoly._planned = planned;
    provPoly
      .bindPopup(provPopupHtml(o, planned), POPUP_OPTS)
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
  provinceLayer.eachLayer(l => l.setStyle && l.setStyle({ fillOpacity: map.getZoom() >= 14 ? Math.min(.10, l._baseFill ?? .13) : (l._baseFill ?? .13) }));
  if (!chronoActive) provinceLayer.addTo(map);
  if (fly && bounds.length) flyCamera(bounds);
  if (fly) showToast(active + " SaskPower areas out across Saskatchewan");
  updateHeaderCounts(); appendProvinceCards(); tryFit();
}
let _loadInFlight = null, _loadFails = 0;
function indexHistAugment(d){
  if (!d || d.available === false) return;
  histAugmentData = d;
  const cMap = new Map(), sMap = new Map();
  for (const h of d.cityAreas || []){
    const k = String(h.area || "").trim().toLowerCase();
    const rawAvg = h.avgRestoreMin != null ? h.avgRestoreMin : h.medianRestoreMin;
    const cnt = h.restoredCount != null ? h.restoredCount : (h.outages || 0);
    if (k && rawAvg != null && Number.isFinite(+rawAvg) && cnt >= 1){
      const avgMin = Math.round(+rawAvg);
      cMap.set(k, {
        avgMin, mins: avgMin,
        medMin: h.medianRestoreMin != null ? Math.round(+h.medianRestoreMin) : null,
        p90Min: h.p90RestoreMin != null ? Math.round(+h.p90RestoreMin) : null,
        count: cnt, topCause: h.topCause || "", lastTs: h.lastOutageTs || null,
        lat: h.lat, lng: h.lng,
      });
    }
  }
  for (const sp of d.saskPowerRegions || []){
    const k = String(sp.region || "").trim().toLowerCase();
    const rawAvg = sp.avgDurationMin != null ? sp.avgDurationMin : sp.medianDurationMin;
    const cnt = sp.completedCount != null ? sp.completedCount : (sp.incidents || 0);
    if (k && rawAvg != null && Number.isFinite(+rawAvg) && cnt >= 1){
      const avgMin = Math.round(+rawAvg);
      sMap.set(k, {
        avgMin, mins: avgMin,
        medMin: sp.medianDurationMin != null ? Math.round(+sp.medianDurationMin) : null,
        p90Min: sp.p90DurationMin != null ? Math.round(+sp.p90DurationMin) : null,
        count: cnt,
        updIntMin: sp.avgUpdateIntervalMin != null ? Math.round(+sp.avgUpdateIntervalMin) : null,
        updPerInc: sp.avgUpdatesPerIncident != null ? sp.avgUpdatesPerIncident : null,
        lastTs: sp.lastIncidentTs || null,
      });
    }
  }
  histCityByArea = cMap; histSpByRegion = sMap;
  histAugmentSig = String(d.fetchedAt || Date.now()) + ":" + cMap.size + ":" + sMap.size;
}
function histCityMatch(c){
  if (!c || !histCityByArea.size) return null;
  const k = String(c.desc || "").trim().toLowerCase();
  if (k && histCityByArea.has(k)) return histCityByArea.get(k);
  // Only fall back to <350m proximity if feeder desc was absent
  if (!k && Number.isFinite(c.lat) && Number.isFinite(c.lng)){
    const cos = Math.cos(c.lat * Math.PI / 180);
    let best = null, bestKm = 0.35;
    for (const h of histCityByArea.values()){
      if (!Number.isFinite(h.lat) || !Number.isFinite(h.lng)) continue;
      const km = Math.hypot((h.lat - c.lat) * 111, (h.lng - c.lng) * 111 * cos);
      if (km < bestKm){ bestKm = km; best = h; }
    }
    return best;
  }
  return null;
}
function histSpMatch(region){
  if (!region || !histSpByRegion.size) return null;
  return histSpByRegion.get(String(region).trim().toLowerCase()) || null;
}
function histElapsedMin(c){
  if (!c || !c.outTime) return null;
  const outT = parseCityTime(c.outTime).getTime();
  if (!Number.isFinite(outT)) return null;
  const m = Math.round((Date.now() - outT) / 60000);
  return m >= 0 ? m : null;
}
function etaLeftMin(c){
  if (!c || !c.restoreTime) return null;
  const rt = parseCityTime(c.restoreTime).getTime();
  if (!Number.isFinite(rt)) return null;
  const m = Math.round((rt - Date.now()) / 60000);
  return m >= 5 && m < 2880 ? m : null;
}
function histSampleConf(count){
  return count === 1 ? "1 past · single sample"
    : count <= 3 ? count + " past · small sample"
    : count + " past";
}
function histCityContext(c, h, surface){
  const avgTxt = fmtDurMin(h.avgMin);
  const p90Good = h.p90Min && h.p90Min > h.avgMin + 20 ? fmtDurMin(h.p90Min) : "";
  const elapsed = histElapsedMin(c);
  const hasEta = !!c.restoreTime;
  const pastWord = h.count === 1 ? "1 past" : h.count + " past";
  if (hasEta){
    if (surface === "verdict"){
      return "<b>Past here</b> avg ~" + esc(avgTxt) + " total" +
        (p90Good ? " · 9 in 10 &le; " + esc(p90Good) : "") +
        " (" + pastWord + ", not ETA)";
    }
    if (surface === "card"){
      return "Area avg ~<b>" + esc(avgTxt) + "</b> total (" + pastWord + ")";
    }
    const subParts = [];
    if (p90Good) subParts.push("9 in 10 &le; " + esc(p90Good));
    subParts.push(esc(histSampleConf(h.count)), "not a live ETA");
    return "<b>Past outages here:</b> avg ~" + esc(avgTxt) + " total" +
      (h.medMin && Math.abs(h.medMin - h.avgMin) >= 15 ? " (typical " + esc(fmtDurMin(h.medMin)) + ")" : "") +
      '<span class="pp-hist-sub">' + subParts.join(" · ") + "</span>";
  }
  if (elapsed !== null && elapsed < h.avgMin - 10){
    const rem = Math.max(15, Math.round((h.avgMin - elapsed) / 5) * 5);
    const remTxt = fmtDurMin(rem);
    if (surface === "verdict"){
      return "<b>Past here</b> avg ~" + esc(avgTxt) + " total (~" + esc(remTxt) + " left at past pace · " + pastWord + " · not an ETA)";
    }
    if (surface === "card"){
      return "Area avg ~<b>" + esc(avgTxt) + "</b> total (~" + esc(remTxt) + " left if typical · " + pastWord + ")";
    }
    const subParts = [];
    if (h.medMin) subParts.push("Typical " + esc(fmtDurMin(h.medMin)));
    if (p90Good) subParts.push("9 in 10 &le; " + esc(p90Good));
    subParts.push(esc(histSampleConf(h.count)), "not an ETA");
    return "<b>Past outages here:</b> avg ~" + esc(avgTxt) + " total (~" + esc(remTxt) + " left at past pace)" +
      '<span class="pp-hist-sub">' + subParts.join(" · ") + "</span>";
  }
  if (surface === "verdict"){
    return "<b>Past here</b> already past ~" + esc(avgTxt) + " avg total" +
      (p90Good ? " · 9 in 10 &le; " + esc(p90Good) : "") +
      " (" + pastWord + ")";
  }
  if (surface === "card"){
    return "Past area avg (~<b>" + esc(avgTxt) + "</b> total" +
      (h.p90Min && elapsed !== null && h.p90Min > elapsed + 15 ? " · 9 in 10 &le; " + esc(fmtDurMin(h.p90Min)) : "") +
      " · " + pastWord + ")";
  }
  const subParts = [];
  if (p90Good) subParts.push("9 in 10 &le; " + esc(p90Good));
  subParts.push(esc(histSampleConf(h.count)), "longer than usual");
  return "<b>Past outages here:</b> already past ~" + esc(avgTxt) + " avg total" +
    '<span class="pp-hist-sub">' + subParts.join(" · ") + "</span>";
}
function histSpContext(h, surface){
  const avgTxt = fmtDurMin(h.avgMin);
  const p90Good = h.p90Min && h.p90Min > h.avgMin + 20 ? fmtDurMin(h.p90Min) : "";
  const pastWord = h.count === 1 ? "1 past" : h.count + " past";
  if (surface === "verdict"){
    return "<b>Past in this region</b> avg ~" + esc(avgTxt) + " total" +
      (p90Good ? " · 9 in 10 &le; " + esc(p90Good) : "") +
      " (" + pastWord + ", not ETA)";
  }
  if (surface === "card"){
    return "Region avg ~<b>" + esc(avgTxt) + "</b> total (" + pastWord + ")";
  }
  const subParts = [];
  if (p90Good) subParts.push("9 in 10 &le; " + esc(p90Good));
  subParts.push(esc(histSampleConf(h.count)));
  if (h.updIntMin) subParts.push("alerts ~" + h.updIntMin + "m");
  subParts.push("not an ETA");
  return "<b>Past in this region:</b> avg ~" + esc(avgTxt) + " total" +
    (h.medMin && Math.abs(h.medMin - h.avgMin) >= 15 ? " (typical " + esc(fmtDurMin(h.medMin)) + ")" : "") +
    '<span class="pp-hist-sub">' + subParts.join(" · ") + "</span>";
}
function refreshHistAugmentViews(){
  if (replayActive) return;
  if (mode === "current" && !chronoActive){
    if (lastCases && lastCases.length){
      for (const c of lastCases){
        const sh = shapes.get(c.serial);
        if (sh && sh.eachLayer){
          const html = cityPopupHtml(c);
          sh.eachLayer(l => l.setPopupContent && l.setPopupContent(html));
        } else if (sh && sh.setPopupContent){
          sh.setPopupContent(cityPopupHtml(c));
        }
      }
      window._renderSig = "";
      loadInner().catch(()=>{});
    }
    if (provinceData && provinceLoadedMode === mode){
      provinceLayer.eachLayer(l => {
        if (l._outage && l.setPopupContent) l.setPopupContent(provPopupHtml(l._outage, !!l._planned));
      });
      appendProvinceCards();
    }
    if (checkedPoint) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
  }
}
function ensureHistAugment(force = false){
  if (!force && histAugmentData && Date.now() - histAugmentAt < 300000) return Promise.resolve(histAugmentData);
  if (histAugmentPromise) return histAugmentPromise;
  const cachedAll = !force ? archiveHotspotCache.get("all:all") : null;
  if (cachedAll && cachedAll.available !== false){
    histAugmentAt = Date.now();
    indexHistAugment(cachedAll);
    return Promise.resolve(histAugmentData);
  }
  histAugmentPromise = fetch("/outages/archive/hotspots?days=all")
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      if (d && d.available !== false){
        histAugmentAt = Date.now();
        archiveHotspotCache.set("all:all", d);
        const prevSig = histAugmentSig;
        indexHistAugment(d);
        if (histAugmentSig !== prevSig) refreshHistAugmentViews();
      }
      return histAugmentData;
    })
    .catch(() => null)
    .finally(() => { histAugmentPromise = null; });
  return histAugmentPromise;
}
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
  if (seq !== loadSeq || modeAtStart !== mode || replayActive) return; // stale mode switch or replay
  lastCases = data.cases; cityLoadedMode = mode; cityTotals = data.totals;
  updateHeaderCounts();
  const stillOut = data.totals.customersStillOut;
  window._fetchedAt = Date.parse(data.fetchedAt); tickUpdated();
  // Unchanged data (most 60s polls): skip full polygon/card rebuild —
  // the main-thread cost on dumb devices. Header/verdict still refresh.
  const sig = mode + "|" + chronoActive + "|" + histAugmentSig + "|" + JSON.stringify(data.cases) + "|" +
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
      if (!look.out && hasPocketRing(c) && c.curCust > 0) continue; // restored pocket: timeline only
      const rc = look.color, rout = look.out;
      const key = rc + "|" + (rout ? .32 : .10);
      if (!buckets.has(key)) buckets.set(key, { rc, op: rout ? .32 : .10, rings: [] });
      buckets.get(key).rings.push(normRing(ring));
    }
    for (const b of buckets.values())
      L.polygon(b.rings, { renderer: _svgRenderer, stroke:false, fillColor:b.rc,
        fillOpacity:b.op, fillRule:"nonzero", interactive:false }).addTo(layer);
  }
  const list = document.getElementById("list");
  const savedScroll = list.scrollTop;
  list.innerHTML = cases.length ? "" : '<div class="empty">' + (mode === "scheduled" ? "No scheduled outages." : "No outages right now. 🎉") + '</div>';
  // Utility sections, not one undifferentiated run of cards: the city feed
  // (street-level, minute updates) and the provincial feed (regional, 2–3 h)
  // are different products and must never read as the same source.
  if (cases.length){
    const gh = document.createElement("div");
    gh.className = "group"; gh.dataset.g = "city";
    gh.innerHTML = '<span class="gdot c-' + (mode === "scheduled" ? "fbbf24" : "f87171") + '"></span>' +
      "<span>Saskatoon Light &amp; Power</span>" +
      '<span class="gn">' + cases.length + (mode === "scheduled" ? " planned" : " out") + "</span>";
    list.appendChild(gh);
  }

  for (const c of cases){
    const color = colorOf(c), out = isOut(c);
    const isSched = c.status === "scheduled" || c.status === "planned";
    const popup = cityPopupHtml(c);
    let shape = null;
    const pairs = currentPairs(c);
    if (pairs.length){
      shape = L.layerGroup();
      pairs.forEach(({ring,t})=>{
        const look = ringLook(c, t);
        const rc = look.color;
        const rout = look.out;
        L.polygon(ring, unifyLive
          ? { renderer: _svgRenderer, stroke:false, color: rc, weight:3, fillColor: rc, fillOpacity:0.001, opacity:0.95 }
          : { color: rc, weight: rout?2.5:1.5, fillColor: rc,
              fillOpacity: rout?0.32:0.10, opacity: rout?0.95:0.55 }).addTo(shape);
      });
      shape.getBounds = () => L.latLngBounds(pairs.map(p=>p.ring).flat());
      shape.setStyle = (st) => shape.eachLayer(l => l.setStyle && l.setStyle(
        unifyLive ? { stroke: (st.weight || 0) >= 5, weight:3 } : st));
      shape.openPopup = () => { const f = shape.getLayers()[0]; if (f) f.openPopup(); };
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
    const isSchedCard = c.status === "scheduled" || c.status === "planned";
    card.className = "card";
    card.dataset.serial = c.serial;
    card.dataset.start = parseCityTime(c.outTime).getTime() || "";
    card.style.borderLeftColor = color;
    if (!out && !isSchedCard) card.style.opacity = "0.6";
    const headline = out ? homes(c.curCust) + " without power"
      : isSchedCard ? "Planned outage" + (c.initCust ? " · " + homes(c.initCust) : "")
      : c.status === "momentary" ? "Momentary outage" : "Power restored";
    // Every card answers the same three questions in the same order: how many
    // homes, since when, and what happens next. Neighbourhood names come from
    // areaPrefix() and outrank the raw feeder code.
    const bits = [];
    if (isSchedCard){
      bits.push("Starts <b>" + fmtTime(c.outTime) + "</b> (" + ago(c.outTime) + ")");
      if (c.restoreTime) bits.push("ends <b>" + fmtTime(c.restoreTime) + "</b>");
    } else if (out){
      const startMs = parseCityTime(c.outTime).getTime();
      bits.push("Since <b>" + playTime(startMs) + "</b> · " + durShort(Date.now() - startMs));
      bits.push(c.restoreTime ? "back by <b>" + fmtTime(c.restoreTime) + "</b>" : "<b>no ETA</b>");
      // Restored = the ones that came back, never the ones still dark.
      if (c.initCust > c.curCust)
        bits.push((c.initCust - c.curCust).toLocaleString() + " of " + c.initCust.toLocaleString() + " restored");
      const hCity = mode === "current" && !chronoActive ? histCityMatch(c) : null;
      if (hCity) bits.push(histCityContext(c, hCity, "card"));
    } else {
      bits.push("Was out from <b>" + fmtTime(c.outTime) + "</b>");
      if (c.restoreTime) bits.push("back <b>" + fmtTime(c.restoreTime) + "</b> · " +
        durShort(parseCityTime(c.restoreTime) - parseCityTime(c.outTime)));
    }
    if (c.cause && c.cause.toLowerCase() !== "unknown") bits.push(esc(c.cause));
    if (c.status === "unverified") bits.unshift("<b>reported</b>");
    card.innerHTML = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + esc(headline) + "</h2>" +
      '<div class="meta">' + areaPrefix(c) + bits.join(" · ") +
      (c.message ? "<br>" + esc(c.message) : "") + "</div>";
    const activate = () => {
      shrinkDrawerForCentering();
      selectedSerial = c.serial; selectedRegion = null;
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      refreshSheetSummary();
      scrollCardIntoList(card);
      for (const [serial, sh] of shapes)
        if (sh.setStyle) sh.setStyle({ weight: serial === c.serial ? 5 : 2.5 });
      const s = shapes.get(c.serial);
      if (chronoActive){ renderChrono();
        const pairs = currentPairs(c);
        if (pairs.length) fitCamera(L.latLngBounds(pairs.map(p=>p.ring).flat()).pad(0.25), { maxZoom: 16 });
      } else if (s){
        if (s.getBounds) fitCamera(s.getBounds().pad(0.25), { maxZoom: 16 });
        else centerPoint(s.getLatLng().lat, s.getLatLng().lng, 14);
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
  snapListTop();
  // Cards changed height/shape: re-measure the one-card peek so the sheet
  // never keeps a height that slices whichever card is on top now.
  if (isCompact() && (drawerState === "peek" || drawerState === "expanded"))
    setDrawer(drawerState, null, false);
  // Playbar first: tryFit pads for drawer+playbar, and buildTimeline is
  // what unhides the playbar. Fitting first framed outages under it.
  buildTimeline();
  positionPlaybar();
  tryFit();
  // Feed membership changed (case dropped/restored): refresh archive so
  // the timeline gains dropped cases without waiting for re-entry.
  if (mode === "current" && (!historyBySerial ||
      historyBySerial._ids !== (lastCases||[]).map(c => c.serial).sort().join(","))) ensureHistory();
  if (checkedPoint && !chronoActive && !replayActive) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
}
// Totals as they stood at the playhead, from the same archive the polygons
// and drawer cards rewind with. A scrubbed header that kept printing live
// numbers over a four-hour-old map was the round-1 trust bug.
function chronoTotals(t){
  let out = 0, homes = 0, affected = 0;
  for (const c of timelineCases()){
    if (c.status === "scheduled" || c.status === "planned") continue;
    const n = countAt(c, t);
    if (n === null) continue;                       // not out yet at this moment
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
  if (!cityTotals && !replayActive) return;
  const sched = !replayActive && mode === "scheduled";
  const prov = provinceLoadedMode === mode ? provinceShown.length : 0;
  const rEv = replayActive ? replayTimeline[+document.getElementById("play-range").value] : null;
  const ev = !replayActive && chronoActive ? timeline[+document.getElementById("play-range").value] : null;
  const then = rEv ? replayTotalsAt(rEv.t) : (ev ? chronoTotals(ev.t) : null);
  const outEl = document.getElementById("s-outages");
  const stillEl = document.getElementById("s-still");
  const affEl = document.getElementById("s-affected");
  if (then){
    outEl.textContent = then.out;
    stillEl.textContent = then.homes.toLocaleString();
    affEl.textContent = then.affected.toLocaleString();
  } else {
    outEl.textContent = sched ? cityTotals.outages + prov : cityTotals.outages;
    stillEl.textContent = sched ? prov : cityTotals.customersStillOut.toLocaleString();
    affEl.textContent = cityTotals.customersAffected.toLocaleString();
  }
  // Short, fixed labels only. The live/scrubbed distinction lives in the
  // playbar, the SL&P source line and the freshness clock instead of growing
  // a stat label until it overflows a 390px row.
  document.getElementById("s-outages-l").textContent = then ? "out then" : sched ? "planned" : "outages";
  document.getElementById("s-still-l").textContent = then ? "homes out then" : sched ? "SaskPower" : "without power";
  const affectedL = document.getElementById("s-affected-l");
  if (then) affectedL.textContent = "affected then";
  else if (sched) affectedL.textContent = "city homes";
  // Quiet: 282 homes that lost power earlier today are not 282 homes out now.
  else affectedL.textContent = (cityTotals.customersStillOut || 0) === 0 && cityTotals.customersAffected > 0
    ? "affected today" : "affected";
  const hotEl = document.querySelector(".stat.hot");
  const stillOut = then ? then.homes : (sched ? prov : cityTotals.customersStillOut || 0);
  hotEl.style.setProperty("--hot", sched ? "#60a5fa" : stillOut === 0 ? "#4ade80" : "#f87171");
  const cityQuiet = !then && !sched && cityTotals.outages === 0 && (cityTotals.customersStillOut || 0) === 0;
  document.body.classList.toggle("quiet", cityQuiet);
  const slpSource = document.querySelector(".src.slp");
  if (slpSource) slpSource.classList.toggle("clear", cityQuiet);
  const provN = document.getElementById("s-prov-n");
  if (provN) provN.textContent = then ? String(then.prov)
    : provinceLoadedMode === mode ? String(prov) : "–";
  // "1 areas" was shipped for two rounds: the noun follows the number, and in
  // a rewound frame it says so instead of claiming a live count.
  const provU = document.getElementById("s-prov-u");
  if (provU){
    const n = then ? then.prov : provinceLoadedMode === mode ? prov : null;
    const one = n === 1;
    const word = n === null ? "areas" : one ? "area" : "areas";
    provU.textContent = then ? word + " then" : word;
  }
  // Live/history badge follows the playhead in lockstep with the numbers.
  const state = document.getElementById("s-src-state");
  if (state && state.closest(".src")){
    const word = replayActive ? "replay" : then ? "history" : sched ? "planned" : "live";
    if (state.textContent !== word) state.textContent = word;
    state.closest(".src").classList.toggle("hist", !!then);
  }
  updateGlance();
  updateScopeBtn();
  refreshSheetSummary();
}
// One honest line for the state a panicked reader actually needs: all clear,
// or which utility owns what is on screen. Hidden while the legend is open so
// the two never stack on the same pixels.
function activeCityCases(){
  return (lastCases || []).filter(c => c.curCust > 0 && c.status !== "scheduled" && c.status !== "planned");
}
function updateGlance(){
  const el = document.getElementById("glance");
  if (!el) return;
  const sched = mode === "scheduled";
  // cityScopeCount() is mode-aware: counting live city outages while looking
  // at Scheduled work claimed "Nothing scheduled" over planned city outages.
  const cityN = cityScopeCount();
  const provN = provinceLoadedMode === mode ? provinceShown.length : 0;
  const provReady = provinceLoadedMode === mode && cityLoadedMode === mode;
  let head = "", sub = "";
  if (chronoActive || replayActive){
    head = ""; // the playbar / replay banner already owns the historical statement
  } else if (sched){
    if (cityN + provN === 0 && provReady){ head = "Nothing scheduled"; sub = "No planned city or SaskPower work is listed right now."; }
  } else if (provReady){
    if (cityN === 0 && provN === 0){ head = "Power is on across Saskatchewan"; sub = "No city outages and no SaskPower areas are currently listed."; }
    else if (cityN === 0){ head = "All clear in Saskatoon"; sub = provN + (provN === 1 ? " SaskPower area is" : " SaskPower areas are") + " out across the province · regional, 2–3 h updates"; }
  }
  if (!head){ el.hidden = true; el.innerHTML = ""; return; }
  el.innerHTML = "<b>" + esc(head) + "</b><span>" + esc(sub) + "</span>";
  el.hidden = false;
}
// Saskatoon city polygons are a few blocks wide; SaskPower regions are the
// whole province. Framing both at once shrank the city into specks, so the
// default frame is the city when it has outages, and one tap swaps scopes.
let scope = "auto";
// What "Saskatoon is the story" means per mode: live red polygons in
// Current, planned windows in Scheduled. Scheduled used to fall straight
// through to a province-wide frame while a dozen city cards sat in the list.
function cityScopeCount(){
  if (replayActive && replayData) return (replayData.cityCases || []).length;
  const cs = lastCases || [];
  if (mode === "scheduled")
    return cs.filter(c => c.status === "scheduled" || c.status === "planned").length;
  return activeCityCases().length;
}
function scopeTarget(){
  if (scope === "city") return "city";
  if (scope === "province") return "province";
  return cityScopeCount() ? "city" : "province";
}
function updateScopeBtn(){
  const btn = document.getElementById("scope-btn");
  if (!btn) return;
  const label = btn.querySelector("span") || btn;
  let provN = provinceShown.length;
  if (replayActive){
    const ev = replayTimeline[+document.getElementById("play-range").value];
    if (ev) provN = replayTotalsAt(ev.t).prov;
  } else if (chronoActive){
    const ev = timeline[+document.getElementById("play-range").value];
    if (ev) provN = chronoTotals(ev.t).prov;
  }
  const t = scopeTarget();
  const onProvince = t === "province";
  btn.dataset.scope = onProvince ? "province" : "city";
  btn.setAttribute("aria-pressed", String(onProvince));
  label.textContent = onProvince ? "Saskatoon" : "Province" + (provN ? " · " + provN : "");
  btn.setAttribute("aria-label", onProvince
    ? "Focus Saskatoon outage areas"
    : "Show all Saskatchewan outage areas" + (provN ? " — " + provN + (provN === 1 ? " SaskPower area" : " SaskPower areas") : ""));
  btn.title = onProvince ? "Focus Saskatoon" : "Show Saskatchewan outage areas";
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
  if (entries.length){
    const gh = document.createElement("div");
    gh.className = "group"; gh.dataset.g = "prov";
    gh.innerHTML = '<span class="gdot c-f87171"></span><span>SaskPower</span>' +
      '<span class="gn">' + entries.length + (entries.length === 1 ? " area" : " areas") + " · 2–3 h</span>";
    list.appendChild(gh);
  }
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
      refreshSheetSummary();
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
  const active = [...byRegion.values()].filter(entry => {
    const st = provStateAt(entry, t); return st && st.state === "out";
  }).length;
  const gn = document.querySelector('.group[data-g="prov"] .gn');
  if (gn) gn.textContent = active + " out then · 2–3 h";
}
// SaskPower planned areas get drawer cards too (Scheduled only): without
// them the map showed 13 blue areas the list/counts pretended didn't exist.
function appendProvinceCards(){
  const list = document.getElementById("list");
  list.querySelectorAll(".province-card").forEach(el => el.remove());
  list.querySelectorAll('.group[data-g="prov"]').forEach(el => el.remove());
  if (chronoActive){ appendChronoProvinceCards(list); return; }
  if (provinceLoadedMode !== mode || cityLoadedMode !== mode) return;
  const empty = list.querySelector(".empty"); if (empty && provinceShown.length) empty.remove();
  const isPlanned = mode === "scheduled";
  if (provinceShown.length){
    const gh = document.createElement("div");
    gh.className = "group"; gh.dataset.g = "prov";
    gh.innerHTML = '<span class="gdot c-' + (isPlanned ? "60a5fa" : "f87171") + '"></span>' +
      "<span>SaskPower</span>" +
      '<span class="gn">' + provinceShown.length + (provinceShown.length === 1 ? " area" : " areas") + " · 2–3 h</span>";
    list.appendChild(gh);
  }
  for (const o of provinceShown){
    const card = document.createElement("article");
    card.className = "card province-card"; card.style.borderLeftColor = isPlanned ? "#60a5fa" : "#f87171"; card.dataset.region = o.region;
    card.tabIndex = 0; card.setAttribute("role","button");
    const ps = isPlanned ? plannedSummary(o) : null;
    const hSp = !isPlanned && mode === "current" && !chronoActive ? histSpMatch(o.region) : null;
    card.dataset.start = (ps && ps.startTs) || "";
    card.innerHTML = '<h2><span class="dot ' + (isPlanned ? "c-60a5fa" : "c-f87171") + '"></span>' +
      (isPlanned ? "Planned · " : "SaskPower outage · ") + esc(o.region) +
      (ps ? " · " + ps.homes + " homes" : "") + "</h2>" +
      '<div class="meta">' + (ps ? ps.meta + "<br>" : (fmtNums(o.latest) ? esc(fmtNums(o.latest)) + "<br>" : "")) +
      "<i>SaskPower, updated " + esc(o.updated) + "</i>" +
      (hSp ? " · " + histSpContext(hSp, "card") : "") + "</div>";
    card.onclick = () => {
      shrinkDrawerForCentering();
      selectedSerial = null; selectedRegion = o.region;
      document.querySelectorAll(".card.active").forEach(e=>e.classList.remove("active"));
      card.classList.add("active");
      refreshSheetSummary();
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
  // Sort within the SaskPower section only. Sorting every .card here used to
  // lift the city's yellow planned cards below the SaskPower header, filing
  // Saskatoon work under a regional utility.
  if (mode === "scheduled")
    [...list.querySelectorAll(".province-card")]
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
  if (checkedPoint){ centerPoint(checkedPoint.lat, checkedPoint.lng, 14); return; }
  // Default frame = whichever scope the situation calls for (city first when
  // Saskatoon actually has outages), plus the visitor's cf-location point
  // when it is in Saskatchewan: location informs the fit, never crops it.
  const includeMe = firstFit && _cfInSK;
  firstFit = false;
  fitToOutages(true, includeMe);
}
function boundsForScope(kind){
  if (replayActive && replayData){
    const out = [];
    const geoms = replayData.geometries || {};
    if (kind !== "province"){
      for (const c of replayData.cityCases || []){
        const g = geoms[c.geomHash];
        if (g && g.polygons && g.polygons.length) out.push(L.latLngBounds(g.polygons.flat()));
        else if (Number.isFinite(c.lat) && Number.isFinite(c.lng)) out.push(L.latLngBounds([[c.lat - 0.004, c.lng - 0.006], [c.lat + 0.004, c.lng + 0.006]]));
      }
    }
    if (kind !== "city"){
      for (const s of replayData.saskPowerIncidents || []){
        const g = geoms[s.geomHash];
        if (g && g.polygons && g.polygons.length) out.push(L.latLngBounds(g.polygons.flat()));
      }
    }
    return out;
  }
  const out = [];
  if (kind !== "province")
    for (const sh of shapes.values()) if (sh.getBounds) out.push(sh.getBounds());
  if (kind !== "city" && provinceLoadedMode === mode)
    provinceLayer.eachLayer(l => { if (l.getBounds) out.push(l.getBounds()); });
  return out;
}
// fitToOutages() is "frame the outages the user is looking at": city-level
// when Saskatoon is the story, province-wide when it is not.
function fitToOutages(resetScope = true, includeMe = false){
  if (resetScope) scope = "auto";
  fitScope(scopeTarget(), includeMe);
}
function fitProvinceCompact(b, z = 6){
  const mr = map.getContainer().getBoundingClientRect();
  const sw = map.project(b.getSouthWest(), z), ne = map.project(b.getNorthEast(), z);
  const hPx = Math.abs(sw.y - ne.y);
  const coverTop = Math.max(120, bottomStackTop() - mr.top);
  const topEdge = 10;
  const bottomEdge = Math.max(topEdge + 40, coverTop - 12);
  const cy = hPx <= bottomEdge - topEdge ? (topEdge + bottomEdge) / 2 : bottomEdge - hPx / 2;
  const viewPx = L.point((sw.x + ne.x) / 2, (sw.y + ne.y) / 2 + (mr.height / 2 - cy));
  markProgrammaticMove();
  if (userCamera){ userCamera = false; scheduleSyncUrl(); }
  map.invalidateSize({ pan:false });
  map.setView(map.unproject(viewPx, z), z, { animate:false });
}
function fitScope(kind, includeMe = false){
  const bounds = boundsForScope(kind);
  // City scope with nothing to show falls back to the province rather than a
  // meaningless fit; an empty map keeps any manual framing the user chose.
  if (!bounds.length){
    if (kind === "city") return fitScope("province", includeMe);
    fitBoundsCache = null; fitShapeBounds = []; updateResetToast(); return;
  }
  fitShapeBounds = bounds;
  // extend() mutates: union into a clone, or bounds[0] silently becomes the
  // whole set and the city framing fits the province instead.
  const union = (arr) => arr.reduce((a,x)=>a.extend(x),
    L.latLngBounds(arr[0].getSouthWest(), arr[0].getNorthEast()));
  const b = union(bounds);
  fitBoundsCache = b;
  if (includeMe) b.extend([+CF_LOC.lat, +CF_LOC.lng]);
  // A short map pane (a real-phone portrait window, a landscape rail) framed
  // Saskatoon at zoom 13 and cut the city in half; cap it at 12 there so the
  // whole city stays in frame, and keep 13 wherever there is room for it.
  const pane = map.getContainer().getBoundingClientRect();
  const shortMap = pane.height < 430 || isRail();
  if (kind === "city"){
    fitCamera(b, { maxZoom: shortMap ? 12 : 13, minZoom: 11 });
  } else if (isCompact()){
    fitProvinceCompact(b);
  } else {
    fitCamera(b, { maxZoom: 10, minZoom: 5 });
  }
  updateScopeBtn();
  positionResetToast();
}
let fitBoundsCache = null;
// The toast rides above whatever the bottom stack currently is, on every
// viewport: never on the playbar, never on the drawer.
function bottomStackTop(){
  let top = window.innerHeight;
  const sheetEl = document.getElementById("sheet");
  if (sheetEl && isCompact()){ const sr = sheetEl.getBoundingClientRect(); if (sr.height) top = Math.min(top, sr.top); }
  const bar = document.getElementById("playbar");
  if (bar && !bar.hidden && bar.getBoundingClientRect().height) top = Math.min(top, bar.getBoundingClientRect().top);
  const mr = map.getContainer().getBoundingClientRect();
  return Math.min(top, mr.bottom);
}
function positionResetToast(){
  const toast = document.getElementById("reset-toast");
  const mr = map.getContainer().getBoundingClientRect();
  toast.style.bottom = Math.round(Math.max(12, mr.bottom - bottomStackTop() + 12)) + "px";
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
  l.setStyle({ fillOpacity: map.getZoom() >= 14 ? .08 : (l._baseFill ?? .13) })));
document.getElementById("reset-toast").onclick = () => { clearAddressForNavigation(); fitToOutages(); };
// Framing chip: one tap between "Saskatoon, where the city outages are" and
// "the whole province, where the SaskPower areas are". Never a zoom-6 fit of
// both, where six city polygons read as pinpricks.
document.getElementById("scope-btn").onclick = () => {
  scope = scopeTarget() === "city" ? "province" : "city";
  fitScope(scope);
  updateScopeBtn();
  if (replayActive){
    if (scope === "province") showToast("Replay · showing SaskPower regions across Saskatchewan");
    else showToast("Replay · focused on Saskatoon");
  } else {
    if (scope === "province") showToast("Province-wide · SaskPower areas update every 2–3 h");
    else showToast("Saskatoon · minute-level city outages");
  }
};

document.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => {
  pendingShareT = null;
  replaySeq++;
  if (archiveOpen) setArchiveOpen(false);
  if (replayActive) exitReplay(false);
  hotspotLayer.clearLayers();
  if (map.hasLayer(hotspotLayer)) map.removeLayer(hotspotLayer);
  mode = b.dataset.mode; fittedOnce = false; // refit per switch: returning to Current must not keep Scheduled province framing
  document.body.classList.toggle("scheduled", mode === "scheduled");
  setDrawer(restDrawerState(), null, false);
  document.getElementById("list").scrollTop = 0;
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
    centerPoint(lat, lng, 14);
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
  const show = mode === "current" && !chronoActive && !replayActive;
  if (show && !map.hasLayer(reportLayer)) reportLayer.addTo(map);
  if (!show && map.hasLayer(reportLayer)) map.removeLayer(reportLayer);
  const btn = document.getElementById("report-btn");
  const addrEl = document.getElementById("addr");
  const hasCheckedAddress = !!(checkedPoint && checkedQuery &&
    addrEl && addrEl.value.trim() === checkedQuery);
  if (btn) btn.hidden = !(show && hasCheckedAddress);
  if (!show) closeMenus();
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
      const color = rep.kind === "back" ? "#4ade80" : rep.kind === "light" ? "#fbbf24" : "#c084fc";
      const label = rep.kind === "back" ? "Power back" : rep.kind === "light" ? "Traffic light out" : "Power out";
      // Community corroboration, drawn as an open dashed ring that echoes the
      // purple "Reported (unverified)" legend swatch. A solid filled dot read
      // as another utility outage and quietly inflated the official picture.
      L.circle([rep.lat, rep.lng], {
        radius:60, color, weight:2, dashArray:"3 4",
        fillColor:color, fillOpacity:0.14*opacity, opacity
      })
        .bindPopup("<b>" + label + "</b> — neighbour report, unverified · " +
          Math.round(ageH*60) + " min ago" + (rep.kind === "back" ? "" : " · not in official totals"), POPUP_OPTS)
        .addTo(reportLayer);
    }
    syncReportVisibility();
  } catch {}
}
let checkedPoint = null, checkedQuery = null, checkedLabel = "";
const reportMenuWrap = document.querySelector(".menu-wrap");
const reportMenuHome = reportMenuWrap.parentElement;
function setVerdict(kind, html){
  const out = document.getElementById("addr-result");
  const reportBtn = document.getElementById("report-btn") || reportMenuWrap.querySelector("#report-btn");
  const showReport = !!(reportBtn && !reportBtn.hidden && checkedPoint);
  out.className = "v-" + kind;
  if (reportMenuWrap && out.contains(reportMenuWrap)) reportMenuWrap.remove();
  out.innerHTML = '<div class="vrow"><div class="vbody">' +
    html + "</div></div>";
  out.hidden = false;
  if (reportMenuWrap){
    const act = out.querySelector(".vc-act");
    const target = act && showReport ? act : reportMenuHome;
    if (reportMenuWrap.parentElement !== target) target.appendChild(reportMenuWrap);
  }
}
// Neighbour reports are community corroboration, never utility truth: they are
// counted separately, shown as "N neighbours reported", and never added to the
// official homes-out numbers.
function reportsNear(lat, lng, km, hours, kind){
  const out = [];
  const cos = Math.cos(lat * Math.PI / 180);
  for (const r of lastReports || []){
    if (kind && r.kind !== kind) continue;
    if ((Date.now() - r.ts) / 3600000 > (hours || 5)) continue;
    const dy = (r.lat - lat) * 111, dx = (r.lng - lng) * 111 * cos;
    const d = Math.hypot(dx, dy);
    if (d <= km) out.push({ r, d });
  }
  return out;
}
// "Out since 4:53p" needs no date when it happened today, and a planned window
// two days out does: one string, decided once, no duplicate markup.
function fmtTimeSmart(s){
  if (!s) return esc(fmtTime(s));
  const d = parseCityTime(s);
  if (isNaN(d)) return esc(String(s));
  return esc(playTime(d.getTime()));
}
function callLink(tel, text){
  // aria-label carries the utility so the number alone still has a name.
  // The href must be the Saskatchewan number as printed: "+13102220000" dials
  // California, which is why every call link carries tel: verbatim.
  const who = tel === "3069752414" ? "Saskatoon Light and Power" : "SaskPower";
  return '<a class="vc-tel" href="tel:' + tel + '" aria-label="Call ' + who + ' at ' +
    text.replace(/^[^0-9]*/, "") + '">' + text + "</a>";
}
function clearChecked(fit){
  checkedPoint = null; checkedQuery = null; checkedLabel = "";
  document.getElementById("addr-result").hidden = true;
  document.getElementById("report-btn").hidden = true;
  closeMenus();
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
  const outReps = reportsNear(lat, lng, 1.5, 6, "out").length;
  if (mode === "scheduled"){
    if (inside.length){
      const c = inside[0];
      setVerdict("warn",
        '<div class="vc-top"><span class="vdot" aria-hidden="true"></span><span class="vc-kind">Planned outage</span>' +
          '<span class="vc-util">Saskatoon Light &amp; Power</span></div>' +
        '<div class="vc-big">' + (label ? "At " + esc(label) : "Where you are") + "</div>" +
        '<ul class="vc-facts">' +
          "<li><b>Starts</b> " + fmtTimeSmart(c.outTime) + " (" + ago(c.outTime) + ")</li>" +
          "<li><b>Ends</b> " + fmtTimeSmart(c.restoreTime) + "</li>" +
          "<li><b>Homes</b> " + (c.initCust || 0).toLocaleString() + " planned off" +
            (c.cause && c.cause.toLowerCase() !== "unknown" ? " · " + esc(c.cause) : "") + "</li>" +
        "</ul>");
    }
    else if (spIn.length) setVerdict("warn",
      '<div class="vc-top"><span class="vdot" aria-hidden="true"></span><span class="vc-kind">Planned outage</span>' +
        '<span class="vc-util">SaskPower · regional</span></div>' +
      '<div class="vc-big">' + esc(spIn[0].region) + "</div>" +
      '<ul class="vc-facts"><li><b>Window</b> ' +
        esc(fmtNums(stripPlanned(spIn[0].latest))) + "</li></ul>");
    else setVerdict("ok",
      '<div class="vc-top"><span class="vdot" aria-hidden="true"></span><span class="vc-kind">No planned outage</span></div>' +
      '<div class="vc-big">Nothing planned' + at + rough + "</div>");
  } else if (inside.length){
    const c = [...inside].sort((a,b) => b.curCust - a.curCust)[0];
    const outT = parseCityTime(c.outTime).getTime();
    const dur = Number.isFinite(outT) ? durShort(Date.now() - outT) : "";
    const cause = c.cause && c.cause.toLowerCase() !== "unknown" ? esc(c.cause) : "";
    const hood = areaCache[areaKey(c)] || "";
    const cityNow = cityTotals ? ' <span class="vc-sub vc-city">· City ' + cityTotals.outages.toLocaleString() + " out · " +
      cityTotals.customersStillOut.toLocaleString() + " homes</span>" : "";
    const crew = c.message ? esc(c.message) : "Crew status has not been published yet.";
    const neighbours = outReps ? outReps + (outReps === 1 ? " neighbour" : " neighbours") +
      " nearby · unverified; not in official totals." : "No neighbours reported nearby · official totals unchanged.";
    const hCity = histCityMatch(c);
    const eLeft = etaLeftMin(c);
    setVerdict("out",
      '<div class="vc-top"><span class="vdot" aria-hidden="true"></span><span class="vc-kind">Power is out</span>' +
        (hood ? '<span class="vc-util">' + esc(hood) + "</span>" : "") +
        (c.status === "unverified" ? '<span class="vc-util">reported only</span>' : "") + "</div>" +
      '<div class="vc-big">' + homes(c.curCust) + " still out" +
        (c.initCust > c.curCust ? ' <span class="vc-sub">of ' + c.initCust.toLocaleString() + " affected</span>" : "") + cityNow +
        "</div>" +
      '<ul class="vc-facts">' +
        "<li><b>Since</b> " + fmtTimeSmart(c.outTime) + (dur ? " · " + dur : "") + "</li>" +
        "<li><b>ETA</b> " +
          (c.restoreTime ? fmtTimeSmart(c.restoreTime) + (eLeft ? ' <span class="vc-sub">(~' + esc(fmtDurMin(eLeft)) + " left)</span>" : "")
            : "not given · crews investigating") + "</li>" +
      "</ul>" +
      (hCity ? '<div class="vc-hist">' + histCityContext(c, hCity, "verdict") + "</div>" : "") +
      '<p class="vc-note"><span>' + (cause ? cause + " · " : "") + crew + "</span><span>" + neighbours + "</span></p>" +
      '<div class="vc-act">' +
        callLink("3069752414", "Downed line? 306-975-2414") + "</div>");
  } else if (spIn.length){
    const o = spIn[0];
    const hSp = histSpMatch(o.region);
    setVerdict("out",
      '<div class="vc-top"><span class="vdot" aria-hidden="true"></span><span class="vc-kind">SaskPower area</span>' +
        '<span class="vc-util">regional · 2–3 h</span></div>' +
      '<div class="vc-big">' + esc(o.region) + "</div>" +
      '<ul class="vc-facts">' +
        "<li><b>Updated</b> " + esc(o.updated) + "</li>" +
        "<li><b>Detail</b> " + esc(fmtNums(o.latest)) + "</li>" +
      "</ul>" +
      (hSp ? '<div class="vc-hist">' + histSpContext(hSp, "verdict") + "</div>" : "") +
      '<p class="vc-note">SaskPower reports regional areas, not street-level shapes or customer counts.</p>' +
      '<div class="vc-act">' + callLink("3102220", "Call SaskPower · 310-2220") + "</div>");
  } else {
    setVerdict("ok",
      '<div class="vc-top"><span class="vdot" aria-hidden="true"></span><span class="vc-kind">No outage mapped</span>' +
        (label ? '<span class="vc-util">' + esc(label) + "</span>" : "") + "</div>" +
      '<div class="vc-big">Not inside a known outage' + (label ? "" : at) + rough + "</div>" +
      '<ul class="vc-facts"><li><b>Still dark?</b> check your breaker or main panel, then call</li></ul>' +
      (outReps ? '<p class="vc-note">' + outReps + (outReps === 1 ? " neighbour has" : " neighbours have") +
        " reported power out nearby (unverified community report).</p>" : "") +
      '<div class="vc-act">' +
        callLink("3069752414", "City 306-975-2414") +
        callLink("3102220", "SaskPower 310-2220") +
      "</div>");
  }
}
// Planned outages arrive as a verbatim paragraph; the verdict card only wants
// the human half of it.
function stripPlanned(t){
  return String(t || "").replace(/^A planned outage is scheduled for\\s*/i, "").replace(/\\.?\\s*Number of customers affected:.*$/i, "");
}
// One close path, so #report-btn's aria-expanded can never go stale no matter
// which of the five ways the menu was dismissed (Escape, outside tap, report
// sent, clear address, mode switch).
function closeMenus(){
  document.querySelectorAll(".menu").forEach(m => m.hidden = true);
  const btn = document.getElementById("report-btn");
  if (btn) btn.setAttribute("aria-expanded", "false");
}
function positionReportMenu(){
  const btn = document.getElementById("report-btn"), menu = document.getElementById("report-menu");
  if (!btn || !menu || menu.hidden) return;
  const r = btn.getBoundingClientRect();
  const width = Math.min(300, window.innerWidth - 24);
  const top = Math.round(r.bottom + 8);
  const left = Math.round(Math.max(12, Math.min(window.innerWidth - width - 12, r.right - width)));
  menu.style.position = "fixed";
  menu.style.width = width + "px";
  menu.style.left = left + "px";
  menu.style.right = "auto";
  menu.style.top = top + "px";
  menu.style.bottom = "auto";
  menu.style.margin = "0";
  menu.style.maxHeight = Math.max(0, window.innerHeight - top - 10) + "px";
  menu.style.overflowY = "auto";
}
function toggleMenu(id){
  for (const m of document.querySelectorAll(".menu"))
    m.hidden = (m.id !== id) ? true : !m.hidden;
  const m = document.getElementById(id);
  document.getElementById("report-btn")
    .setAttribute("aria-expanded", String(!!m && !m.hidden));
  if (m && !m.hidden) positionReportMenu();
}
document.getElementById("report-btn").onclick = () => { map.closePopup(); toggleMenu("report-menu"); if (!document.getElementById("report-menu").hidden) document.querySelector("#report-menu [data-report]")?.focus(); };

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const m = document.getElementById("report-menu");
  if (m && !m.hidden){ closeMenus(); document.getElementById("report-btn").focus(); }
});
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest(".menu-wrap")) closeMenus();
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
  closeMenus();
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
  const barH = bar && !bar.hidden ? bar.getBoundingClientRect().height + 10 : 0;
  const mr = map.getContainer().getBoundingClientRect();
  // Always leave a usable unframed map strip (chips + ~100px) above the
  // playbar+drawer stack, at every viewport height.
  const handleH = handle.getBoundingClientRect().height || 40;
  const reserve = Math.max(150, Math.min(180, mr.height * 0.3));
  return Math.max(110, Math.round(mr.height - handleH - barH - reserve));
}
// Peek shows exactly ONE complete card under its utility header, measured
// from the rendered list - never a fraction of the map that slices a card in
// half behind the attribution line (a 62px stub showing "SASKPOWER" and 3px
// of a headline). Nothing to measure means nothing to peek: collapse.
function peekListH(){
  const list = drawerList();
  // The first row boundary that is far enough down the visible list to hold a
  // whole card: measured live, so a scrolled list (a scrubbed playhead card)
  // still lands on a card edge instead of through the middle of a headline.
  const lr = list.getBoundingClientRect();
  let unit = 0;
  for (const el of list.children){
    if (!el.offsetHeight) continue;
    const h = Math.round(el.getBoundingClientRect().bottom - lr.top);
    if (h >= 48){ unit = h; break; }
  }
  if (unit <= 24) return 0;
  const max = drawerMaxH();
  if (unit > max) return max; // the list scrolls; the sheet itself is not a stub
  return unit;
}
// A phone rests with the drawer collapsed: 53px of summary handle leaves the
// map (the product) its whole window, and the handle still says how many homes
// and which utility. One tap opens one complete card. Wide layouts keep the
// full-height rail.
function restDrawerState(){
  return isCompact() ? "collapsed" : "peek";
}
function peekH(){ return peekListH(); }
// Whole-card stops for a dragged drawer: a height that ends mid-card is what
// leaves a headline sliced behind the attribution line.
function snapListH(h){
  const list = drawerList();
  const origin = list.getBoundingClientRect().top - list.scrollTop;
  const max = drawerMaxH();
  const stops = [0, max];
  for (const el of list.children){
    if (!el.offsetHeight) continue;
    stops.push(Math.min(max, Math.round(el.getBoundingClientRect().bottom - origin)));
  }
  let best = 0;
  for (const st of stops) if (Math.abs(st - h) < Math.abs(best - h)) best = st;
  return Math.max(0, best);
}
// Expanded tap state == max drag height, so tapping and dragging can never
// disagree about where the drawer stops.
function expandedH(){ return drawerMaxH(); }
// Keep the geo point at the centre of the VISIBLE strip fixed when the
// drawer grows/shrinks: visible centre moves delta/2, so pan content by
// the same amount. Without this, expanding the drawer buried whatever
// was centred under the sheet+playbar.
function panForDrawerDelta(oldSheetH, newSheetH){
  const delta = newSheetH - oldSheetH;
  if (!isCompact() || Math.abs(delta) < 2) return;
  markProgrammaticMove();
  map.panBy([0, delta / 2], { animate:false });
}
function setDrawer(state, px, pan = true){
  if (archiveOpen) return;
  const oldH = sheet.getBoundingClientRect().height;
  const list = drawerList();
  // Wide layout: the list is a full-height rail, never a draggable sheet.
  if (!isCompact()){
    list.style.maxHeight = "";
    sheet.classList.remove("collapsed","expanded");
    drawerState = "peek";
    handle.setAttribute("aria-expanded", "true");
    positionPlaybar();
    return;
  }
  sheet.classList.remove("collapsed","expanded");
  list.style.paddingBottom = "";
  if (state === "collapsed"){ list.style.maxHeight = "0px"; sheet.classList.add("collapsed"); }
  else if (state === "peek"){
    const h = peekListH();
    if (h <= 24){ list.style.maxHeight = "0px"; sheet.classList.add("collapsed"); state = "collapsed"; }
    // box-sizing is border-box: keeping the 16px list padding would slice the
    // one card the peek was measured to fit.
    else { list.style.paddingBottom = "0px"; list.style.maxHeight = h + "px"; }
  }
  else if (state === "expanded"){ list.style.maxHeight = expandedH() + "px"; sheet.classList.add("expanded"); }
  else if (px <= 2){ list.style.maxHeight = "0px"; sheet.classList.add("collapsed"); state = "collapsed"; }
  else { list.style.maxHeight = Math.max(0, Math.min(drawerMaxH(), Math.round(px))) + "px"; }
  drawerState = state;
  refreshSheetSummary();
  handle.setAttribute("aria-expanded", String(state !== "collapsed"));
  positionPlaybar();
  if (pan) panForDrawerDelta(oldH, sheet.getBoundingClientRect().height);
}
// Centering a target under a tall drawer frames it into a sliver.
// Shrink to peek first (standard map behaviour), then frame in the
// real visible strip. No pan: the fit/centre that follows supersedes it.
function shrinkDrawerForCentering(){
  if (!isCompact()) return;
  // Collapse to the summary handle rather than the peek: on a 390x844 phone
  // peek still cost the map ~110px (204-218px left), while the collapsed
  // handle leaves 300-330px and the popup carries the detail.
  if (drawerState !== "collapsed") setDrawer("collapsed", null, false);
}
// What the collapsed handle says, so a 59px drawer still answers "what is in
// here": the selected outage if one is active, else what the list holds.
function sheetSummary(){
  if (archiveOpen){
    const sum = archiveSummaryCache.get(archiveDays);
    const n = sum && sum.storms ? sum.storms.length : 0;
    return n ? "History · " + n + (n === 1 ? " event" : " events") : "History";
  }
  if (replayActive){
    const ev = replayTimeline[+document.getElementById("play-range").value];
    const totals = ev ? replayTotalsAt(ev.t) : null;
    if (totals) return totals.out + " out then · " + totals.homes.toLocaleString() + " homes · " + totals.prov + " SK";
  }
  const cards = [...document.querySelectorAll("#list .card")];
  const n = cards.length;
  if (!n) return mode === "scheduled" ? "Nothing planned" : "No outages reported";
  if (chronoActive){
    const ev = timeline[+document.getElementById("play-range").value];
    const totals = ev ? chronoTotals(ev.t) : null;
    if (totals) return totals.out + " out then · " + totals.homes.toLocaleString() + " homes · " + totals.prov + " SK";
  }
  if (mode === "scheduled") return n + (n === 1 ? " planned outage" : " planned outages");
  const cityN = cards.filter(c => !c.classList.contains("province-card")).length;
  const provN = n - cityN;
  if (!cityN) return "All clear" + (provN ? " · " + provN + " SaskPower" : "");
  const homesOut = (lastCases || []).reduce((a, c) => a + (c.curCust || 0), 0);
  return cityN + " out · " + homesOut.toLocaleString() + " homes · " + provN + " SK";
}
let _resnap = false;
function refreshSheetSummary(){
  const sum = sheetSummary();
  handle.dataset.sum = sum;
  handle.dataset.state = drawerState;
  const action = drawerState === "collapsed" ? "Open outage list" : "Resize outage list";
  const label = action + " — " + sum + (drawerState === "collapsed" ? "" : ". Drag to resize");
  handle.setAttribute("aria-label", label);
  handle.title = drawerState === "collapsed" ? "Tap to open" : "Drag to resize";
  if (!_resnap && isCompact() && drawerState === "peek"){
    _resnap = true;
    try { setDrawer("peek", null, false); } finally { _resnap = false; }
  }
}
// Every list mutation path (city load, province append, chrono scrub, mode
// switch) re-measures the one-card peek, so a card is never left half cut.
if (window.MutationObserver){
  const resnap = () => {
    if (!isCompact()) return;
    if (drawerState === "peek"){ setDrawer("peek", null, false); return; } // before the next paint
    if (drawerState === "custom"){
      const h = parseFloat(drawerList().style.maxHeight) || 0;
      if (h <= 24) return;
      const stop = snapListH(h);
      if (Math.abs(stop - h) >= 2) setDrawer("custom", stop, false);
    }
  };
  // Card text, counts and classes all change during a timeline scrub without
  // replacing #list's children, so watch the whole subtree, not just its top.
  new MutationObserver(() => { refreshSheetSummary(); resnap(); }).observe(drawerList(),
    { childList: true, subtree: true, characterData: true });
}
handle.addEventListener("pointerdown", (e) => {
  if (!isCompact() || archiveOpen) return;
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
  handle.setAttribute("aria-expanded", "true");
  refreshSheetSummary();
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
      const h = parseFloat(drawerList().style.maxHeight) || 0;
      cur = h < peekH() * 0.6 ? "collapsed" : h > (peekH() + expandedH()) / 2 ? "expanded" : "peek";
    }
    setDrawer(cur === "collapsed" ? "peek" : cur === "peek" ? "expanded" : "collapsed");
  } else if (wasDrag.moved){
    // Release stays exactly where dropped (clamped to min/max only). The drop
    // zone is read from the inline height: the list keeps 13px of padding, so
    // its rect never reaches 0 and a bottom drop used to stick at "custom".
    const h = parseFloat(drawerList().style.maxHeight) || 0;
    const stop = snapListH(h);
    if (stop <= 24) setDrawer("collapsed", null, false);
    else { setDrawer("custom", stop, false); handle.setAttribute("aria-expanded","true"); positionPlaybar(); }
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
  if (!isCompact() || archiveOpen) return;
  const h = drawerList().getBoundingClientRect().height;
  if (e.key === "ArrowUp"){ e.preventDefault(); setDrawer("custom", h + 48); }
  else if (e.key === "ArrowDown"){ e.preventDefault(); setDrawer("custom", h - 48); }
  else if (e.key === "Enter" || e.key === " "){ e.preventDefault(); drag = { moved:false }; endDrag(false); }
});
// Map credits follow the layout: inside the drawer footer on phones (where
// the drawer owns the bottom of the screen), Leaflet's corner on wide layouts.
function placeAttribution(){
  const attr = document.querySelector(".leaflet-control-attribution");
  const host = document.getElementById("credit");
  const corner = document.querySelector(".leaflet-bottom.leaflet-right");
  if (!attr) return;
  if (isCompact() || isRail()){
    if (host && attr.parentElement !== host) host.appendChild(attr);
  } else if (corner && attr.parentElement !== corner){
    corner.appendChild(attr);
  }
}
function positionPlaybar(){
  const bar = document.getElementById("playbar");
  if (isCompact() && archiveOpen){ bar.hidden = true; return; }
  if (!isCompact()){ bar.style.bottom = ""; return; }
  const sheetH = sheet.getBoundingClientRect().height;
  // Ride just above the drawer whatever height it is: never buried under an
  // expanded sheet, never floating mid-map when collapsed.
  bar.style.bottom = (sheetH + 10) + "px";
  fitLegendPanel();
  if (typeof positionResetToast === "function") positionResetToast();
}
let _layoutKind = isCompact() ? "compact" : isRail() ? "rail" : "wide";
window.addEventListener("resize", () => {
  // Rotation / keyboard / split-view: re-derive the drawer stop from the new
  // map height instead of keeping a stale pixel height.
  const kind = isCompact() ? "compact" : isRail() ? "rail" : "wide";
  if (kind !== _layoutKind){
    _layoutKind = kind;
    drawerList().scrollTop = 0; // list geometry changed shape entirely
  }
  if (!isCompact()){ drawerList().style.maxHeight = ""; }
  else if (drawerState === "custom"){
    const list = drawerList();
    const h = parseFloat(list.style.maxHeight) || 0;
    list.style.maxHeight = Math.max(0, Math.min(h, drawerMaxH())) + "px";
  } else if (drawerState === "expanded"){
    drawerList().style.maxHeight = expandedH() + "px";
  } else if (drawerState === "peek"){
    drawerList().style.maxHeight = peekListH() + "px";
  }
  updateScopeBtn();
  placeAttribution();
  if (legendPanel.classList.contains("open")) fitLegendPanel();
  positionPlaybar();
  positionReportMenu();
  // A portrait framing must not follow the phone into landscape: the camera
  // that framed Saskatoon on a 390x844 pane shows a corner of it at zoom 13 on
  // a 390px-tall one. Re-fit what the reader is looking at, but only while the
  // camera is still ours to move. The answer is captured now, because
  // invalidateSize() fires a moveend of its own moments later.
  const autoCam = !userCamera && !checkedPoint && !!fitBoundsCache;
  clearTimeout(_refitT);
  if (autoCam) _refitT = setTimeout(() => {
    if (checkedPoint || !fitBoundsCache) return;
    fitScope(scopeTarget(), false);
  }, 260);
});
let _refitT = 0;
function showToast(msg){
  let t = document.getElementById("toast");
  if (!t){ t = document.createElement("div"); t.id = "toast"; t.hidden = true;
    t.setAttribute("role","status"); t.setAttribute("aria-live","polite"); document.body.appendChild(t); }
  t.textContent = msg; t.hidden = false; t.className = "show";
  const mr = map.getContainer().getBoundingClientRect();
  t.style.bottom = Math.round(Math.max(12, mr.bottom - bottomStackTop() + 12)) + "px";
  clearTimeout(t._h);
  // An opacity-0 toast is still a 40px box sitting over the map: hide the box
  // with the class, so nothing invisible steals map height or a tap target.
  t._h = setTimeout(() => { t.className = ""; t.hidden = true; }, 4000);
}
function hideToast(){
  const t = document.getElementById("toast");
  if (t){ clearTimeout(t._h); t.className = ""; t.hidden = true; }
}
let timeline = [], playTimer = null;
const PLAY_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.5 5.5v13l10.5-6.5z"/></svg>';
const PAUSE_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6.5 5.5h3.5v13H6.5zM14 5.5h3.5v13H14z"/></svg>';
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
  if (replayActive) return;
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
  const hasActiveCity = activeCityCases().length > 0;
  bar.hidden = (isCompact() && archiveOpen) || timeline.length < 2 || (!hasActiveCity && !chronoActive && !pendingShareT);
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
// Density strip under the play track. The old build drew one 2px spike per
// timeline stop, so a busy storm became an unreadable barcode. Binning the
// same stops into 26 fixed columns gives a readable histogram: taller bar =
// more changes in that slice, colour = the dominant kind (red out, green
// restored, amber partial change, teal SaskPower restored).
const TICK_BINS = 26;
let _ticksSig = "";
function renderPlayTicks(){
  const box = document.getElementById("play-ticks");
  if (!box) return;
  const src = replayActive ? replayTimeline : timeline;
  const t0 = src.length ? src[0].t : 0;
  const t1 = src.length ? src[src.length - 1].t : 0;
  const sig = (replayActive ? "R|" : "L|") + src.map(ev => ev.t + ":" + ev.kind).join("|");
  if (sig === _ticksSig) return;
  _ticksSig = sig;
  box.innerHTML = "";
  if (src.length < 2) return;
  const bins = new Array(TICK_BINS).fill(null);
  const span = Math.max(1, t1 - t0);
  for (const ev of src){
    const k = Math.min(TICK_BINS - 1, Math.max(0, Math.floor((ev.t - t0) / span * TICK_BINS)));
    const b = bins[k] || (bins[k] = { n: 0, kinds: {} });
    b.n++; b.kinds[ev.kind] = (b.kinds[ev.kind] || 0) + 1;
  }
  const colorFor = (kinds) => {
    let best = "out", n = -1;
    for (const k in kinds) if (kinds[k] > n){ n = kinds[k]; best = k; }
    return best === "restored" ? "#4ade80"
      : best === "prov-restored" ? "#2dd4bf"
      : best === "report" ? "#c084fc"
      : best === "change" || best === "prov" ? "#fbbf24" : "#f87171";
  };
  const max = Math.max(1, ...bins.map(b => (b ? b.n : 0)));
  const frag = document.createDocumentFragment();
  for (const b of bins){
    const bar = document.createElement("span");
    bar.className = "tickb";
    if (b){
      bar.style.background = colorFor(b.kinds);
      bar.style.height = Math.round(2 + (b.n / max) * 6) + "px";
      bar.style.opacity = ".95";
    } else {
      bar.style.height = "2px";
      bar.style.opacity = ".22";
    }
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
  syncChronoDrawerOrder(t);
}
function syncChronoDrawerOrder(t){
  const list = document.getElementById("list");
  const group = list.querySelector('.group[data-g="city"]');
  const cards = [...list.querySelectorAll(".card[data-serial]")];
  const bySerial = new Map(timelineCases().map(c => [c.serial, c]));
  let active = 0;
  const ranked = cards.map(card => {
    const c = bySerial.get(card.dataset.serial);
    const count = c ? countAt(c, t) : null;
    if (count > 0) active++;
    return { card, rank: count === null ? 2 : count > 0 ? 0 : 1,
      count: count || 0, start: c ? parseCityTime(c.outTime).getTime() || 0 : 0 };
  });
  if (group){
    const gn = group.querySelector(".gn");
    if (gn) gn.textContent = active + " out then";
    const dot = group.querySelector(".gdot");
    if (dot) dot.className = "gdot " + (active ? "c-f87171" : "c-4ade80");
  }
  ranked.sort((a,b) => a.rank - b.rank || b.count - a.count || a.start - b.start);
  const provGroup = list.querySelector('.group[data-g="prov"]');
  ranked.forEach(({card}) => list.insertBefore(card, provGroup));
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
  syncSpeedBtn();
  if (was) return; // onScrub's rAF renders once per frame; don't double-render per input event
  shrinkDrawerForCentering();
  load(); // drawer gains restored cards so every event can scroll
  if (map.hasLayer(layer)) map.removeLayer(layer);
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  syncReportVisibility();
  document.getElementById("addr-result").hidden = true; // live verdict is stale at a past playhead
  if (!map.hasLayer(chronoLayer)) chronoLayer.addTo(map);
  ensureHistory(); ensureProvHistory();
  renderChrono();
  refreshSheetSummary();
}
function exitChrono(reload = true){
  const was = chronoActive;
  chronoActive = false;
  if (!replayActive){ playSpeed = 1; syncSpeedBtn(); }
  if (was) scheduleSyncUrl(); // back to live: ?t= leaves the URL
  if (was) updateHeaderCounts();
  lastChronoSerial = null;
  document.body.classList.remove("scrubbing");
  if (was && reload) load(); // drawer back to still-out only
  chronoLayer.clearLayers(); chronoCache.clear();
  if (map.hasLayer(chronoLayer)) map.removeLayer(chronoLayer);
  if (!map.hasLayer(layer)) layer.addTo(map);
  if (provinceData && provinceLoadedMode === mode && !map.hasLayer(provinceLayer)) provinceLayer.addTo(map);
  syncReportVisibility();
  if (was && checkedPoint) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
  if (was && !replayActive) buildTimeline();
}
// Drawer follows the playhead: smooth-scroll the list (never the page) to
// the card for the event at the playhead, unless the user just scrolled
// the drawer by hand (then highlight only, for a few seconds).
let lastChronoSerial = null, lastManualListScroll = 0, autoScrollUntil = 0, selectedSerial = null, selectedRegion = null;
// A rebuilt list keeps its scroll offset, which after a rewind lands mid-card:
// the top row of glyphs was sliced in half down the drawer's edge. Nudge the
// offset onto the nearest card boundary so the list always starts on a card.
function snapListTop(){
  const list = document.getElementById("list");
  if (!list) return;
  const want = list.scrollTop;
  if (want <= 1) return;
  const lr = list.getBoundingClientRect();
  let bestTop = want, bestDelta = Infinity;
  for (const el of list.querySelectorAll(".card, .group")){
    const top = want + (el.getBoundingClientRect().top - lr.top);
    if (top < 0) continue;
    const d = Math.abs(top - want);
    if (d < bestDelta){ bestDelta = d; bestTop = top; }
  }
  if (bestDelta > 0.5 && bestDelta < 140) list.scrollTop = bestTop;
}
function scrollCardIntoList(card){
  // A collapsed handle or a one-card peek cannot show a scrolled card: scrolling
  // it leaves a headline sliced under the drawer's top edge. Auto-scroll only
  // where there is a list worth scrolling.
  if (isCompact() && drawerState !== "expanded" && drawerState !== "custom") return;
  const list = document.getElementById("list");
  const lr = list.getBoundingClientRect(), cr = card.getBoundingClientRect();
  // Top-align exactly, never 4px above: a 4px sliver of the previous card's
  // headline under the drawer's top edge is the same sliced stub as a 4px
  // sliver at the bottom.
  const target = list.scrollTop + (cr.top - lr.top);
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
  const lbl = document.getElementById("play-label");
  if (replayActive){
    const ev = replayTimeline[i];
    const tot = ev ? replayTotalsAt(ev.t) : null;
    if (ev && tot){
      const sumTxt = tot.homes > 0
        ? tot.homes.toLocaleString() + " out · " + tot.out + " city"
        : tot.prov > 0 ? "0 city · " + tot.prov + " SK" : "All clear";
      lbl.textContent = playTime(ev.t) + " · " + sumTxt;
    } else {
      lbl.textContent = ev ? playTime(ev.t) : "";
    }
    range.style.setProperty("--pct", (+range.max ? (+range.value / +range.max * 100) : 100) + "%");
    range.setAttribute("aria-valuetext", lbl.textContent || "Storm replay");
    document.getElementById("play-prev").disabled = i <= 0;
    document.getElementById("play-next").disabled = i >= +range.max;
    if (ev){
      updateHeaderCounts();
      renderReplay(ev.t);
      updateReplayBanner(ev.t);
      tickUpdated();
    }
    return;
  }
  const ev = timeline[i];
  if (!chronoActive){
    lbl.textContent = timeline.length
      ? playTime(timeline[0].t) + " – now" : "";
  } else if (ev){
    lbl.textContent = playTime(ev.t) +
      (ev.kind === "prov-restored" ? " · SaskPower restored"
       : ev.kind === "restored" ? " · restored"
       : " · " + (ev.count ?? ev.c.curCust).toLocaleString() + " out");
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
  lv.setAttribute("aria-label", chronoActive ? "Back to live" : "Live");
  if (chronoActive){ updateHeaderCounts(); renderChrono(); scheduleSyncUrl(); }
}
// Scrubbing enters the chronological view; the camera never moves.
// Coalesce to one render per frame: rebuilding every polygon at input-event
// rate is what made scrubbing feel (and look) rough.
let scrubRaf = 0;
const onScrub = () => {
  pendingShareT = null; // the user's hand beats the shared moment
  if (!replayActive) enterChrono();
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
  if (playTimer){ clearInterval(playTimer); playTimer = null; }
  const b = document.getElementById("play-btn");
  if (b){ b.innerHTML = PLAY_SVG; b.setAttribute("aria-label", "Play timeline"); }
}
let playSpeed = 1;
const speedBtn = document.getElementById("play-speed");
function syncSpeedBtn(){
  if (!speedBtn) return;
  speedBtn.hidden = !(replayActive || chronoActive);
  speedBtn.textContent = playSpeed + "×";
  speedBtn.setAttribute("aria-label", "Playback speed " + playSpeed + "x");
}
function startPlaybackTimer(){
  const range = document.getElementById("play-range");
  if (playTimer){ clearInterval(playTimer); playTimer = null; }
  const b = document.getElementById("play-btn");
  if (b){ b.innerHTML = PAUSE_SVG; b.setAttribute("aria-label", "Pause timeline"); }
  const ms = Math.max(180, Math.round((replayActive ? 1000 : 1400) / playSpeed));
  playTimer = setInterval(() => {
    if (+range.value >= +range.max){ stopPlayback(); return; }
    range.value = +range.value + 1; updatePlayLabel();
    if (+range.value >= +range.max) stopPlayback(); // park on final change; Live exits
  }, ms);
}
if (speedBtn) speedBtn.onclick = () => {
  playSpeed = playSpeed === 1 ? 2 : playSpeed === 2 ? 4 : 1;
  syncSpeedBtn();
  if (playTimer) startPlaybackTimer();
};
function stepTimeline(delta){
  pendingShareT = null;
  stopPlayback();
  const range = document.getElementById("play-range");
  range.value = Math.max(0, Math.min(+range.max, +range.value + delta));
  if (replayActive){ updatePlayLabel(); return; }
  enterChrono(); updatePlayLabel(); syncUrl();
}
document.getElementById("play-prev").onclick = () => stepTimeline(-1);
document.getElementById("play-next").onclick = () => stepTimeline(1);
document.getElementById("play-live").onclick = () => {
  pendingShareT = null;
  stopPlayback();
  if (replayActive){ exitReplay(); return; }
  const range = document.getElementById("play-range");
  range.value = range.max;
  exitChrono(); updatePlayLabel(); syncUrl();
};
document.getElementById("play-btn").onclick = () => {
  pendingShareT = null;
  if (playTimer){ stopPlayback(); if (!replayActive) syncUrl(); return; }
  const range = document.getElementById("play-range");
  if (+range.value >= +range.max) range.value = 0;
  if (!replayActive) enterChrono();
  updatePlayLabel();
  startPlaybackTimer();
};
const _clockFmt = new Intl.DateTimeFormat("en-CA",
  { timeZone:"America/Regina", hour:"numeric", minute:"2-digit" });
function clockOnly(ts){
  return _clockFmt.format(new Date(ts)).replace(/\\s*p\\.m\\./i, "p")
    .replace(/\\s*a\\.m\\./i, "a").replace(/\\s+/g, "");
}
function tickUpdated(){
  if (!window._fetchedAt && !replayActive) return;
  const el = document.getElementById("updated");
  if (!el) return;
  let t;
  // Scrubbed: the freshness clock becomes the playhead clock. A stale
  // "2m ago" next to a rewound map reads as a live feed.
  if (replayActive){
    const ev = replayTimeline[+document.getElementById("play-range").value];
    t = ev ? clockOnly(ev.t) : "";
  } else if (chronoActive){
    const ev = timeline[+document.getElementById("play-range").value];
    t = ev ? clockOnly(ev.t) : "";
  } else {
    const s = Math.max(0, Math.round((Date.now()-window._fetchedAt)/1000));
    t = s < 60 ? s + "s ago" : Math.floor(s/60) + "m ago";
  }
  if (el.textContent !== t) el.textContent = t;
}
setInterval(() => { if (!document.hidden) tickUpdated(); }, 1000);
load();
loadReports();
loadProvince().catch(()=>{});
ensureHistAugment();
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
    centerPoint(lat, lng, 14);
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
const _dtdIgnoreSel = ".leaflet-control-zoom, .leaflet-popup, .map-chips, #legend-panel, #playbar, #sheet, [data-archive-panel], [data-replay-banner], #reset-toast";
const _dtd = { tap1: null, lastTapEnd: null, active: null, suppressDblUntil: 0, suppressLp: false };
function _dtdFinish(cancelled){
  const act = _dtd.active;
  if (!act) return;
  _dtd.active = null;
  _dtd.suppressLp = false;
  map.options.zoomSnap = act.origSnap;
  if (act.dragWasEnabled && !map.dragging.enabled()) map.dragging.enable();
  if (act.engaged && !cancelled){
    _dtd.suppressDblUntil = Date.now() + 450;
    userCamera = true;
    scheduleSyncUrl();
  }
}
const _mapEl = map.getContainer();
_mapEl.addEventListener("dblclick", (e) => {
  if (Date.now() < _dtd.suppressDblUntil){ e.preventDefault(); e.stopPropagation(); }
}, { capture: true });
_mapEl.addEventListener("touchstart", (e) => {
  if (e.touches.length !== 1){
    clearTimeout(_lpTimer);
    _dtd.tap1 = null;
    if (_dtd.active) _dtdFinish(true);
    return;
  }
  if (e.target && e.target.closest(_dtdIgnoreSel)){
    _dtd.tap1 = null;
    return;
  }
  const t = e.touches[0], now = Date.now();
  const prev = _dtd.lastTapEnd;
  if (prev && (now - prev.t) <= 360 && Math.hypot(t.clientX - prev.x, t.clientY - prev.y) <= 48){
    clearTimeout(_lpTimer);
    _dtd.lastTapEnd = null;
    _dtd.tap1 = null;
    _dtd.suppressLp = true;
    const r = _mapEl.getBoundingClientRect();
    _dtd.active = {
      startY: t.clientY,
      startZoom: map.getZoom(),
      anchorLatLng: map.containerPointToLatLng([t.clientX - r.left, t.clientY - r.top]),
      origSnap: map.options.zoomSnap,
      dragWasEnabled: map.dragging.enabled(),
      engaged: false,
    };
    return;
  }
  _dtd.suppressLp = false;
  _dtd.tap1 = { t: now, x: t.clientX, y: t.clientY, moved: false };
  _lpStart = { x: t.clientX, y: t.clientY };
  clearTimeout(_lpTimer);
  _lpTimer = setTimeout(() => {
    if (_dtd.active || _dtd.suppressLp) return;
    const r = _mapEl.getBoundingClientRect();
    map.fire("contextmenu", { latlng: map.containerPointToLatLng([t.clientX - r.left, t.clientY - r.top]) });
  }, 550);
}, { capture: true, passive: true });
_mapEl.addEventListener("touchmove", (e) => {
  if (e.touches.length !== 1){
    clearTimeout(_lpTimer);
    if (_dtd.active) _dtdFinish(true);
    return;
  }
  const t = e.touches[0];
  if (_lpStart && Math.hypot(t.clientX - _lpStart.x, t.clientY - _lpStart.y) > 8) clearTimeout(_lpTimer);
  if (_dtd.tap1 && Math.hypot(t.clientX - _dtd.tap1.x, t.clientY - _dtd.tap1.y) > 10) _dtd.tap1.moved = true;
  const act = _dtd.active;
  if (!act) return;
  clearTimeout(_lpTimer);
  const dy = t.clientY - act.startY;
  if (!act.engaged && Math.abs(dy) >= 7){
    act.engaged = true;
    if (map.dragging.enabled()) map.dragging.disable();
    map.options.zoomSnap = 0;
    clearAddressForNavigation();
  }
  if (act.engaged){
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
    const targetZ = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), act.startZoom + dy / 100));
    map.setZoomAround(act.anchorLatLng, targetZ, { animate: false });
  }
}, { capture: true, passive: false });
_mapEl.addEventListener("touchend", (e) => {
  clearTimeout(_lpTimer);
  if (_dtd.active){
    const wasEngaged = _dtd.active.engaged;
    if (wasEngaged){ if (e.cancelable) e.preventDefault(); e.stopPropagation(); }
    _dtdFinish(false);
    return;
  }
  if (_dtd.tap1 && !_dtd.tap1.moved && e.touches.length === 0 && (Date.now() - _dtd.tap1.t) <= 320){
    const ct = e.changedTouches && e.changedTouches[0];
    _dtd.lastTapEnd = { t: Date.now(), x: ct ? ct.clientX : _dtd.tap1.x, y: ct ? ct.clientY : _dtd.tap1.y };
  }
  _dtd.tap1 = null;
}, { capture: true, passive: false });
_mapEl.addEventListener("touchcancel", () => {
  clearTimeout(_lpTimer);
  _dtd.tap1 = null;
  if (_dtd.active) _dtdFinish(true);
}, { capture: true, passive: true });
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
    load(); loadReports(); loadProvince().catch(()=>{}); ensureHistAugment(true);
    showToast("↻ Refreshed");
  }
});
// Resting drawer height is derived from the rendered card, not a CSS guess.
setDrawer(restDrawerState(), null, false);
placeAttribution();
positionPlaybar();
setTimeout(() => {
  map.invalidateSize();
  if (drawerState === "peek" || drawerState === "expanded" || drawerState === "collapsed")
    setDrawer(drawerState, null, false);
  positionPlaybar();
}, 300);
let _resizeT = null;
window.addEventListener("resize", () => { clearTimeout(_resizeT); _resizeT = setTimeout(() => map.invalidateSize(), 150); });
if (window.visualViewport) visualViewport.addEventListener("resize", () => {
  clearTimeout(_resizeT);
  _resizeT = setTimeout(() => { map.invalidateSize(); positionPlaybar(); positionResetToast(); positionReportMenu(); }, 100);
});
window.addEventListener("offline", () => showToast("⚠️ You're offline — showing last data"));
window.addEventListener("online", () => { showToast("Back online — refreshing"); load(); });
window.addEventListener("orientationchange", () => setTimeout(() => map.invalidateSize(), 300));
let autoTick = 0;
function autoRefresh(){ if (document.hidden || replayActive) return; load(); if (++autoTick % 5 === 0) loadProvince().catch(()=>{}); }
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
setInterval(() => { if (!document.hidden && mode === "current" && !chronoActive && !replayActive && document.getElementById("auto").getAttribute("aria-pressed") === "true") loadReports(); }, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !replayActive && document.getElementById("auto").getAttribute("aria-pressed") === "true"){ load(); loadReports(); } });

/* ===================================================================
   ARCHIVE EXPLORER, VULNERABILITY HOTSPOTS & STORM TIME-LAPSE REPLAY
   =================================================================== */
let archiveTab = "storms";
let archiveDays = "all";
let hotspotSource = "all";
let archiveLoading = false;

function fmtDurMin(m){
  if (m === null || m === undefined || !Number.isFinite(+m)) return "—";
  const mins = Math.max(0, Math.round(+m));
  if (mins < 60) return mins + "m";
  const h = Math.floor(mins / 60), rem = mins % 60;
  return rem ? h + "h " + rem + "m" : h + "h";
}
function fmtShortDate(ts){
  if (!ts) return "—";
  return new Date(ts).toLocaleDateString("en-CA", { timeZone: "America/Regina", month: "short", day: "numeric" });
}
function fmtSpan(startTs, endTs){
  if (!startTs) return "—";
  const tz = "America/Regina";
  const sd = new Date(startTs).toLocaleDateString("en-CA", { timeZone: tz, month: "short", day: "numeric" });
  const ed = endTs ? new Date(endTs).toLocaleDateString("en-CA", { timeZone: tz, month: "short", day: "numeric" }) : "";
  const st = clockOnly(startTs);
  if (!endTs) return sd + " " + st;
  const et = clockOnly(endTs);
  return sd === ed ? (sd + " " + st + "–" + et) : (sd + " " + st + " – " + ed + " " + et);
}
function fmtFeederShort(raw){
  const s = String(raw || "").trim();
  const m = s.match(/^(?:Cowley|Cow|EdAve|NCentral|NC|PHill|PleasantHill|Sutherland)[_-]*(.+)$/i);
  const tail = m ? m[1] : s;
  return tail.replace(/_/g, " ").replace(/(\\d+)(kV)/gi, "$1 $2");
}
function areaName(raw, lat, lng){
  const key = Number.isFinite(lat) && Number.isFinite(lng) ? lat.toFixed(3) + "," + lng.toFixed(3) : "";
  if (key && areaCache[key]) return areaCache[key];
  const s = String(raw || "");
  if (s.startsWith("Cowley") || s.startsWith("Cow_")) return "Cowley / North Industrial";
  if (s.startsWith("EdAve")) return "Edmonton Ave / Caswell";
  if (s.startsWith("NCentral") || s.startsWith("NC_")) return "North Central / City Park";
  if (s.startsWith("PHill")) return "Pleasant Hill / West";
  if (s.startsWith("Sutherland")) return "Sutherland";
  if (s.startsWith("PleasantHill")) return "Pleasant Hill";
  return s.replace(/_/g, " ");
}
function enrichHotspotAreas(cityAreas){
  const todo = (cityAreas || []).filter(a => Number.isFinite(a.lat) && Number.isFinite(a.lng) && !(areaKey(a) in areaCache));
  if (!todo.length) return;
  (async () => {
    for (const a of todo){
      try {
        const r = await fetch("/outages/geocode?area=1&lat=" + a.lat + "&lng=" + a.lng);
        if (r.ok){
          const d = await r.json();
          const ad = (d && d.address) || {};
          const resolved = (ad.neighbourhood || ad.suburb || ad.city_district || ad.town || ad.village || "").replace(/Husdson/g, "Hudson");
          areaCache[areaKey(a)] = resolved;
          try { localStorage.setItem("areaNames", JSON.stringify(areaCache)); } catch {}
          if (resolved && archiveOpen && archiveTab === "hotspots"){
            const el = document.querySelector('[data-hotspot-focus="' + CSS.escape("city:" + a.area) + '"] .ah-hood');
            if (el) el.textContent = resolved;
          }
        }
      } catch {}
    }
  })();
}
function setArchiveOpen(open){
  archiveOpen = !!open;
  document.body.classList.toggle("archive-open", archiveOpen);
  const panel = document.getElementById("archive-panel");
  if (panel) panel.hidden = !archiveOpen;
  const toggle = document.querySelector("[data-archive-toggle]");
  if (toggle) toggle.setAttribute("aria-expanded", String(archiveOpen));
  const railLbl = document.querySelector(".rail-label");
  if (railLbl) railLbl.textContent = archiveOpen ? "Archive" : "Outages";
  if (archiveOpen && legendPanel.classList.contains("open")) setLegendOpen(false);
  if (!archiveOpen && !replayActive && isCompact()) setDrawer(drawerState, null, false);
  refreshSheetSummary();
  positionPlaybar();
  if (!archiveOpen && !replayActive) buildTimeline();
  if (!isCompact()) setTimeout(() => map.invalidateSize({ pan: false }), 30);
  if (archiveOpen) ensureArchiveData();
}
async function ensureArchiveData(){
  archiveLoading = true;
  renderArchiveBody();
  try {
    const tasks = [];
    if (!archiveSummaryCache.has(archiveDays)){
      tasks.push(fetch("/outages/archive/summary?days=" + encodeURIComponent(archiveDays))
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d) archiveSummaryCache.set(archiveDays, d); }));
    }
    const hKey = archiveDays + ":" + hotspotSource;
    if (!archiveHotspotCache.has(hKey)){
      tasks.push(fetch("/outages/archive/hotspots?days=" + encodeURIComponent(archiveDays) + "&source=" + encodeURIComponent(hotspotSource))
        .then(r => r.ok ? r.json() : null)
        .then(d => { if (d) archiveHotspotCache.set(hKey, d); }));
    }
    await Promise.all(tasks);
  } catch {}
  archiveLoading = false;
  renderArchiveBody();
}
function renderArchiveTabs(){
  document.querySelectorAll("[data-archive-tab]").forEach(b => {
    const on = b.dataset.archiveTab === archiveTab;
    b.setAttribute("aria-pressed", String(on));
    b.setAttribute("aria-selected", String(on));
  });
}
function renderArchiveBody(){
  renderArchiveTabs();
  document.querySelectorAll("[data-arch-days]").forEach(b => {
    b.setAttribute("aria-pressed", String(b.dataset.archDays === archiveDays));
  });
  const body = document.getElementById("arch-body");
  if (!body) return;
  const sum = archiveSummaryCache.get(archiveDays);
  const hot = archiveHotspotCache.get(archiveDays + ":" + hotspotSource);
  const srcPills = archiveTab === "hotspots"
    ? [["all", "All"], ["city", "SL&amp;P"], ["saskpower", "SaskPower"]].map(([val, lbl]) =>
        '<button type="button" class="arch-pill" data-arch-src="' + val + '" aria-pressed="' + String(hotspotSource === val) + '">' + lbl + "</button>"
      ).join("")
    : "";
  const covRange = sum && sum.archiveSince && sum.archiveUntil
    ? fmtShortDate(sum.archiveSince) + " – " + fmtShortDate(sum.archiveUntil)
    : (archiveDays === "all" ? "full archive" : "last " + archiveDays + "d");
  const filterRow = (srcPills
    ? '<div class="arch-filters"><div class="arch-pills" role="group" aria-label="Utility filter">' + srcPills + '</div><div class="arch-cov">Unplanned · <b>' + esc(covRange) + "</b></div></div>"
    : '<div class="arch-cov">Unplanned · <b>' + esc(covRange) + "</b> · split at &gt;1h clear</div>");

  if (archiveLoading && ((archiveTab === "storms" && !sum) || (archiveTab === "hotspots" && !hot))){
    body.innerHTML = filterRow + '<div class="arch-empty">Loading historical archive…</div>';
    wireArchiveBodyHandlers();
    return;
  }

  if (archiveTab === "storms"){
    if (!sum || sum.available === false){
      body.innerHTML = filterRow + '<div class="arch-empty">Permanent outage archive is not available on this environment yet.</div>';
      wireArchiveBodyHandlers();
      return;
    }
    const t = sum.totals || {};
    const cityMed = fmtDurMin(t.cityMedianRestoreMin);
    const cityP90 = fmtDurMin(t.cityP90RestoreMin);
    const spMed = fmtDurMin(t.saskPowerMedianDurationMin);
    const spP90 = fmtDurMin(t.saskPowerP90DurationMin);
    const spCad = t.saskPowerAvgUpdateIntervalMin != null ? ("alerts ~" + Math.round(t.saskPowerAvgUpdateIntervalMin) + "m in storms") : "2–3h updates";
    const kpiHtml = '<div class="arch-kpis">' +
      '<div class="arch-kpi"><div class="arch-kpi-h"><i class="c-f87171" aria-hidden="true"></i>Saskatoon L&amp;P</div>' +
        '<div class="arch-kpi-v">' + esc(cityMed) + ' <span class="arch-kpi-u">typical</span></div>' +
        '<div class="arch-kpi-s"><span class="nw">9 in 10 &le; ' + esc(cityP90) + '</span> · <span class="nw">' + (t.cityCases || 0).toLocaleString() + ' outages</span> · <span class="nw">' + (t.cityPeakCustomers || 0).toLocaleString() + " peak</span></div></div>" +
      '<div class="arch-kpi"><div class="arch-kpi-h"><i class="c-fbbf24" aria-hidden="true"></i>SaskPower</div>' +
        '<div class="arch-kpi-v">' + esc(spMed) + ' <span class="arch-kpi-u">typical</span></div>' +
        '<div class="arch-kpi-s"><span class="nw">9 in 10 &le; ' + esc(spP90) + '</span> · <span class="nw">' + esc(spCad) + "</span></div></div>" +
      '</div><div class="arch-trust">City = 1-min street feed · SaskPower = 2–3h areas, no home counts.</div>';

    const causes = sum.topCauses || [];
    const maxCauseCases = Math.max(1, ...causes.map(c => c.cases || 0));
    const causesHtml = causes.length
      ? '<div class="arch-causes"><div class="arch-sec">Top causes · ' + (t.communityReports || 0).toLocaleString() + " neighbour reports archived</div>" +
        '<div class="cause-list">' + causes.slice(0, 4).map(c => {
          const pct = Math.max(10, Math.round(((c.cases || 0) / maxCauseCases) * 100));
          return '<div class="cause-row"><div class="cause-top"><b>' + esc(c.cause) + "</b><span>" +
            (c.cases || 0) + ((c.cases || 0) === 1 ? " outage · " : " outages · ") + (c.totalCustomers || 0).toLocaleString() + " homes · typical " +
            esc(fmtDurMin(c.medianDurationMin)) + '</span></div><div class="cause-bar"><div class="cause-fill" data-pct="' + pct + '"></div></div></div>';
        }).join("") + "</div></div>"
      : "";

    const storms = sum.storms || [];
    const evTotal = t.segmentedEvents != null ? t.segmentedEvents : storms.length;
    const stormsHtml = storms.length
      ? '<div class="arch-sec">Outages &amp; storms (' + evTotal + ')</div><div class="arch-list">' +
        storms.map((s, idx) => {
          const isSingle = s.eventType === "outage" || ((s.cityCases || 0) <= 1 && (s.saskPowerIncidents || 0) <= 1);
          const sev = isSingle ? "sev-single" : s.severity === "major" ? "sev-major" : s.severity === "moderate" ? "sev-moderate" : "sev-minor";
          const badge = isSingle ? "Single outage" : (s.severity ? s.severity + " storm" : "storm");
          const durStr = s.durationHours != null ? fmtDurMin(Math.round(s.durationHours * 60)) : "—";
          const metaLine = isSingle
            ? ((s.cityCases || 0) > 0
                ? "<b>" + (s.cityTotalAffected || 0).toLocaleString() + "</b> Saskatoon homes" +
                  ((s.saskPowerRegions || 0) > 0 ? " · <b>" + s.saskPowerRegions + "</b> SK region" : "") +
                  " · <b>" + esc(durStr) + "</b>"
                : "<b>" + (s.saskPowerRegions || 1) + "</b> SK region · <b>" + esc(durStr) + "</b>")
            : "<b>" + (s.cityTotalAffected || 0).toLocaleString() + "</b> city homes (peak <b>" + (s.cityPeakCustomers || 0).toLocaleString() + "</b>) · <b>" +
              (s.saskPowerRegions || 0) + "</b> SK regions · <b>" + esc(durStr) + "</b>";
          return '<button type="button" class="arch-storm" data-storm-load="' + esc(s.id) + '" data-storm-idx="' + idx + '">' +
            '<span class="as-top"><span class="as-title">' + esc(s.title) + '</span><span class="as-sev ' + sev + '">' + esc(badge) + "</span></span>" +
            '<span class="as-meta">' + metaLine + "</span>" +
            '<span class="as-cta"><span>' + esc(fmtSpan(s.startTs, s.endTs)) + "</span><span>▶ Replay</span></span>" +
            "</button>";
        }).join("") + "</div>"
      : '<div class="arch-empty">No outages or storms in this time window. Try "All".</div>';

    body.innerHTML = filterRow + kpiHtml + stormsHtml + causesHtml;
    body.querySelectorAll(".cause-fill[data-pct]").forEach(el => { el.style.width = el.dataset.pct + "%"; });
  } else {
    if (!hot || hot.available === false){
      body.innerHTML = filterRow + '<div class="arch-empty">Hotspot analytics are not available on this environment yet.</div>';
      wireArchiveBodyHandlers();
      return;
    }
    const cityAreas = hot.cityAreas || [];
    const spRegions = hot.saskPowerRegions || [];
    const sections = [];
    if (cityAreas.length){
      sections.push('<div class="arch-sec">Saskatoon L&amp;P — Repeat feeders &amp; areas</div><div class="arch-list">' +
        cityAreas.map((a, idx) => {
          const hood = areaName(a.area, a.lat, a.lng);
          const fShort = fmtFeederShort(a.area);
          const showCode = hood !== a.area ? ' <span class="ah-code" title="' + esc(a.area) + '">· ' + esc(fShort) + "</span>" : "";
          const avgSrc = a.avgRestoreMin != null ? a.avgRestoreMin : a.medianRestoreMin;
          const cnt = a.outages || 0;
          return '<button type="button" class="arch-hot" data-hotspot-focus="city:' + esc(a.area) + '" data-hot-kind="city" data-hot-idx="' + idx + '">' +
            '<span class="ah-top"><span class="ah-name"><span class="ah-hood">' + esc(hood) + "</span>" + showCode + '</span><span class="ah-rank">#' + (idx + 1) + "</span></span>" +
            '<span class="ah-meta"><b>' + cnt + (cnt === 1 ? "</b> outage · <b>" : "</b> outages · <b>") + (a.totalCustomersAffected || 0).toLocaleString() + "</b> homes" +
              (a.lastOutageTs ? " · Last " + esc(fmtShortDate(a.lastOutageTs)) : "") + "</span>" +
            '<span class="ah-meta">Avg <b>~' + esc(fmtDurMin(avgSrc)) + "</b> (typical " + esc(fmtDurMin(a.medianRestoreMin)) + " · 9 in 10 &le; " + esc(fmtDurMin(a.p90RestoreMin)) + ")" +
              (a.topCause ? " · " + esc(a.topCause) : "") + "</span>" +
            "</button>";
        }).join("") + "</div>");
    }
    if (spRegions.length){
      sections.push('<div class="arch-sec">SaskPower — Repeat regions &amp; update cadence</div><div class="arch-list">' +
        spRegions.map((r, idx) => {
          const cad = r.avgUpdateIntervalMin != null ? ("~" + Math.round(r.avgUpdateIntervalMin) + "m alerts") : "2–3h alerts";
          const avgSrc = r.avgDurationMin != null ? r.avgDurationMin : r.medianDurationMin;
          const cnt = r.incidents || 0;
          return '<button type="button" class="arch-hot" data-hotspot-focus="sp:' + esc(r.region) + '" data-hot-kind="sp" data-hot-idx="' + idx + '">' +
            '<span class="ah-top"><span class="ah-name">' + esc(r.region) + '</span><span class="ah-rank">#' + (idx + 1) + "</span></span>" +
            '<span class="ah-meta"><b>' + cnt + (cnt === 1 ? "</b> incident · <b>" : "</b> incidents · <b>") + (r.totalOutageHours || 0) + "h</b> total dark" +
              (r.lastIncidentTs ? " · Last " + esc(fmtShortDate(r.lastIncidentTs)) : "") + "</span>" +
            '<span class="ah-meta">Avg <b>~' + esc(fmtDurMin(avgSrc)) + "</b> (9 in 10 &le; " + esc(fmtDurMin(r.p90DurationMin)) + ") · " + esc(cad) + "</span>" +
            "</button>";
        }).join("") + "</div>");
    }
    body.innerHTML = filterRow + (sections.length ? sections.join("") : '<div class="arch-empty">No vulnerable areas recorded for this filter.</div>');
    enrichHotspotAreas(cityAreas);
  }
  wireArchiveBodyHandlers();
}
function wireArchiveBodyHandlers(){
  document.querySelectorAll("[data-arch-src]").forEach(b => b.onclick = () => {
    hotspotSource = b.dataset.archSrc;
    ensureArchiveData();
  });
  document.querySelectorAll("[data-storm-load]").forEach(b => b.onclick = () => {
    const sum = archiveSummaryCache.get(archiveDays);
    const s = sum && sum.storms && sum.storms[+b.dataset.stormIdx];
    if (s) loadStormReplay(s);
  });
  document.querySelectorAll("[data-hotspot-focus]").forEach(b => b.onclick = () => {
    focusHotspot(b.dataset.hotKind, +b.dataset.hotIdx, b);
  });
}

function focusHotspot(kind, idx, btnEl){
  const hot = archiveHotspotCache.get(archiveDays + ":" + hotspotSource);
  if (!hot) return;
  const item = kind === "city" ? (hot.cityAreas || [])[idx] : (hot.saskPowerRegions || [])[idx];
  if (!item) return;
  document.querySelectorAll(".arch-hot.active").forEach(el => el.classList.remove("active"));
  if (btnEl) btnEl.classList.add("active");
  hotspotLayer.clearLayers();
  const geom = item.geomHash && hot.geometries ? hot.geometries[item.geomHash] : null;
  let targetLayer = null;
  const boundsPts = [];
  const popup = kind === "city"
    ? "<b>" + esc(areaName(item.area, item.lat, item.lng)) + '</b> <span class="pp-note">· ' + esc(fmtFeederShort(item.area)) + "</span><br><b>" +
      (item.outages || 0) + "</b> unplanned outages · <b>" + (item.totalCustomersAffected || 0).toLocaleString() + "</b> homes" +
      (item.lastOutageTs ? " · Last " + esc(fmtShortDate(item.lastOutageTs)) : "") +
      "<br>Avg restore: <b>~" + esc(fmtDurMin(item.avgRestoreMin != null ? item.avgRestoreMin : item.medianRestoreMin)) +
      "</b> (typical " + esc(fmtDurMin(item.medianRestoreMin)) + ")<br>9 in 10 &le; <b>" + esc(fmtDurMin(item.p90RestoreMin)) + "</b>" +
      (item.topCause ? "<br>Top cause: " + esc(item.topCause) : "")
    : "<b>" + esc(item.region) + "</b><br><b>" + (item.incidents || 0) + "</b> unplanned incidents · <b>" + (item.totalOutageHours || 0) +
      "h</b> total dark" + (item.lastIncidentTs ? " · Last " + esc(fmtShortDate(item.lastIncidentTs)) : "") +
      "<br>Avg duration: <b>~" + esc(fmtDurMin(item.avgDurationMin != null ? item.avgDurationMin : item.medianDurationMin)) +
      "</b> · 9 in 10 &le; <b>" + esc(fmtDurMin(item.p90DurationMin)) + "</b><br>Updates: <b>" +
      (item.avgUpdatesPerIncident || 0) + "/inc</b> · ~" +
      esc(item.avgUpdateIntervalMin != null ? Math.round(item.avgUpdateIntervalMin) + "m" : "—") + " apart";

  if (geom && Array.isArray(geom.polygons) && geom.polygons.length){
    for (const ring of geom.polygons){
      if (!ring || ring.length < 3) continue;
      const poly = L.polygon(ring, {
        renderer: _svgRenderer, color: "#f5b544", weight: 3.5, fillColor: "#f5b544", fillOpacity: 0.28, opacity: 0.98
      }).bindPopup(popup, POPUP_OPTS).addTo(hotspotLayer);
      if (!targetLayer) targetLayer = poly;
      boundsPts.push(...ring);
    }
  } else if (Number.isFinite(item.lat) && Number.isFinite(item.lng)){
    targetLayer = L.circleMarker([item.lat, item.lng], {
      renderer: _svgRenderer, radius: 11, color: "#f5b544", weight: 3, fillColor: "#f5b544", fillOpacity: 0.45
    }).bindPopup(popup, POPUP_OPTS).addTo(hotspotLayer);
    boundsPts.push([item.lat, item.lng]);
  }
  if (!hotspotLayer.getLayers().length) return;
  if (!map.hasLayer(hotspotLayer)) hotspotLayer.addTo(map);
  if (isCompact() || isRail()){
    setArchiveOpen(false);
    shrinkDrawerForCentering();
  }
  if (Array.isArray(item.bbox) && item.bbox.length === 4){
    fitCamera(L.latLngBounds([[item.bbox[0], item.bbox[1]], [item.bbox[2], item.bbox[3]]]).pad(0.25), { maxZoom: kind === "city" ? 15 : 10 });
  } else if (boundsPts.length >= 2){
    fitCamera(L.latLngBounds(boundsPts).pad(0.25), { maxZoom: kind === "city" ? 15 : 10 });
  } else if (Number.isFinite(item.lat) && Number.isFinite(item.lng)){
    centerPoint(item.lat, item.lng, 14);
  }
  if (targetLayer) openPopupWhenSettled(() => targetLayer.openPopup());
}

function replayCaseStateAt(c, t){
  if (t < c.outTs) return null;
  const evs = c.events || [];
  let ev = null;
  for (const e of evs){ if (e.ts <= t) ev = e; else break; }
  let curCust = ev ? ev.curCust : (c.restoredAt && t >= c.restoredAt ? 0 : (c.peakCust || 0));
  let status = ev ? ev.status : (curCust === 0 ? "restored" : "unplanned");
  if (c.restoredAt && t >= c.restoredAt && (!ev || ev.ts <= c.restoredAt)){
    curCust = 0; status = "restored";
  }
  const gh = (ev && ev.geomHash) || c.geomHash || "";
  return {
    curCust, status, geomHash: gh,
    cause: (ev && ev.cause) || c.cause || "",
    message: (ev && ev.message) || "",
    restoreTime: (ev && ev.restoreTime) || "",
  };
}
function replayProvStateAt(inc, t){
  if (t < inc.startedAt) return null;
  const evs = inc.events || [];
  let ev = null, lastGh = inc.geomHash || "";
  for (const e of evs){
    if (e.ts <= t){
      ev = e;
      if (e.geomHash) lastGh = e.geomHash;
    } else break;
  }
  if (!ev){
    const restored = !!(inc.endedAt && t >= inc.endedAt);
    return { restored, text: "", updated: playTime(inc.startedAt), geomHash: lastGh };
  }
  return {
    restored: !!(ev.restored || !ev.present),
    text: ev.text || "",
    updated: ev.updated || playTime(ev.ts),
    geomHash: ev.geomHash || lastGh,
  };
}
function replayTotalsAt(t){
  if (!replayData) return { out: 0, homes: 0, affected: 0, prov: 0, reports: 0 };
  let out = 0, homesOut = 0, affected = 0, prov = 0, reps = 0;
  for (const c of replayData.cityCases || []){
    const st = replayCaseStateAt(c, t);
    if (!st) continue;
    affected += c.peakCust || 0;
    if (st.curCust > 0){ out++; homesOut += st.curCust; }
  }
  for (const s of replayData.saskPowerIncidents || []){
    const st = replayProvStateAt(s, t);
    if (st && !st.restored) prov++;
  }
  for (const r of replayData.reports || []){
    if (r.ts <= t) reps++;
  }
  return { out, homes: homesOut, affected, prov, reports: reps };
}
function buildReplayTimeline(data){
  const stops = new Map();
  const pushStop = (t, kind, label) => {
    if (!Number.isFinite(t)) return;
    const key = Math.round(t / 1000);
    if (!stops.has(key)) stops.set(key, { t, kind, label });
    else if (kind === "out" || kind === "change") stops.set(key, { t, kind, label });
  };
  for (const r of data.reports || []){
    pushStop(r.ts, "report", r.kind === "back" ? "Neighbour power back report" : "Early neighbour report");
  }
  for (const c of data.cityCases || []){
    pushStop(c.outTs, "out", areaName(c.desc, c.lat, c.lng) + " out");
    for (const ev of c.events || []){
      const k = ev.curCust === 0 ? "restored" : ev.ts === c.outTs ? "out" : "change";
      pushStop(ev.ts, k, areaName(c.desc, c.lat, c.lng) + (k === "restored" ? " restored" : k === "out" ? " out" : " update"));
    }
    if (c.restoredAt) pushStop(c.restoredAt, "restored", areaName(c.desc, c.lat, c.lng) + " restored");
  }
  for (const s of data.saskPowerIncidents || []){
    pushStop(s.startedAt, "prov", s.region);
    for (const ev of s.events || []){
      pushStop(ev.ts, ev.restored || !ev.present ? "prov-restored" : "prov", s.region);
    }
  }
  let arr = [...stops.values()].sort((a, b) => a.t - b.t);
  if (arr.length < 2){
    const from = data.from || Date.now() - 3600000, to = data.to || Date.now();
    arr = [{ t: from, kind: "out", label: "Storm start" }, { t: to, kind: "restored", label: "Storm end" }];
  }
  if (arr.length > 100){
    const slim = [arr[0]];
    const step = (arr.length - 1) / 98;
    for (let i = 1; i < 99; i++) slim.push(arr[Math.round(i * step)]);
    slim.push(arr[arr.length - 1]);
    arr = slim;
  }
  return arr;
}
function updateReplayBanner(t){
  const banner = document.querySelector("[data-replay-banner]");
  if (!banner) return;
  const titleEl = document.getElementById("rb-title");
  const metaEl = document.getElementById("rb-meta");
  const tot = replayTotalsAt(t);
  const startT = replayStorm?.startTs || replayData?.from || t;
  const elMin = Math.max(0, Math.round((t - startT) / 60000));
  const elTxt = elMin >= 60 ? (" · +" + Math.floor(elMin / 60) + "h")
    : elMin >= 15 ? (" · +" + elMin + "m") : "";
  if (titleEl) titleEl.textContent = replayStorm ? replayStorm.title : "Historical storm replay";
  if (metaEl) metaEl.textContent = playTime(t) + elTxt + " · " + tot.out + " city (" + tot.homes.toLocaleString() + ") · " +
    tot.prov + " SK" + (tot.reports ? " · " + tot.reports + (tot.reports === 1 ? " report" : " reports") : "");
}
function buildReplayDrawerCards(){
  const list = document.getElementById("list");
  if (!list || !replayData) return;
  list.innerHTML = "";
  const cities = replayData.cityCases || [];
  const provs = replayData.saskPowerIncidents || [];
  if (!cities.length && !provs.length){
    list.innerHTML = '<div class="empty">No historical outage events in this window.</div>';
    return;
  }
  if (cities.length){
    const gh = document.createElement("div");
    gh.className = "group"; gh.dataset.g = "rcity";
    gh.innerHTML = '<span class="gdot c-f87171"></span><span>Saskatoon Light &amp; Power</span><span class="gn">' + cities.length + " cases</span>";
    list.appendChild(gh);
    for (const c of cities){
      const card = document.createElement("article");
      card.className = "card replay-city-card";
      card.dataset.rserial = c.serial;
      card.tabIndex = 0; card.setAttribute("role", "button");
      card.onclick = () => {
        shrinkDrawerForCentering();
        const ev = replayTimeline[+document.getElementById("play-range").value];
        const st = replayCaseStateAt(c, ev ? ev.t : replayData.to);
        const gh = (st && st.geomHash) || c.geomHash;
        const g = gh && replayData.geometries ? replayData.geometries[gh] : null;
        if (g && g.polygons && g.polygons.length){
          fitCamera(L.latLngBounds(g.polygons.flat()).pad(0.25), { maxZoom: 15 });
          const hit = chronoCache.get("rcase:" + c.serial + ":" + gh + ":0");
          if (hit) openPopupWhenSettled(() => hit.layer.openPopup());
        } else if (Number.isFinite(c.lat) && Number.isFinite(c.lng)){
          centerPoint(c.lat, c.lng, 14);
        }
      };
      card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); card.onclick(); } };
      list.appendChild(card);
    }
  }
  if (provs.length){
    const gh = document.createElement("div");
    gh.className = "group"; gh.dataset.g = "rprov";
    gh.innerHTML = '<span class="gdot c-f87171"></span><span>SaskPower</span><span class="gn">' + provs.length + " incidents</span>";
    list.appendChild(gh);
    for (const s of provs){
      const card = document.createElement("article");
      card.className = "card province-card replay-prov-card";
      card.dataset.rid = String(s.id);
      card.tabIndex = 0; card.setAttribute("role", "button");
      card.onclick = () => {
        shrinkDrawerForCentering();
        const ev = replayTimeline[+document.getElementById("play-range").value];
        const st = replayProvStateAt(s, ev ? ev.t : replayData.to);
        const gh = (st && st.geomHash) || s.geomHash;
        const g = gh && replayData.geometries ? replayData.geometries[gh] : null;
        if (g && g.polygons && g.polygons.length){
          fitCamera(L.latLngBounds(g.polygons.flat()).pad(0.15), { maxZoom: 10 });
          const hit = chronoCache.get("rprov:" + s.id + ":" + gh + ":0");
          if (hit) openPopupWhenSettled(() => hit.layer.openPopup());
        }
      };
      card.onkeydown = (e) => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); card.onclick(); } };
      list.appendChild(card);
    }
  }
}
function refreshReplayCards(t){
  if (!replayActive || !replayData) return;
  const list = document.getElementById("list");
  if (!list) return;
  const provGroup = list.querySelector('.group[data-g="rprov"]');
  const cityBySer = new Map((replayData.cityCases || []).map(c => [c.serial, c]));
  let cityActive = 0;
  const cityRanked = [];
  list.querySelectorAll(".replay-city-card").forEach(card => {
    const c = cityBySer.get(card.dataset.rserial);
    if (!c) return;
    const st = replayCaseStateAt(c, t);
    const hood = areaName(c.desc, c.lat, c.lng);
    let color, headline, meta, opacity, rank;
    if (!st){
      color = "#fbbf24"; opacity = "0.45"; rank = 2;
      headline = "Not out yet · " + hood;
      meta = "Starts <b>" + playTime(c.outTs) + "</b> · peak " + homes(c.peakCust || 0);
    } else if (st.curCust > 0){
      cityActive++;
      color = "#f87171"; opacity = ""; rank = 0;
      headline = homes(st.curCust) + " without power";
      meta = "<b>" + esc(hood) + "</b> · since " + playTime(c.outTs) +
        (c.peakCust > st.curCust ? " · of " + c.peakCust.toLocaleString() : "") +
        (st.cause ? " · " + esc(st.cause) : "") +
        (st.message ? "<br>" + esc(st.message) : "");
    } else {
      color = "#4ade80"; opacity = "0.55"; rank = 1;
      headline = "Power restored · " + hood;
      meta = "Was out " + playTime(c.outTs) + (c.durationMin != null ? " · " + fmtDurMin(c.durationMin) : "");
    }
    const html = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + esc(headline) + '</h2><div class="meta">' + meta + "</div>";
    if (card._repHtml !== html){ card._repHtml = html; card.innerHTML = html; }
    card.style.borderLeftColor = color;
    card.style.opacity = opacity;
    cityRanked.push({ card, rank, count: st ? st.curCust : 0, start: c.outTs });
  });
  cityRanked.sort((a, b) => a.rank - b.rank || b.count - a.count || a.start - b.start);
  cityRanked.forEach(({ card }) => list.insertBefore(card, provGroup || null));
  const cgn = list.querySelector('.group[data-g="rcity"] .gn');
  if (cgn) cgn.textContent = cityActive + " out then";

  const provById = new Map((replayData.saskPowerIncidents || []).map(s => [String(s.id), s]));
  let provActive = 0;
  list.querySelectorAll(".replay-prov-card").forEach(card => {
    const s = provById.get(card.dataset.rid);
    if (!s) return;
    const st = replayProvStateAt(s, t);
    let color, headline, meta, opacity;
    if (!st){
      color = "#fbbf24"; opacity = "0.45";
      headline = "Not out yet · " + s.region;
      meta = "Starts <b>" + playTime(s.startedAt) + "</b>";
    } else if (st.restored){
      color = "#4ade80"; opacity = "0.55";
      headline = "Power restored · " + s.region;
      meta = "Duration " + fmtDurMin(s.durationMin) + " · " + s.updateCount + " updates";
    } else {
      provActive++;
      color = "#f87171"; opacity = "";
      headline = "SaskPower · " + s.region;
      meta = (st.text ? esc(fmtNums(st.text)) + "<br>" : "") + "<i>Updated " + esc(st.updated) + " · " + s.updateCount + " updates</i>";
    }
    const html = '<h2><span class="dot c-' + color.slice(1) + '"></span>' + esc(headline) + '</h2><div class="meta">' + meta + "</div>";
    if (card._repHtml !== html){ card._repHtml = html; card.innerHTML = html; }
    card.style.borderLeftColor = color;
    card.style.opacity = opacity;
  });
  const pgn = list.querySelector('.group[data-g="rprov"] .gn');
  if (pgn) pgn.textContent = provActive + " out then";
}
function renderReplay(t){
  if (!replayActive || !replayData) return;
  refreshReplayCards(t);
  const geoms = replayData.geometries || {};
  const want = new Map();
  const add = (key, make, style, popup) => want.set(key, { make, style, popup, sig: JSON.stringify(style) + "|" + popup });

  for (const s of replayData.saskPowerIncidents || []){
    const st = replayProvStateAt(s, t);
    if (!st) continue;
    const g = st.geomHash ? geoms[st.geomHash] : null;
    if (!g || !g.polygons) continue;
    const restored = st.restored;
    const popup = "<b>" + esc(s.region) + "</b><br>" +
      (restored ? "Power restored" : esc(fmtNums(st.text || "SaskPower outage active"))) +
      "<br><i>SaskPower · " + esc(st.updated) + " (" + s.updateCount + " updates)</i>";
    g.polygons.forEach((poly, i) => {
      if (!poly || poly.length < 3) return;
      add("rprov:" + s.id + ":" + st.geomHash + ":" + i,
        () => L.polygon(poly, { pane: "provincePane", renderer: _svgRenderer }),
        { color: restored ? "#4ade80" : "#fca5a5", weight: restored ? 1.5 : 2, dashArray: "5 4",
          opacity: restored ? .65 : .9, fillColor: restored ? "#4ade80" : "#f87171", fillOpacity: restored ? .10 : .12 },
        popup);
    });
  }

  for (const c of replayData.cityCases || []){
    const st = replayCaseStateAt(c, t);
    if (!st) continue;
    const out = st.curCust > 0;
    const col = c.planned ? "#fbbf24" : out ? "#f87171" : "#4ade80";
    const hood = areaName(c.desc, c.lat, c.lng);
    const popup = "<b>" + (out ? homes(st.curCust) + " without power" : "Power restored") + "</b><br>" +
      esc(hood) + " · " + playTime(t) +
      (c.peakCust > st.curCust ? "<br>Peak " + homes(c.peakCust) : "") +
      (c.durationMin != null ? "<br>Total outage: " + esc(fmtDurMin(c.durationMin)) : "") +
      (st.cause ? "<br>Cause: " + esc(st.cause) : "") +
      (st.message ? "<br>" + esc(st.message) : "");
    const g = st.geomHash ? geoms[st.geomHash] : null;
    if (g && Array.isArray(g.polygons) && g.polygons.length){
      g.polygons.forEach((poly, i) => {
        if (!poly || poly.length < 3) return;
        add("rcase:" + c.serial + ":" + st.geomHash + ":" + i,
          () => L.polygon(poly, { renderer: _svgRenderer }),
          { color: col, weight: out ? 2.5 : 1.5, fillColor: col, fillOpacity: out ? .34 : .14, opacity: out ? .95 : .65 },
          popup);
      });
    } else if (Number.isFinite(c.lat) && Number.isFinite(c.lng)){
      add("rcase:" + c.serial + ":dot",
        () => L.circleMarker([c.lat, c.lng], { renderer: _svgRenderer, radius: 9 }),
        { color: col, weight: 2, fillColor: col, fillOpacity: .5 },
        popup);
    }
  }

  (replayData.reports || []).forEach((r, ri) => {
    if (r.ts > t) return;
    const ageMin = Math.max(0, Math.round((t - r.ts) / 60000));
    const col = r.kind === "back" ? "#4ade80" : r.kind === "light" ? "#fbbf24" : "#c084fc";
    const lbl = r.kind === "back" ? "Power back" : r.kind === "light" ? "Traffic light out" : "Power out";
    let early = "";
    if (r.kind === "out"){
      for (const c of replayData.cityCases || []){
        if (r.ts < c.outTs && Math.hypot(r.lat - (c.lat || 0), r.lng - (c.lng || 0)) < 0.03){
          early = " · reported " + Math.round((c.outTs - r.ts) / 60000) + "m before official post";
          break;
        }
      }
    }
    const popup = "<b>" + lbl + "</b> — neighbour report · " + ageMin + "m ago" + esc(early);
    add("rrep:" + ri,
      () => L.circleMarker([r.lat, r.lng], { renderer: _svgRenderer, radius: 7 }),
      { color: col, weight: 2.5, dashArray: "3 3",
        fillColor: col, fillOpacity: ageMin <= 30 ? .26 : .14, opacity: Math.max(.5, 1 - ageMin / 1440) },
      popup);
  });

  for (const [k, v] of chronoCache) if (!want.has(k)){
    chronoLayer.removeLayer(v.layer); chronoCache.delete(k);
  }
  for (const [k, w] of want){
    const hit = chronoCache.get(k);
    if (!hit){
      const ly = w.make(); ly.setStyle(w.style); ly.bindPopup(w.popup, POPUP_OPTS);
      ly.addTo(chronoLayer); chronoCache.set(k, { layer: ly, sig: w.sig });
    } else if (hit.sig !== w.sig){
      hit.layer.setStyle(w.style); hit.layer.setPopupContent(w.popup); hit.sig = w.sig;
    }
  }
}

async function loadStormReplay(storm){
  const seq = ++replaySeq;
  const span = Math.min(14 * 86400000, Math.max(3600000, (storm.endTs || Date.now()) - (storm.startTs || Date.now() - 86400000)));
  const from = storm.startTs || (Date.now() - span);
  const to = from + span;
  let data = null;
  try {
    const r = await fetch("/outages/archive/replay?from=" + Math.round(from) + "&to=" + Math.round(to));
    if (r.ok) data = await r.json();
  } catch {}
  if (seq !== replaySeq) return;
  if (!data || data.available === false){
    showToast("Storm replay unavailable right now");
    return;
  }
  hideToast();
  stopPlayback();
  exitChrono(false);
  hotspotLayer.clearLayers();
  if (map.hasLayer(hotspotLayer)) map.removeLayer(hotspotLayer);
  replayActive = true;
  replayStorm = storm;
  replayData = data;
  replayTimeline = buildReplayTimeline(data);
  document.body.classList.add("replaying");
  const banner = document.querySelector("[data-replay-banner]");
  if (banner) banner.hidden = false;
  setArchiveOpen(false);
  shrinkDrawerForCentering();
  if (map.hasLayer(layer)) map.removeLayer(layer);
  if (map.hasLayer(provinceLayer)) map.removeLayer(provinceLayer);
  syncReportVisibility();
  if (!map.hasLayer(chronoLayer)) chronoLayer.addTo(map);
  chronoLayer.clearLayers(); chronoCache.clear();
  buildReplayDrawerCards();

  const range = document.getElementById("play-range");
  const bar = document.getElementById("playbar");
  bar.hidden = false;
  range.min = "0";
  range.max = String(Math.max(1, replayTimeline.length - 1));
  const firstOutIdx = Math.max(0, replayTimeline.findIndex(ev => ev.kind === "out" || ev.kind === "prov"));
  range.value = String(firstOutIdx);
  syncSpeedBtn();
  renderPlayTicks();
  updatePlayLabel();
  positionPlaybar();
  scope = "auto";
  fitScope(scopeTarget(), false);
}

function exitReplay(reload = true){
  replaySeq++;
  if (!replayActive) return;
  hideToast();
  stopPlayback();
  playSpeed = 1;
  replayActive = false;
  syncSpeedBtn();
  replayStorm = null;
  replayData = null;
  replayTimeline = [];
  document.body.classList.remove("replaying");
  const banner = document.querySelector("[data-replay-banner]");
  if (banner) banner.hidden = true;
  chronoLayer.clearLayers(); chronoCache.clear();
  if (map.hasLayer(chronoLayer)) map.removeLayer(chronoLayer);
  window._renderSig = "";
  fittedOnce = false;
  scope = "auto";
  if (reload){
    if (!map.hasLayer(layer)) layer.addTo(map);
    if (provinceData && provinceLoadedMode === mode && !map.hasLayer(provinceLayer)) provinceLayer.addTo(map);
    syncReportVisibility();
    load(); loadProvince().catch(()=>{}); loadReports();
    if (checkedPoint) showVerdict(checkedPoint.lat, checkedPoint.lng, checkedLabel || null);
  }
  updateHeaderCounts();
  buildTimeline();
  positionPlaybar();
}

document.querySelector("[data-archive-toggle]")?.addEventListener("click", () => {
  setArchiveOpen(!archiveOpen);
});
document.getElementById("archive-close")?.addEventListener("click", () => {
  setArchiveOpen(false);
  document.querySelector("[data-archive-toggle]")?.focus();
});
document.querySelectorAll("[data-archive-tab]").forEach(b => b.addEventListener("click", () => {
  archiveTab = b.dataset.archiveTab || "storms";
  renderArchiveBody();
}));
document.querySelectorAll("[data-arch-days]").forEach(b => b.addEventListener("click", () => {
  archiveDays = b.dataset.archDays || "all";
  ensureArchiveData();
}));
document.querySelectorAll("[data-replay-exit]")?.forEach(b => b.addEventListener("click", () => exitReplay(true)));
handle.addEventListener("click", () => { if (archiveOpen) setArchiveOpen(false); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (archiveOpen){
    setArchiveOpen(false);
    document.querySelector("[data-archive-toggle]")?.focus();
  } else if (replayActive && !legendPanel.classList.contains("open") &&
             !document.querySelector("#feedback-dialog[open]") &&
             document.getElementById("report-menu")?.hidden !== false){
    exitReplay(true);
    document.querySelector("[data-archive-toggle]")?.focus();
  }
});
</script>
</body>
</html>`;
