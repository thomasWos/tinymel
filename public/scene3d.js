/* tinymel 3D — a low-poly diorama of YMML with live traffic on top of it.
   Ground = one stitched Esri imagery texture, buildings = extruded OSM footprints,
   aircraft = primitives placed from the same feed as the 2D map. */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const CFG = {
  refreshMs: 5000,
  radiusNm: 5,          // the diorama covers ~8 km; 15 nm of traffic would float in the void
  tileZoom: 15,
  maxTiles: 100,
  aircraftScale: 2.8,
  heightScale: 2.2,   // buildings are real heights; exaggerate them or the model reads flat
  labelLift: 60,
  labelScale: 1,
  stalePolls: 3,
};

const $ = (id) => document.getElementById(id);
const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = {
  apiBases: [],
  geoReady: false,
  halfW: 0,
  halfH: 0,
  planes: new Map(),
  selected: null,
  showLabels: true,
  lastOk: 0,
  paused: false,
  timer: null,
  ready: false,
};

/* ---------------------------------------------------------------- geo */

const M_PER_DEG = 111320;
const mercX = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const mercY = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};
const invX = (x, z) => (x / 2 ** z) * 360 - 180;
const invY = (y, z) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
};

const geo = { latC: 0, lonC: 0, kx: 0, kz: 0, west: 0, east: 0, north: 0, south: 0 };
const toWorld = (lat, lon) => ({ x: (lon - geo.lonC) * geo.kx, z: -(lat - geo.latC) * geo.kz });

/* -------------------------------------------------------------- scene */

const canvas = $('scene');
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  alpha: true,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.26;
renderer.outputColorSpace = THREE.SRGBColorSpace;

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0x0e1a21, 9000, 26000);

const camera = new THREE.PerspectiveCamera(45, 1, 10, 60000);
camera.position.set(2200, 1480, 2050);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 180;
controls.maxDistance = 16000;
controls.maxPolarAngle = Math.PI * 0.492;
controls.target.set(0, 0, 0);

const sun = new THREE.DirectionalLight(0xffe0b8, 2.6);
sun.position.set(4200, 2600, 2600);
sun.castShadow = true;
const SHADOW_SIZE = Math.min(window.innerWidth, window.innerHeight) < 800 ? 2048 : 4096;
sun.shadow.mapSize.set(SHADOW_SIZE, SHADOW_SIZE);
sun.shadow.camera.near = 200;
sun.shadow.camera.far = 16000;
sun.shadow.camera.left = -3600;
sun.shadow.camera.right = 3600;
sun.shadow.camera.top = 3600;
sun.shadow.camera.bottom = -3600;
sun.shadow.bias = -0.0006;
sun.shadow.normalBias = 1.2;
scene.add(sun, sun.target);

scene.add(new THREE.HemisphereLight(0x9ab6cd, 0x1b2226, 0.85));
scene.add(new THREE.AmbientLight(0x35434d, 0.55));

const groundGroup = new THREE.Group();
const buildingGroup = new THREE.Group();
const planeGroup = new THREE.Group();
const labelGroup = new THREE.Group();
scene.add(groundGroup, buildingGroup, planeGroup, labelGroup);

/* ---------------------------------------------------------- ground map */

function paddedBounds(airport) {
  const pts = [];
  for (const rwy of airport.runways ?? []) pts.push(...rwy.line);
  for (const b of airport.buildings ?? []) pts.push(...b.o);

  const lats = pts.map((p) => p[0]);
  const lons = pts.map((p) => p[1]);
  const pad = 0.012;
  return {
    south: Math.min(...lats) - pad,
    north: Math.max(...lats) + pad,
    west: Math.min(...lons) - pad,
    east: Math.max(...lons) + pad,
  };
}

