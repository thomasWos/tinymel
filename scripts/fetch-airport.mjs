#!/usr/bin/env node
// Bakes YMML runway / apron / building geometry from OpenStreetMap (Overpass
// API) into public/airport.json, so the front end needs no runtime OSM calls.
// Data © OpenStreetMap contributors, ODbL 1.0.

import { readFile, writeFile, mkdir } from 'node:fs/promises';

const CENTER = { lat: -37.6733, lon: 144.8433 };
const BUILDING_RADIUS_M = 2500;

const LAYOUT_QUERY = `[out:json][timeout:60];
(
  way[aeroway=runway](around:3000,${CENTER.lat},${CENTER.lon});
  way[aeroway=apron](around:2000,${CENTER.lat},${CENTER.lon});
);
out geom;`;

const BUILDING_QUERY = `[out:json][timeout:90];
(
  way[building](around:${BUILDING_RADIUS_M},${CENTER.lat},${CENTER.lon});
);
out geom;`;

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.osm.ch/api/interpreter',
];

const round = (n) => Math.round(n * 1e5) / 1e5;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Overpass is rate limited and flaky; try every mirror, twice, with backoff. */
async function overpass(query, label) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    for (const url of ENDPOINTS) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'tinymel/0.2 (airport geometry bake)',
          },
          body: new URLSearchParams({ data: query }),
          signal: AbortSignal.timeout(120_000),
        });
        if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
        const body = await res.json();
        if (!Array.isArray(body.elements)) throw new Error(`${url} -> unexpected payload`);
        // A mirror that answers 200 with nothing is not a success for these queries.
        if (!body.elements.length) throw new Error(`${url} -> empty result`);
        console.log(`  ${label}: ${body.elements.length} elements from ${new URL(url).host}`);
        return body.elements;
      } catch (err) {
        lastErr = err;
        console.warn(`  ${label}: ${err.message}`);
      }
    }
    if (attempt === 0) {
      console.warn(`  ${label}: all mirrors failed, retrying in 15s`);
      await sleep(15_000);
    }
  }
  throw lastErr;
}

const line = (el) => (el.geometry ?? []).map((p) => [round(p.lat), round(p.lon)]);

/* Heights are sparse in OSM (about 13% of YMML buildings have one), so fall
   back to levels, then to a type default. */
function heightOf(tags) {
  const parse = (v) => {
    if (!v) return null;
    const m = /(-?\d+(?:\.\d+)?)/.exec(String(v));
    if (!m) return null;
    const n = Number(m[1]);
    if (/ft|feet|'/.test(v)) return n * 0.3048;
    return n;
  };

  const explicit = parse(tags.height);
  if (explicit && explicit > 1) return Math.min(explicit, 120);

  const levels = parse(tags['building:levels']);
  if (levels && levels > 0) return Math.min(levels * 3.2, 120);

  return null;
}

function defaultHeight(tags) {
  const name = (tags.name ?? '').toLowerCase();
  const kind = tags.building ?? '';
  if (/terminal/.test(name)) return 14;
  if (/hangar|maintenance|cargo/.test(name)) return 16;
  if (/hotel/.test(name)) return 30;
  if (kind === 'garage' || /car park/.test(name)) return 12;
  if (kind === 'yes' || kind === 'commercial' || kind === 'retail') return 9;
  return 8;
}

/* Overpass is flaky enough that a partial refresh beats no refresh: keep what
   the previous bake produced for whichever query fails this time. */
const previous = await readFile('public/airport.json', 'utf8').then(JSON.parse).catch(() => null);

const layout = await overpass(LAYOUT_QUERY, 'layout').catch((err) => {
  if (!previous?.runways?.length) throw err;
  console.warn(`  layout failed (${err.message}) — keeping the previous runways/aprons`);
  return null;
});

const buildingsRaw = await overpass(BUILDING_QUERY, 'buildings').catch((err) => {
  if (!previous?.buildings?.length) throw err;
  console.warn(`  buildings failed (${err.message}) — keeping the previous ${previous.buildings.length} buildings`);
  return null;
});

const runways = [];
const aprons = [];

for (const el of layout ?? []) {
  const pts = line(el);
  if (pts.length < 2) continue;
  if (el.tags?.aeroway === 'runway') runways.push({ ref: el.tags.ref ?? el.id, line: pts });
  else if (el.tags?.aeroway === 'apron') aprons.push(pts);
}

const buildings = [];

for (const el of buildingsRaw ?? previous?.buildings ?? []) {
  if (!el.tags) {
    buildings.push(el);
    continue;
  }
  const outline = line(el);
  if (outline.length < 4) continue;
  const tags = el.tags ?? {};
  buildings.push({
    o: outline,
    h: Math.round((heightOf(tags) ?? defaultHeight(tags)) * 10) / 10,
    n: tags.name ?? '',
    k: tags.building ?? 'yes',
  });
}

if (!runways.length) {
  if (!previous?.runways?.length) throw new Error('no runways returned — refusing to write an empty airport.json');
  runways.push(...previous.runways);
  aprons.push(...previous.aprons);
}

runways.sort((a, b) => String(a.ref).localeCompare(String(b.ref)));

const out = {
  icao: 'YMML',
  name: 'Melbourne Airport',
  center: CENTER,
  generated: new Date().toISOString(),
  attribution: 'Airport geometry © OpenStreetMap contributors (ODbL)',
  runways,
  aprons,
  buildings,
};

await mkdir('public', { recursive: true });
await writeFile('public/airport.json', JSON.stringify(out));
console.log(
  `wrote public/airport.json — ${runways.length} runways (${runways.map((r) => r.ref).join(', ')}), ` +
    `${aprons.length} aprons, ${buildings.length} buildings ` +
    `(${buildings.filter((b) => b.n).length} named)`,
);
