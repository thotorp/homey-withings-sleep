'use strict';

const assert = require('node:assert');
const Module = require('module');

const manifest = require('../app.json');
const english = require('../locales/en.json');
const { WithingsApi } = require('../lib/withings-api');

// The homey module only exists on a Homey.
const originalLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'homey') return { App: class {}, Device: class {} };
  return originalLoad.call(this, request, ...rest);
};
const WithingsSleepApp = require('../app');
const SleepAnalyzer = require('../drivers/sleep_analyzer/device');
Module._load = originalLoad;

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const at = clock => Date.parse(`2026-11-03T${clock}:00+01:00`);

/**
 * The live data of someone in bed from then on, this far behind, for as long as they
 * stay. A mat can also send it a part at a time, and the rest when they get up.
 */
const liveData = (home, fromMs, behindMs, untilMs = Infinity, partMs = 1) => Object.defineProperty(home, 'series', {
  configurable: true,
  get: () => {
    const sentMs = Date.now() - behindMs;
    const endMs = sentMs >= untilMs ? untilMs : sentMs - ((sentMs - fromMs) % partMs);
    const gone = endMs <= fromMs || endMs < Date.now() - 10 * MINUTE;
    return gone ? [] : [{ startdate: fromMs / 1000, enddate: endMs / 1000 }];
  }
});

/** A night as Withings scores it. */
const night = (startMs, endMs) => ({ startdate: startMs / 1000, enddate: endMs / 1000, data: {} });

/** A sleep mat as the app has it: what Homey keeps for it, and what it has shown and started. */
const newMat = (userId, now) => ({
  settings: {},
  flows: [],
  warning: null,
  said: [],
  unavailable: null,
  listeners: {},
  capabilities: new Set(manifest.drivers[0].capabilities),
  options: {},
  values: {},
  store: { userId, stateSince: now, scope: 'user.sleepevents' }
});

/**
 * A Homey whose power and internet can be switched off, running the real app and
 * the real device. Time only passes when the test says so, and everything a
 * device keeps through a restart is kept here too.
 */