/** Snap a lat/lon box to whole Web Mercator tiles so the mosaic has no gaps. */
function snapToTiles(box) {
  let z = CFG.tileZoom;
  let t;

  for (;;) {
    const x0 = Math.floor(mercX(box.west, z));
    const x1 = Math.floor(mercX(box.east, z));
    const y0 = Math.floor(mercY(box.north, z));
    const y1 = Math.floor(mercY(box.south, z));
    const count = (x1 - x0 + 1) * (y1 - y0 + 1);
    if (count <= CFG.maxTiles || z <= 12) {
      t = { z, x0, x1, y0, y1, count };
      break;
    }
    z -= 1;
  }

  return {
    ...t,
    west: invX(t.x0, z),
    east: invX(t.x1 + 1, z),
    north: invY(t.y0, z),
    south: invY(t.y1 + 1, z),
  };
}

function tileUrl(z, x, y) {
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
}

async function loadTile(z, x, y) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.src = tileUrl(z, x, y);
  try {
    await img.decode();
    return img;
  } catch {
    return null;
  }
}

/** One canvas: imagery tiles + runway markings drawn in the same projection. */
async function buildGround(tiles, airport) {
  const tw = (tiles.x1 - tiles.x0 + 1) * 256;
  const th = (tiles.y1 - tiles.y0 + 1) * 256;
  const c = document.createElement('canvas');
  c.width = tw;
  c.height = th;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#101a1f';
  ctx.fillRect(0, 0, tw, th);

  const jobs = [];
  for (let x = tiles.x0; x <= tiles.x1; x += 1) {
    for (let y = tiles.y0; y <= tiles.y1; y += 1) {
      jobs.push(
        loadTile(tiles.z, x, y).then((img) => {
          if (img) ctx.drawImage(img, (x - tiles.x0) * 256, (y - tiles.y0) * 256, 256, 256);
        }),
      );
    }
  }
  await Promise.all(jobs);

  const px = (lon) => ((lon - tiles.west) / (tiles.east - tiles.west)) * tw;
  const py = (lat) => ((tiles.north - lat) / (tiles.north - tiles.south)) * th;

  // Aprons get a barely-there wash so the ramp reads as concrete, not grass.
  ctx.save();
  ctx.fillStyle = 'rgba(122, 132, 138, 0.10)';
  for (const apron of airport.aprons ?? []) {
    ctx.beginPath();
    apron.forEach(([lat, lon], i) => (i ? ctx.lineTo(px(lon), py(lat)) : ctx.moveTo(px(lon), py(lat))));
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Runways: soft casing + dashed centreline, same language as the 2D map.
  for (const rwy of airport.runways ?? []) {
    const pts = rwy.line.map(([lat, lon]) => [px(lon), py(lat)]);
    ctx.save();
    ctx.lineCap = 'butt';
    ctx.strokeStyle = 'rgba(16, 22, 26, 0.55)';
    ctx.lineWidth = 9;
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();

    ctx.strokeStyle = 'rgba(236, 245, 248, 0.55)';
    ctx.lineWidth = 2;
    ctx.setLineDash([9, 12]);
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
    ctx.restore();
  }

  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return { texture, width: tw, height: th };
}

/* ------------------------------------------------------ world building */

const BUILDING_COLOURS = {
  terminal: 0xd8e0e4,
  hangar: 0x8fa0aa,
  retail: 0xc4b8a6,
  office: 0xaab4ba,
  other: 0x9aa5ab,
};

function buildingColour(b) {
  const name = (b.n ?? '').toLowerCase();
  const kind = (b.k ?? '').toLowerCase();
  if (/terminal/.test(name) || kind === 'transportation') return BUILDING_COLOURS.terminal;
  if (/hangar|maintenance|cargo|freight/.test(name)) return BUILDING_COLOURS.hangar;
  if (/hotel|parkroyal/.test(name)) return BUILDING_COLOURS.office;
  if (kind === 'retail' || kind === 'commercial') return BUILDING_COLOURS.retail;
  if (kind === 'office') return BUILDING_COLOURS.office;
  return BUILDING_COLOURS.other;
}

/** One merged mesh for all footprints: walls + flat roof, vertex coloured. */
function buildBuildings(list) {
  const positions = [];
  const colours = [];
  const tint = new THREE.Color();

  const push = (x, y, z) => positions.push(x, y, z);

  for (const b of list) {
    if (!b.o || b.o.length < 4) continue;
    const h = Math.max(2, (b.h ?? 8) * CFG.heightScale);
    const pts = b.o.map(([lat, lon]) => {
      const w = toWorld(lat, lon);
      return new THREE.Vector2(w.x, w.z);
    });

    // Outer rings only (holes would need the full multipolygon), wound CCW.
    let area = 0;
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i];
      const c = pts[(i + 1) % pts.length];
      area += a.x * c.y - c.x * a.y;
    }
    if (area < 0) pts.reverse();

    const faces = THREE.ShapeUtils.triangulateShape(pts, []);
    tint.setHex(buildingColour(b));
    tint.offsetHSL(0, 0, ((b.n?.length ?? 0) % 5) * 0.008);

    for (const f of faces) {
      for (const idx of f) {
        push(pts[idx].x, h, pts[idx].y);
        colours.push(tint.r, tint.g, tint.b);
      }
    }

    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i];
      const c = pts[(i + 1) % pts.length];
      // two triangles per wall, duplicated vertices so normals stay flat
      push(a.x, 0, a.y);
      push(c.x, 0, c.y);
      push(c.x, h, c.y);
      push(a.x, 0, a.y);
      push(c.x, h, c.y);
      push(a.x, h, a.y);
      for (let k = 0; k < 6; k += 1) colours.push(tint.r * 0.92, tint.g * 0.92, tint.b * 0.92);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('color', new THREE.Float32BufferAttribute(colours, 3));
  geom.computeVertexNormals();

  const mesh = new THREE.Mesh(
    geom,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.06 }),
  );
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

