# tinymel

A deliberately small, live view of aircraft around **Melbourne Airport (YMML)**.
Satellite or dark basemap, aircraft drawn where they actually are, callsigns on
the map, one popup with the basics. No build step, no runtime dependencies, no
accounts, no API keys.

![tinymel screenshot](docs/screenshot.jpg)

## Run it

Requires Node 18+ (uses `fetch` and `AbortSignal.timeout`).

```sh
npm start            # http://localhost:5173
PORT=8080 npm start  # somewhere else
npm run dev          # restart on file changes
```

There is nothing to install — `package.json` has no dependencies.

## Controls

| Control | What it does |
| --- | --- |
| **Ground** | Show/hide aircraft on the ground (the apron gets busy) |
| **Labels** | Callsign + altitude labels next to each aircraft |
| **Trails** | Fading breadcrumb trail behind each aircraft |
| **Dark map** | Toggle satellite imagery ⇄ Esri dark grey cartography |
| **Traffic** | Slide-out list, sorted ground-first then by altitude; click to jump |
| **3D** | Opens the diorama view (`3d.html`) |

Colour is an altitude band: amber = on the ground, green = below 5,000 ft,
cyan = below 15,000 ft, white = above. Click any aircraft for type, registration,
altitude, ground speed, track, vertical rate, squawk and operator; the popup links
out to the aircraft's history.

The other basemap, if satellite isn't your thing:

![dark basemap](docs/screenshot-dark.jpg)

## 3D view

`/3d.html` is a second, additive view: the airport as a model you can orbit, with
the same live traffic on top.

![3D diorama](docs/screenshot-3d.jpg)

- **Ground** — Esri imagery tiles for the airport are stitched into one canvas at
  zoom 15 (about 3.8 m/px) and mapped onto a single plane, with the runway
  centrelines and apron washes drawn into the same canvas so they stay registered.
  A dark skirt underneath makes it read as a tabletop model rather than a photo.
- **Buildings** — every OSM footprint within 2.5 km, extruded and merged into one
  mesh. `height` / `building:levels` where mapped, type defaults otherwise, then
  multiplied by `CFG.heightScale` (2.2) — real heights are invisible at diorama
  distance, and this is the one deliberate lie in the scene.
- **Aircraft** — primitives (fuselage, wings, tail, engines, accent stripe per
  airline) placed from the same feed, scaled 2.8× so a 34 m A320 reads at range.
  Altitude is compressed above 250 m: 10,000 ft would otherwise leave the model.
- **Camera** — OrbitControls plus presets that are derived from the data at load
  (terminal centroid, 16/34 midpoint), so they keep working if the geometry is
  re-baked. Labels appear within 2.6 km and are screen-space sized; click an
  aircraft for its card.

![3D terminal](docs/screenshot-3d-terminal.jpg)

