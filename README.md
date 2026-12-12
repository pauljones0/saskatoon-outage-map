# Saskatoon Outage Map

A better front end for the City of Saskatoon's power outage data, running as a
single Cloudflare Worker. No build step, no framework, ~17 KB.

**Live demo: https://pauljones0.uk/outages**

![Desktop view](docs/map.png)

![Mobile view](docs/mobile.png)

## Using the map

- **Check your address**: type it in the box (top right) and hit Check — it
  tells you whether the address falls inside a current outage polygon.
- **Report an outage**: tap **⚡ Power out here** (or **✓ Power back** /
  **🚦 Light out** for a dark traffic light). Your browser will ask for your
  location; the report appears as a marker on the map and fades over
  6 hours. One report per IP per 30 minutes; IPs are hashed, never stored,
  and coordinates are rounded. Note: reporting here does *not* notify
  Saskatoon Light & Power — to report an outage to the utility, call
  **306-975-2414**.
- **Feedback**: tap **💬 Feedback** to suggest improvements to the site
  itself. Feedback is stored privately for the site operator, not shown on
  the map. One per IP per hour.

The City's official map is hard to read: overlapping feeder polygons, no
sorting, no history. This map uses the same public data feed and adds:

- **Current / Scheduled / Last 24 hours** views with live totals
- Outage cards grouped by feeder, sorted by customers still out, with the
  feeder code (e.g. `Cowley_138kV_W138`) the City feed exposes
- Restored cases faded green, still-out cases bold red, hover/click sync
  between list and map
- **Estimated dark area** layer: a ~110 m grid scored by overlapping
  still-out polygons weighted by customer density, so overlaps become signal
  instead of mush
- **Address checker**: is this address inside an outage polygon?
- **Streets in polygon**: queries the City's open-data parcel layer and lists
  streets/address ranges inside a case's polygon, with parcels-vs-customers
  ratio so you can judge how coarse the polygon is
- **Crowdsourced reports**: "power out here / power back / traffic light out"
  buttons using geolocation, one report per IP per 30 minutes (IP hashed,
  coordinates rounded), markers decaying over 6 hours. Reports boost/clear
  cells in the estimated-dark-area layer.
- **Feedback button** for site improvements (stored privately in KV)
- **History archiving**: a cron snapshots the feed every minute into KV,
  recording per-case timelines (customers-out changes, restoration time).
  `/outages/history?serial=…` and `/outages/stats` expose timelines and
  median restore duration — the basis for predicting how long an outage
  will last, since the City's own estimate is usually blank.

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