/* ------------------------------------------------------------ aircraft */

const AIRLINE_COLOURS = {
  QFA: 0xd11f2b,
  QLK: 0x1f8f8a,
  VOZ: 0xc8202c,
  JST: 0xf27a1d,
  ANZ: 0x111417,
  ETD: 0x8a6f2d,
  SIA: 0x1c3f78,
  UAE: 0xb01b2c,
  THA: 0x5a2d82,
  MAS: 0x16395f,
  FIN: 0x1f4fa0,
  CPA: 0x1f6b52,
  TRK: 0x2f3438,
};

const accentOf = (flight) => AIRLINE_COLOURS[(flight ?? '').slice(0, 3).toUpperCase()] ?? 0x3d4a52;

const materials = new Map();
function aircraftMaterials(accent) {
  if (!materials.has(accent)) {
    const body = new THREE.MeshStandardMaterial({ color: 0xdfe6ea, roughness: 0.42, metalness: 0.28 });
    const accentMat = new THREE.MeshStandardMaterial({ color: accent, roughness: 0.5, metalness: 0.2 });
    const glass = new THREE.MeshStandardMaterial({ color: 0x1b2a33, roughness: 0.25, metalness: 0.4 });
    materials.set(accent, { body, accentMat, glass });
  }
  return materials.get(accent);
}

function aircraftGeometry() {
  if (aircraftGeometry.cache) return aircraftGeometry.cache;

  const fuselage = new THREE.CylinderGeometry(1.15, 1.15, 30, 10, 1);
  fuselage.rotateX(Math.PI / 2);
  const nose = new THREE.ConeGeometry(1.15, 5.2, 10);
  nose.rotateX(-Math.PI / 2);
  nose.translate(0, 0, -17.4);
  const tailCone = new THREE.ConeGeometry(0.95, 4.5, 10);
  tailCone.rotateX(Math.PI / 2);
  tailCone.translate(0, 0, 17);

  const wing = new THREE.BoxGeometry(33, 0.6, 5.4);
  wing.translate(0, -0.4, 0.5);
  const wingletL = new THREE.BoxGeometry(0.4, 2.6, 2.6);
  wingletL.translate(-16.2, 0.9, 0.8);
  const wingletR = wingletL.clone();
  wingletR.translate(32.4, 0, 0);

  const stabiliser = new THREE.BoxGeometry(12, 0.5, 3.4);
  stabiliser.translate(0, 0.2, 14.6);
  const fin = new THREE.BoxGeometry(0.5, 6.4, 4.4);
  fin.translate(0, 2.8, 14.4);

  const engineGeom = new THREE.CylinderGeometry(1.15, 1.15, 3.6, 8);
  engineGeom.rotateX(Math.PI / 2);
  const engineL = engineGeom.clone();
  engineL.translate(-5.6, -1.6, 3.2);
  const engineR = engineGeom.clone();
  engineR.translate(5.6, -1.6, 3.2);

  const windowBand = new THREE.BoxGeometry(2.36, 0.42, 21);
  windowBand.translate(0, 0.42, -1.5);

  const stripe = new THREE.BoxGeometry(2.38, 0.55, 25);
  stripe.translate(0, -0.42, 1.5);

  aircraftGeometry.cache = {
    body: [fuselage, nose, tailCone, wing, wingletL, wingletR, stabiliser],
    accent: [fin, engineL, engineR, stripe],
    glass: [windowBand],
  };
  return aircraftGeometry.cache;
}

