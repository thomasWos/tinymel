/* tinymel — live YMML traffic viewer.
   The front end is deliberately dependency-light: Leaflet + plain JS. */

import { aircraftArtwork, renderAircraft } from './aircraft-art.js';
import { parkingClearance } from './parking-clearance.js';
import {
  makeAirportScene,
  melbourneLighting,
  miniatureAircraftCamera,
  miniatureHeading,
  miniatureProjection,
  pixelsPerMetre,
} from './airport-scene.js';
import { createWeatherEffects, weatherPavement } from './weather-effects.js';
import {
  YMML,
  distanceNm,
  emergencySquawk,
  estimateEtaMin,
  flightPhase,
  formatAirportWeatherTime,
  formatMetarSummary,
  formatTafSummary,
  isFlightCallsign,
  verticalTrend,
} from './aviation.js';
import { normalizeMetar } from './weather-data.js';

const CFG = {
  center: [-37.6733, 144.8433],
  airportBounds: [[-37.6877, 144.8197], [-37.6513, 144.8554]],
  refreshMs: 5000,
  radiusNm: 15,
  stalePolls: 3,
};

const BAND = { GROUND: 'b-ground', LOW: 'b-low', MID: 'b-mid', HIGH: 'b-high' };
const METAR_MAX_AGE_MS = 90 * 60_000;
const WEATHER_REFRESH_MS = 5 * 60_000;
// Retry delays after a failed weather poll, in order. A cold API host can
// outlast the 6 s fetch timeout, and the regular cadence is five minutes.
const WEATHER_RETRY_MS = [15_000, 30_000, 60_000];
const MAX_PARKING_SETBACK = 50;
const METRES_PER_LATITUDE_DEGREE = 111320;

const $ = (id) => document.getElementById(id);

/* Same-origin by default; the metas let a static host point at a separate API.
   tinymel-api-fallback is optional and used only when the first host is cold/down. */
const metaContent = (name) => document.querySelector(`meta[name="${name}"]`)?.content?.trim() ?? '';
const apiBase = (raw) => (raw ? `${raw.replace(/\/+$/, '')}/` : '');
const API_PRIMARY = apiBase(metaContent('tinymel-api'));
const META_BASES = API_PRIMARY ? [API_PRIMARY, apiBase(metaContent('tinymel-api-fallback'))].filter(Boolean) : [''];
const hostLabel = (base) => {
  if (!base) return location.host;
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
};
const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = {
  apiBases: META_BASES,
  features: { weather: false, forecast: false, route: false },
  planes: new Map(),
  selected: null,
  following: null,
  showGround: true,
  showLabels: true,
  search: '',
  phaseFilter: 'all',
  sortBy: 'default',
  weather: null,
  weatherLoading: false,
  weatherAttempted: false,
  weatherFailed: false,
  forecast: null,
  forecastLoading: false,
  forecastAttempted: false,
  routeCache: new Map(),
  lastOk: 0,
  error: '',
  paused: false,
  timer: null,
};
let showAircraftDetail = false;
let lightingMode = 'auto';
const resolvedLighting = () => (lightingMode === 'auto' ? melbourneLighting() : lightingMode);

/* ------------------------------------------------------------------ map */

const miniatureCrs = miniatureProjection(L);
const map = L.map('map', {
  crs: miniatureCrs,
  center: CFG.center,
  zoom: 13.5,
  minZoom: 9,
  maxZoom: 19,
  zoomSnap: 0,
  zoomDelta: 0.5,
  scrollWheelZoom: false,
  doubleClickZoom: false,
  zoomControl: false,
});

map.attributionControl.setPrefix('');
map.createPane('scenery').style.zIndex = 250;
const weatherEffects = createWeatherEffects(map);

// Drive Leaflet's zoom lifecycle continuously so the scenery and aircraft share
// every intermediate frame. The scene renderer redraws its detail on moveend.
function makeCameraZoom() {
  let zooming = null;
  let request = 0;
  let finishTimer = 0;

  function stop() {
    if (!zooming) return;
    cancelAnimationFrame(request);
    clearTimeout(finishTimer);
    request = 0;
    zooming = null;
    map._moveEnd(true);
  }

  function animate(time) {
    request = 0;
    const { target, position, location, previous, direct } = zooming;
    const current = map.getZoom();
    const remaining = target - current;
    const fraction = 1 - Math.exp(-Math.min(time - previous, 64) / 35);
    const zoom = direct || Math.abs(remaining) < 0.003 ? target : current + remaining * fraction;
    const offset = position.subtract(map.getSize().divideBy(2));
    const center = map.unproject(map.project(location, zoom).subtract(offset), zoom);
    map._move(center, zoom, { pinch: true });
    if (direct) return;
    if (zoom === target) {
      stop();
    } else {
      zooming.previous = time;
      request = requestAnimationFrame(animate);
    }
  }

  function change(delta, position = map.getSize().divideBy(2), direct = false) {
    if (map._animatingZoom || !delta) return;
    const origin = zooming?.target ?? map.getZoom();
    const target = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), origin + delta));
    if (target === origin) return;
    if (prefersReduced) {
      map.setZoomAround(position, target, { animate: false });
      return;
    }
    const alreadyZooming = Boolean(zooming);
    if (!alreadyZooming) map._stop();
    const location = zooming?.position.equals(position) ? zooming.location : map.containerPointToLatLng(position);
    zooming = { target, position, direct, location, previous: performance.now() };
    if (!alreadyZooming) {
      map._moveStart(true);
    }
    clearTimeout(finishTimer);
    if (direct) finishTimer = setTimeout(stop, 110);
    if (!request) request = requestAnimationFrame(animate);
  }

  L.DomEvent.on(map.getContainer(), 'wheel', (event) => {
    L.DomEvent.stop(event);
    const pixels = event.deltaMode === 0 ? -event.deltaY : L.DomEvent.getWheelDelta(event);
    change(pixels / (event.ctrlKey ? 70 : 145), map.mouseEventToContainerPoint(event), true);
  });
  map.on('dblclick', (event) => change(event.originalEvent.shiftKey ? -0.65 : 0.65, event.containerPoint));
  map.on('mousedown touchstart keydown', stop);
  return { change, stop };
}

const cameraZoom = makeCameraZoom();

function centreAirport() {
  stopFollow();
  cameraZoom.stop();
  const referenceZoom = 15.5;
  const bounds = L.latLngBounds(CFG.airportBounds);
  const corners = [bounds.getNorthWest(), bounds.getNorthEast(), bounds.getSouthEast(), bounds.getSouthWest()];
  const projected = L.bounds(corners.map((corner) => map.project(corner, referenceZoom)));
  const size = map.getSize();
  const footprint = projected.getSize();
  const scale = Math.min(1, (size.x - (size.x < 600 ? 38 : 90)) / footprint.x, (size.y - 100) / footprint.y);
  const fittedZoom = map.getScaleZoom(Math.max(0.01, scale), referenceZoom);
  map.setView(map.unproject(projected.getCenter(), referenceZoom), fittedZoom, { animate: false });
}

