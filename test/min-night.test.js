'use strict';

const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// device.js needs the Homey SDK, which only exists on a Homey. A bare stand-in
// is enough to run the real methods against recorded capability writes.
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { Device: class {} };
  return originalLoad.call(this, request, ...rest);
};
const SleepAnalyzerDevice = require('../drivers/sleep_analyzer/device');
Module._load = originalLoad;

const { countsAsNight, minNightMinutes } = require('../lib/bed-state');
const manifest = require('../app.json');

const MINUTE = 60 * 1000;
const NOW = Date.UTC(2026, 0, 15, 14, 0);
const NIGHT = 490;

function makeDevice({ setting, caps = {}, store = {}, series = [] }) {
  const device = new SleepAnalyzerDevice();
  const fired = [];
  const card = name => ({ trigger: async () => { fired.push(name); } });

  Object.assign(device, {
    fired,
    caps: { withings_in_bed: false, withings_last_sleep_duration: NIGHT, withings_last_sleep_text: '8 h 10 min', ...caps },
    store: { ...store },
    homey: {
      __: key => (key === 'units.hour' ? 'h' : 'min'),
      clock: { getTimezone: () => 'Europe/Oslo' },
      setTimeout: () => ({}),
      clearTimeout: () => {}
    },
    driver: {
      bedInTrigger: card('in'),
      bedOutTrigger: card('out'),
      bedOutMissedTrigger: card('missed'),
      summaryReadyTrigger: card('summary')
    },
    api: { getSleepSummary: async () => series },
    log() {},
    error(err) { throw err; },
    getSetting: key => (key === 'min_night_minutes' ? setting : null),
    getCapabilityValue(id) { return this.caps[id] ?? null; },
    async setCapabilityValue(id, value) { this.caps[id] = value; },
    getStoreValue(key) { return this.store[key]; },
    async setStoreValue(key, value) { this.store[key] = value; }
  });

  return device;
}

async function stay(setting, minutes) {
  const device = makeDevice({ setting });
  await device._setBedState(true, NOW - minutes * MINUTE);
  await device._setBedState(false, NOW);
  return device;
}

/** One scored night, in the shape Withings returns it. */
const scored = (minutes, endMs = NOW - 5 * 60 * MINUTE) => [{
  startdate: endMs / 1000 - minutes * 60, enddate: endMs / 1000, data: {}
}];

test('a missing setting means the default, and zero stays zero', () => {
  for (const missing of [null, undefined, '', 'abc', NaN, -5]) {
    assert.strictEqual(minNightMinutes(missing), 180, String(missing));
  }
  assert.strictEqual(minNightMinutes(0), 0);
  assert.strictEqual(minNightMinutes('0'), 0);
  assert.strictEqual(minNightMinutes(45), 45);
});

test('a stay counts from the limit and up, and always when the filter is off', () => {
  assert.strictEqual(countsAsNight(179, 180), false);
  assert.strictEqual(countsAsNight(180, 180), true);
  assert.strictEqual(countsAsNight(0, 0), true);
});

test('three minutes in bed leaves last night alone but still moves everything else', async () => {
  const device = await stay(180, 3);

  assert.strictEqual(device.caps.withings_last_sleep_duration, NIGHT);
  assert.strictEqual(device.caps.withings_last_sleep_text, '8 h 10 min');

  assert.strictEqual(device.caps.withings_in_bed, false);
  assert.strictEqual(device.caps.withings_bedtime, '14:57');
  assert.strictEqual(device.caps.withings_wakeup_time, '15:00');
  assert.deepStrictEqual(device.fired, ['in', 'out']);
});

test('a device paired before the setting existed gets the default', async () => {
  assert.strictEqual((await stay(null, 3)).caps.withings_last_sleep_duration, NIGHT);
  assert.strictEqual((await stay(undefined, 200)).caps.withings_last_sleep_duration, 200);
});

test('with the setting at 0 every stay replaces last night, as before', async () => {
  const device = await stay(0, 3);
  assert.strictEqual(device.caps.withings_last_sleep_duration, 3);
  assert.strictEqual(device.caps.withings_last_sleep_text, '3 min');
});

test('a stay long enough is written straight away', async () => {
  const device = await stay(180, 420);
  assert.strictEqual(device.caps.withings_last_sleep_duration, 420);
  assert.strictEqual(device.caps.withings_last_sleep_text, '7 h');
});

test('the last stretch after a trip to the bathroom does not replace the longer one', async () => {
  const device = makeDevice({ setting: 180 });
  await device._setBedState(true, NOW - 430 * MINUTE);
  await device._setBedState(false, NOW - 130 * MINUTE);
  await device._setBedState(true, NOW - 120 * MINUTE);
  await device._setBedState(false, NOW);

  assert.strictEqual(device.caps.withings_last_sleep_duration, 300);
});

test('starting up repairs a last night that a short stay had overwritten', async () => {
  const device = makeDevice({
    setting: null, caps: { withings_last_sleep_duration: 3 }, store: { stateSince: NOW }, series: scored(NIGHT)
  });
  await device._backfillLastNight();

  assert.strictEqual(device.caps.withings_last_sleep_duration, NIGHT);
  assert.strictEqual(device.caps.withings_last_sleep_text, '8 h 10 min');
  assert.deepStrictEqual(device.fired, [], 'a repair is not a new night');
});