function makeAircraft(accent) {
  const g = aircraftGeometry();
  const m = aircraftMaterials(accent);
  const inner = new THREE.Group();
  const add = (geom, mat) => {
    const mesh = new THREE.Mesh(geom, mat);
    mesh.castShadow = true;
    inner.add(mesh);
    return mesh;
  };

  g.body.forEach((geom) => add(geom, m.body));
  g.accent.forEach((geom) => add(geom, m.accentMat));
  g.glass.forEach((geom) => add(geom, m.glass));

  // Sink the model so its lowest point (the engines) sits on y=0, not the fuselage axis.
  const box = new THREE.Box3().setFromObject(inner);
  inner.position.y = -box.min.y;

  const group = new THREE.Group();
  group.add(inner);
  group.scale.setScalar(CFG.aircraftScale);
  return group;
}

/* -------------------------------------------------------------- labels */

function labelTexture(text) {
  const c = document.createElement('canvas');
  c.width = 512;
  c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'rgba(6, 12, 16, 0.72)';
  ctx.roundRect(6, 30, 500, 70, 14);
  ctx.fill();
  ctx.strokeStyle = 'rgba(150, 200, 215, 0.22)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.font = '600 46px ui-monospace, "SF Mono", Menlo, monospace';
  ctx.fillStyle = '#dceaf0';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 256, 66);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeLabel(text) {
  const mat = new THREE.SpriteMaterial({
    map: labelTexture(text),
    transparent: true,
    depthWrite: false,
    depthTest: true,
    sizeAttenuation: false, // screen-space: readable at any zoom
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.105 * CFG.labelScale, 0.0263 * CFG.labelScale, 1);
  sprite.renderOrder = 10;
  return sprite;
}

/* ------------------------------------------------------------- traffic */

const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

const fmtAlt = (d) => (d.ground ? 'GND' : d.alt == null ? '—' : `${Math.round(d.alt).toLocaleString('en-AU')} ft`);
const fmtGs = (d) => (d.gs == null ? '—' : `${Math.round(d.gs)} kt`);
const fmtVs = (d) => (d.vs == null ? '—' : `${d.vs > 0 ? '+' : ''}${Math.round(d.vs / 50) * 50} fpm`);
const callSign = (d) => d.flight || d.reg || d.hex.toUpperCase();

/** Altitude is compressed above 250 m: 3 km would leave the diorama entirely. */
function altitudeY(ft) {
  const m = Math.max(0, (ft ?? 0) * 0.3048);
  return m <= 250 ? m : 250 + (m - 250) * 0.18;
}

function cardHtml(d) {
  const rows = [
    ['Type', [d.type, d.desc].filter(Boolean).join(' · ') || '—'],
    ['Reg', d.reg || '—'],
    ['Altitude', fmtAlt(d)],
    ['Speed', fmtGs(d)],
    ['Track', d.track == null ? '—' : `${Math.round(d.track)}°`],
    ['V/rate', fmtVs(d)],
    ['Squawk', d.squawk || '—'],
  ];
  return `<h2>${esc(callSign(d))}<span>${esc(d.hex.toUpperCase())}</span></h2>
    <dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl>`;
}

function upsert(d) {
  if (!state.geoReady) return;
  const { x, z } = toWorld(d.lat, d.lon);

  // Traffic outside the diorama would hang over nothing.
  if (Math.abs(x) > state.halfW - 120 || Math.abs(z) > state.halfH - 120) return;
  const target = new THREE.Vector3(x, d.ground ? 1.5 : altitudeY(d.alt), z);
  const heading = d.track == null ? null : THREE.MathUtils.degToRad(d.track);

  let p = state.planes.get(d.hex);

  if (!p) {
    const group = makeAircraft(accentOf(d.flight));
    group.position.copy(target);
    group.userData.hex = d.hex;
    if (heading != null) group.rotation.y = heading;
    planeGroup.add(group);

    const label = makeLabel(callSign(d));
    label.position.set(target.x, target.y + CFG.labelLift, target.z);
    labelGroup.add(label);

    p = {
      data: d,
      group,
      label,
      labelText: callSign(d),
      target,
      targetHeading: heading ?? group.rotation.y,
      missed: 0,
    };
    state.planes.set(d.hex, p);
  } else {
    p.data = d;
    p.target = target;
    p.missed = 0;
    if (heading != null) p.targetHeading = heading;

    const text = callSign(d);
    if (text !== p.labelText) {
      p.labelText = text;
      p.label.material.map.dispose();
      p.label.material.map = labelTexture(text);
      p.label.material.needsUpdate = true;
    }
  }

  if (state.selected === d.hex) $('card-body').innerHTML = cardHtml(d);
}

function sweep(seen) {
  for (const [hex, p] of state.planes) {
    if (seen.has(hex)) continue;
    p.missed += 1;
    if (p.missed < CFG.stalePolls) continue;
    planeGroup.remove(p.group);
    labelGroup.remove(p.label);
    p.label.material.map.dispose();
    p.label.material.dispose();
    state.planes.delete(hex);
    if (state.selected === hex) select(null);
  }
}

/* ---------------------------------------------------------------- poll */

const metaContent = (name) => document.querySelector(`meta[name="${name}"]`)?.content?.trim() ?? '';
const apiBase = (raw) => (raw ? `${raw.replace(/\/+$/, '')}/` : '');
const META_BASES = (() => {
  const primary = apiBase(metaContent('tinymel-api'));
  const fallback = apiBase(metaContent('tinymel-api-fallback'));
  return primary ? [primary, fallback].filter(Boolean) : [''];
})();

async function resolveApiBases() {
  try {
    const res = await fetch('api/meta', { cache: 'no-store' });
    if (!res.ok) return META_BASES;
    const meta = await res.json();
    return meta?.icao ? [''] : META_BASES;
  } catch {
    return META_BASES;
  }
}

async function fetchTraffic(base) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(`${base}api/aircraft?radius=${CFG.radiusNm}`, { signal: ctrl.signal, cache: 'no-store' });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function setStatus(kind) {
  const dot = $('status-dot');
  dot.classList.toggle('is-down', kind === 'down');
  dot.classList.toggle('is-stale', kind === 'stale');
}

function showError(msg) {
  const banner = $('banner');
  banner.textContent = msg;
  banner.hidden = false;
  setStatus('down');
}

function clearError() {
  $('banner').hidden = true;
}

async function poll() {
  try {
    let payload = null;
    let lastErr = null;

    for (const base of state.apiBases) {
      try {
        payload = await fetchTraffic(base);
        break;
      } catch (err) {
        lastErr = err.name === 'AbortError' ? new Error('timed out') : err;
      }
    }
    if (!payload) throw lastErr ?? new Error('no API configured');

    const seen = new Set();
    for (const d of payload.aircraft ?? []) {
      if (!d.hex) continue;
      seen.add(d.hex);
      upsert(d);
    }
    sweep(seen);

    state.lastOk = Date.now();
    $('count').textContent = state.planes.size;
    $('source').textContent = payload.source ? `via ${payload.source}` : '';
    setStatus('ok');
    clearError();
  } catch (err) {
    showError(`feed unavailable — ${err.message}`);
    setStatus(state.lastOk ? 'stale' : 'down');
  } finally {
    schedule();
  }
}

function schedule() {
  clearTimeout(state.timer);
  if (state.paused) return;
  state.timer = setTimeout(poll, CFG.refreshMs);
}

/* ------------------------------------------------------------- camera */

const VIEWS = {
  diorama: { pos: [2550, 1900, 3350], target: [0, 0, 150] },
  terminal: { pos: [820, 430, 980], target: [40, 10, 120] },
  runway: { pos: [1350, 760, 3150], target: [-120, 0, -700] },
  top: { pos: [0, 3900, 40], target: [0, 0, 0] },
};

/** Aim the presets at the actual terminal and 16/34 instead of hard-coded spots. */
function tuneViews(airport) {
  const centre = (list) => {
    if (!list.length) return null;
    const pts = list.flatMap(([lat, lon]) => [toWorld(lat, lon)]);
    return {
      x: pts.reduce((a, p) => a + p.x, 0) / pts.length,
      z: pts.reduce((a, p) => a + p.z, 0) / pts.length,
    };
  };

  const terminals = (airport.buildings ?? [])
    .filter((b) => /terminal|^t\d/i.test(`${b.n ?? ''} ${b.k ?? ''}`))
    .flatMap((b) => b.o ?? []);
  const term = centre(terminals) ?? { x: 0, z: 0 };

  const rwy = (airport.runways ?? []).find((r) => String(r.ref).includes('16'));
  const rwyPts = rwy?.line?.map(([lat, lon]) => toWorld(lat, lon)) ?? [];
  const mid = rwyPts.length ? rwyPts[Math.floor(rwyPts.length / 2)] : { x: 0, z: 0 };

  VIEWS.terminal = { pos: [term.x + 640, 380, term.z + 820], target: [term.x, 12, term.z] };
  VIEWS.runway = { pos: [mid.x + 780, 520, mid.z + 1500], target: [mid.x, 0, mid.z - 900] };
  VIEWS.diorama = { pos: [term.x + 1780, 1480, term.z + 2560], target: [term.x, 0, term.z] };
}

const camTween = { active: false, from: null, to: null, start: 0, dur: 900 };

function flyTo(name) {
  const v = VIEWS[name];
  if (!v) return;
  camTween.from = { pos: camera.position.clone(), target: controls.target.clone() };
  camTween.to = { pos: new THREE.Vector3(...v.pos), target: new THREE.Vector3(...v.target) };
  camTween.start = performance.now();
  camTween.active = !prefersReduced;
  if (!camTween.active) {
    camera.position.copy(camTween.to.pos);
    controls.target.copy(camTween.to.target);
  }
}

function stepCamera(now) {
  if (!camTween.active) return;
  const k = Math.min(1, (now - camTween.start) / camTween.dur);
  const e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
  camera.position.lerpVectors(camTween.from.pos, camTween.to.pos, e);
  controls.target.lerpVectors(camTween.from.target, camTween.to.target, e);
  if (k === 1) camTween.active = false;
}

/* ----------------------------------------------------------- selection */

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let pointerDown = null;

function select(hex) {
  state.selected = hex;
  const card = $('card');
  if (!hex) {
    card.hidden = true;
    return;
  }
  const p = state.planes.get(hex);
  if (!p) {
    card.hidden = true;
    return;
  }
  $('card-body').innerHTML = cardHtml(p.data);
  card.hidden = false;
}

function pick(ev) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObjects(planeGroup.children, true);
  if (!hits.length) return null;

  let node = hits[0].object;
  while (node && !node.userData?.hex) node = node.parent;
  return node?.userData?.hex ?? null;
}