function updateZoomControls() {
  const zoom = map.getZoom();
  $('zoom-in').disabled = zoom >= map.getMaxZoom();
  $('zoom-out').disabled = zoom <= map.getMinZoom();
  const metreSize = pixelsPerMetre(zoom);
  // Published as the map's current scale: the sprite size is clamped per
  // airframe, so this is the only direct read of the zoom on the element.
  $('map').style.setProperty('--metre-size', `${metreSize}px`);
  for (const plane of state.planes.values()) {
    updateAircraftSize(plane, metreSize);
    updateAltitudeVisuals(plane);
    if (plane.renderedMask || plane.parking?.setback) drawPlane(plane);
  }
}

$('zoom-in').addEventListener('click', () => cameraZoom.change(0.65));
$('zoom-out').addEventListener('click', () => cameraZoom.change(-0.65));
$('reset-camera').addEventListener('click', centreAirport);
map.on('zoom', updateZoomControls);

/* Basemaps, both keyless: Esri imagery, or Esri's dark canvas + labels. */
const BASEMAPS = {
  imagery: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    options: {
      maxZoom: 19,
      attribution:
        'Imagery &copy; <a href="https://www.esri.com/">Esri</a>, Maxar, Earthstar Geographics',
    },
  },
  dark: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    options: {
      maxZoom: 19,
      attribution: 'Basemap &copy; <a href="https://www.esri.com/">Esri</a>, HERE, Garmin, &copy; OpenStreetMap contributors',
    },
    labels: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
  },
};

let basemap = null;
let labelLayer = null;
let scenery = null;
let standLines = [];
let basemapKey = 'illustrated';
let sceneryFailed = false;

const airportLayer = L.layerGroup([], {
  attribution: 'Airport geometry © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
});
const sceneLabels = L.layerGroup();

function updateSceneWeather() {
  const report = currentWeather();
  const expiresAt = report ? Date.parse(report.observedAt) + METAR_MAX_AGE_MS : null;
  scenery?.setPavement(weatherPavement(report));
  weatherEffects.update(report, resolvedLighting(), basemapKey === 'illustrated', expiresAt);
}

function applyLighting() {
  const theme = resolvedLighting();
  $('map').dataset.lighting = basemapKey === 'illustrated' ? theme : 'day';
  $('lighting-control').hidden = basemapKey !== 'illustrated';
  scenery?.setTheme(theme);
  updateSceneWeather();
  for (const plane of state.planes.values()) drawPlane(plane);
}

function syncAutoLightingLabel() {
  const current = melbourneLighting();
  const autoOption = $('lighting').querySelector('option[value="auto"]');
  const label = `Auto (${current[0].toUpperCase()}${current.slice(1)})`;
  if (autoOption && autoOption.textContent !== label) autoOption.textContent = label;
  if (lightingMode === 'auto') applyLighting();
}

function setBasemap(key) {
  cameraZoom.stop();
  basemapKey = key;
  $('map').dataset.basemap = key;
  $('map').dataset.lighting = key === 'illustrated' ? resolvedLighting() : 'day';
  $('lighting-control').hidden = key !== 'illustrated';
  basemap?.remove();
  labelLayer?.remove();
  scenery?.remove();
  airportLayer.remove();
  sceneLabels.remove();
  updateSceneWeather();
  basemap = labelLayer = null;
  const projection = key === 'illustrated' ? miniatureCrs : L.CRS.EPSG3857;
  if (map.options.crs !== projection) {
    const center = map.getCenter();
    map.options.crs = projection;
    map.setView(center, map.getZoom(), { reset: true });
    for (const plane of state.planes.values()) {
      updateAltitudeVisuals(plane);
      drawPlane(plane);
    }
  } else {
    for (const plane of state.planes.values()) {
      updateAltitudeVisuals(plane);
      drawPlane(plane);
    }
  }
  const north = key === 'illustrated' ? miniatureHeading(0) : 0;
  document.querySelector('.compass').style.setProperty('--north-angle', `${north}deg`);
  updateWindIndicator();
  syncSelectedTrail();
  rangeRing.setStyle({
    color: key === 'illustrated' ? 'rgba(52, 76, 56, 0.22)' : 'rgba(86, 211, 200, 0.18)',
  });

  if (key === 'illustrated') {
    if (scenery) {
      scenery.setTheme(resolvedLighting());
      scenery.addTo(map);
      updateSceneLabels();
    } else {
      airportLayer.addTo(map);
    }
    return;
  }

  const def = BASEMAPS[key];
  airportLayer.addTo(map);
  basemap = L.tileLayer(def.url, def.options).addTo(map);
  basemap.setZIndex(0);

  if (def.labels) {
    labelLayer = L.tileLayer(def.labels, { maxZoom: 19, opacity: 0.85 }).addTo(map);
    labelLayer.setZIndex(1);
  }
}

/* The range ring is the area we actually query, so the edge is honest. */
const rangeRing = L.circle(CFG.center, {
  radius: CFG.radiusNm * 1852,
  color: 'rgba(52, 76, 56, 0.22)',
  weight: 1,
  dashArray: '3 9',
  fill: false,
  interactive: false,
}).addTo(map);

async function loadAirport() {
  const airportPromise = fetch('airport.json', { cache: 'no-cache' }).then(readJson);
  const scenePromise = fetch('scene.json').then(readJson);
  try {
    const [airport, scene] = await Promise.all([airportPromise.then((geometry) => {
      drawAirport(geometry);
      return geometry;
    }), scenePromise]);
    scenery = makeAirportScene(L, airport, scene, miniatureCrs, {
      initialTheme: resolvedLighting(),
      loadDetail: () => fetch('scene-detail.json').then(readJson),
    });
    weatherEffects.setAirfield(airport, scene);
    standLines = scene.stands;
    for (const plane of state.planes.values()) {
      plane.standHeading = parkingHeading(plane.data);
      drawPlane(plane);
    }
    placeSceneLabels();
    if (basemapKey === 'illustrated') setBasemap(basemapKey);
  } catch (err) {
    console.warn('Miniature map unavailable:', err.message);
    sceneryFailed = true;
    $('basemap').querySelector('[value="illustrated"]').disabled = true;
    if (basemapKey === 'illustrated') {
      $('basemap').value = 'imagery';
      setBasemap('imagery');
    }
    renderBanner();
  }
}

