'use strict';

const Homey = require('homey');
const { version } = require('./app.json');
const { payloadFields } = require('./lib/bed-state');

const CONFIG_KEYS = [
  'WITHINGS_CLIENT_ID',
  'WITHINGS_CLIENT_SECRET',
  'WEBHOOK_ID',
  'WEBHOOK_SECRET'
];

// Homey itself has no limit when the cloud does not answer.
const WEBHOOK_LIMIT_MS = 60 * 1000;

/** How often to make sure that messages from outside still get here. */
const HEARING_CHECK_MS = 5 * 60 * 1000;

/** How long one may take. Normally it is here in a fraction of a second. */
const HEARING_LIMIT_MS = 10 * 1000;

/** Waits before each try. Homey reconnects now and then, so one that is lost proves nothing. */
const HEARING_TRIES_MS = [0, 20 * 1000, 30 * 1000];

/**
 * How long the app believes its own messages when Homey registers the webhook without a
 * fault, and they still do not get here. Homey's cloud has been away for up to two hours
 * at a time. After that, something most likely stops those messages and no others.
 */
const PROOF_LIMIT_MS = 3 * 60 * 60 * 1000;

/** The setting that says whether a message to itself has been seen to get here on this Homey. */
const CHECK_WORKS = 'webhookCheckWorks';

class WithingsSleepApp extends Homey.App {
  _webhookDevices = new Set();

  /** Called, and forgotten, as soon as anything from outside gets here. */
  _listening = new Set();

  async onInit() {
    this.registerFlowCards();

    // Until something has got here, nothing is known to. Registering the webhook can
    // go well minutes before Homey's own connection is back after a power cut.
    this._deaf = this._checkWorks;

    // Names only: which accessor carries each key, never the value itself.
    const seen = Object.entries(this.envSources)
      .map(([name, env]) => `${name}=[${CONFIG_KEYS.filter(k => WithingsSleepApp._envValue(env, k)).join(' ') || 'none'}]`)
      .join(' ');
    this.log(`Environment probe: ${seen}`);

    // The probe above says what the environment carries; this says what was
    // actually used. Settings override the environment, so a value typed into
    // the advanced section silently replaces the app's own, and a report that
    // only showed the environment could not tell the two apart.
    const used = CONFIG_KEYS.map(key => `${key}=${this.configSource(key) || 'missing'}`).join(' ');
    this.log(`Credential sources in use: ${used}`);

    const missing = CONFIG_KEYS.filter(key => !this._config(key));
    if (missing.length) {
      this.error(`Missing configuration: ${missing.join(', ')}: set these in the app settings.`);
    }

    this.log(`Withings Sleep v${version} initialized (webhook: ${this.hasWebhookConfig ? 'configured' : 'not configured, polling only'})`);
  }

  /**
   * Every place the environment from env.json could plausibly surface.
   *
   * The CLI logs these values as "Homey.env" and uploads them with the build,
   * but on Homey Pro 13.4.0 `this.homey.env` reads empty in both a devkit
   * install and a store install. Rather than guess which accessor is the
   * documented one, read both: the app works whichever is populated,
   * and envSource() reports the winner so the ambiguity is observable instead
   * of theoretical.
   */
  get envSources() {
    return {
      'this.homey.env': this.homey.env || {},
      'Homey.env': Homey.env || {}
    };
  }

  /**
   * Read a key without asking for one that is not there.
   *
   * The SDK logs "Trying to access Homey.env.X but the environment variable
   * has not been set" on a plain property read, which fills the app log with
   * warnings about optional keys. Checking first keeps the log about real
   * problems.
   */
  static _envValue(env, key) {
    if (!env || !Object.prototype.hasOwnProperty.call(env, key)) return undefined;
    return env[key];
  }

  /** Which env accessor, if any, carries a given key. */
  envSource(key) {
    const found = Object.entries(this.envSources)
      .find(([, env]) => WithingsSleepApp._envValue(env, key));

    return found ? found[0] : null;
  }

  /** Where a key's value comes from, by the same precedence as _config. */
  configSource(key) {
    if (this.homey.settings.get(key)) return 'settings';
    return this.envSource(key);
  }

  /**
   * An explicit app-settings override, then the environment.
   *
   * The environment comes from env.json, which the CLI delivers separately
   * from the app archive; the archive never carries it. Nothing is compiled
   * into the source tree, so no secret ships inside a published build.
   *
   * Settings win so a value can be corrected from the app's settings page
   * without editing source or reinstalling.
   */
  _config(key) {
    const fromSettings = this.homey.settings.get(key);
    if (fromSettings) return fromSettings;

    for (const env of Object.values(this.envSources)) {
      const value = WithingsSleepApp._envValue(env, key);
      if (value) return value;
    }

    return undefined;
  }

  get clientId() {
    return this._config('WITHINGS_CLIENT_ID');
  }

  get clientSecret() {
    return this._config('WITHINGS_CLIENT_SECRET');
  }

  get webhookId() {
    return this._config('WEBHOOK_ID');
  }

