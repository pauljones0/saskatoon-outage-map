# Saskatoon Outage Map

A better front end for the City of Saskatoon's power outage data, running as a
single Cloudflare Worker. No build step, no framework, one ~47 KB file.

**Live demo: https://pauljones0.uk/outages**

![Desktop view](docs/map.png)

![Mobile view](docs/mobile.png)

## Using the map

- **Check your address**: type it in the address bar and hit Check — it
  tells you whether the address falls inside a current outage area. The
  target icon inside the left of the address bar does the same for your
  current location and zooms to you.
- **Report an outage**: tap **⚡ Report** and pick **Power is OFF here** or
  **Power is ON here**. Your browser will ask for your location (or it uses
  the address you just checked); the report appears as a marker on the map
  and fades over 6 hours. One report per IP per minute, and a new report
  replaces your old one; IPs are hashed, never stored, and coordinates are
  rounded. Note: reporting here does *not* notify Saskatoon Light & Power —
  to report an outage to the utility, call **306-975-2414**.
- **Feedback**: tap the chat-bubble icon in the top row to suggest
  improvements to the site itself. Feedback is stored privately for the
  site operator, not shown on the map. One per IP per hour.
- The glowing refresh icon in the top row shows auto-update is on (every
  60 seconds, with "12s ago" beside it); tap it to pause or resume.

The City's official map is hard to read: overlapping feeder polygons, no
sorting, no history. This map uses the same public data feed and adds:

- **Current / Scheduled / 24h** with live totals in a single stats row
- Plain-language cards sorted by homes still without power ("86 homes still
  without power · out since 4:54 p.m., 2h 20m ago"), with cause and restore
  estimate only when the City actually provides them — no feeder codes or
  case numbers. Restored cases fade green; tap a card to zoom to it.
- **Estimated dark area**, always on (no settings to fiddle with): a ~110 m
  grid scored by overlapping still-out areas weighted by customer density
  plus neighbour reports, so overlaps blend into a hotter colour where power
  is most likely out instead of a tangle of outlines.
- **Address checker**: is this address inside an outage area?
- **Crowdsourced reports**: "power is OFF here / power is ON here" using
  geolocation or a checked address, one report per IP per minute with
  replacement (IP hashed, coordinates rounded), markers decaying over
  6 hours. Reports boost/clear cells in the estimated-dark shading, and
  stale "out" reports dim once the City marks their area restored.
- **Feedback button** for site improvements (stored privately in KV)
- **History archiving**: a cron snapshots the feed every minute into KV,
  recording per-case timelines (customers-out changes, restoration time).
  `/outages/history?serial=…` and `/outages/stats` expose timelines and
  median restore duration — measured from the City's out-time, excluding
  cases already restored when archiving first saw them — the basis for
  predicting how long an outage will last, since the City's own estimate
  is usually blank.
- A `/outages/parcels?mode=…&serial=…` endpoint (no UI button) queries the
  City's open-data parcel layer for streets/address ranges inside a case's
  area, with a parcels-vs-customers ratio showing how coarse the area is.

## Data sources (all public)

- Outages: `POST https://outages.saskatoon.ca/Outages/Home/UpdatePushpin`
  (no params = current, `?M=s` = scheduled, `?M=t` = last 24 hours).
  Open XML feed, no auth. Fields include feeder code, polygon, customers
  affected/still out, cause, out/restore times.
- Parcels: City of Saskatoon open data, ArcGIS layer
  `gisext.saskatoon.ca/arcgisod/rest/services/OD/LandSurface/MapServer/1`
- Basemap: Esri World Dark Gray (base + reference), Leaflet from CDN
- Address lookup: OpenStreetMap Nominatim

Note: outage polygons are coarse feeder hulls, not street-level boundaries.
In one real case, a polygon with 80 customers out contained 672 parcels.
Exact address-level status lives in the utility's smart-meter system and is
not public; this map is explicit about that uncertainty.

## Deploy

Requirements: a Cloudflare account and [Wrangler](https://developers.cloudflare.com/workers/wrangler/).

```sh
# 1. Create the KV namespace used for reports, feedback, and history
wrangler kv namespace create REPORTS
#    -> copy the id it prints into wrangler.toml

# 2. Edit wrangler.toml: set your route (domain + path)
# 3. Deploy
wrangler deploy
```

`wrangler.toml` in this repo is a template — replace the route pattern,
zone name, and KV namespace id with your own. The cron trigger
(`* * * * *`) powers the history archiving; remove it if you don't want
snapshots (reports/feedback still work).

The page is served at your route path (e.g. `/outages`), JSON at
`/outages/api?mode=current|scheduled|last24`, parcels at
`/outages/parcels?mode=…&serial=…`, reports at `/outages/reports`.

## Adapting to another city

The upstream feed format is a vendor OMS web-map product; other utilities
using the same product expose the same `UpdatePushpin` XML. Change
`UPSTREAM` at the top of `src/index.js`, the map centre, the report
bounding box, and the parcel layer URL (or remove the parcels feature).

## License

MIT. Unofficial; not affiliated with the City of Saskatoon or Saskatoon
Light & Power. Outage data © City of Saskatoon.