function readJson(res) {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function placeSceneLabels() {
  const labels = [
    { at: [-37.6458, 144.8238], text: 'Oaklands Junction' },
    { at: [-37.6777, 144.8099], text: 'Maribyrnong River' },
    { at: [-37.6814, 144.8742], text: 'Tullamarine' },
  ];
  for (const { at, text } of labels) addAirportLabel(sceneLabels, at, text);
}

function addAirportLabel(layer, at, text, type = '') {
  L.marker(at, {
    interactive: false,
    keyboard: false,
    icon: L.divIcon({
      className: 'airport-label',
      html: `<span class="${type}" aria-hidden="true">${esc(text)}</span>`,
      iconSize: [0, 0],
    }),
  }).addTo(layer);
}

function updateSceneLabels() {
  if (basemapKey === 'illustrated' && scenery && map.getZoom() >= 13.5) sceneLabels.addTo(map);
  else sceneLabels.remove();
}

function drawAirport(airport) {
  for (const apron of airport.aprons ?? []) {
    L.polygon(apron, {
      color: '#243139',
      weight: 1,
      opacity: 0.8,
      fillColor: '#121b21',
      fillOpacity: 0.4,
      interactive: false,
    }).addTo(airportLayer);
  }

  for (const rwy of airport.runways ?? []) {
    L.polyline(rwy.line, {
      color: 'rgba(6, 14, 18, 0.55)',
      weight: 7,
      opacity: 0.7,
      lineCap: 'butt',
      interactive: false,
    }).addTo(airportLayer);
    L.polyline(rwy.line, {
      color: 'rgba(150, 235, 228, 0.5)',
      weight: 1.2,
      dashArray: '6 10',
      interactive: false,
    }).addTo(airportLayer);

    const mid = rwy.line[Math.floor(rwy.line.length / 2)];
    addAirportLabel(airportLayer, mid, rwy.ref, 'runway-label');
  }
}

/* ------------------------------------------------------------- helpers */

const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

const isGround = (d) => d.ground || d.alt === 0;

function band(d) {
  if (isGround(d)) return BAND.GROUND;
  if (d.alt == null) return BAND.MID;
  if (d.alt < 5000) return BAND.LOW;
  if (d.alt < 15000) return BAND.MID;
  return BAND.HIGH;
}

const fmtAlt = (d) => (isGround(d) ? 'GND' : d.alt == null ? '—' : `${Math.round(d.alt).toLocaleString('en-AU')} ft`);
const fmtGs = (d) => (d.gs == null ? '—' : `${Math.round(d.gs)} kt`);
const fmtVs = (d) => (d.vs == null ? '—' : `${d.vs > 0 ? '+' : ''}${Math.round(d.vs / 50) * 50} fpm`);
const callSign = (d) => d.flight || d.reg || d.hex.toUpperCase();

function trendSymbol(vs) {
  const trend = verticalTrend(vs);
  if (trend === 'climb') return '<span class="trend-up" aria-label="Climbing">▲</span>';
  if (trend === 'descent') return '<span class="trend-down" aria-label="Descending">▼</span>';
  return '';
}

function popupHtml(d) {
  const dist = distanceNm(d, YMML);
  const eta = estimateEtaMin(d, YMML);
  const em = emergencySquawk(d.squawk);
  const vsArrow = verticalTrend(d.vs) === 'climb' ? ' ▲' : verticalTrend(d.vs) === 'descent' ? ' ▼' : '';
  const routeEntry = d.flight ? state.routeCache.get(d.flight.trim().toUpperCase()) : null;
  let routeBlock = '';
  if (routeEntry?.status === 'ok' && routeEntry.data?.origin && routeEntry.data?.destination) {
    const o = routeEntry.data.origin;
    const dest = routeEntry.data.destination;
    const cities = [o.city, dest.city].filter(Boolean).join(' to ');
    routeBlock = `<div class="pop-route">${esc(o.iata || o.icao)} → ${esc(dest.iata || dest.icao)}${cities ? `<small>${esc(cities)}</small>` : ''}</div>`;
  }
  const squawkText = em ? `${d.squawk} · ${em.label}` : d.squawk || '—';
  const rows = [
    ['Type', [d.type, d.desc].filter(Boolean).join(' · ') || '—'],
    ['Reg', d.reg || '—'],
    ['Altitude', fmtAlt(d)],
    ['Ground speed', fmtGs(d)],
    ['Track', d.track == null ? '—' : `${Math.round(d.track)}°`],
    ['Vertical rate', `${fmtVs(d)}${vsArrow}`],
    ['Distance', dist == null ? '—' : `${dist.toFixed(1)} nm${eta ? ` (~${eta} min)` : ''}`],
    ['Squawk', squawkText],
    ['Operator', d.operator || '—'],
  ];
  const following = state.following === d.hex;

  return `<div class="pop-title"><b>${esc(callSign(d))}</b><span>${esc(d.hex.toUpperCase())}</span></div>
    ${routeBlock}
    <dl class="pop-grid">${rows.map(([k, v]) => `<dt>${k}</dt><dd${k === 'Squawk' && em ? ' class="is-emergency"' : ''}>${esc(v)}</dd>`).join('')}</dl>
    <div class="pop-actions">
      <button type="button" class="pop-btn" data-action="follow" data-hex="${esc(d.hex)}" aria-pressed="${following}">${following ? 'Following' : 'Follow'}</button>
      <a class="pop-link" href="https://globe.adsb.fi/?icao=${encodeURIComponent(d.hex)}" target="_blank" rel="noopener">history ↗</a>
    </div>`;
}

const wrap360 = (angle) => ((angle % 360) + 360) % 360;
const headingDelta = (from, to) => wrap360(to - from + 180) - 180;
const reportedHeading = (d) => d.heading ?? d.track ?? null;

function updateAircraftSize(p, metreSize) {
  const vehicle = p.art.family === 'vehicle';
  const minimum = vehicle ? 15 : p.art.family === 'heli' ? 36 : 29;
  const maximum = vehicle ? 40 : 330;
  p.pixelWidth = Math.max(minimum, Math.min(maximum, p.art.canvasMetres * metreSize));
  p.el.style.setProperty('--visual-size', `${p.pixelWidth}px`);
}

function groundOcclusion(p) {
  if (basemapKey !== 'illustrated' || !scenery || !isGround(p.data)) {
    p.occlusion = null;
    return null;
  }
  const zoom = map.getZoom();
  // Leaflet snaps the marker anchor to a map pixel before positioning the icon.
  const point = map.project(p.marker.getLatLng(), zoom).round().add(p.parkingPixels ?? [0, 0]);
  const cached = p.occlusion;
  if (cached?.scenery === scenery && cached.zoom === zoom && cached.width === p.pixelWidth && cached.point.equals(point)) {
    return cached.mask;
  }
  const mask = scenery.aircraftOcclusion(point, zoom, p.pixelWidth);
  p.occlusion = { scenery, zoom, width: p.pixelWidth, point, mask };
  return mask;
}

function parkingSetback(p) {
  const standHeading = p.standHeading;
  const heading = p.heading ?? standHeading;
  const { lat, lon, gs } = p.data;
  if (basemapKey !== 'illustrated' || !scenery || standHeading === null || gs == null
    || Math.abs(headingDelta(heading, standHeading)) > 25) {
    p.parking = null;
    return 0;
  }
  const prior = p.parking;
  if (prior?.scenery === scenery && prior.art === p.art && prior.lat === lat && prior.lon === lon
    && prior.heading === heading && prior.standHeading === standHeading) return prior.setback;

  const reach = p.art.canvasMetres / 2 + MAX_PARKING_SETBACK;
  const footprints = scenery.parkingFootprints([lat, lon], reach);
  const setback = parkingClearance(p.art, heading, footprints, MAX_PARKING_SETBACK, standHeading);
  p.parking = { scenery, art: p.art, lat, lon, heading, standHeading, setback };
  return setback;
}

function updateParkingOffset(p) {
  const setback = parkingSetback(p);
  if (!setback && !p.parkingPixels) return;
  let offset = L.point(0, 0);
  if (setback) {
    const { lat, lng } = p.marker.getLatLng();
    const heading = p.standHeading * Math.PI / 180;
    const delta = setback / METRES_PER_LATITUDE_DEGREE;
    const adjusted = [lat - delta * Math.cos(heading), lng - delta * Math.sin(heading) / Math.cos(lat * Math.PI / 180)];
    offset = map.project(adjusted).round().subtract(map.project([lat, lng]).round());
  }
  if (offset.equals(p.parkingPixels ?? [0, 0])) return;

  p.parkingPixels = setback ? offset : null;
  p.el.style.setProperty('--parking-x', `${offset.x}px`);
  p.el.style.setProperty('--parking-y', `${offset.y}px`);
  const popup = p.marker.getPopup();
  p.popupOffset ??= L.point(popup.options.offset);
  popup.options.offset = p.popupOffset.add(offset);
  if (p.marker.isPopupOpen()) popup.update();
}

function showOccludedAircraft(canvas, sprite, mask) {
  if (canvas.width !== sprite.width || canvas.height !== sprite.height) {
    canvas.width = sprite.width;
    canvas.height = sprite.height;
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(sprite, 0, 0);
  const scale = canvas.width / mask.width;
  ctx.setTransform(scale, 0, 0, scale, -mask.x * scale, -mask.y * scale);
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fillStyle = '#000';
  ctx.fill(mask.path);
  ctx.restore();
}

function updateAltitudeVisuals(p) {
  const d = p.data;
  if (basemapKey === 'illustrated' && !isGround(d) && (d.alt ?? 0) > 0) {
    const liftFactor = Math.min(1, Math.log1p(d.alt / 450) / Math.log1p(25000 / 450));
    const maxLift = Math.max(11, Math.min(27, 13 + (map.getZoom() - 12) * 2.2));
    const liftPx = liftFactor * maxLift;
    const liftScale = 1 + liftFactor * 0.04;
    const shadowScale = Math.max(0.58, 1 - liftFactor * 0.34);
    const shadowOpacity = Math.max(0.19, 0.46 - liftFactor * 0.23);
    p.el.style.setProperty('--lift', `${liftPx.toFixed(1)}px`);
    p.el.style.setProperty('--lift-scale', liftScale.toFixed(3));
    p.el.style.setProperty('--shadow-x', `${(liftPx * 0.28).toFixed(1)}px`);
    p.el.style.setProperty('--shadow-y', `${(liftPx * 0.16).toFixed(1)}px`);
    p.el.style.setProperty('--shadow-scale', shadowScale.toFixed(3));
    p.el.style.setProperty('--shadow-opacity', shadowOpacity.toFixed(2));
    p.el.classList.add('is-airborne');
  } else {
    p.el.style.setProperty('--lift', '0px');
    p.el.style.setProperty('--lift-scale', '1');
    p.el.classList.remove('is-airborne');
  }
}

function drawPlane(p) {
  if (!p.art) return;
  const detail = showAircraftDetail;
  const step = detail ? 3 : 7.5;
  const heading = p.disp.heading ?? p.standHeading;
  const bearing = heading === null ? null : wrap360(Math.round(heading / step) * step);
  const theme = basemapKey === 'illustrated' ? resolvedLighting() : 'day';
  const airborne = basemapKey === 'illustrated' && !isGround(p.data) && (p.data.alt ?? 0) > 0;
  const helicopter = p.art.family === 'heli';
  const gearDown = !airborne || (p.data.alt ?? 0) < 1500;
  const climb = !airborne || helicopter || p.data.vs == null ? 0 : Math.max(-4, Math.min(4, Math.round(p.data.vs / 300)));
  const landingLight = theme !== 'day' && (isGround(p.data) ? (p.data.gs ?? 0) > 2 : (p.data.alt ?? 9999) < 5000);
  const key = `${basemapKey}/${theme}/${detail}/${bearing}/${airborne}/${gearDown}/${climb}/${landingLight}`;
  updateParkingOffset(p);
  const mask = groundOcclusion(p);
  if (p.viewKey === key && p.renderedMask === mask) return;
  // Keep a reusable unmasked sprite only while scenery overlaps the marker.
  const sprite = mask ? (p.sprite ??= document.createElement('canvas')) : p.canvas;
  if (p.viewKey !== key || p.renderedSprite !== sprite) {
    // An oblique portrait keeps the main rotor legible when heading is unknown.
    const portrait = helicopter ? { heading: 218, pitch: .72 } : { heading: 180, pitch: 0 };
    const camera = bearing === null ? portrait : basemapKey === 'illustrated'
      ? miniatureAircraftCamera(bearing) : { heading: bearing, pitch: 1 };
    renderAircraft(sprite, p.art, { ...camera, detail, theme, airborne, gearDown, climb, landingLight });
    p.viewKey = key;
    p.renderedSprite = sprite;
  }
  if (mask) showOccludedAircraft(p.canvas, sprite, mask);
  else p.sprite = null;
  p.renderedMask = mask;
}

function offsetMetres(a, b) {
  const north = (b.lat - a.lat) * METRES_PER_LATITUDE_DEGREE;
  const east = (b.lon - a.lon) * METRES_PER_LATITUDE_DEGREE * Math.cos((a.lat * Math.PI) / 180);
  return { east, north };
}

function metresBetween(a, b) {
  const { east, north } = offsetMetres(a, b);
  return Math.hypot(east, north);
}

function movementHeading(a, b) {
  if (b.gs === 0) return null;
  const { east, north } = offsetMetres(a, b);
  const distance = Math.hypot(east, north);
  // Ignore position jitter and large jumps between reports.
  if (distance < 15 || distance >= 15000) return null;
  return wrap360(Math.atan2(east, north) * 180 / Math.PI);
}

function parkingHeading(d) {
  if (!isGround(d) || d.gs > 2) return null;
  let nearest = 40;
  let heading = null;
  for (const line of standLines) {
    const [lat, lon] = line.at(-1);
    const stop = { lat, lon };
    const { east, north } = offsetMetres(stop, d);
    const distance = Math.hypot(east, north);
    if (distance >= nearest) continue;

    // Match the aircraft to the end of a stand's lead-in line.
    const [approachLat, approachLon] = line.at(-2);
    const approach = offsetMetres({ lat: approachLat, lon: approachLon }, stop);
    const length = Math.hypot(approach.east, approach.north);
    if (length < 1) continue;
    const ahead = (east * approach.east + north * approach.north) / length;
    const across = (east * approach.north - north * approach.east) / length;
    if (ahead > 12 || Math.abs(across) > 12) continue;

    nearest = distance;
    heading = wrap360(Math.atan2(approach.east, approach.north) * 180 / Math.PI);
  }
  return heading;
}

/* ------------------------------------------------------- trail & follow */

const selectedTrail = L.polyline([], {
  color: '#225b45',
  weight: 2.5,
  opacity: 0.78,
  dashArray: '5 6',
  interactive: false,
});

function syncSelectedTrail() {
  const targetHex = state.following ?? state.selected;
  const p = targetHex ? state.planes.get(targetHex) : null;
  if (!p || p.trail.length < 2 || (!state.showGround && isGround(p.data))) {
    selectedTrail.remove();
    return;
  }
  selectedTrail.setStyle({ color: basemapKey === 'illustrated' ? '#225b45' : '#f4cb66' });
  selectedTrail.setLatLngs(p.trail);
  if (!map.hasLayer(selectedTrail)) selectedTrail.addTo(map);
}

function updateFollowUI() {
  const p = state.following ? state.planes.get(state.following) : null;
  const pill = $('follow-pill');
  if (!p) {
    pill.hidden = true;
    return;
  }
  $('follow-label').textContent = `Following ${callSign(p.data)}`;
  pill.hidden = false;
}

function refreshOpenPopup(p) {
  if (p?.marker?.isPopupOpen()) p.marker.setPopupContent(popupHtml(p.data));
}

function startFollow(hex) {
  const p = state.planes.get(hex);
  if (!p) return;
  const prev = state.following ? state.planes.get(state.following) : null;
  state.following = hex;
  updateFollowUI();
  refreshOpenPopup(prev);
  refreshOpenPopup(p);
  map.panTo(p.marker.getLatLng(), { animate: false });
  syncSelectedTrail();
}

function stopFollow() {
  if (!state.following) return;
  const prev = state.planes.get(state.following);
  state.following = null;
  updateFollowUI();
  refreshOpenPopup(prev);
  syncSelectedTrail();
}

map.on('dragstart', stopFollow);
$('stop-follow').addEventListener('click', stopFollow);
map.getContainer().addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-action="follow"]');
  if (!btn) return;
  const { hex } = btn.dataset;
  if (state.following === hex) stopFollow();
  else startFollow(hex);
});