  get webhookSecret() {
    return this._config('WEBHOOK_SECRET');
  }

  /**
   * The trailing slash is deliberate: this is the form Homey's OAuth callback
   * actually uses, and Withings compares registered URLs byte for byte. The
   * unslashed variant fails with an opaque redirect_uri_mismatch. Overridable
   * only for the case where a future Athom change drops the slash.
   */
  get redirectUri() {
    return this._config('WITHINGS_REDIRECT_URI') || 'https://callback.athom.com/oauth2/callback/';
  }

  get hasWebhookConfig() {
    return Boolean(this.webhookId && this.webhookSecret);
  }

  /**
   * Where Withings sends its notifications. Exactly the shape Homey's webhook
   * dialog prints, trailing slash and all: this string must also be registered
   * verbatim at Withings.
   */
  async webhookUrl() {
    this._homeyId = this._homeyId || await this.homey.cloud.getHomeyId();
    return `https://webhooks.athom.com/webhook/${this.webhookId}/?homey=${this._homeyId}`;
  }

  /**
   * One webhook for the whole app, shared by every Sleep device.
   *
   * Every device subscribes Withings with the same callback URL, so they all
   * need the same deliveries. Registering the webhook per device does not do
   * that: Homey keeps one registration per webhook id, and each new
   * createWebhook replaced the previous one. Only the most recently added mat
   * then received anything, and it discarded the other profiles' events. A
   * diagnostics report with two mats on two profiles showed exactly that,
   * flipping the moment the second mat was re-paired. So the app registers once
   * and hands every delivery to all devices; each device already keeps only
   * its own profile's and mat's events.
   */
  async subscribeWebhook(device) {
    if (!this.hasWebhookConfig) return false;

    this._webhookDevices.add(device);

    // Devices initialise in parallel; share the one registration in flight
    // instead of racing to create several.
    if (!this._webhookReady) {
      // An attempt that never ends would be the last one.
      let timer;
      const limit = new Promise((resolve, reject) => {
        timer = this.homey.setTimeout(() => reject(new Error('Homey did not answer in time')), WEBHOOK_LIMIT_MS);
      });

      this._webhookReady = Promise.race([this._registerWebhook(), limit])
        .catch(err => {
          // Let the next device try again rather than caching a failure. Like after a
          // start, that one counts only once something gets here.
          this._webhookReady = null;
          this._deaf = this._checkWorks;
          throw err;
        })
        .finally(() => this.homey.clearTimeout(timer));
    }

    await this._webhookReady;
    this._watchHearing();
    return true;
  }

  async _registerWebhook() {
    let webhook;
    try {
      webhook = await this.homey.cloud.createWebhook(this.webhookId, this.webhookSecret, {});
    } catch (err) {
      this._unprovenMs = null;
      throw err;
    }
    webhook.on('message', args => this._dispatchWebhook(args));

    // That it went well is no proof that anything gets here.
    this._unprovenMs = this._unprovenMs || Date.now();
    if (this._deaf && await this._hearsItself() === false) {
      if (Date.now() - this._unprovenMs < PROOF_LIMIT_MS) throw new Error('Nothing from outside gets here yet');
      this._checkWorks = false;
    }

    this._deaf = false;
    this._heardMs = Date.now();
    return webhook;
  }

  /** Keeps an eye on the way in for as long as the app runs, and finds out at once whether it can. */
  _watchHearing() {
    if (this._hearingTimer) return;
    this._hearingTimer = this.homey.setInterval(() => this._checkHearing(), HEARING_CHECK_MS);
    this._checkHearing();
  }

  /**
   * The internet, the router or Homey's own connection can go while Homey keeps
   * running, and nothing says so. The cloud tells Withings that all is well even
   * then, so what happens at the bed in the meantime is never sent again.
   */
  async _checkHearing() {
    if (this._checkingHearing) return;
    this._checkingHearing = true;

    try {
      const failedMs = Date.now();
      for (const pauseMs of HEARING_TRIES_MS) {
        if (pauseMs && await this._hears(pauseMs)) return;
        // Without a webhook the devices are busy getting one.
        if (this._deaf || !this._webhookReady) return;
        if (await this._hearsItself() !== false || !this._checkWorks) return;
      }
      this._loseWebhook(failedMs);
    } catch (err) {
      this.error('Could not check the webhook:', err.message);
    } finally {
      this._checkingHearing = false;
    }
  }

  /**
   * The same for someone who asks for the notifications to be connected. To them
   * something looks wrong, so here one message that is lost is enough to start over.
   *
   * @returns {Promise<boolean>} False when nothing gets here. Every device is then
   *   told, and sets up the webhook again.
   */
  async webhookGetsThrough() {
    if (!this._checkWorks) return true;

    const failedMs = Date.now();
    if (await this._hearsItself() !== false || !this._checkWorks) return true;
    this._loseWebhook(failedMs);
    return false;
  }

