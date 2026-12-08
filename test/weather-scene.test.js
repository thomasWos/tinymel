import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { chromium } from 'playwright';

const origin = 'https://tinymel.test';
const publicFiles = new URL('../public/', import.meta.url);
const leafletFiles = new URL('../node_modules/leaflet/dist/', import.meta.url);
const now = new Date('2026-12-06T03:00:00Z');
const unknown = { state: 'unknown', kind: null, intensity: null, thunder: false };
const rain = { state: 'reported', kind: 'rain', intensity: 'moderate', thunder: false };
const observation = {
  icao: 'YMML', raw: 'METAR YMML 060300Z 18014G24KT 3500 // BKN012 17/15 Q1006',
  observedAt: now.toISOString(), tempC: 17, windDir: 180, windKt: 14, gustKt: 24, qnh: 1006,
  flightCategory: 'MVFR', visibility: { metres: 3500, qualifier: 'exact' },
  cloudBaseFt: 1200, clouds: [{ cover: 'BKN', baseFt: 1200 }], cavok: false,
  presentWeather: null, precipitation: unknown,
};

const wetObservation = {
  ...observation,
  raw: observation.raw.replace('//', 'RA'),
  presentWeather: 'RA',
  precipitation: rain,
};

const thunderObservation = {
  ...observation,
  raw: observation.raw.replace('//', 'TS'),
  presentWeather: 'TS',
  precipitation: { state: 'none', kind: null, intensity: null, thunder: true },
};

const forecast = {
  icao: 'YMML', raw: 'TAF YMML 060228Z 0603/0706 18014KT 9999 BKN012 FM060400 18016KT 3500 TSRA BKN012',
  issuedAt: '2026-12-06T02:28:00Z', validFrom: '2026-12-06T03:00:00Z', validTo: '2026-12-07T06:00:00Z',
  periods: [{
    from: '2026-12-06T04:00:00Z', to: '2026-12-07T06:00:00Z', change: 'FM', probability: null,
    windDir: 180, windKt: 16, gustKt: null, visibility: observation.visibility,
    clouds: observation.clouds, cloudBaseFt: 1200, cavok: false,
    presentWeather: 'TSRA', precipitation: { ...rain, thunder: true },
  }],
};

function sceneryLuminance(canvas) {
  const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  let luminance = 0;
  let count = 0;
  for (let i = 0; i < pixels.length; i += 148) {
    if (pixels[i + 3] < 240) continue;
    luminance += 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
    count++;
  }
  return luminance / count;
}

function centreInk(canvas) {
  // Sample inside the edge clouds so the same terrain haze forms the baseline.
  const width = Math.floor(canvas.width / 3);
  const height = Math.floor(canvas.height / 3);
  const pixels = canvas.getContext('2d').getImageData(width, height, width, height).data;
  let ink = 0;
  for (let i = 3; i < pixels.length; i += 4) ink += pixels[i];
  return ink;
}

async function weatherPage(t, { viewport = { width: 1440, height: 980 }, useClock = false, weatherFails = 0 } = {}) {
  const browser = await chromium.launch({ executablePath: process.env.TINYMEL_TEST_CHROMIUM });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  if (useClock) await page.clock.install({ time: now });
  else await page.clock.setFixedTime(now);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));

  let report = observation;
  let weatherFailures = weatherFails;
  let releaseForecast;
  const forecastResponse = new Promise((resolve) => { releaseForecast = resolve; });
  t.after(releaseForecast);
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://unpkg.com' && url.pathname.startsWith('/leaflet@1.9.4/dist/')) {
      const file = new URL(url.pathname.split('/').at(-1), leafletFiles);
      return route.fulfill({ path: fileURLToPath(file), headers: { 'Access-Control-Allow-Origin': '*' } });
    }
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/meta') return route.fulfill({ json: { icao: 'YMML', features: ['weather', 'forecast'] } });
    if (url.pathname === '/api/aircraft') {
      const aircraft = [{ hex: '7c7c03', flight: 'JST971', type: 'A320', lat: -37.675669, lon: 144.846706, ground: true, alt: 0, gs: 0 }];
      return route.fulfill({ json: { source: 'fixture', aircraft } });
    }
    if (url.pathname === '/api/weather') {
      if (weatherFailures > 0) {
        weatherFailures -= 1;
        return route.fulfill({ status: 502, json: { error: 'host cold' } });
      }
      return route.fulfill({ json: report });
    }
    if (url.pathname === '/api/forecast') {
      await forecastResponse;
      return route.fulfill({ json: forecast });
    }
    const file = new URL(url.pathname === '/' ? 'index.html' : url.pathname.slice(1), publicFiles);
    return route.fulfill({ path: fileURLToPath(file) });
  });

  const refreshWith = async (nextReport) => {
    report = nextReport;
    const weatherResponse = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/weather');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await (await weatherResponse).finished();
  };
  return { page, errors, releaseForecast, refreshWith, failWeather: (count) => { weatherFailures = count; } };
}