/* -------------------------------------------------------------- planes */

function createPlane(d) {
  const heading = reportedHeading(d);
  const marker = L.marker([d.lat, d.lon], {
    icon: L.divIcon({
      className: 'ac-wrap',
      html: '<div class="ac"><span class="ac-shadow" aria-hidden="true"></span><span class="ac-tether" aria-hidden="true"></span><div class="ac-body"><canvas width="96" height="96" aria-hidden="true"></canvas><span class="tag"></span></div></div>',
      iconSize: [34, 34],
      iconAnchor: [17, 17],
      popupAnchor: [0, -16],
    }),
    keyboard: false,
    riseOnHover: true,
  })
    .bindPopup(popupHtml(d), { closeButton: true, autoPanPadding: [24, 24] })
    .addTo(map);

  const el = marker.getElement().querySelector('.ac');
  const p = {
    data: d,
    marker,
    el,
    canvas: el.querySelector('canvas'),
    art: null,
    viewKey: '',
    tag: el.querySelector('.tag'),
    heading,
    standHeading: parkingHeading(d),
    disp: { lat: d.lat, lon: d.lon, heading },
    trail: [[d.lat, d.lon]],
    anim: null,
    missed: 0,
    band: null,
  };

  marker.on('popupopen', () => {
    state.selected = d.hex;
    el.classList.add('is-selected');
    marker.setPopupContent(popupHtml(p.data));
    lookupRoute(p.data.flight);
    syncSelectedTrail();
    renderList();
  });

  marker.on('popupclose', () => {
    if (state.selected === d.hex) state.selected = null;
    el.classList.remove('is-selected');
    syncSelectedTrail();
    renderList();
  });

  el.style.opacity = '0';
  requestAnimationFrame(() => {
    el.style.opacity = '';
  });

  paint(p);
  return p;
}