  _loseWebhook(failedMs) {
    // A press and the regular check can find out at the same time.
    if (this._deaf) return;

    const minutes = Math.round((Date.now() - this._heardMs) / 60000);
    this.log(`Nothing from outside gets here, the last was ${minutes} min ago. Setting up the webhook again.`);

    // The checks before this one may have been turned away, and then they told nothing.
    const deafMs = Math.min(failedMs, this._heardMs + HEARING_CHECK_MS);

    this._deaf = true;
    this._webhookReady = null;
    for (const device of this._webhookDevices) {
      device.onWebhookLost({ heardMs: this._heardMs, deafMs })
        .catch(err => this.error('Could not handle a lost webhook:', err));
    }
  }

  /**
   * Only then can one that stays away mean anything. Some day it may be the check
   * that no longer works, and not the webhook.
   */
  get _checkWorks() {
    return this.homey.settings.get(CHECK_WORKS) === true;
  }

  set _checkWorks(works) {
    if (works === this._checkWorks) return;
    this.homey.settings.set(CHECK_WORKS, works);
    this.log(works ? 'Messages to itself get here.' : 'Messages to itself do not get here, and prove nothing until one does.');
  }

  /** Whether anything from outside gets here within that time. */
  _hears(limitMs) {
    return new Promise(resolve => {
      const done = heard => {
        this.homey.clearTimeout(timer);
        this._listening.delete(done);
        resolve(heard);
      };
      const timer = this.homey.setTimeout(() => done(false), limitMs);
      this._listening.add(done);
    });
  }

  /**
   * Sends a message the way Withings does, out to Homey's cloud, and waits for it
   * to come in through the webhook. Anything else that comes in is as good.
   *
   * @returns {Promise<?boolean>} Null when the cloud turned the message away, which
   *   it may not do with those from Withings.
   */
  async _hearsItself() {
    const [heard, { status, answer }] = await Promise.all([this._hears(HEARING_LIMIT_MS), this._sendToItself()]);
    const refused = !heard && status >= 400 && status < 500;

    if (!heard && answer !== this._lastAnswer) this.log(`A message to itself did not get here. Homey's cloud ${answer}.`);
    this._lastAnswer = heard ? null : answer;
    return refused ? null : heard;
  }

  async _sendToItself() {
    try {
      const response = await fetch(await this.webhookUrl(), {
        method: 'POST',
        body: new URLSearchParams({ check: 1 }),
        signal: AbortSignal.timeout(HEARING_LIMIT_MS)
      });
      // Left unread, the answer would keep the connection open.
      await response.text();

      // It says ok either way. This tells a registration that is gone from a
      // message that is lost between the cloud and here.
      const matches = response.headers.get('x-homey-matches') ?? 'an unknown number of';
      return { status: response.status, answer: `answered ${response.status} and knew ${matches} receivers` };
    } catch (err) {
      return { status: null, answer: `could not be reached (${(err.cause && err.cause.code) || err.name})` };
    }
  }

  /**
   * A deleted device stops listening. The webhook itself stays: the other
   * devices still rely on it, and an app with no devices simply receives
   * nothing it has to act on.
   */
  unsubscribeWebhook(device) {
    this._webhookDevices.delete(device);
  }

  _dispatchWebhook(args) {
    const own = payloadFields((args || {}).body).check !== undefined;

    if (own) {
      this._checkWorks = true;
      this._unprovenMs = null;
    } else {
      for (const device of this._webhookDevices) {
        // One device failing on a delivery must not keep it from the others.
        Promise.resolve()
          .then(() => device._onWebhookMessage(args))
          .catch(err => this.error(`Webhook delivery to a device failed: ${err.message}`));
      }
    }

    const wasDeaf = this._deaf;
    this._deaf = false;
    this._heardMs = Date.now();
    for (const heard of [...this._listening]) heard(true);
    // What one device has found out, the others need not wait for.
    if (wasDeaf) for (const device of this._webhookDevices) device.reconnectNow();
  }

  async onUninit() {
    if (this._hearingTimer) this.homey.clearInterval(this._hearingTimer);
    if (!this._webhookReady) return;
    const webhook = await this._webhookReady.catch(() => null);
    if (webhook) await this.homey.cloud.unregisterWebhook(webhook).catch(this.error);
  }

  registerFlowCards() {
    this.homey.flow
      .getConditionCard('withings_is_in_bed')
      .registerRunListener(({ device }) =>
        Boolean(device.getCapabilityValue('withings_in_bed')));

    this.homey.flow
      .getConditionCard('withings_in_bed_longer_than')
      .registerRunListener(({ device, minutes }) => {
        // Only meaningful while the bed is occupied: the counter reads zero
        // otherwise, and "out of bed for two hours" is a different question.
        if (device.getCapabilityValue('withings_in_bed') !== true) return false;
        return Number(device.getCapabilityValue('withings_time_in_bed')) > Number(minutes);
      });

    this.homey.flow
      .getActionCard('withings_set_bed_status')
      .registerRunListener(({ device, status }) => device.setBedStatus(status === 'in_bed'));

    this.homey.flow
      .getActionCard('withings_resubscribe')
      .registerRunListener(({ device }) => device.renewSubscriptions({ force: true }));
  }
}

module.exports = WithingsSleepApp;