Two limits worth knowing: the 3D view queries 5 nm instead of 15 nm (traffic
beyond the plate would hover over nothing and is clipped), and the ground is a
photo, so it gets soft when you zoom right in. Hand-painting the terminal and
apron like [tinysfo](https://tinysfo.com/) is a much larger, art-led project.

## How it works

```
browser ──5 s poll──▶ server.js ──2 s cache──▶ adsb.fi  (fallback: adsb.lol)
   ▲                     │
   └── JSON, trimmed ────┘
         public/airport.json (OSM runways, baked once)
```

**Why not just fetch the feed from the browser?** Because the public ADS-B APIs
don't send CORS headers, so a static page cannot read them. `server.js` is a ~180
line, zero-dependency proxy that also normalises the payload down to the dozen
fields the UI needs (~1 KB per aircraft instead of ~2 KB of raw ADS-B).

`public/app.js` keeps a marker per ICAO hex and tweens position and heading over
each poll interval, so aircraft glide instead of teleporting. Aircraft that drop
out are dimmed for two polls before removal — receivers lose contact
momentarily, especially on the ground.

## Data sources and their limits

| Source | Auth | Limits |
| --- | --- | --- |
| [opendata.adsb.fi](https://opendata.adsb.fi/) | none | asks for ≤ 1 request/second |
| [adsb.lol](https://adsb.lol/) | none | 500 requests/day |

The server caches upstream responses for `CACHE_MS` and never polls faster than
that, so a 5 s browser poll is well inside both limits. Coverage of ground
traffic depends on community feeders near Tullamarine; MLAT-only targets are
excluded because they carry no position.

Basemaps are keyless: Esri World Imagery and Esri "Dark Gray" canvas (both
require the attribution shown on the map). The old CARTO dark raster now
watermarks keyless requests, so it is not used.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `5173` | HTTP port |
| `RADIUS_NM` | `15` | Search radius around YMML, nautical miles |
| `CACHE_MS` | `2000` | Upstream cache / minimum poll interval, ms |
| `ALLOWED_ORIGIN` | `*` | CORS origin for `/api/*`; set it to the Pages origin in production |

Client-side constants (poll interval, trail length) live in `CFG` at the top of
`public/app.js`.

## Airport geometry

`public/airport.json` is generated once from OpenStreetMap, not at runtime:

```sh
npm run airport      # Overpass: runways, aprons and building footprints (with heights)
```

Overpass is rate limited and flaky, so the script tries three mirrors twice and
keeps the previous bake for whichever query fails, rather than writing a partial
file.

Runway centrelines, apron outlines and building footprints come from OSM and are
© OpenStreetMap contributors (ODbL) — the code is MIT, the database keeps its own
terms. See [NOTICE](NOTICE).

## Deploying

Two shapes, both exercised against the live feeds.

### 1. Node host + static front end (recommended for a public site)

`server.js` is a normal HTTP service: it serves `public/` *and* the proxy, so it
works alone, or as a CORS-enabled API behind Pages.

- **Render** — the repo carries a blueprint (`render.yaml`: free plan, Singapore,
  `/healthz`, `ALLOWED_ORIGIN` preset). Dashboard → **New → Blueprint** → pick
  `thomasWos/tinymel` → Apply. Free instances sleep after 15 min idle, so the
  first load after a quiet spell waits ~40 s before the map fills in.
- **Any VPS / Fly / Railway** — `PORT=8080 ALLOWED_ORIGIN=https://you.github.io npm start`
  behind a process manager or in Docker.

Then point the static page at it and redeploy:

```html
<meta name="tinymel-api" content="https://tinymel-api.onrender.com/" />
<meta name="tinymel-api-fallback" content="https://tinymel-api.<you>.workers.dev/" />
```

The fallback is optional: the client tries the primary first with a 6 s timeout
and only then the spare, which is what makes the Worker deployment a useful
cold-start cushion for a free Render instance. The HUD's `via …` shows which
feed answered; hover it to see which host served.

This path is the one to use if more than a couple of people will watch: adsb.fi
allows ~1 request/second with no daily cap, and the 2 s server cache means a
crowd still costs one upstream call per 2 s.

### 2. Static host + Cloudflare Worker

`worker/worker.js` is the same proxy as an edge function, with CORS and a 2 s
edge cache. It works, but read the quota before relying on it:

| Feed | From a Worker | Limit |
| --- | --- | --- |
| adsb.fi | ❌ Cloudflare WAF challenge (`cdn-loop`) | 1 req/s, no daily cap |
| adsb.lol | ✅ | **500 req/day per IP** (1,000 with a free key) |

One tab polling every 5 s is ~17,000 requests/day, so the Worker deployment is a
demo, not a public site — it degrades to `429` and an empty map under sustained
watching. Cloudflare's own 100k/day allowance is irrelevant here; the bottleneck
is the feed.

Options that are **not** recommended: public CORS relays (fragile, and you are
shifting load onto a stranger's box), keyed APIs called from the browser (the
key is public in a static bundle), or a GitHub Actions cron that snapshots the
feed (5-minute floor — no longer live).

## Known limits

- Position updates are ~5 s apart on the upstream side; the map is a smoothed
  view of that, not a radar feed.
- No aircraft "details" enrichment beyond what the feed carries (no route or
  schedule data).
- The 3D view is a stylised model: buildings are ~2.2× their real height, aircraft
  ~2.8× their real size, and altitude is compressed. It is not to scale.
- Browsers without `backdrop-filter` get flat (unblurred) panels — cosmetic only.

## License

Code is [MIT](LICENSE) © 2026 Thomas Wostyn — use it, fork it, ship it.

Two carve-outs, spelled out in [NOTICE](NOTICE): `public/airport.json` stays
under ODbL (it is derived from OpenStreetMap), and live traffic is fetched from
adsb.fi / adsb.lol under their terms rather than redistributed here. Basemap
imagery is Esri's, displayed with attribution; screenshots in `docs/` are
documentation of the running app.