function paint(p) {
  const d = p.data;
  const b = band(d);
  const art = aircraftArtwork(d);
  if (p.art !== art) {
    p.art = art;
    p.viewKey = '';
    updateAircraftSize(p, pixelsPerMetre(map.getZoom()));
    p.el.classList.toggle('is-vehicle', art.family === 'vehicle');
    p.el.classList.toggle('is-helicopter', art.family === 'heli');
  }
  updateAltitudeVisuals(p);
  drawPlane(p);

  if (p.band !== b) {
    if (p.band) p.el.classList.remove(p.band);
    p.el.classList.add(b);
    p.band = b;
  }

  p.el.classList.toggle('is-emergency', Boolean(emergencySquawk(d.squawk)));

  const name = d.flight || d.reg;
  // Flight levels only above the transition layer; below that, plain feet.
  const alt = isGround(d) || d.alt == null
    ? ''
    : d.alt >= 10000
      ? `FL${String(Math.round(d.alt / 100)).padStart(3, '0')}`
      : `${Math.round(d.alt / 100) * 100}`;
  const arrow = isGround(d) ? '' : trendSymbol(d.vs);
  const tag = name ? `${esc(name)}${alt ? `<span class="a">${alt}${arrow}</span>` : ''}` : '';
  if (p.tag.innerHTML !== tag) p.tag.innerHTML = tag;
  const hidden = !state.showGround && isGround(d);
  updateLabelVisibility(p);
  p.el.style.display = hidden ? 'none' : '';
  p.marker.getElement().style.pointerEvents = hidden ? 'none' : '';

  if (p.marker.isPopupOpen()) p.marker.setPopupContent(popupHtml(d));
}

function updateLabelVisibility(p) {
  p.tag.classList.toggle('is-hidden', !state.showLabels || map.getZoom() < 12.5 || (!state.showGround && isGround(p.data)));
}

function upsert(d) {
  const now = performance.now();
  const existing = state.planes.get(d.hex);

  if (!existing) {
    state.planes.set(d.hex, createPlane(d));
    return;
  }

  const p = existing;
  const jump = metresBetween(p.disp, d);
  p.heading = reportedHeading(d) ?? movementHeading(p.data, d) ?? p.heading;
  p.standHeading = parkingHeading(d);
  p.disp.heading ??= p.heading;
  const fromHeading = p.disp.heading;
  const animate = !prefersReduced && jump < 15000;

  const lastTrail = p.trail.at(-1);
  if (!lastTrail || metresBetween({ lat: lastTrail[0], lon: lastTrail[1] }, d) >= 40) {
    p.trail.push([d.lat, d.lon]);
    if (p.trail.length > 40) p.trail.shift();
  }

  p.data = d;
  p.missed = 0;
  p.el.classList.remove('is-missing');

  if (animate) {
    p.anim = {
      from: { ...p.disp },
      to: {
        lat: d.lat,
        lon: d.lon,
        heading: fromHeading === null ? null : fromHeading + headingDelta(fromHeading, p.heading),
      },
      start: now,
      dur: CFG.refreshMs,
    };
    startAnimation();
  } else {
    p.anim = null;
    p.disp = { lat: d.lat, lon: d.lon, heading: p.heading };
    p.marker.setLatLng([d.lat, d.lon]);
    updateAltitudeVisuals(p);
    drawPlane(p);
    if (state.following === d.hex) map.panTo([d.lat, d.lon], { animate: false });
  }

  if (state.following === d.hex) updateFollowUI();
  if (state.following === d.hex || state.selected === d.hex) syncSelectedTrail();
  paint(p);
}

function sweep(seen) {
  for (const [hex, p] of state.planes) {
    if (seen.has(hex)) continue;
    p.missed += 1;
    p.el.classList.add('is-missing');
    if (p.missed < CFG.stalePolls) continue;

    map.removeLayer(p.marker);
    state.planes.delete(hex);
    if (state.selected === hex) state.selected = null;
    if (state.following === hex) stopFollow();
    else syncSelectedTrail();
  }
}

/* ---------------------------------------------------------- animation */

let rafId = 0;

function startAnimation() {
  if (!rafId && !state.paused) rafId = requestAnimationFrame(frame);
}

function frame(ts) {
  rafId = 0;
  let active = false;
  const visibleBounds = map.getBounds().pad(0.25);

  for (const p of state.planes.values()) {
    const a = p.anim;
    if (!a) continue;
    const k = Math.min(1, (ts - a.start) / a.dur);
    const heading = a.from.heading === null
      ? null
      : wrap360(a.from.heading + (a.to.heading - a.from.heading) * k);

    p.disp = {
      lat: a.from.lat + (a.to.lat - a.from.lat) * k,
      lon: a.from.lon + (a.to.lon - a.from.lon) * k,
      heading,
    };
    p.marker.setLatLng([p.disp.lat, p.disp.lon]);
    updateAltitudeVisuals(p);
    if (state.following === p.data.hex) map.panTo([p.disp.lat, p.disp.lon], { animate: false });
    if (visibleBounds.contains([p.disp.lat, p.disp.lon])) drawPlane(p);
    if (k === 1) p.anim = null;
    else active = true;
  }

  if (active && !state.paused) startAnimation();
}

