# Saskatchewan Outages

A clearer front end for Saskatchewan power outage data — City of Saskatoon
(Saskatoon Light & Power) and SaskPower together on one map — running as a
single Cloudflare Worker. No build step, no framework.

**Live demo: https://pauljones0.uk/outages**

![Desktop view](docs/map.png)

![Mobile view](docs/mobile.png)

## Using the map

- **City-first & province toggle**: loads framed on Saskatoon Light & Power
  with a **Province · N** / **Saskatoon** map toggle chip to zoom out
  across all of Saskatchewan (and zoom back in). The header keeps the live city feed (`SL&P ·
  live`, 60s updates) clearly separated from provincial SaskPower counts
  (`2–3h` regional updates), and turns green when Saskatoon is clear.
- **Now** shows active outages across Saskatchewan: solid red/purple
  Saskatoon polygons (flat-filled so overlapping outages don't
  double-darken) alongside pale dashed SaskPower regional areas. The header
  tracks live city outages, homes without power, and homes affected in the
  last 6 hours.
- **Planned** shows scheduled outages grouped clearly by utility (Saskatoon
  city work above SaskPower planned areas), sorted soonest first, with
  expired SaskPower items filtered automatically.
- **Timeline**: the 26-bin density bar at the bottom scrubs through the
  chronology — areas going out, partially restoring (green pockets), and
  coming back, including SaskPower restorations. Both the header counts and
  drawer cards rewind per frame with explicit past-time indicators. **●
  Live** turns amber while scrubbed back; tap **Live** to return. Scrubbing
  never moves the camera.
- **Check your address**: type an address (keyboard-navigable suggestions
  appear), tap the locate button, or long-press the map to drop a pin. A
  persistent verdict card reports utility provenance, affected homes,
  restoration estimate/cause, nearby unverified community reports, breaker
  guidance when outside mapped polygons, and tap-to-call actions.
- **Report**: with a checked address, tap **Report** and pick **Power is
  OFF here** or **Power is ON here**. Reports draw as dashed 60-metre
  community rings (clearly marked unverified and excluded from official
  totals), fade over 6 hours, rate-limited one per IP per minute, with a new
  report replacing your previous one. IPs are hashed with a secret salt,
  never stored; coordinates are rounded to ~110 m. Reporting here does
  *not* notify your utility — Saskatoon Light & Power: **306-975-2414**,
  SaskPower: **310-2220**.
- **Feedback**: the chat-bubble icon suggests improvements to the site
  itself. Stored privately, one per IP per hour.
- **Responsive across viewports**: bottom sheet drawer on portrait phones
  (drag to resize/collapse to a 55px handle or tap cards for collision-free
  popups), side rail on short landscape (`844×390`) and portrait tablets
  (`768×1024`) with a toggleable Legend chip, and a full-height sidebar on
  desktop. The rotating refresh icon shows auto-update is on (60s); tap it
  to pause.

## How it works

- **City feed**: `POST https://outages.saskatoon.ca/Outages/Home/UpdatePushpin`
  (no params = current, `?M=s` = scheduled). Open XML, no auth. Multi-ring
  cases are de-duplicated by serial so homes aren't double-counted;
  per-ring `TYPE` codes separate still-out pockets from restored portions.
- **SaskPower feed**: the public outage JSON + KML from saskpower.com,
  integrated into the same Now/Planned views (planned areas only in
  Planned). SaskPower publishes no customer counts for unplanned areas,
  so those never inflate the header numbers.
- **Share links**: mode, scrubbed timeline moment, and a hand-moved
  camera live in the URL (`?mode=scheduled`, `?t=<epoch seconds>`,
  `?lat=&lng=&z=`); the live view is the clean bare URL.
- **Archiving**: a cron snapshots both feeds into KV (write-on-change;
  material changes immediate, per-case churn coalesced to 15 minutes and
  hard-capped per window, all cron indexes merged into one key — worst
  case ~856 of the free tier's 1,000 KV puts/day, see the budget table
  at the top of `src/index.js`), building the timeline,
  restore-duration stats, and a 6-hour "affected" index that survives the
  City dropping restored cases from its feed. SaskPower has no history
  feed, so its archive starts whenever you deploy.
- **Address lookup**: OpenStreetMap Nominatim, proxied through the Worker
  (Saskatoon-bounded first, province fallback, edge-cached).
- **Basemap**: Esri World Dark Gray + Leaflet 1.9.4 self-hosted from
  static assets (`public/leaflet-1.9.4.*`, vendored after SRI
  verification, BSD licence alongside), strict CSP with no third-party
  script or style origin.
- JSON endpoints under the route: `/api?mode=current|scheduled`,
  `/province`, `/province-history`, `/reports`, `/history?serial=…`
  (or `?serials=a,b,c`), `/stats`, `/geocode`, `/parcels` (City parcel
  layer lookup, no UI), `/og.jpg` (social card image, static asset).
  Responses carry cache headers and ETags (304s); unchanged polls skip re-rendering.

Note: outage polygons are coarse feeder/area hulls, not street-level
boundaries. In one real case, a polygon with 80 customers out contained
672 parcels. Exact address-level status lives in the utilities'
smart-meter systems and is not public; this map is explicit about that
uncertainty.

## Deploy

Requirements: a Cloudflare account and [Wrangler](https://developers.cloudflare.com/workers/wrangler/).

```sh
# 1. Create the KV namespace used for reports, feedback, and history
wrangler kv namespace create REPORTS
#    -> copy the id it prints into wrangler.toml

# 2. Set the report IP-hash salt (any random string)
wrangler secret put REPORT_SALT

# 3. Edit wrangler.toml: set your route (domain + path)
# 4. Deploy
wrangler deploy
```

`wrangler.toml` in this repo is a template — replace the route pattern,
zone name, and KV namespace id with your own. The cron trigger
(`* * * * *`) powers history archiving; remove it if you don't want
snapshots (reports/feedback still work). Designed to stay inside
Cloudflare's free tier: cache headers, ETag/304s, write-on-change KV,
and shared upstream fetches (address lookup excepted).

## License

MIT. Unofficial; not affiliated with the City of Saskatoon, Saskatoon
Light & Power, or SaskPower. Outage data © City of Saskatoon / SaskPower.
