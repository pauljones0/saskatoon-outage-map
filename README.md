# Saskatchewan Outages

A clearer front end for Saskatchewan power outage data — City of Saskatoon
(Saskatoon Light & Power) and SaskPower together on one map — running as a
single Cloudflare Worker. No build step, no framework.

**Live demo: https://pauljones0.uk/outages**

![Desktop view](docs/map.png)

![Mobile view](docs/mobile.png)

## Using the map

- **Current** shows outages happening now across Saskatchewan: solid red
  Saskatoon areas (flat-filled, overlaps don't double-darken) over a pale
  dashed SaskPower wash. The header counts live outages, homes without
  power, and homes affected in the last 6 hours.
- **Scheduled** shows planned outages from both utilities, soonest first,
  with start/end times and homes affected where the feed provides them.
  Planned areas whose end time has passed are dropped even if the feed
  still lists them.
- **Timeline**: the play bar at the bottom scrubs through the chronology —
  areas going out, partially restoring (green pockets), and coming back,
  SaskPower restorations included. The drawer cards rewind with the
  playhead. **● Live** is green when live, red when scrubbed back; tap it
  to return. Scrubbing never moves the camera.
- **Check your address**: type it (suggestions appear) and hit Check, tap
  the target icon for your location, or long-press the map to drop a pin.
  You get one verdict row: outage / planned / no outage, for city and
  SaskPower areas alike. Navigating the map yourself clears the checked
  address; the **Report** button only appears while a checked address is
  present.
- **Report**: with a checked address, tap **Report** and pick **Power is
  OFF here** or **Power is ON here**. Reports draw as true 60-metre circles
  (a few houses wide, so nobody is pinpointed; they vanish when zoomed
  out), fade over 6 hours, one per IP per minute, a new report replaces
  your old one. IPs are hashed with a secret salt, never stored;
  coordinates are rounded to ~110 m. Reporting here does *not* notify your
  utility — Saskatoon Light & Power: **306-975-2414**, SaskPower:
  **310-2220**.
- **Feedback**: the chat-bubble icon suggests improvements to the site
  itself. Stored privately, one per IP per hour.
- The rotating refresh icon shows auto-update is on (every 60 seconds);
  tap it to pause. Pull down on the header to refresh manually.
- The drawer drags to any height (tap cycles closed / middle / open);
  tapping a card centres the row and highlights its area. Camera moves
  account for the drawer and play bar on mobile.

## How it works

- **City feed**: `POST https://outages.saskatoon.ca/Outages/Home/UpdatePushpin`
  (no params = current, `?M=s` = scheduled). Open XML, no auth. Multi-ring
  cases are de-duplicated by serial so homes aren't double-counted;
  per-ring `TYPE` codes separate still-out pockets from restored portions.
- **SaskPower feed**: the public outage JSON + KML from saskpower.com,
  integrated into the same Current/Scheduled views (planned areas only in
  Scheduled). SaskPower publishes no customer counts for unplanned areas,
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