/* -------------------------------------------------------------- panel */

function matchesSearch(d, q) {
  if (!q) return true;
  return [d.flight, d.reg, d.type, d.desc, d.operator, d.hex, d.squawk]
    .some((value) => String(value ?? '').toLowerCase().includes(q));
}

function matchesPhase(d, phase) {
  if (phase === 'all') return true;
  if (phase === 'air') return !isGround(d);
  return flightPhase(d) === phase;
}

function sortedPlanes() {
  const q = state.search.trim().toLowerCase();
  const list = [...state.planes.values()]
    .filter((p) => (state.showGround || !isGround(p.data)) && matchesPhase(p.data, state.phaseFilter) && matchesSearch(p.data, q));

  if (state.sortBy === 'distance') {
    return list.sort((a, b) => (distanceNm(a.data, YMML) ?? 999) - (distanceNm(b.data, YMML) ?? 999) || callSign(a.data).localeCompare(callSign(b.data)));
  }
  if (state.sortBy === 'altitude') {
    return list.sort((a, b) => (b.data.alt ?? -1) - (a.data.alt ?? -1) || callSign(a.data).localeCompare(callSign(b.data)));
  }
  if (state.sortBy === 'speed') {
    return list.sort((a, b) => (b.data.gs ?? -1) - (a.data.gs ?? -1) || callSign(a.data).localeCompare(callSign(b.data)));
  }
  return list.sort(
    (a, b) =>
      Number(isGround(b.data)) - Number(isGround(a.data)) ||
      (a.data.alt ?? 0) - (b.data.alt ?? 0) ||
      callSign(a.data).localeCompare(callSign(b.data)),
  );
}

function renderList() {
  if ($('panel').hidden) return;
  const list = $('traffic-list');
  const planes = sortedPlanes();
  $('panel-sub').textContent = `${planes.length} in ${CFG.radiusNm} nm`;

  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.hex : null;
  const scroll = list.scrollTop;
  if (!planes.length) {
    const message = state.error
      ? 'Flight feed unavailable.'
      : state.search || state.phaseFilter !== 'all'
        ? 'No matching aircraft.'
        : state.lastOk
          ? 'No aircraft to show.'
          : 'Waiting for aircraft…';
    list.innerHTML = `<li class="empty">${message}</li>`;
    if (focused) $('toggle-list').focus();
    return;
  }
  const visiblePlanes = planes.slice(0, 120);
  const more = planes.length > visiblePlanes.length
    ? `<li class="traffic-more">Showing ${visiblePlanes.length} of ${planes.length}</li>`
    : '';
  list.innerHTML = visiblePlanes
    .map(({ data: d, band: b }) => {
      const dist = !isGround(d) ? distanceNm(d, YMML) : null;
      const em = Boolean(emergencySquawk(d.squawk));
      const meta = [d.type, d.reg, dist != null ? `${dist.toFixed(1)} nm` : ''].filter(Boolean).join(' · ') || d.hex.toUpperCase();
      return `
      <li>
        <button type="button" class="traffic-row ${b}${em ? ' is-emergency' : ''}" data-hex="${esc(d.hex)}" aria-current="${d.hex === state.selected}">
          <span class="cs">${esc(callSign(d))} ${isGround(d) ? '' : trendSymbol(d.vs)}</span>
          <span class="num">${esc(fmtAlt(d))}</span>
          <span class="meta">${esc(meta)}</span>
          <span class="num">${esc(fmtGs(d))}</span>
        </button>
      </li>`;
    })
    .join('') + more;
  list.scrollTop = scroll;
  if (focused) {
    const row = [...list.querySelectorAll('button')].find((button) => button.dataset.hex === focused);
    (row ?? $('toggle-list')).focus({ preventScroll: true });
  }
}

$('traffic-list').addEventListener('click', (ev) => {
  const row = ev.target.closest('button[data-hex]');
  const p = row && state.planes.get(row.dataset.hex);
  if (!p) return;
  cameraZoom.stop();
  if (matchMedia('(max-width: 560px)').matches) {
    setListOpen(false);
    $('toggle-list').focus();
  }
  map.setView(p.marker.getLatLng(), Math.max(map.getZoom(), 14.5), { animate: false });
  p.marker.openPopup();
});

/* ---------------------------------------------------------------- poll */

function setStatus(kind) {
  const dot = $('status-dot');
  dot.classList.toggle('is-live', kind === 'ok');
  dot.classList.toggle('is-down', kind === 'down');
  const text = { ok: 'Live feed', down: 'Feed offline', stale: 'Feed delayed' }[kind];
  const status = $('status-text');
  if (text && status.textContent !== text) status.textContent = text;
}

function renderBanner() {
  const banner = $('banner');
  const message = state.error || (sceneryFailed ? 'Miniature map unavailable. Satellite and dark maps are available.' : '');
  if (banner.textContent !== message) banner.textContent = message;
  banner.hidden = !message;
}

