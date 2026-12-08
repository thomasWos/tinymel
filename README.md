# tinymel

A deliberately small, live view of aircraft around **Melbourne Airport (YMML)**.
The default map is a tilted 3D-style miniature with Melbourne's runways,
taxiways, terminals and surrounding terrain. Zoom in for gate numbers, jet
bridges and runway markings. Aircraft move with live ADS-B reports. The
front end builds the miniature from files in `public/` and runs on GitHub Pages
without a build step, accounts or API keys.

3D aircraft use the reported ICAO aircraft type or category. They show the
operator's representative fleet livery when the feed identifies a supported
airline. Special liveries depend on the individual aircraft. The mouse wheel
and trackpad zoom continuously around the pointer.

The airport card shows the latest YMML METAR, including surface wind,
visibility, the lowest reported cloud base and precipitation. Fresh reports
drive drifting cloud banks, haze and windsocks in the 3D miniature. Rain catches
the airfield lights and leaves reflections on wet pavement. In heavy rain,
droplets near the edges refract the scene. Reported thunderstorms light up
the clouds and the airfield.
When precipitation is unavailable, the card shows **Unknown**.
The separate TAF outlook shows expected changes in Melbourne time. On phones
the card folds down to one row — category, temperature and wind — that expands
to the full METAR and TAF on tap, so the map keeps most of the screen.
Aircraft popups add origin and destination when the callsign resolves.

![TinyMel showing live traffic over the 3D miniature of Melbourne Airport](docs/screenshot.jpg)

## Run it

Requires Node 18+ (uses `fetch` and `AbortSignal.timeout`).

```sh
npm start            # http://localhost:5173
PORT=8080 npm start  # somewhere else
npm run dev          # restart on file changes
```

The app has no runtime dependencies. The browser regression test uses Node 20+
and Playwright.

```sh
npm ci
npx playwright install chromium
npm test
```

22 tests across seven files. Unit tests cover the `aviation.js` helpers, the
aircraft payload and the baking/painting helpers (`melbourneLighting`,
`airlinePaint`, `aircraftArtwork`); Playwright tests drive the real page with
stubbed feeds for aircraft pose and stand direction, the scene/detail split, the
detail-fetch retry, follow mode, trail, filters, squawks, keyboard shortcuts and
390px layout. CI runs the same suite on every pull request and every push to
`main`.

## Controls