function controlDecoration(control) {
  return [null, '::before', '::after'].map((pseudo) => {
    const { backgroundImage, content } = getComputedStyle(control, pseudo);
    return { backgroundImage, content };
  });
}

test('only fresh METAR rain wets the miniature and map controls stay plain and interactive', { timeout: 30000 }, async (t) => {
  const { page, errors, releaseForecast, refreshWith } = await weatherPage(t);
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const scenery = page.locator('.scene-overview');
  await scenery.waitFor({ state: 'attached' });
  const weather = page.locator('#weather');
  await weather.waitFor({ state: 'visible' });
  const location = page.locator('#weather-forecast');
  assert.doesNotMatch(await location.textContent(), /\brain\b/i);
  assert.match(await page.locator('#weather-visibility').textContent(), /3\.5\s*km/i);
  assert.match(await page.locator('#weather-cloud-base').textContent(), /1,?200\s*ft/i);
  assert.match(await page.locator('#weather-precipitation').textContent(), /\bunknown\b/i);

  await page.selectOption('#lighting', 'day');
  const atmosphere = page.locator('.weather-effects');
  const rainUmbrella = page.locator('#airport-card .airport-umbrella');
  const camera = page.locator('.camera');
  await atmosphere.waitFor({ state: 'visible' });
  const unknownEffects = page.locator('#map[data-weather-precipitation="unknown"][data-weather-pavement="unknown"]');
  await unknownEffects.waitFor({ state: 'visible' });

  const dryInk = await atmosphere.evaluate(centreInk);
  releaseForecast();
  await page.waitForFunction(() => /rain/i.test(document.querySelector('#weather-forecast-conditions')?.textContent));
  assert.match(await location.textContent(), /\bTAF\b/i);
  assert.match(await page.locator('#weather-forecast-period').textContent(), /15:00|3:00/i);
  assert.match(await page.locator('#weather-precipitation').textContent(), /\bunknown\b/i);
  assert.equal(await unknownEffects.count(), 1);
  assert.equal(await rainUmbrella.isVisible(), false);
  assert.equal(await atmosphere.evaluate(centreInk), dryInk, 'forecast rain must leave the centre of the atmosphere untouched');
  const dryLuminance = await scenery.evaluate(sceneryLuminance);
  const dryCamera = await camera.evaluate(controlDecoration);

  await refreshWith(wetObservation);
  await page.locator('#map[data-weather-precipitation="rain"][data-weather-pavement="wet"]').waitFor({ state: 'visible' });
  await rainUmbrella.waitFor({ state: 'visible' });
  assert.match(await page.locator('#weather-precipitation').textContent(), /\brain\b/i);
  const wetLuminance = await scenery.evaluate(sceneryLuminance);
  const rainInk = await atmosphere.evaluate(centreInk);
  assert.ok(wetLuminance < dryLuminance, `wet pavement should darken the airport (${wetLuminance} vs ${dryLuminance})`);
  assert.ok(rainInk > dryInk, 'reported rain should paint raindrops across the miniature');
  assert.deepEqual(await camera.evaluate(controlDecoration), dryCamera, 'rain should not decorate the camera controls');

  // The reduced-motion setting keeps the observed ambiance but freezes moving effects.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await atmosphere.evaluate(centreInk), rainInk);

  await page.locator('#toggle-list').click();
  await page.locator('#panel').waitFor({ state: 'visible' });
  await page.locator('#traffic-search').fill('JST971');
  await page.locator('#traffic-list .traffic-row').filter({ hasText: 'JST971' }).click();
  const popup = page.locator('.leaflet-popup-content-wrapper');
  await popup.waitFor({ state: 'visible' });
  await popup.getByRole('button', { name: 'Follow', exact: true }).click();
  await page.locator('#follow-pill').waitFor({ state: 'visible' });

  await page.locator('#stop-follow').click();
  await page.locator('#follow-pill').waitFor({ state: 'hidden' });
  const mapScale = await page.locator('#map').evaluate((map) => map.style.getPropertyValue('--metre-size'));
  await page.locator('#zoom-in').click();
  assert.notEqual(await page.locator('#map').evaluate((map) => map.style.getPropertyValue('--metre-size')), mapScale);

  await refreshWith({ ...wetObservation, observedAt: '2026-12-06T01:00:00Z' });
  await unknownEffects.waitFor({ state: 'visible' });
  assert.match(await page.locator('#weather-metartag').textContent(), /\bstale\b/i);
  assert.match(await location.textContent(), /\brain\b/i);
  assert.equal(await rainUmbrella.isVisible(), false);

  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.deepEqual(errors, []);
});