/** One attempt against one API host; short timeout so a cold host fails fast. */
async function fetchFromHost(base, path, timeoutMs = 6000) {
  const ctrl = new AbortController();
  const deadline = performance.now() + timeoutMs;
  let timeout = setTimeout(() => {
    if (performance.now() - deadline > 50) {
      // A stalled main thread can leave a healthy response queued behind this
      // timer. Give that response a turn before aborting the request.
      timeout = setTimeout(() => ctrl.abort(), 250);
    } else {
      ctrl.abort();
    }
  }, timeoutMs);
  try {
    const res = await fetch(`${base}${path}`, {
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFromBases(path, timeoutMs = 6000) {
  let lastErr = null;
  for (const base of state.apiBases) {
    try {
      const payload = await fetchFromHost(base, path, timeoutMs);
      return { base, payload };
    } catch (err) {
      const message = err.name === 'AbortError' ? 'request timed out' : err.message;
      lastErr = new Error(`${hostLabel(base)}: ${message}`, { cause: err });
    }
  }
  throw lastErr ?? new Error('no API configured');
}

/* If a tinymel server is serving this page (npm start), it can proxy for us —
   that keeps localhost and LAN dev working without touching the hosted CORS. */
async function resolveApiBases() {
  try {
    const res = await fetch('api/meta', { cache: 'no-store' });
    const meta = res.ok ? await res.json() : null;
    if (meta?.icao) {
      state.features = {
        weather: Boolean(meta.features?.includes('weather')),
        forecast: Boolean(meta.features?.includes('forecast')),
        route: Boolean(meta.features?.includes('route')),
      };
      return [''];
    }
  } catch {
    // GitHub Pages has no same-origin API.
  }
  state.features = { weather: true, forecast: true, route: true };
  return META_BASES;
}

function updateWindIndicator() {
  const box = $('wind-indicator');
  const w = state.weather;
  const aged = Number.isFinite(Date.parse(w?.observedAt)) && !currentWeather();
  if (!Number.isFinite(w?.windKt) || w.stale || aged) {
    box.hidden = true;
    return;
  }
  const dir = w.windDir === 'VRB' || w.windKt === 0 || typeof w.windDir !== 'number' ? 0 : w.windDir;
  const angle = basemapKey === 'illustrated' ? miniatureHeading(dir) : dir;
  box.style.setProperty('--wind-angle', `${angle}deg`);
  $('wind-speed').textContent = w.windKt === 0 ? 'Calm' : `${Math.round(w.windKt)} kt`;
  box.title = w.raw || 'YMML surface wind';
  box.hidden = false;
}

function currentWeather(now = Date.now()) {
  const weather = state.weather;
  const observed = Date.parse(weather?.observedAt);
  return !weather?.stale && observed > now - METAR_MAX_AGE_MS && observed <= now + 5 * 60_000 ? weather : null;
}

function renderWeather() {
  updateSceneWeather();
  if (!state.weatherAttempted) return;
  const live = currentWeather();
  const precipitation = live?.precipitation;
  $('airfield').classList.toggle('is-raining', precipitation?.state === 'reported' && precipitation.kind === 'rain');
  const report = state.weather;
  const summary = formatMetarSummary(report);
  const time = $('weather-observed-time');
  time.textContent = formatAirportWeatherTime(report?.observedAt);
  time.dateTime = time.textContent ? report.observedAt : '';
  time.hidden = !time.textContent;
  const status = $('weather-metartag');
  if (!report) status.textContent = 'Unavailable';
  else if (report.stale || (time.textContent && !live)) status.textContent = 'Stale';
  else if (!time.textContent) status.textContent = 'Time unknown';
  else status.textContent = state.weatherFailed ? 'Last report' : '';
  status.hidden = !status.textContent;

  const strip = $('weather-summary');
  const catClass = ['VFR', 'MVFR', 'IFR', 'LIFR'].includes(summary?.fltCat) ? `is-${summary.fltCat.toLowerCase()}` : '';
  const parts = [
    summary?.fltCat ? `<span class="flt-cat ${catClass}">${esc(summary.fltCat)}</span>` : '',
    ...[summary?.temp, summary?.wind, summary?.qnh, summary?.runways, precipitation?.thunder && 'Thunderstorm']
      .filter(Boolean).map((item) => `<span>${esc(item)}</span>`),
  ].filter(Boolean);
  strip.innerHTML = parts.join('');
  strip.title = report?.raw || '';
  strip.hidden = !parts.length;
  $('weather-visibility').textContent = summary?.visibility ?? 'Unknown';
  $('weather-cloud-base').textContent = summary?.cloudBase ?? 'Unknown';
  $('weather-precipitation').textContent = summary?.precipitation ?? 'Unknown';
  $('weather').hidden = false;
  renderWeatherCompact(report, summary, catClass);
  updateWindIndicator();
}

/* The phone row: category, temperature and wind at a glance, with the arrow
   standing in for the degrees the strip spells out. */
function renderWeatherCompact(report, summary, catClass) {
  const windText = summary?.wind?.replace(/^(?:VRB|\d{3})°\s*/, '') ?? '';
  const arrow = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v15m0 0-5-5m5 5 5-5"/></svg>`;
  const wind = windText
    ? `<span class="weather-compact-wind" style="--wind-angle:${typeof report?.windDir === 'number' ? report.windDir : 0}deg">${arrow}${esc(windText)}</span>`
    : '';
  const parts = [
    summary?.fltCat ? `<span class="flt-cat ${catClass}">${esc(summary.fltCat)}</span>` : '',
    summary?.temp ? `<span>${esc(summary.temp)}</span>` : '',
    wind,
  ].filter(Boolean);
  $('weather-compact').innerHTML = parts.join('');
  $('weather-toggle').hidden = !parts.length;
}

/* Phones start collapsed and expand the rest of the card on tap. Above the
   phone breakpoint the wrapper is display:contents, so the desktop card is
   untouched; this only has to keep the collapsed copy out of the tab order. */
const phoneCard = matchMedia('(max-width: 700px)');
const calmMotion = matchMedia('(prefers-reduced-motion: reduce)');
let weatherCardOpen = false;
let weatherCardTimer = 0;

function setWeatherCardOpen(open) {
  const detail = $('weather-detail');
  const toggle = $('weather-toggle');
  weatherCardOpen = open && phoneCard.matches;
  $('airport-card').classList.toggle('is-open', weatherCardOpen);
  toggle.setAttribute('aria-expanded', String(weatherCardOpen));
  detail.inert = phoneCard.matches && !weatherCardOpen;
  clearTimeout(weatherCardTimer);
  if (!phoneCard.matches) {
    detail.style.maxHeight = '';
    return;
  }
  if (calmMotion.matches) {
    detail.style.maxHeight = weatherCardOpen ? 'none' : '0px';
    return;
  }
  if (weatherCardOpen) {
    detail.style.maxHeight = `${detail.scrollHeight}px`;
    // Release the cap once open, so a TAF arriving late is not clipped.
    weatherCardTimer = setTimeout(() => {
      if (weatherCardOpen) detail.style.maxHeight = 'none';
    }, 300);
    return;
  }
  detail.style.maxHeight = `${detail.scrollHeight}px`;
  requestAnimationFrame(() => {
    if (!weatherCardOpen) detail.style.maxHeight = '0px';
  });
}

$('weather-toggle').addEventListener('click', () => setWeatherCardOpen(!weatherCardOpen));
phoneCard.addEventListener('change', () => setWeatherCardOpen(false));
setWeatherCardOpen(false);

const weatherRetry = {
  weather: { timer: null, attempt: 0 },
  forecast: { timer: null, attempt: 0 },
};

function clearWeatherRetry(name) {
  if (weatherRetry[name].timer) clearTimeout(weatherRetry[name].timer);
  weatherRetry[name].timer = null;
}

/* One cold start used to leave the card reading "Unavailable" until the next
   five minute interval. Retry a few times instead, and let a success — from a
   retry or the interval — reset the backoff. This runs in the finally block so
   it also covers a rejected or malformed payload. */
function afterWeatherPoll(name, poll, failed) {
  const entry = weatherRetry[name];
  clearWeatherRetry(name);
  if (!failed) {
    entry.attempt = 0;
    return;
  }
  const delay = WEATHER_RETRY_MS[entry.attempt];
  // Hidden tabs stop polling; the visibility resume path re-polls on return.
  if (delay == null || state.paused || document.hidden) return;
  entry.attempt += 1;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    poll();
  }, delay);
}

async function pollWeather() {
  if (!state.features.weather || state.paused || state.weatherLoading) return;
  state.weatherLoading = true;
  try {
    const { payload } = await fetchFromBases('api/weather', 6000);
    if (payload?.icao !== 'YMML') throw new Error('Invalid METAR response');
    // Older proxies sent the raw report and wind fields before decoding the sky conditions.
    const sky = !Object.hasOwn(payload, 'precipitation') && typeof payload.raw === 'string'
      ? normalizeMetar({ rawOb: payload.raw, reportTime: payload.observedAt })
      : null;
    state.weather = { ...sky, ...payload };
    state.weatherFailed = false;
  } catch {
    state.weatherFailed = true;
  } finally {
    state.weatherAttempted = true;
    state.weatherLoading = false;
    renderWeather();
    afterWeatherPoll('weather', pollWeather, state.weatherFailed);
  }
}

function renderForecast() {
  if (!state.forecastAttempted) return;
  const summary = formatTafSummary(state.forecast);
  const expires = Date.parse(state.forecast?.validTo);
  $('weather-forecast-period').textContent = summary?.timing ?? (expires <= Date.now() ? 'Expired' : 'Unavailable');
  const conditions = $('weather-forecast-conditions');
  conditions.textContent = summary?.conditions ?? '';
  conditions.hidden = !conditions.textContent;
  $('weather-forecast').hidden = false;
}

async function pollForecast() {
  if (!state.features.forecast || state.paused || state.forecastLoading) return;
  state.forecastLoading = true;
  let failed = false;
  try {
    const { payload } = await fetchFromBases('api/forecast', 6000);
    if (payload?.icao === 'YMML' && Array.isArray(payload.periods)) state.forecast = payload;
  } catch {
    // Keep the previous forecast visible until its published validity ends.
    failed = true;
  } finally {
    state.forecastAttempted = true;
    state.forecastLoading = false;
    renderForecast();
    afterWeatherPoll('forecast', pollForecast, failed);
  }
}

async function lookupRoute(flight) {
  if (!state.features.route || !isFlightCallsign(flight)) return;
  const cs = flight.trim().toUpperCase();
  if (state.routeCache.has(cs)) return;
  state.routeCache.set(cs, { status: 'loading', data: null });
  try {
    const { payload } = await fetchFromBases(`api/route?callsign=${encodeURIComponent(cs)}`, 5000);
    state.routeCache.set(cs, { status: payload && !payload.unknown ? 'ok' : 'unknown', data: payload });
    for (const p of state.planes.values()) {
      if (p.data.flight?.trim().toUpperCase() === cs && p.marker.isPopupOpen()) {
        p.marker.setPopupContent(popupHtml(p.data));
      }
    }
  } catch {
    state.routeCache.delete(cs);
  }
}

async function poll() {
  try {
    const { base, payload } = await fetchFromBases(`api/aircraft?radius=${CFG.radiusNm}`, 6000);
    $('source').title = hostLabel(base);

    const seen = new Set();

    for (const d of payload.aircraft ?? []) {
      if (!d.hex) continue;
      seen.add(d.hex);
      upsert(d);
    }
    sweep(seen);

    $('count').textContent = state.planes.size;
    $('source').textContent = payload.source ? `· ${payload.source}` : '';
    if (!payload.stale) state.lastOk = Date.now();
    setStatus(payload.stale ? 'stale' : 'ok');
    state.error = payload.stale ? 'Showing the last reported positions. Retrying…' : '';
    renderBanner();
    renderList();
  } catch (err) {
    console.warn('Flight feed poll failed:', err);
    state.error = 'Flight feed unavailable. Retrying…';
    renderBanner();
    setStatus(state.lastOk ? 'stale' : 'down');
    renderList();
  } finally {
    schedule();
  }
}

function schedule() {
  clearTimeout(state.timer);
  if (state.paused) return;
  state.timer = setTimeout(poll, CFG.refreshMs);
}

/* --------------------------------------------------------------- clock */

const melbourneTime = new Intl.DateTimeFormat('en-AU', {
  timeZone: 'Australia/Melbourne',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
function tickClock() {
  $('clock').textContent = melbourneTime.format(new Date());
}

/* ------------------------------------------------------------- toggles */

function toggleChip(id, key, onChange) {
  const btn = $(id);
  btn.addEventListener('click', () => {
    state[key] = !state[key];
    btn.setAttribute('aria-pressed', String(state[key]));
    onChange?.();
  });
}

toggleChip('toggle-ground', 'showGround', () => {
  for (const p of state.planes.values()) {
    if (!state.showGround && isGround(p.data)) {
      p.marker.closePopup();
      if (state.following === p.data.hex) stopFollow();
    }
    paint(p);
  }
  syncSelectedTrail();
  renderList();
});

toggleChip('toggle-labels', 'showLabels', () => {
  for (const p of state.planes.values()) updateLabelVisibility(p);
});

$('basemap').addEventListener('change', (ev) => {
  setBasemap(ev.currentTarget.value);
});

$('lighting').addEventListener('change', (ev) => {
  lightingMode = ev.currentTarget.value;
  applyLighting();
});

function setListOpen(show) {
  $('panel').hidden = !show;
  $('toggle-list').setAttribute('aria-expanded', String(show));
  if (show) renderList();
}

$('toggle-list').addEventListener('click', () => setListOpen($('panel').hidden));

$('traffic-search').addEventListener('input', (ev) => {
  state.search = ev.currentTarget.value;
  renderList();
});

document.querySelector('.panel-filters').addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-phase]');
  if (!btn) return;
  state.phaseFilter = btn.dataset.phase;
  for (const chip of document.querySelectorAll('.panel-filters button')) {
    chip.setAttribute('aria-pressed', String(chip === btn));
  }
  renderList();
});

$('traffic-sort').addEventListener('change', (ev) => {
  state.sortBy = ev.currentTarget.value;
  renderList();
});

document.addEventListener('keydown', (ev) => {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  const inField = ev.target instanceof Element && ev.target.closest('input, select, textarea');
  if (ev.key === 'Escape') {
    if (state.following) {
      stopFollow();
      return;
    }
    if (!$('panel').hidden) {
      setListOpen(false);
      $('toggle-list').focus();
    }
    return;
  }
  if (inField) return;
  if (ev.key === '/') {
    ev.preventDefault();
    setListOpen(true);
    $('traffic-search').focus();
    return;
  }
  const key = ev.key.toLowerCase();
  if (key === 't') setListOpen($('panel').hidden);
  else if (key === 'g') $('toggle-ground').click();
  else if (key === 'l') $('toggle-labels').click();
  else if (key === 'c') centreAirport();
});

document.addEventListener('visibilitychange', () => {
  state.paused = document.hidden;
  if (state.paused) {
    clearTimeout(state.timer);
    clearWeatherRetry('weather');
    clearWeatherRetry('forecast');
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  } else {
    poll();
    renderWeather();
    renderForecast();
    pollWeather();
    pollForecast();
    for (const p of state.planes.values()) {
      if (p.anim) {
        startAnimation();
        break;
      }
    }
  }
});

/* ---------------------------------------------------------------- boot */

loadAirport();
tickClock();
syncAutoLightingLabel();
setInterval(tickClock, 1000);
setInterval(() => {
  syncAutoLightingLabel();
  renderWeather();
  renderForecast();
}, 60_000);
setInterval(() => {
  if (state.lastOk && Date.now() - state.lastOk > CFG.refreshMs * 4) setStatus('stale');
}, 2000);

map.on('moveend', () => {
  const visibleBounds = map.getBounds().pad(0.25);
  for (const p of state.planes.values()) {
    if (visibleBounds.contains([p.disp.lat, p.disp.lon])) drawPlane(p);
  }
});

map.on('zoomend', () => {
  showAircraftDetail = map.getZoom() >= 16.6;
  for (const p of state.planes.values()) {
    updateLabelVisibility(p);
    updateAltitudeVisuals(p);
    drawPlane(p);
  }
  updateSceneLabels();
});

centreAirport();
updateZoomControls();
setBasemap($('basemap').value);

(async () => {
  state.apiBases = await resolveApiBases();
  poll();
  pollWeather();
  pollForecast();
  setInterval(pollWeather, WEATHER_REFRESH_MS);
  setInterval(pollForecast, WEATHER_REFRESH_MS);
})();