test('a night in short stretches gets its scored length', async () => {
  const shortStretches = async () => {
    const device = makeDevice({ setting: 180, series: scored(330, NOW) });
    await device._setBedState(true, NOW - 330 * MINUTE);
    await device._setBedState(false, NOW - 170 * MINUTE);
    await device._setBedState(true, NOW - 160 * MINUTE);
    await device._setBedState(false, NOW);
    assert.strictEqual(device.caps.withings_last_sleep_duration, NIGHT, 'neither stretch counts');
    return device;
  };

  const swept = await shortStretches();
  await swept._sweepForNewNight();
  assert.strictEqual(swept.caps.withings_last_sleep_duration, 330);
  assert.strictEqual(swept.fired.at(-1), 'summary');

  // A restart marks the night as seen, so the sweep after it is no safety net.
  const restarted = await shortStretches();
  await restarted._backfillLastNight();
  await restarted._sweepForNewNight();
  assert.strictEqual(restarted.caps.withings_last_sleep_duration, 330);
  assert.strictEqual(restarted.caps.withings_last_sleep_text, '5 h 30 min');
});

test('a restart whose first fetch fails does not announce the old night again', async () => {
  const oldNight = NOW - 24 * 60 * MINUTE;
  const device = makeDevice({
    setting: 180,
    caps: { withings_last_sleep_duration: 420 },
    store: { stateSince: NOW, summarySeenMs: oldNight },
    series: scored(NIGHT, oldNight)
  });
  device._logRepeating = () => {};
  await device._sweepForNewNight();

  assert.strictEqual(device.caps.withings_last_sleep_duration, 420);
  assert.deepStrictEqual(device.fired, []);
});

test('starting up leaves a short value alone when the filter is off', async () => {
  const device = makeDevice({
    setting: 0, caps: { withings_last_sleep_duration: 3 }, store: { stateSince: NOW }, series: scored(NIGHT)
  });
  await device._backfillLastNight();

  assert.strictEqual(device.caps.withings_last_sleep_duration, 3);
});

test('a night Withings scored counts whatever its length', async () => {
  const device = makeDevice({ setting: 180, store: { stateSince: NOW }, series: scored(95) });
  await device._backfillLastNight({ announce: true });

  assert.strictEqual(device.caps.withings_last_sleep_duration, 95);
  assert.deepStrictEqual(device.fired, ['summary']);
});

test('the setting is on the driver, defaults to 180 and can be turned off', () => {
  const settings = manifest.drivers.find(d => d.id === 'sleep_analyzer').settings;
  const setting = settings.find(s => s.id === 'min_night_minutes');
  const languages = Object.keys(manifest.name).sort();

  assert.strictEqual(setting.value, minNightMinutes(null));
  assert.strictEqual(setting.min, 0);
  assert.strictEqual(setting.value % setting.step, 0);
  for (const field of ['label', 'hint', 'units']) {
    assert.deepStrictEqual(Object.keys(setting[field]).sort(), languages, field);
  }
});

const WATCH = 16;
const MAT = 32;

test('nights from a watch are skipped only when asked for', async () => {
  const mat = { ...scored(NIGHT, NOW - 20 * 60 * MINUTE)[0], model: MAT };
  const watch = { ...scored(300, NOW - 5 * 60 * MINUTE)[0], model: WATCH };
  const shown = async (skip, series) => {
    const device = makeDevice({
      setting: 180, caps: { withings_last_sleep_duration: 444 }, store: { stateSince: NOW }, series
    });
    device.getSetting = key => (key === 'skip_watch_nights' ? skip : 180);
    await device._backfillLastNight({ announce: true });
    return [device.caps.withings_last_sleep_duration, device.fired];
  };

  assert.deepStrictEqual(await shown(false, [mat, watch]), [300, ['summary']]);
  assert.deepStrictEqual(await shown(null, [mat, watch]), [300, ['summary']], 'a device from before the setting');
  assert.deepStrictEqual(await shown(true, [mat, watch]), [NIGHT, ['summary']]);
  assert.deepStrictEqual(await shown(true, scored(NIGHT)), [NIGHT, ['summary']], 'a night that does not say where it is from');
  assert.deepStrictEqual(await shown(true, [watch]), [444, []]);
});

test('a night from a skipped watch does not empty the bed', async () => {
  for (const [skip, inBed] of [[false, false], [true, true]]) {
    const device = makeDevice({
      setting: 180,
      caps: { withings_in_bed: true },
      store: { stateSince: NOW - 11 * 60 * MINUTE },
      series: [{ ...scored(300)[0], model: WATCH }]
    });
    device.getSetting = key => (key === 'skip_watch_nights' ? skip : 180);
    device.renewSubscriptions = async () => {};
    await device._backfillLastNight({ announce: true });
    assert.strictEqual(device.caps.withings_in_bed, inBed, String(skip));
    assert.strictEqual(device.fired.includes('missed'), !inBed, String(skip));
  }
});

test('skipping nights from a watch is off to begin with, and explained in every language', () => {
  const setting = manifest.drivers[0].settings.find(s => s.id === 'skip_watch_nights');
  const languages = Object.keys(manifest.name).sort();
  assert.strictEqual(setting.type, 'checkbox');
  assert.strictEqual(setting.value, false);
  for (const field of ['label', 'hint']) {
    assert.deepStrictEqual(Object.keys(setting[field]).sort(), languages, field);
    assert.strictEqual(new Set(Object.values(setting[field])).size, languages.length, field);
  }
});