function makeHome(t, { now = at('12:00'), configured = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now });
  t.mock.method(Math, 'random', () => 0.5);

  const home = {
    online: true,
    appSettings: {},
    devices: [],

    // What Homey's cloud does with messages: 'passes on', 'is slow', 'loses them',
    // 'loses checks' (only the app's own), or the status it turns them away with.
    relay: 'passes on',
    checks: 0,
    withingsStatus: null,
    mats: [{ type: 'Sleep Monitor', deviceid: 'mat' }],
    nights: [],
    series: [],
    lost: [],
    answers: Promise.resolve(),
    webhooks: 0,
    subscribeCalls: [],
    timers: [],
    ...newMat('user', now)
  };

  const settle = async () => {
    for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve));
  };

  const addTimer = (fn, ms, every) => {
    const timer = { fn, due: Date.now() + ms, every };
    home.timers.push(timer);
    return timer;
  };
  const dropTimer = timer => { home.timers = home.timers.filter(other => other !== timer); };

  const answer = value => async () => {
    await home.answers;
    if (!home.online) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { status: undefined });
    return value();
  };
  const mats = t.mock.method(WithingsApi.prototype, 'getDevices', answer(() => home.mats));
  home.matsAsked = () => mats.mock.calls.length;
  const summary = t.mock.method(WithingsApi.prototype, 'getSleepSummary', answer(() => {
    if (home.nightsStatus) throw Object.assign(new Error('refused'), { status: home.nightsStatus });
    return home.nights;
  }));
  home.nightsAsked = () => summary.mock.calls.length;
  const series = t.mock.method(WithingsApi.prototype, 'getSleepSeries', answer(() => home.series));
  home.polls = () => series.mock.calls;
  t.mock.method(WithingsApi.prototype, 'ensureSubscriptions', async (url, applis, { force } = {}) => {
    home.subscribeCalls.push({ force: Boolean(force) });
    await home.answers;
    if (!home.online) throw new Error('getaddrinfo ENOTFOUND');
    if (home.withingsStatus) {
      throw Object.assign(new Error('refused'), { status: home.withingsStatus, unsubscribed: home.lost.length > 0 });
    }
    return home.lost.splice(0);
  });

  // Homey's cloud says ok to everyone, whether or not it gets the message across.
  t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
    assert.equal(`${method} ${url}`, 'POST https://webhooks.athom.com/webhook/id/?homey=homey-id');
    home.checks += 1;
    await home.relayAnswers;
    if (!home.online) throw new TypeError('fetch failed');

    const response = { status: 200, headers: { get: () => '1' }, text: async () => 'ok' };
    if (typeof home.relay === 'number') return { ...response, status: home.relay };
    const pass = () => { if (home.deliver) home.deliver({ body: Object.fromEntries(body) }); };
    if (home.relay === 'passes on') pass();
    if (home.relay === 'is slow') addTimer(pass, 25 * SECOND);
    return response;
  });

  home.start = async () => {
    home.run = {};
    const card = id => ({ registerRunListener: fn => { home.run[id] = fn; } });
    const homey = {
      env: {},
      settings: {
        get: key => home.appSettings[key] ?? null,
        set: (key, value) => { home.appSettings[key] = value; }
      },
      flow: { getActionCard: card, getConditionCard: card },
      __: (key, tokens = {}) => key.split('.').reduce((node, part) => node[part], english)
        .replace(/__(\w+)__/g, (match, name) => tokens[name]),
      i18n: { getLanguage: () => 'en' },
      clock: { getTimezone: () => 'Europe/Oslo' },
      setTimeout: (fn, ms) => addTimer(fn, ms),
      setInterval: (fn, ms) => addTimer(fn, ms, ms),
      clearTimeout: dropTimer,
      clearInterval: dropTimer,
      cloud: {
        getHomeyId: async () => 'homey-id',
        unregisterWebhook: async () => {},
        createWebhook: async () => {
          await home.webhookAnswers;
          if (!home.online) throw new Error('getaddrinfo ENOTFOUND');
          home.webhooks += 1;
          return { on: (name, fn) => { home.deliver = fn; } };
        }
      }
    };

    const app = new WithingsSleepApp();
    app.homey = homey;
    app._config = key => (configured ? { WEBHOOK_ID: 'id', WEBHOOK_SECRET: 'secret' }[key] : undefined);
    app.log = () => {};
    app.error = () => {};
    homey.app = app;
    home.app = app;
    await app.onInit();

    home.devices = [];
    await Promise.all([home, ...home.more].map(mat => startMat(mat, homey)));
    await settle();
  };

  const startMat = async (mat, homey) => {
    const flow = name => ({ trigger: async () => { mat.flows.push(name); } });
    const device = new SleepAnalyzer();
    Object.assign(device, {
      homey,
      log: () => {},
      error: () => {},
      driver: {
        manifest: manifest.drivers[0],
        getDevices: () => home.devices,
        bedInTrigger: flow('in'),
        bedOutTrigger: flow('out'),
        bedOutMissedTrigger: flow('missed'),
        summaryReadyTrigger: flow('summary'),
        subscriptionLostTrigger: flow('lost'),
        reauthorizeTrigger: flow('reauthorize')
      },
      getData: () => ({ id: mat.store.userId }),
      getStore: () => mat.store,
      getSetting: key => mat.settings[key] ?? null,
      getStoreValue: key => mat.store[key],
      setStoreValue: async (key, value) => { mat.store[key] = value; },
      unsetStoreValue: async key => { delete mat.store[key]; },
      hasCapability: id => mat.capabilities.has(id),
      addCapability: async id => { mat.capabilities.add(id); },
      removeCapability: async id => { mat.capabilities.delete(id); },
      getCapabilityOptions: id => {
        if (!mat.options[id]) throw new Error('Invalid Capability Options');
        return mat.options[id];
      },
      setCapabilityOptions: async (id, options) => { mat.options[id] = options; },
      registerCapabilityListener: (id, fn) => { mat.listeners[id] = fn; },
      getCapabilityValue: key => mat.values[key] ?? null,
      setCapabilityValue: async (key, value) => { mat.values[key] = value; },
      setWarning: async message => { mat.warning = message; mat.said.push(message); },
      unsetWarning: async () => { mat.warning = null; },
      setAvailable: async () => { mat.unavailable = null; },
      setUnavailable: async message => { mat.unavailable = message; }
    });

    mat.device = device;
    home.devices.push(device);
    await device.onInit();
  };

  /** A second mat on the same Homey, signed in with another profile. Before the start. */
  home.more = [];
  home.addMat = userId => {
    const mat = newMat(userId, now);
    home.more.push(mat);
    return mat;
  };

  /** Lets time pass, running whatever falls due on the way. What is due at once, runs at once. */
  home.wait = async ms => {
    assert.ok(ms >= 0, 'time does not go back');
    const end = Date.now() + ms;
    for (;;) {
      const due = Math.min(...home.timers.map(timer => timer.due));
      if (due > end) break;
      // The clock can have been put right in the meantime. It never goes back.
      t.mock.timers.setTime(Math.max(Date.now(), due));
      for (const timer of home.timers.filter(other => other.due === due)) {
        if (!home.timers.includes(timer)) continue;
        if (timer.every) timer.due += timer.every;
        else dropTimer(timer);
        timer.fn();
      }
      await settle();
    }
    t.mock.timers.setTime(end);
    await settle();
  };
  home.waitUntil = clock => home.wait(at(clock) - Date.now());

  /** The internet goes while Homey keeps running. Its webhook is still registered. */
  home.internetGoes = () => { home.online = false; home.cutOff = home.deliver; home.deliver = null; };
  home.internetReturns = () => { home.online = true; home.deliver = home.deliver || home.cutOff; };

  /** Nothing runs and nothing is delivered, and the clock moves on. */
  home.powerCut = () => {
    home.timers = [];
    home.deliver = null;
    for (const mat of [home, ...home.more]) mat.warning = null;
  };
  home.passWithoutPower = clock => t.mock.timers.setTime(at(clock));

  /** What Withings sends, possibly some time after it happened. Lost when nothing is listening. */
  home.bedEvent = async (inBed, happenedMs = Date.now(), mat = home) => {
    if (!home.deliver || home.relay === 'loses them' || home.relay >= 500) return;
    home.deliver({
      body: { userid: mat.store.userId, deviceid: 'mat', appli: inBed ? 50 : 51, date: Math.floor(happenedMs / 1000) }
    });
    await settle();
  };

  home.press = async (id, mat = home) => {
    await mat.listeners[id](true);
    await settle();
  };

  /** A Flow with the card that changes the bed status. */
  home.runCard = async status => {
    await home.run.withings_set_bed_status({ device: home.device, status });
    await settle();
  };

  /** Withings takes its time, until the returned function is called. */
  home.keepWaiting = () => {
    let release;
    home.answers = new Promise(resolve => { release = resolve; });
    return async () => { release(); await settle(); };
  };

  /** The attempt to set up the webhook hangs, and fails when the returned function is called. */
  home.keepWebhookWaiting = () => {
    let fail;
    home.webhookAnswers = new Promise((resolve, reject) => { fail = reject; });
    return async () => {
      fail(new Error('socket hang up'));
      home.webhookAnswers = null;
      await settle();
    };
  };

  /** What a device that has stopped must not leave behind. The app goes on. */
  home.timersLeft = () => home.timers.filter(timer => timer !== home.app._hearingTimer).length;

  /** Attempts to get the notifications back that are planned. */
  home.retries = () => home.timers.filter(timer => !timer.every && timer.due - Date.now() <= 30 * MINUTE
    && timer !== home.device._catchUpTimer && timer !== home.device._startedTimer).length;

  return home;
}

module.exports = { makeHome, at, night, liveData, SECOND, MINUTE };