canvas.addEventListener('pointerdown', (ev) => {
  pointerDown = { x: ev.clientX, y: ev.clientY };
});

canvas.addEventListener('pointerup', (ev) => {
  if (!pointerDown) return;
  const moved = Math.hypot(ev.clientX - pointerDown.x, ev.clientY - pointerDown.y);
  pointerDown = null;
  if (moved > 6) return;
  select(pick(ev));
});

$('card-close').addEventListener('click', () => select(null));

/* --------------------------------------------------------------- clock */

function tickClock() {
  const time = new Intl.DateTimeFormat('en-AU', {
    timeZone: 'Australia/Melbourne',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date());
  $('clock').textContent = `${time} MEL`;
}

/* ---------------------------------------------------------------- boot */

function resize() {
  const w = canvas.clientWidth || window.innerWidth;
  const h = canvas.clientHeight || window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

window.addEventListener('resize', resize);

async function boot() {
  resize();

  let airport = null;
  try {
    const res = await fetch('airport.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    airport = await res.json();
  } catch (err) {
    console.warn('airport.json unavailable:', err.message);
  }

  if (airport) {
    const tiles = snapToTiles(paddedBounds(airport));

    geo.north = tiles.north;
    geo.south = tiles.south;
    geo.west = tiles.west;
    geo.east = tiles.east;
    geo.latC = (tiles.north + tiles.south) / 2;
    geo.lonC = (tiles.east + tiles.west) / 2;
    geo.kz = M_PER_DEG;
    geo.kx = M_PER_DEG * Math.cos((geo.latC * Math.PI) / 180);

    const widthM = (geo.east - geo.west) * geo.kx;
    const heightM = (geo.north - geo.south) * geo.kz;
    state.halfW = widthM / 2;
    state.halfH = heightM / 2;
    state.geoReady = true;

    tuneViews(airport);

    const { texture } = await buildGround(tiles, airport);
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(widthM, heightM),
      new THREE.MeshStandardMaterial({ map: texture, roughness: 0.95, metalness: 0 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    groundGroup.add(ground);

    // A dark skirt so the diorama reads as a model rather than a floating photo.
    const skirtDepth = 260;
    const skirt = new THREE.Mesh(
      new THREE.BoxGeometry(widthM, skirtDepth, heightM),
      new THREE.MeshStandardMaterial({ color: 0x101920, roughness: 0.95, metalness: 0.05 }),
    );
    skirt.position.y = -skirtDepth / 2 - 0.6;
    skirt.receiveShadow = true;
    groundGroup.add(skirt);

    buildingGroup.add(buildBuildings(airport.buildings ?? []));
  }

  flyTo('diorama');
  $('loading').hidden = true;
  state.ready = true;

  state.apiBases = await resolveApiBases();
  poll();
}

requestAnimationFrame(function frame(now) {
  stepCamera(now);

  const k = 1 - Math.pow(0.0025, 1 / 60);
  for (const p of state.planes.values()) {
    p.group.position.lerp(p.target, k);

    const d = p.targetHeading - p.group.rotation.y;
    const wrapped = Math.atan2(Math.sin(d), Math.cos(d));
    p.group.rotation.y += wrapped * 0.12;

    p.group.position.y = Math.max(0, p.group.position.y);
    const dist = camera.position.distanceTo(p.group.position);
    p.label.visible = state.showLabels && dist < 2600;
    p.label.position.set(p.group.position.x, p.group.position.y + CFG.labelLift, p.group.position.z);
  }

  controls.update();
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
});

document.querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-view]').forEach((b) => b.classList.remove('is-on'));
    btn.classList.add('is-on');
    flyTo(btn.dataset.view);
  });
});

$('toggle-labels').addEventListener('click', (ev) => {
  const btn = ev.currentTarget;
  state.showLabels = !state.showLabels;
  btn.classList.toggle('is-on', state.showLabels);
  btn.setAttribute('aria-pressed', String(state.showLabels));
  labelGroup.visible = state.showLabels;
});

document.addEventListener('visibilitychange', () => {
  state.paused = document.hidden;
  if (state.paused) clearTimeout(state.timer);
  else poll();
});

/* Opt-in handle for debugging from the console (#debug). */
if (location.hash === '#debug') {
  window.__tinymel = { state, camera, controls, scene, flyTo, planeGroup, labelGroup, pick, raycaster };
}

tickClock();
setInterval(tickClock, 1000);
setInterval(() => {
  if (state.lastOk && Date.now() - state.lastOk > CFG.refreshMs * 4) setStatus('stale');
}, 2000);

boot();