test('lightning needs fresh observed thunder and enabled motion', { timeout: 30000 }, async (t) => {
  const { page, errors, releaseForecast, refreshWith } = await weatherPage(t, {
    viewport: { width: 740, height: 610 },
    useClock: true,
  });
  releaseForecast();
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('#weather-forecast').waitFor({ state: 'visible' });
  await page.locator('.scene-overview').waitFor({ state: 'attached' });
  await page.selectOption('#lighting', 'night');
  await page.clock.pauseAt(new Date(now.getTime() + 60_000));
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  const atmosphere = page.locator('.weather-effects');
  assert.equal(await atmosphere.getAttribute('data-lightning'), 'off', 'TAF thunder should produce no strike');

  await refreshWith({
    ...thunderObservation,
    raw: thunderObservation.raw.replace(' TS ', ' VCTS '),
    presentWeather: 'VCTS',
    precipitation: unknown,
  });
  await page.clock.runFor(1700);
  assert.equal(await atmosphere.getAttribute('data-lightning'), 'off', 'vicinity thunder should produce no strike');

  await refreshWith(thunderObservation);
  await page.locator('.weather-effects[data-lightning="armed"]').waitFor({ state: 'visible' });
  assert.match(await page.locator('#weather-summary').textContent(), /thunderstorm/i);
  assert.equal(await page.locator('#airport-card .airport-umbrella').isVisible(), false, 'bare TS should leave the umbrella closed');
  await page.clock.runFor(1640);
  assert.equal(await atmosphere.getAttribute('data-lightning'), 'strike');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('.weather-effects[data-lightning="off"]').waitFor({ state: 'visible' });

  await refreshWith({ ...thunderObservation, observedAt: '2026-12-06T01:00:00Z' });
  await page.locator('#weather-metartag').waitFor({ state: 'visible' });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.clock.runFor(1700);
  assert.equal(await atmosphere.getAttribute('data-lightning'), 'off', 'stale thunder should produce no strike');
  assert.deepEqual(errors, []);
});

test('a phone collapses the card to one weather row that expands on tap', { timeout: 30000 }, async (t) => {
  const { page, errors } = await weatherPage(t, { viewport: { width: 390, height: 844 } });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  const toggle = page.locator('#weather-toggle');
  const detail = page.locator('#weather-detail');
  const card = page.locator('#airport-card');
  await toggle.waitFor({ state: 'visible' });

  const compact = await page.locator('#weather-compact').textContent();
  assert.match(compact, /MVFR/);
  assert.match(compact, /17°C/);
  assert.match(compact, /14G24 kt/);
  const collapsed = (await card.boundingBox()).height;
  assert.ok(collapsed < 90, `the phone card should be one row, measured ${collapsed}px`);
  assert.equal(await detail.isVisible(), false);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await detail.evaluate((el) => el.inert), true, 'the collapsed copy stays out of the tab order');

  await toggle.click();
  await page.locator('#weather-visibility').waitFor({ state: 'visible' });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await detail.evaluate((el) => el.inert), false);
  const expanded = (await card.boundingBox()).height;
  assert.ok(expanded > collapsed * 1.8, `expanded ${expanded}px should dwarf the collapsed ${collapsed}px`);

  await toggle.click();
  await page.waitForFunction(() => document.querySelector('#weather-detail').getBoundingClientRect().height < 2);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(Math.abs((await card.boundingBox()).height - collapsed) < 1, 'collapsing returns the card to one row');

  // Widening back to the desktop card must drop the collapsed state, not clip it.
  await page.setViewportSize({ width: 1440, height: 980 });
  await page.locator('#weather-summary').waitFor({ state: 'visible' });
  assert.equal(await toggle.isVisible(), false);
  // The media query change is dispatched on its own task, so wait for the reset.
  await page.waitForFunction(() => document.querySelector('#weather-detail').inert === false);
  assert.equal(await page.locator('#weather-detail').evaluate((el) => el.style.maxHeight), '');
  assert.deepEqual(errors, []);
});

test('a failed weather poll is retried before the five minute cadence', { timeout: 30000 }, async (t) => {
  const { page, errors } = await weatherPage(t, { useClock: true, weatherFails: 1 });
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.locator('#weather').waitFor({ state: 'visible' });
  const status = page.locator('#weather-metartag');
  assert.match(await status.textContent(), /unavailable/i, 'a failed first poll should read Unavailable');
  assert.equal(await page.locator('#weather-summary').isVisible(), false);

  // The regular cadence is five minutes away; the retry is what recovers this.
  await page.clock.runFor(16_000);
  await page.locator('#weather-summary .flt-cat').waitFor({ state: 'visible' });
  assert.match(await page.locator('#weather-visibility').textContent(), /3\.5\s*km/i);
  assert.equal(await status.textContent(), '');
  assert.deepEqual(errors, []);
});