| Control | What it does |
| --- | --- |
| **Ground** | Show/hide aircraft on the ground (the apron gets busy) |
| **Labels** | Callsign + altitude labels next to each aircraft |
| **Map view** | Switch between the 3D miniature, Esri satellite imagery and the Esri dark map |
| **Light** | `Auto` follows Melbourne's solar elevation; `Day`, `Dusk` and `Night` pin the miniature's lighting |
| **Traffic** | Slide-out list with search, phase filters (Air, Arr, Dep, Ground) and four sort modes; click a row to jump to it |
| **Follow** | In an aircraft popup — keeps that aircraft centred while the map tracks it. Drag the map or press Stop to release it |
| **Centre on airport** | Return to the view of both runways |
| **Esc** | Close the traffic panel, or stop following if something is being followed |
| **g** / **l** / **c** | Toggle Ground · toggle Labels · centre on the airport |
| **/** | Focus the traffic search box; **`t`** toggles the panel |

Colour is an altitude band: amber = on the ground, green = below 5,000 ft,
blue = below 15,000 ft, purple = above. Click any aircraft for type, registration,
altitude, ground speed, track, vertical rate, squawk and operator; the popup links
out to the aircraft's history. Aircraft squawking 7500, 7600 or 7700 are marked
in red in both the list and the popup.

Selecting or following an aircraft draws a dashed breadcrumb trail behind it, up
to 40 points. Only the selected aircraft gets a trail — there is no all-traffic
overlay.

The same feed on the two alternative map views — Esri satellite imagery and the
Esri dark canvas:

![satellite basemap](docs/screenshot-satellite.jpg)

![dark basemap](docs/screenshot-dark.jpg)

The traffic panel with dusk lighting on the miniature:

![traffic panel and dusk lighting](docs/screenshot-panel.jpg)

## How it works

```
browser ──5 s poll──▶ server.js ──2 s cache───▶ adsb.fi  (fallback: adsb.lol)
   ▲                     ├──5 min caches──▶ aviationweather.gov (METAR and TAF)
   │                     └──30 min cache──▶ api.adsbdb.com (callsign → route)
   └── JSON, trimmed ────┘
         public/airport.json + public/scene.json   (OSM geometry, baked once)
         public/scene-detail.json                  (parking markings, on first close zoom)
```

**Why not just fetch the feed from the browser?** Because the public ADS-B APIs
don't send CORS headers, so a static page cannot read them. `server.js` is a
420-line, zero-dependency proxy that also normalises the payload down to the
dozen fields the UI needs (~300 B per aircraft instead of ~2 KB of raw ADS-B).

The scenery is split in two so the first view stays small: `scene.json` carries
everything the default overview draws, while `scene-detail.json` holds the apron
parking markings and is fetched only once, when the map first zooms past the
detail threshold (~z16.1). Static responses are gzipped and carry weak ETags, so
a repeat load revalidates to a `304` instead of re-sending 1.6 MB of JSON. A
failed detail fetch is retried while the close view is open, so one bad request
doesn't cost the session its markings.

`public/app.js` keeps a marker per ICAO hex and tweens position and heading over
each poll interval, so aircraft glide instead of teleporting. Aircraft that drop
out are dimmed for two polls before removal — receivers lose contact
momentarily, especially on the ground.

## Data sources and their limits

| Source | Auth | Limits |
| --- | --- | --- |
| [opendata.adsb.fi](https://opendata.adsb.fi/) | none | asks for ≤ 1 request/second |
| [adsb.lol](https://adsb.lol/) | none | 500 requests/day |
| [aviationweather.gov](https://aviationweather.gov/) (METAR and TAF) | none | no key; each cached 5 min |
| [adsbdb.com](https://www.adsbdb.com/) (callsign → route) | none | no key; cached 30 min, 300 callsigns |

The server caches upstream responses for `CACHE_MS` and never polls faster than
that, so a 5 s browser poll is well inside both limits. Coverage of ground
traffic depends on community feeders near Tullamarine; MLAT-only targets are
excluded because they carry no position.

Basemaps are keyless. The miniature uses bundled OpenStreetMap geometry.
Esri World Imagery and Esri Dark Gray Canvas load tiles on demand.

## Configuration

| Env var | Default | Meaning |
| --- | --- | --- |
| `PORT` | `5173` | HTTP port |
| `RADIUS_NM` | `15` | Search radius around YMML, nautical miles |
| `CACHE_MS` | `2000` | Upstream cache / minimum poll interval, ms |
| `ALLOWED_ORIGIN` | `*` | CORS origin for `/api/*`; set it to the Pages origin in production |

Client-side constants (poll interval, map radius, stale tolerance) live in `CFG`
at the top of `public/app.js`.

## Airport geometry

`public/airport.json` is generated once from OpenStreetMap, not at runtime:

```sh
npm run airport      # queries Overpass for YMML runway + apron ways
```

Runway centrelines and apron outlines come from OSM and are © OpenStreetMap
contributors (ODbL) — the code is MIT, the database keeps its own terms. See
[NOTICE](NOTICE).

`public/scene.json` contains the remaining miniature geometry. It includes
mapped gate identifiers, terminal heights, road widths, lane counts, crossings,
bridge levels, and parking bays where available. The road model includes mapped
covered connections above ground. The renderer aligns inferred parking bays
with mapped aisles using outlines computed by the data bake. Roof surfaces,
some ground markings, and taxiway lights are illustrated. Python is only needed
when regenerating the bundled scenery. To regenerate it, run
`python3 scripts/bake-scene.py west.osm core.osm east.osm northwest.osm north.osm south.osm`.
Fetch those XML extracts from the [OpenStreetMap map API](https://api.openstreetmap.org/api/0.6/map)
using the following `bbox` values in the same order.

| Extract | Bounding box (west, south, east, north) |
| --- | --- |
| West | `144.794,-37.697,144.827,-37.645` |
| Core | `144.821,-37.692,144.861,-37.650` |
| East | `144.859,-37.69,144.888,-37.648` |
| Northwest | `144.796,-37.647,144.829,-37.633` |
| North | `144.828,-37.651,144.868,-37.632` |
| South | `144.826,-37.707,144.871,-37.691` |

## Deploying

`server.js` is a normal HTTP service: it serves `public/` *and* the proxy, so it
works alone, or as a CORS-enabled API behind Pages.

- **Render** — the repo carries a blueprint (`render.yaml`: free plan, Singapore,
  `/healthz`, `ALLOWED_ORIGIN` preset). Dashboard → **New → Blueprint** → pick
  `thomasWos/tinymel` → Apply. Free instances sleep after 15 min idle, so the
  first load after a quiet spell waits ~40 s before the map fills in. Use an
  always-on plan or another host if that matters.
- **Any VPS / Fly / Railway** — `PORT=8080 ALLOWED_ORIGIN=https://you.github.io npm start`
  behind a process manager or in Docker.

Then point the static page at it and redeploy:

```html
<meta name="tinymel-api" content="https://tinymel-api.onrender.com/" />
```

Without that meta the page expects the proxy on its own origin. A second
`<meta name="tinymel-api-fallback">` is still honoured — the client tries the
primary with a 6 s timeout and then the spare, and the HUD's `via …` shows which
feed answered — but there is no hosted spare any more, because an edge
deployment of this proxy cannot carry a public site: adsb.fi challenges
Cloudflare egress, and adsb.lol's 500 requests/day per IP is about four minutes
of one viewer at a 5 s poll.

This path is the one to use if more than a couple of people will watch: adsb.fi
allows ~1 request/second with no daily cap, and the 2 s server cache means a
crowd still costs one upstream call per 2 s.

Options that are **not** recommended: public CORS relays (fragile, and you are
shifting load onto a stranger's box), keyed APIs called from the browser (the
key is public in a static bundle), or a GitHub Actions cron that snapshots the
feed (5-minute floor — no longer live).

## Known limits

- Position updates are ~5 s apart on the upstream side; the map is a smoothed
  view of that, not a radar feed.
- Route data comes from adsbdb and is only as good as its callsign coverage: many
  GA, cargo and military flights resolve to nothing, and the popup omits the
  route rather than guessing one.
- The runway in the header is **inferred from surface wind**, not read from ATIS.
  Treat it as a hint — the operating runway can differ for noise sharing, works or
  controller preference, and in calm wind the default (`16`) is a guess.
- No schedule or timetable data: the ETA is great-circle distance over reported
  ground speed, for airborne aircraft closing within 25 nm.
- The miniature covers the airport and its immediate surroundings. The other
  basemaps cover the full flight feed area.
- The miniature uses a fixed oblique projection with illustrated building
  heights. The satellite view offers more detail at close zoom.

## License

Code is [MIT](LICENSE) © 2026 Thomas Wostyn — use it, fork it, ship it.

`public/airport.json` and `public/scene.json` stay under ODbL. Live traffic is
fetched from adsb.fi / adsb.lol under their terms. Basemap imagery is Esri's,
displayed with attribution. Screenshots in `docs/` document the running app.
See [NOTICE](NOTICE) for these terms and the bundled font licenses.
