'use strict';

const Homey = require('homey');
const { WithingsApi, sleepMonitors, summariseDevices } = require('../../lib/withings-api');
const { SLEEP_METRICS, METRIC_CAPABILITIES } = require('../../lib/sleep-metrics');
const {
  parseNotification,
  deriveBedState,
  lastAliveMs,
  NEW_NIGHT_MS,
  shouldAcceptEvent,
  rememberEvent,
  shouldPoll,
  shouldForceResubscribe,
  summariseLastNight,
  summaryOwnsTiles,
  countsAsNight,
  tripsAfterReturn,
  tripsFromEvents,
  formatDuration
} = require('../../lib/bed-state');
const { toMillis, isDeliveryBroken, deliveryCheckWorthwhile } = require('../../lib/session-age');

/** Enough of an identifier to correlate log lines, too little to identify anyone. */
function tag(value) {
  if (!value) return '-';
  const s = String(value);
  return s.length <= 4 ? '…' : `…${s.slice(-4)}`;
}

/**
 * Field names and sizes only, never values: a webhook payload carries a
 * Withings user id and mat id. Enough to tell an empty delivery apart from one
 * whose fields we are failing to read.
 */
function describePayload(payload) {
  if (payload === undefined) return 'absent';
  if (payload === null) return 'null';
  if (typeof payload !== 'object') return `raw ${typeof payload} length=${String(payload).length}`;

  const keys = Object.keys(payload);
  return keys.length ? `keys=[${keys.join(' ')}]` : 'empty';
}

/** True when a half of the envelope carries nothing at all. */
function isEmptyPayload(payload) {
  if (payload === undefined || payload === null || payload === '') return true;
  if (typeof payload !== 'object') return false;
  return Object.keys(payload).length === 0;
}

/** Whether a payload holds any field a Withings notification would carry. */
function carriesWithingsFields(payload) {
  if (!payload || typeof payload !== 'object') return false;

  const fields = ['appli', 'userid', 'deviceid', 'date', 'startdate', 'enddate'];
  return fields.some(field => payload[field] !== undefined);
}

/** How long an accepted bed event vouches for the webhook still working. */
const WEBHOOK_TRUSTED_MS = 30 * 60 * 60 * 1000;

/**
 * How often to ask Withings whether a newer scored night has appeared, and how
 * often while someone is in bed. If the get-up is lost, that night is the first
 * thing to tell. It is there within hours, so an older status is left at that.
 */
const SUMMARY_SWEEP_MS = 60 * 60 * 1000;
const SUMMARY_SWEEP_SOON_MS = 15 * 60 * 1000;
const STAY_LIMIT_MS = 24 * 60 * 60 * 1000;

/** How often to make sure that Withings still has the bed subscriptions. */
const RENEW_MS = 60 * 60 * 1000;

/**
 * How long they are taken to be in place when Withings does not answer. It is down
 * now and then, and that says nothing about them.
 */
const SUBSCRIPTIONS_TRUSTED_MS = 2 * 60 * 60 * 1000;

/** How often to start the Flow about a sign-in that has lapsed, until it is renewed. */
const SIGN_IN_REMINDER_MS = 6 * 60 * 60 * 1000;

/** How often, at most, to hold them against what the mat itself has reported. */
const SECOND_OPINION_MS = 6 * 60 * 60 * 1000;

/**
 * How often to ask Withings about the bed after a start, and for as long as the
 * answers hold anything. Most mats have none while someone is in bed, so the rest
 * of the time it is no more than a long shot, also through a three week holiday.
 * The same goes when Withings has not answered the first ones.
 */
const POLL_MS = 60 * 1000;
const POLL_QUIET_MS = 15 * 60 * 1000;
const FIRST_POLLS = 10;

/**
 * How recent sleep data has to be to mean that someone is in bed. Withings is
 * often some minutes behind, so a shorter time would report an empty bed while
 * someone is in it.
 */
const BED_WINDOW_SECONDS = 300;

/**
 * Waits between attempts to set up Homey's webhook, the last one repeating. No
 * bed event gets here without it, and those from before are never sent again.
 * After a power cut Homey is often up minutes before the internet, so the first
 * ten minutes are spent trying often. Withings is not asked.
 */
const WEBHOOK_RETRY_MS = [...Array(20).fill(30), 60, 120].map(seconds => seconds * 1000);

/**
 * The same when it is Withings that does not answer. Every installation shares
 * one request quota there, so an outage must not set them all hammering.
 */
const WITHINGS_RETRY_MS = [60, 120, 300, 600, 1800].map(seconds => seconds * 1000);

/** A plain restart takes two or three minutes and is not worth a message. */
const GAP_WORTH_TELLING_MS = 5 * 60 * 1000;

/**
 * Within this time of an outage, each device asks Withings what it may have missed. At
 * a moment of its own: an outage at Homey's cloud ends for everyone at once.
 */
const CATCH_UP_MS = 10 * 60 * 1000;

/**
 * How long a get-up can still be on its way. A scored night that empties the bed
 * before it gets here would keep its Flows from ever starting.
 */
const GET_UP_LATE_MS = 30 * 60 * 1000;

/** How long after its end a night that Withings has not finished may still be added to. */
const UNFINISHED_MS = 2 * 60 * 60 * 1000;

/** How long after an outage a mat that has just got its power back may still be finding its feet. */
const SETTLING_MS = 10 * 60 * 1000;

/**
 * A mat that gets its power back calibrates first. Seven minutes later, with someone
 * lying still in the bed, one said that the bed was empty, and two minutes after that
 * that it was not. So when Homey has just started as well, a bed-out waits a little.
 */
const JUST_STARTED_MS = 20 * 60 * 1000;
const BED_OUT_WAIT_MS = 4 * 60 * 1000;

/** The buttons under maintenance in the device settings, and what each one does. */
const BUTTONS = {
  'button.set_in_bed': device => device._correctBedState(true),
  'button.set_out_of_bed': device => device._correctBedState(false),
  'button.refresh': device => device._refresh()
};

/**
 * How long the outcome of a press stays on the device. It takes a while to get
 * there from the device settings, and Homey shows it again every time the device
 * is opened.
 */
const OUTCOME_MS = 2 * 60 * 1000;

/** Within this time the other button takes the first press back: it was the wrong one. */
const TAKE_BACK_MS = 10 * 60 * 1000;

/** What a change of the bed status overwrites. The counters follow from stateSince. */
const OVERWRITTEN_TILES = [
  'withings_in_bed',
  'withings_bedtime',
  'withings_wakeup_time',
  'withings_bed_trips',
  'withings_last_sleep_duration',
  'withings_last_sleep_text'
];
const OVERWRITTEN_STORE = ['stateSince', 'lastBedOutMs'];

/** How long a repeating log line may stay silent before it repeats itself. */
const HEARTBEAT_MS = 15 * 60 * 1000;

class SleepAnalyzerDevice extends Homey.Device {
  async onInit() {
    this.userId = this.getStore().userId || this.getData().id;

    this.api = new WithingsApi({
      clientId: this.homey.app.clientId,
      clientSecret: this.homey.app.clientSecret,
      redirectUri: this.homey.app.redirectUri,
      tokens: this.getStore(),
      onTokens: tokens => this._persistTokens(tokens)
    });

    // A warning outlives a restart of the app, and nothing else would clear one
    // that no longer applies.
    await this._showWarning();

    await this._addMissingCapabilities();
    await this._registerButtons();

    // Known from before an update that added the tile, and rewritten on every
    // start so it follows a change of language or timezone.
    await this._showMoment('withings_last_bed_event', this.getStoreValue('lastEventMs'));
    await this._seedBedTrips();

    // Without a starting point the counters would sit empty until the next bed
    // event, which can be a whole day away. Anchor them to now instead; the
    // first real event replaces this with a true timestamp.
    if (!this.getStoreValue('stateSince')) {
      await this.setStoreValue('stateSince', Date.now()).catch(this.error);
      this.log('No previous state timestamp, anchoring duration counters to now.');
    }

    await this._rememberSilence();
    this._startTimers();
    // A timer, since the clock can be wrong until Homey has been online for a while.
    this._justStarted = true;
    this._startedTimer = this.homey.setTimeout(() => { this._justStarted = false; }, JUST_STARTED_MS);
    if (this.getStoreValue('waitingBedOutMs')) this._waitWithBedOut();
    await this._updateDurations();

    // Do not block onInit on the network; a failure here must not leave the
    // device permanently unavailable. This sets up the webhook first.
    this.renewSubscriptions()
      .catch(err => this.error('Initial subscribe failed:', err))
      .then(() => this._probeProfile());
    // A night scored while the app was not running is news as well, unless it is
    // the first one this device gets to know.
    this._backfillLastNight({ announce: Boolean(this.getStoreValue('summarySeenMs')) })
      .catch(err => this.error('Backfill failed:', err));
  }

  /**
   * Answers, in the log and on the device, the two questions a diagnostics
   * report could not: did Withings grant the scope bed events live behind,
   * and does the authorized profile own a sleep mat at all.
   *
   * Both came out of a report where subscriptions existed, the callback was
   * proven reachable, and Withings still never sent a bed event. Everything
   * on this side checked out; what was left unknown was on the Withings side
   * of the token, and that is exactly what this asks about.
   */
  async _probeProfile() {
    const scope = String(this.getStoreValue('scope') || '');
    const hasSleepEvents = /\buser\.sleepevents\b/.test(scope);
    this.log(`Granted scope: ${scope || 'not recorded, token predates this check'}.`);

    let devices;
    try {
      devices = await this.api.getDevices();
    } catch (err) {
      this.error(`Could not list the profile's devices: ${err.message}`);
      return;
    }

    // The first report that reached this line said "0 mats" and nothing
    // else, which left two very different situations indistinguishable: a
    // token for a profile that owns nothing, and a token for a profile that
    // owns the user's other devices but not the mat. The whole list, by type,
    // separates them. Tail of the user id only, to line up against the
    // repair log; never the id itself.
    const mats = sleepMonitors(devices);
    const shape = summariseDevices(devices);
    this.log(
      `Devices on the authorized profile (user ${tag(this.userId)}): ${shape.total}`
      + `${shape.total ? ` [${shape.types.join(', ')}]` : ''}.`
    );

    // Model and tail of the id only: enough to match a mat against later
    // webhook lines, too little to identify anyone.
    const described = mats.map(m => `model ${m.model_id ?? '?'} ${tag(m.deviceid)}`).join(', ');
    this.log(`Sleep mats on the authorized profile: ${mats.length}${mats.length ? ` (${described})` : ''}.`);

    // And the same question asked of the data instead of the device list: a
    // profile that owns the mat has scored nights. Thirty days is wide enough
    // that a holiday does not read as an empty profile.
    try {
      const now = Date.now();
      const nights = await this.api.getSleepSummary(this._ymd(now - 30 * 24 * 3600 * 1000), this._ymd(now));
      this.log(`Scored nights on the authorized profile in the last 30 days: ${Array.isArray(nights) ? nights.length : 0}.`);
    } catch (err) {
      this.error(`Could not count the profile's nights: ${err.message}`);
    }

    // Kept apart from a fault in the connection, which the next renewal that
    // succeeds takes away. This one is still there until the profile is changed.
    this._profileProblem = null;
    if (!mats.length) this._profileProblem = this.homey.__('error.no_mat');
    else if (scope && !hasSleepEvents) this._profileProblem = this.homey.__('error.missing_scope');
    await this._showWarning();
  }

  /**
   * A device paired before these capabilities existed keeps its original set,
   * so add anything missing rather than making the user re-pair.
   */
  async _addMissingCapabilities() {
    const wanted = [
      'withings_in_bed',
      'withings_bedtime',
      'withings_wakeup_time',
      'withings_time_in_bed',
      'withings_time_out_of_bed',
      'withings_last_sleep_duration',
      'withings_subscription_ok',
      'withings_time_in_bed_text',
      'withings_time_out_of_bed_text',
      'withings_last_sleep_text',
      'withings_sleep_score',
      'withings_heart_rate',
      'withings_breathing_rate',
      ...METRIC_CAPABILITIES,
      'withings_data_fetched',
      'withings_last_bed_event',
      'withings_bed_trips',
      ...Object.keys(BUTTONS)
    ];

    // Capabilities dropped from the app stay on devices that already have
    // them, showing an empty tile forever. Remove them explicitly.
    const retired = ['withings_snoring'];

    for (const capability of retired) {
      if (!this.hasCapability(capability)) continue;

      try {
        await this.removeCapability(capability);
        this.log(`Removed retired capability ${capability}`);
      } catch (err) {
        this.error(`Could not remove ${capability}:`, err.message);
      }
    }

    for (const capability of wanted) {
      if (this.hasCapability(capability)) continue;

      try {
        await this.addCapability(capability);
        this.log(`Added capability ${capability}`);
      } catch (err) {
        this.error(`Could not add capability ${capability}:`, err);
      }
    }
  }

  /**
   * Homey lists a button under maintenance actions, and keeps it off the device
   * itself, only when its options say so. A capability added to a device that
   * already exists is not guaranteed to bring the manifest's options along.
   */
  async _registerButtons() {
    const manifest = (this.driver.manifest && this.driver.manifest.capabilitiesOptions) || {};

    for (const [capability, press] of Object.entries(BUTTONS)) {
      if (!this.hasCapability(capability)) continue;

      let options = {};
      try {
        options = this.getCapabilityOptions(capability) || {};
      } catch {
        // Homey throws when a capability has no options yet.
      }

      if (options.maintenanceAction !== true && manifest[capability]) {
        await this.setCapabilityOptions(capability, { ...options, ...manifest[capability] })
          .catch(err => this.error(`Could not set up ${capability}:`, err.message));
      }

      this.registerCapabilityListener(capability, () => press(this));
    }
  }

  /**
   * Logs a line that repeats every minute, without filling the log with it.
   *
   * Two counters here have to keep reporting: a duration that has stopped looks
   * identical to one that never started, and a silent webhook looks identical
   * to an empty sleep series. But a diagnostics report covering half an hour
   * arrived with seventy four identical lines and four that mattered, so the
   * repetition was burying the very thing it was there to show.
   *
   * A line is written when it says something new, and otherwise once every
   * HEARTBEAT_MS so a running counter is still visibly running.
   */
  _logRepeating(key, signature, message) {
    this._repeated = this._repeated || {};
    const previous = this._repeated[key];
    const now = Date.now();

    // The signature is compared, the message is printed. They differ because
    // these lines carry a minute counter that changes on every call: comparing
    // the printed text would find it different every time and defeat the point.
    if (previous && previous.signature === signature && now - previous.at < HEARTBEAT_MS) return;

    this._repeated[key] = { signature, at: now };
    this.log(message);
  }

  /** How long ago the last bed event was accepted, for the heartbeat lines. */
  _sinceLastEvent() {
    const last = this.getStoreValue('lastEventMs');
    if (!last) return 'no bed event accepted yet';

    const minutes = Math.max(0, Math.floor((Date.now() - last) / 60000));
    return `last bed event ${minutes} min ago`;
  }

  /**
   * Adopt tokens from a repair, and start using them immediately.
   *
   * Persisting alone is not enough: the running API client holds its own copy,
   * so without this the device would keep failing with the old token until the
   * next restart, and the repair would look like it had not worked.
   */
  async applyTokens(tokens) {
    await this._persistTokens(tokens);
    this.api.tokens = { ...tokens };

    this.log('Repaired: new Withings tokens in use.');

    await this.setAvailable().catch(this.error);
    this._fault = null;
    this._latestPress = null;
    await this._notify([]);

    // Prove the new tokens work, and put the subscriptions back if the lapse
    // outlived them.
    this.renewSubscriptions({ force: true })
      .catch(err => this.error('Post-repair subscribe failed:', err.message))
      .then(() => this._probeProfile());
  }

  /**
   * Say on the device what is wrong right now. Null once it no longer is.
   *
   * @param {?string} message
   */
  async _warn(message) {
    this._fault = message || null;
    await this._showWarning();
  }

  /**
   * What a button is doing, and then how it went. Homey answers a press with no
   * more than that it was received, so this is where the outcome can be read.
   *
   * @param {Array<?string>} lines A paragraph each, said once. None takes the message away.
   * @param {number} [forMs] Left out, the message stays until it is replaced.
   */
  async _notify(lines, forMs) {
    if (this._stopped) return;

    if (this._noticeTimer) this.homey.clearTimeout(this._noticeTimer);
    this._noticeTimer = forMs ? this.homey.setTimeout(() => this._notify([]), forMs) : null;

    this._notice = [...new Set(lines.filter(Boolean))].join('\n\n') || null;
    await this._showWarning();
  }

  /**
   * Shows that Withings is being asked, and then what came of it. The buttons do
   * not wait for this: Homey gives a press ten seconds, and it can take longer.
   * Only the latest press reports, or an earlier one could talk over it.
   *
   * @param {?string} done What the press has already led to.
   * @param {() => Promise<Array<?string>>} ask Resolves with how the rest went.
   */
  async _report(done, ask) {
    const press = {};
    this._latestPress = press;
    await this._notify([done, this.homey.__('notice.working')]);

    let outcome = [];
    try {
      outcome = await ask();
    } catch (err) {
      this.error('A press could not be finished:', err);
    }

    if (this._latestPress === press) await this._notify([done, ...outcome], OUTCOME_MS);
  }

  /**
   * Nothing that happened at the bed since the app last ran has been heard.
   * Called before the counters move on, since they are what tells when that was.
   * Stored, because an app that starts without internet may be restarted again
   * before it ever gets to listen.
   */
  async _rememberSilence() {
    if (!this.homey.app.hasWebhookConfig || this.getStoreValue('silentSinceMs')) return;

    const lastAlive = lastAliveMs({
      stateSinceMs: this.getStoreValue('stateSince'),
      inBed: this.getCapabilityValue('withings_in_bed'),
      minutesInBed: this.getCapabilityValue('withings_time_in_bed'),
      minutesOutOfBed: this.getCapabilityValue('withings_time_out_of_bed')
    });
    await this.setStoreValue('silentSinceMs', lastAlive || Date.now()).catch(this.error);
  }

  /**
   * The same while Homey keeps running: the app has found out that nothing from
   * outside gets here any more. From here on it goes as after a start without
   * internet. In its turn, since a renewal under way would end by saying that all
   * is well.
   *
   * @param {number} heardMs When something last did.
   * @param {number} deafMs When it should have again, and did not.
   */
  onWebhookLost({ heardMs, deafMs }) {
    return this._inRenewalTurn(async () => {
      if (this._stopped) return;

      // One that waits for Withings would be in the way of the next ones.
      this._cancelReconnect();
      this._webhookUrl = null;

      // If Withings cannot be reached either, what live data shows after that is found,
      // and not seen, as after a start.
      this._reconciled = false;
      this._polledEndMs = undefined;

      // Already there when the last outage is not over yet for this device.
      if (!this.getStoreValue('silentSinceMs')) {
        await this.setStoreValue('silentSinceMs', heardMs).catch(this.error);
        await this.setStoreValue('deafSinceMs', deafMs).catch(this.error);
      }
      await this._renew();
    });
  }

  /** Messages get here again. No need to wait for the next attempt. */
  reconnectNow() {
    if (!this._reconnectTimer) return;
    this._cancelReconnect();
    this.renewSubscriptions().catch(err => this.error('Reconnect failed:', err));
  }

  /**
   * Without bed notifications for long enough that the bed status is in doubt. Some
   * minutes can pass before it is noticed, and those do not count: they would turn
   * every restart of the router into a message.
   */
  get _silentTooLong() {
    const sinceMs = Math.max(
      Number(this.getStoreValue('silentSinceMs')) || Date.now(),
      Number(this.getStoreValue('deafSinceMs')) || 0
    );
    return Date.now() - sinceMs >= GAP_WORTH_TELLING_MS;
  }

  /**
   * Bed events are heard from here on. Those from before are never sent again,
   * so the status can be wrong while everything looks healthy. The device says
   * so until a bed event or a correction settles it.
   */
  async _endSilence() {
    const since = Number(this.getStoreValue('silentSinceMs')) || null;
    if (!since) return;

    if (this._silentTooLong) {
      // A doubt nothing has settled yet only grows wider.
      const earlier = this.getStoreValue('unheard');
      const unheard = { fromMs: earlier ? earlier.fromMs : since, toMs: Date.now() };
      await this.setStoreValue('unheard', unheard).catch(this.error);
      this.log(`No bed notifications for ${Math.round((Date.now() - since) / 60000)} min, the bed status may be wrong.`);
    }

    await this.unsetStoreValue('silentSinceMs').catch(this.error);
    await this.unsetStoreValue('deafSinceMs').catch(this.error);
    if (this._stopped) return;

    // The newest night may tell what happened in the meantime, and so may live data. That
    // is asked for again if it was given up, which it is after some minutes without internet.
    if (this._catchUpTimer) this.homey.clearTimeout(this._catchUpTimer);
    this._catchUpTimer = this.homey.setTimeout(() => {
      if (!this._reconciled && this._polls >= FIRST_POLLS) this._polls = 0;
      this._sweepForNewNight();
    }, Math.random() * CATCH_UP_MS);
  }

  /**
   * The bed status is certain as of then, so a message that doubts it from before
   * has to go. What happened later may still have gone unheard: Withings sends a
   * notification again an hour later, and after four, when Homey's cloud turned it away.
   *
   * @param {number} [asOfMs]
   * @param {number} [slackMs] How much later than that is as good as the same.
   * @returns {Promise<boolean>} Whether there was a doubt that is settled now.
   */
  async _bedStatusKnown(asOfMs = Date.now(), slackMs = 0) {
    if (asOfMs > (Number(this.getStoreValue('silentSinceMs')) || Infinity)) {
      await this.setStoreValue('silentSinceMs', asOfMs).catch(this.error);
    }

    const unheard = this.getStoreValue('unheard');
    if (!unheard || asOfMs + slackMs < unheard.toMs) return false;

    await this.unsetStoreValue('unheard').catch(this.error);
    await this._showWarning();
    return true;
  }

  /** Null unless the bed status is in doubt. */
  get _doubt() {
    const unheard = this.getStoreValue('unheard');
    if (!unheard) return null;

    return this.homey.__('error.events_missed', {
      from: this._formatMoment(unheard.fromMs),
      to: this._formatMoment(unheard.toMs)
    });
  }

  /**
   * What a press of a button led to comes first, since it is only there for a
   * moment. Then what is wrong right now, before a message about a fault that is over.
   *
   * setWarning and unsetWarning are not on every Homey firmware, and calling a
   * missing method throws synchronously, before any .catch() can attach. That
   * is exactly how a successful repair came to report itself as failed.
   */
  async _showWarning() {
    const message = this._notice || this._fault || this._profileProblem || this._doubt || null;
    const method = message ? 'setWarning' : 'unsetWarning';
    if (typeof this[method] !== 'function') return;

    // Every failed attempt ends up here, and the same message sent once more
    // would come back for someone who has already put it away.
    if (message === this._shown) return;
    this._shown = message;

    try {
      await (message ? this.setWarning(message) : this.unsetWarning());
    } catch (err) {
      this._shown = undefined;
      this.error(`${method} failed:`, err.message);
    }
  }

  async _persistTokens(tokens) {
    try {
      for (const [key, value] of Object.entries(tokens)) {
        await this.setStoreValue(key, value);
      }
    } catch (err) {
      this.error('Could not persist tokens:', err);
    }
  }

  get webhookUrl() {
    return this._webhookUrl || null;
  }

  async _setupWebhook() {
    if (!this.homey.app.hasWebhookConfig) {
      this.log('No webhook configured, falling back to polling.');
      return;
    }

    try {
      const url = await this.homey.app.webhookUrl();

      // The app owns the one webhook and hands every delivery to each device;
      // see subscribeWebhook in app.js for why a per-device registration
      // left all but the newest mat deaf.
      await this.homey.app.subscribeWebhook(this);

      // Not before. Without it a renewal knows that nothing is heard yet, and
      // that another attempt is needed if this one fails.
      this._webhookUrl = url;
      this._reconnectAttempts = 0;
      // In turn with a bed event, which settles the same things.
      await this._inTurn(() => this._endSilence());

      // The URL carries the webhook id and this Homey's id. Neither is a
      // secret on its own, but the app log is not the place for either.
      this.log(`Webhook ready for mat ${tag(this.getStoreValue('deviceId'))}.`);
    } catch (err) {
      this._logRepeating('webhook', err.message, `Webhook setup failed (${err.message}).`);
      this._webhookUrl = null;
    }
  }

  _onWebhookMessage(args) {
    const { body, headers, query } = args || {};

    // Shape only. The payload carries a Withings user id and device id, so it
    // is never logged verbatim.
    this.log(`Webhook hit, body is ${typeof body}, content-type ${(headers && headers['content-type']) || 'unset'}`);

    // A diagnostics report from the field showed deliveries arriving with an
    // empty body, so the fields have to be somewhere else in the envelope.
    // Read the query too rather than dropping a real bed event.
    const event = parseNotification(body) || parseNotification(query);
    if (!event) {
      // Field names only, never values: enough to tell an empty delivery from
      // a payload we are failing to read, without logging who or which mat.
      const extras = Object.keys(args || {}).join(' ');
      const shape = `body ${describePayload(body)} query ${describePayload(query)} args=[${extras}]`;

      // Two things arrive with nothing in them, and both are normal: Withings
      // verifies the callback with a HEAD before it registers a subscription,
      // one per category, and the app's own connection test sends the same
      // HEAD to the same URL. Athom's relay forwards both as messages with an
      // empty body. Neither must read as a fault in a diagnostics report,
      // while a delivery that does carry Withings fields we cannot read is a
      // real anomaly and stays one. The query is not evidence of a payload on
      // its own: the subscription URL carries ?homey=... as routing, so it is
      // never empty. Judge it on whether any Withings field is present.
      const empty = isEmptyPayload(body) && !carriesWithingsFields(query);

      if (empty) this.log(`Empty webhook delivery ignored: a Withings callback check or this app's own connection test, not a bed event. ${shape}`);
      else this.error(`Webhook payload not recognised as a bed event, ignored. ${shape}`);
      return;
    }

    // One webhook serves the whole Homey and every device sees every delivery,
    // so events for another profile or mat are expected here, not faults.
    if (this.userId && event.userId !== String(this.userId)) {
      this.log(`Webhook for user ${tag(event.userId)} is for another device, this one is ${tag(this.userId)}.`);
      return;
    }

    // Several Sleep Analyzers on one account each have their own device id.
    const boundDevice = this.getStoreValue('deviceId');
    if (boundDevice && event.deviceId && event.deviceId !== boundDevice) {
      this.log(`Webhook for mat ${tag(event.deviceId)} is for another device, this one is ${tag(boundDevice)}.`);
      return;
    }

    // Pairing cannot learn the mat's id; the first event carrying one binds it,
    // so a second Sleep Analyzer added later cannot drive this device.
    if (!boundDevice && event.deviceId) {
      this.setStoreValue('deviceId', event.deviceId).catch(this.error);
      this.log(`Bound to mat ${tag(event.deviceId)}.`);
    }

    this._inTurn(() => this._handleBedEvent(event))
      .catch(err => this.error('Could not handle bed event:', err));
  }

  /**
   * One change of the bed status at a time. Deliveries queued up during an outage
   * arrive together, and a bed-in handled halfway through the bed-out before it,
   * or through a press of a button, reads old times.
   */
  _inTurn(work) {
    const done = (this._bedTurn || Promise.resolve()).then(work);
    this._bedTurn = done.catch(() => {});
    return done;
  }

  async _handleBedEvent(event) {
    const verdict = shouldAcceptEvent(event, {
      seen: this.getStoreValue('seenEvents') || [],
      lastEventMs: this.getStoreValue('lastEventMs') || null
    });

    if (!verdict.accept) {
      // Not an error: Withings retrying is normal, and reordering happens.
      this.log(`Ignoring ${event.inBed ? 'bed in' : 'bed out'} event, ${verdict.reason}.`);
      return;
    }

    // Withings stamps the event itself; delivery adds a few seconds, so prefer
    // their clock over ours for the displayed time.
    const eventMs = event.date ? event.date * 1000 : Date.now();

    // How long the event spent between Withings and here. A user asking why
    // the bed reacts slowly needs this split out: the mat deciding, then the
    // delivery, then us. Everything after this line is sub-second, so a large
    // number here is upstream and nothing the app can shorten. Withings stamps
    // whole seconds, so treat a negative difference as clock skew, not speed.
    const deliveryMs = event.date ? Date.now() - eventMs : null;
    const delivery = deliveryMs === null ? 'no timestamp'
      : deliveryMs < 0 ? 'stamped ahead of our clock'
        : `delivered ${(deliveryMs / 1000).toFixed(1)}s after Withings stamped it`;

    this.log(`Webhook: appli ${event.appli}, ${event.inBed ? 'in bed' : 'out of bed'}, ${delivery}`);

    await this._recordEvent(verdict.key, eventMs);

    if (!event.inBed && this._justStarted) {
      this.log('Homey has just started, so the mat may have as well. Waiting to see if it takes this back.');
      await this.setStoreValue('waitingBedOutMs', eventMs).catch(this.error);
      this._waitWithBedOut();
      return;
    }

    // Nobody left the bed, and nobody got into it. That also settles what an outage left in doubt.
    if (event.inBed && await this._forgetBedOut()) {
      this.log('The mat has taken the bed-out back.');
      if (this.getCapabilityValue('withings_in_bed') === true) await this._bedStatusKnown(eventMs, GAP_WORTH_TELLING_MS);
    }

    await this._applyBedEvent(event.inBed, eventMs);
  }

  async _applyBedEvent(inBed, eventMs) {
    const newerMs = Math.max(this._toldMs, Number(this.getStoreValue('summarySeenMs')) || 0);
    if (eventMs < newerMs) this.log('A button, a Flow or a scored night has said how the bed is since then, so that stays.');
    else await this._setBedState(inBed, eventMs, { fromMat: true });
    if (!inBed) await this._rememberBedOut(eventMs);
  }

  /** Stored, so that a bed-out which waits when the app stops is not lost. */
  _waitWithBedOut() {
    if (this._bedOutTimer) this.homey.clearTimeout(this._bedOutTimer);
    this._bedOutTimer = this.homey.setTimeout(() => this._inTurn(async () => {
      const eventMs = Number(this.getStoreValue('waitingBedOutMs'));
      if (await this._forgetBedOut()) await this._applyBedEvent(false, eventMs);
    }).catch(err => this.error('Could not handle a bed-out that waited:', err)), BED_OUT_WAIT_MS);
  }

  /** @returns {Promise<boolean>} Whether there was a bed-out waiting. */
  async _forgetBedOut() {
    if (this._bedOutTimer) this.homey.clearTimeout(this._bedOutTimer);
    this._bedOutTimer = null;
    if (!this.getStoreValue('waitingBedOutMs')) return false;
    await this.unsetStoreValue('waitingBedOutMs').catch(this.error);
    return true;
  }

  /** Persisted so a restart cannot replay an event Withings retries afterwards. */
  async _recordEvent(key, eventMs) {
    const seen = rememberEvent(key, this.getStoreValue('seenEvents') || []);
    await this.setStoreValue('seenEvents', seen).catch(this.error);
    await this.setStoreValue('lastEventMs', eventMs).catch(this.error);

    // The profile has a mat, and may tell about it.
    this._profileProblem = null;
    await this._showWarning();

    // Deliveries only. A bed state found by polling must not move this tile,
    // or it would hide the dead callback it is there to reveal.
    await this._showMoment('withings_last_bed_event', eventMs);
  }

  /**
   * When the bed was last left. Not the same as stateSince: if a bed-in goes
   * missing, the next bed-out changes no state but is still the one to measure
   * the following return from.
   */
  async _rememberBedOut(ms) {
    const known = Number(this.getStoreValue('lastBedOutMs')) || 0;
    if (ms > known) await this.setStoreValue('lastBedOutMs', ms).catch(this.error);
  }

  /**
   * Write whatever Withings measured, and leave the rest alone.
   *
   * A mat that did not record snoring, or a night Withings has not scored,
   * returns null for that field. Writing zero would be a measurement claim we
   * cannot make, so nulls are skipped and the capability keeps its last real
   * value or stays blank.
   */
  async _writeMetrics(metrics) {
    const map = {
      withings_sleep_score: metrics && metrics.sleepScore,
      withings_heart_rate: metrics && metrics.heartRate,
      withings_breathing_rate: metrics && metrics.breathingRate
    };

    for (const metric of SLEEP_METRICS) {
      map[metric.capability] = metrics && metrics[metric.key];
    }

    const written = [];

    for (const [capability, value] of Object.entries(map)) {
      if (value === null || value === undefined) continue;
      await this.setCapabilityValue(capability, value).catch(this.error);
      written.push(capability.replace('withings_', ''));
    }

    if (written.length) this.log(`Night metrics: ${written.join(', ')}.`);
  }

  /**
   * Regular look for a night Withings has scored since the last one we showed.
   *
   * Announcing is what fires the summary Flow card, so it must happen once per
   * night and not once per look. Asking only for a night newer than the one
   * already on display is what makes that true: the same night comes back
   * every time until the next one is scored, and each of those is a no-op.
   */
  async _sweepForNewNight() {
    this._sweptMs = Date.now();
    try {
      const seenMs = this._summarySeenMs || Number(this.getStoreValue('summarySeenMs')) || 0;
      await this._backfillLastNight({ announce: true, newerThanMs: seenMs + 1 });
    } catch (err) {
      this.error('Looking for a scored night failed:', err.message);
    }
  }

  /**
   * The same look, sooner than the hourly one, until the night of the stay that
   * just ended is on display. Withings scores a night some time after it ends, and
   * there is no way to ask when that will be, so there are several looks.
   *
   * A night from before that stay is shown on the way: that is the one to find when
   * someone only sat down on the bed after getting up.
   *
   * @param {number} sinceMs The night they look for ended after this.
   */
  _scheduleSummaryChase(sinceMs) {
    for (const timer of this._chaseTimers || []) this.homey.clearTimeout(timer);

    const delaysMinutes = [10, 30, 60, 90, 120, 240];
    this._chaseTimers = delaysMinutes.map(minutes => this.homey.setTimeout(async () => {
      if (!(this._summarySeenMs > sinceMs)) await this._sweepForNewNight();
    }, minutes * 60 * 1000));

    this.log(`Will look for a scored night in ${delaysMinutes.join(', ')} minutes.`);
  }

  /**
   * The unit words for this Homey's language. Homey translates labels but not
   * capability values, so a duration string has to be assembled with words we
   * look up ourselves, or a Norwegian "t" would show up in an English UI.
   */
  get _durationUnits() {
    return {
      hour: this.homey.__('units.hour'),
      minute: this.homey.__('units.minute')
    };
  }

  /** Calendar day in Homey's timezone, as Withings wants it: YYYY-MM-DD. */
  _ymd(epochMs) {
    return new Date(epochMs).toLocaleDateString('en-CA', {
      timeZone: this.homey.clock.getTimezone()
    });
  }

  /**
   * Fill bedtime, wake-up and last-night duration from Withings' own scoring.
   *
   * Without this the three capabilities stay blank until the device has lived
   * through a whole night, because they are otherwise only written when this
   * process observes the events itself. A freshly paired device therefore
   * looked broken even though nothing was wrong.
   *
   * Never starts the Flows for getting into or out of bed: this is history, not
   * something happening now. It does empty the bed when Withings has scored a
   * night that no bed-out arrived for.
   *
   * @param {object} [options]
   * @param {boolean} [options.announce] Starts the Flows for a night that is new here.
   * @param {number} [options.newerThanMs] For a look that only a newer night matters to.
   * @param {boolean} [options.byHand] Someone is waiting for the answer.
   * @returns {Promise<?{startMs: number, endMs: number, emptiedBed: boolean, left: boolean}>}
   *   The newest night Withings has scored, whether or not it was new here, and
   *   whether it was left for a later look.
   */
  async _backfillLastNight({ announce = false, newerThanMs = 0, byHand = false } = {}) {
    const now = Date.now();
    const from = this._ymd(now - 2 * 24 * 3600 * 1000);
    const to = this._ymd(now);

    const series = await this.api.getSleepSummary(from, to);
    const night = summariseLastNight(series, { skipWatch: this.getSetting('skip_watch_nights') === true });

    if (!night) {
      this.log('Backfill: Withings has no completed night to report yet.');
      return null;
    }

    // Homey only moves a capability's own timestamp when the value changes, so
    // a count that is 0 two nights running looks as if it stopped updating.
    // This says when the figures were last read, whether or not they moved.
    await this._showMoment('withings_data_fetched', now);

    // With someone in bed, as far as Homey knows, this night may have come before the
    // get-up that ended it, or be one that goes on. A later look takes it.
    const overMs = now - night.endMs;
    const early = night.completed
      ? !byHand && night.endMs > this._bedToldMs && overMs < GET_UP_LATE_MS
      : overMs < UNFINISHED_MS;
    if (early && this.getCapabilityValue('withings_in_bed') === true) {
      this._logRepeating('backfill-early', String(night.completed), `Backfill: a night ended ${Math.round(overMs / 60000)} min ago`
        + `${night.completed ? ', and the get-up may still be on its way' : ' as far as Withings knows yet'}. Left for a later look.`);
      return { ...night, left: true };
    }

    // The bed was left when it ended, which settles any doubt from before that. Also on
    // a mat that sends no bed events, or the message would stay there for good.
    if (night.completed) {
      await this._inTurn(async () => {
        const settled = await this._bedStatusKnown(night.endMs);
        // Whoever got in unheard may sleep on, as in a bed that a scored night empties, and
        // getting up is to start its Flows. The time out of bed stays as it is, since the
        // night may have been slept elsewhere, with a watch.
        if (settled && this.getCapabilityValue('withings_in_bed') === false) {
          await this.setStoreValue('missedBedOutMs', this.getStoreValue('stateSince')).catch(this.error);
        }
      });
    }

    // The stored value counts too: after a restart whose first fetch failed it is
    // the only record of which night is on display.
    const shownMs = this._summarySeenMs || Number(this.getStoreValue('summarySeenMs')) || 0;

    if (night.endMs < newerThanMs) {
      // The night already on display is still being revised by Withings for a
      // while after it first appears, so the hourly sweep refreshes its figures
      // here. Metrics only: bedtime, the Flow card and the announce stay put.
      if (night.endMs === shownMs) {
        await this._writeMetrics(night.metrics);
      }

      // Hit every hour by the sweep once a night is on display, and after a
      // bed-out until Withings scores it. Neither is worth a line each time.
      this._logRepeating(
        'backfill-waiting',
        String(night.endMs),
        'Backfill: the newest scored night is not newer than the one already shown, still waiting.'
      );
      return night;
    }

    // Stored as well, so that a restart whose first fetch fails does not let the
    // hourly sweep announce an old night as a new one.
    this._summarySeenMs = night.endMs;
    await this.setStoreValue('summarySeenMs', night.endMs).catch(this.error);

    // Never overwrite a value this session already learned from a live event;
    // that one is newer than anything a summary can offer.
    if (!this.getCapabilityValue('withings_bedtime')) {
      await this.setCapabilityValue('withings_bedtime', this._formatClock(night.startMs)).catch(this.error);
    }

    if (!this.getCapabilityValue('withings_wakeup_time')) {
      await this.setCapabilityValue('withings_wakeup_time', this._formatClock(night.endMs)).catch(this.error);
    }

    // The button also brings back the night that is shown already. That one must
    // not be announced again, end the wait for the next one, or take the place of
    // a night that has ended since and is not scored yet.
    const isNew = announce && night.endMs > shownMs;

    // A value below the shortest night is a brief stay an earlier version wrote
    // over the night, so it is as good as blank. What Withings itself has scored
    // is shown whatever its length, unless it is from before the night on display.
    const shown = this.getCapabilityValue('withings_last_sleep_duration');
    const replaces = isNew && night.endMs > (this._shownSinceMs || 0);
    if (replaces || !shown || !countsAsNight(shown, this.getSetting('min_night_minutes'))) {
      await this.setCapabilityValue('withings_last_sleep_duration', night.minutes).catch(this.error);
      await this.setCapabilityValue('withings_last_sleep_text', formatDuration(night.minutes, this._durationUnits)).catch(this.error);
    }

    await this._writeMetrics(night.metrics);

    this.log(`Backfill: last night was ${night.minutes} min, ${this._formatClock(night.startMs)} to ${this._formatClock(night.endMs)}`
      + `${night.completed ? '' : ', and is not complete yet'}.`);

    if (isNew) {
      const m = night.metrics || {};
      // Like score above, a metric Withings did not report reaches the Flow as 0.
      const metricTokens = Object.fromEntries(
        SLEEP_METRICS.map(metric => [metric.token, m[metric.key] ?? 0])
      );

      this.driver.summaryReadyTrigger.trigger(this, {
        minutes: night.minutes,
        readable: formatDuration(night.minutes, this._durationUnits) || '',
        score: m.sleepScore ?? 0,
        heart_rate: m.heartRate ?? 0,
        breathing_rate: m.breathingRate ?? 0,
        ...metricTokens
      }).catch(err => this.error('Summary trigger failed:', err.message));
    }

    // A night that ended after the state last changed means that the bed-out
    // happened while nobody was listening: a power cut, an outage, or a webhook
    // that never arrived. One that may still go on was left for later above.
    // Corrected silently, because the transition is history and replaying it as
    // live would run automations hours late.
    //
    // Not when something newer says that someone is in bed, even if that was no
    // change when it came. A power cut at the mat ends a night like that.
    let since = 0;
    let emptiedBed = false;
    await this._inTurn(async () => {
      since = Number(this.getStoreValue('stateSince')) || 0;
      const inBed = this.getCapabilityValue('withings_in_bed');
      emptiedBed = inBed === true && night.endMs > this._bedToldMs;
      if (emptiedBed) await this._setBedState(false, night.endMs, { silent: true });
    });

    if (emptiedBed) {
      const lateMinutes = Math.max(0, Math.round((Date.now() - night.endMs) / 60000));

      this.log('Backfill: Withings has scored a night since the last change, '
        + `corrected to out of bed (${lateMinutes} min after the fact).`);

      // Withings' own scoring is the better reading, and the value it replaces
      // is a brief get-up from earlier in the same night. Leaving it made the
      // device report a wake-up time older than its own bedtime, which reads
      // as "still asleep" to anyone looking at the tile. Written
      // unconditionally, unlike the blank-filling above: there the existing
      // value is the only one there is, here it is known to be stale.
      await this.setCapabilityValue('withings_wakeup_time', this._formatClock(night.endMs)).catch(this.error);

      // Proof that a notification was owed and never arrived. Silence alone
      // cannot tell a dead callback from a quiet night, and on a mat that
      // reports once a day the silence window is longer than the night it
      // would have to save. This is the signal that does not have to wait.
      await this.setStoreValue('missedBedOutMs', night.endMs).catch(this.error);

      this.driver.bedOutMissedTrigger.trigger(this, {
        clock: this._formatClock(night.endMs),
        late_minutes: lateMinutes
      }).catch(err => this.error('Missed bed-out trigger failed:', err.message));

      // Rebuild now rather than at the next regular check: the very next delivery
      // this pipe owes may be a return to bed.
      await this.renewSubscriptions().catch(err =>
        this.error('Renewal after a missed bed-out failed:', err.message));
    }

    // Out of bed, bedtime should be the start of the night that just ended, as
    // Withings scored it. A bed-in during the night has overwritten it with the
    // return to bed, so a 7 h night could show a bedtime only 4 h
    // before its wake-up time. Written here, after any reconciliation above, so
    // the state it reads is the corrected one.
    //
    // The duration follows for the same reason. A night slept in stretches too
    // short to count leaves the previous night on the tile, and this may be the
    // only pass that sees the new one: it is marked as seen above.
    //
    // A button or a Flow says that the bed is empty, not when it was left. So a
    // night in the stay that was put an end to is the one on display as well.
    const inBed = this.getCapabilityValue('withings_in_bed');
    const stay = this.getStoreValue('toldStay');
    const endedBeforeTold = Boolean(stay) && inBed === false && stay.endMs === since
      && night.endMs > stay.startMs;

    if (endedBeforeTold || summaryOwnsTiles({ inBed, endMs: night.endMs, stateSinceMs: since })) {
      await this.setCapabilityValue('withings_bedtime', this._formatClock(night.startMs)).catch(this.error);
      await this.setCapabilityValue('withings_wakeup_time', this._formatClock(night.endMs)).catch(this.error);
      await this.setCapabilityValue('withings_last_sleep_duration', night.minutes).catch(this.error);
      await this.setCapabilityValue('withings_last_sleep_text', formatDuration(night.minutes, this._durationUnits)).catch(this.error);
    }

    return { ...night, emptiedBed };
  }

  /** Local wall-clock time, in Homey's own timezone. */
  _formatClock(epochMs) {
    return new Date(epochMs).toLocaleTimeString('nb-NO', {
      timeZone: this.homey.clock.getTimezone(),
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  }

  /**
   * Date as well as time, in Homey's language: these tiles exist to reveal that
   * something stopped, and a bare "07:07" looks fresh on any day. The month is
   * spelled out because 05.06 is read differently from country to country.
   */
  _formatMoment(epochMs) {
    const i18n = this.homey.i18n;
    const language = (i18n && i18n.getLanguage()) || 'en';

    return new Date(epochMs).toLocaleString(`${language}-u-nu-latn`, {
      timeZone: this.homey.clock.getTimezone(),
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    });
  }

  /** Fill the trip count once, from the events already remembered. */
  async _seedBedTrips() {
    const shown = this.getCapabilityValue('withings_bed_trips');
    if (shown !== null && shown !== undefined) return;

    const trips = tripsFromEvents(this.getStoreValue('seenEvents'));
    if (trips !== null) await this.setCapabilityValue('withings_bed_trips', trips).catch(this.error);
  }

  /**
   * Show when something last happened; leave the tile blank if it never has.
   * Never throws: this runs in the path of a live bed event, and a tile that
   * cannot be drawn must not cost anyone the event itself.
   */
  async _showMoment(capability, epochMs) {
    const ms = Number(epochMs);
    if (!ms) return;

    try {
      await this.setCapabilityValue(capability, this._formatMoment(ms));
    } catch (err) {
      this.error(`Could not show ${capability}:`, err.message);
    }
  }

  /**
   * @param {boolean} inBed
   * @param {number} eventMs When Withings says it happened.
   * @param {object} [options]
   * @param {boolean} [options.silent] Updates state without firing Flows. Used for
   *   reconciliation after a restart or an outage: the state is real and must be
   *   corrected, but the transition already happened while Homey was not
   *   listening, and replaying it as a live event would run automations hours
   *   late, in the middle of the night.
   * @param {boolean} [options.repeated] For what says the same over and over while
   *   nothing happens.
   * @param {boolean} [options.fromMat] The mat felt it, which a button or a Flow did not.
   * @returns {Promise<boolean>} Whether this was a change that started Flows.
   */
  async _setBedState(inBed, eventMs = Date.now(), { silent = false, repeated = false, fromMat = false } = {}) {
    const unheard = this.getStoreValue('unheard');
    // An event is some time on its way, and may be the one that showed that the outage was over.
    await this._bedStatusKnown(eventMs, fromMat ? GAP_WORTH_TELLING_MS : 0);

    let previous = this.getCapabilityValue('withings_in_bed');
    await this.setCapabilityValue('withings_in_bed', inBed).catch(this.error);

    // Nobody can leave an empty bed. After an outage it was getting into it that went
    // unheard, and without this nothing would start in the morning either. Not at
    // once: a mat that has been without power as well may begin by saying how it is.
    //
    // The same goes for a bed that a scored night has emptied. Even a short power cut
    // ends the night at Withings, while whoever is in the bed sleeps on.
    const sinceMs = Number(this.getStoreValue('stateSince')) || eventMs;
    const emptied = this.getStoreValue('missedBedOutMs') === sinceMs ? { toMs: sinceMs } : null;
    const gap = unheard || emptied;
    if (fromMat && !inBed && previous === false && gap && eventMs - gap.toMs > SETTLING_MS) {
      this.log('Someone was in bed without Homey being told.');
      previous = null;
    }

    // Getting into bed again after that long means that the bed-out in between
    // was lost. It is a new night, and its Flows are to start.
    if (inBed && previous === true && !silent && !repeated && eventMs - sinceMs > NEW_NIGHT_MS) previous = false;

    // Nor can anyone get into a bed they are in. After an outage it was getting up that
    // went unheard, and a short stay is not scored, so no night has told of it.
    if (fromMat && inBed && previous === true && unheard && eventMs - unheard.toMs > SETTLING_MS) {
      previous = false;
      await this._rememberBedOut(unheard.toMs); // at the latest
    }

    // Before the silent branch: a return found after a restart is still a trip.
    // Only from a known empty bed, since a new device has no night behind it.
    if (inBed && previous !== true) {
      const trips = tripsAfterReturn({
        trips: this.getCapabilityValue('withings_bed_trips'),
        outMs: previous === false
          ? Math.max(Number(this.getStoreValue('lastBedOutMs')) || 0, Number(this.getStoreValue('stateSince')) || 0)
          : null,
        inMs: eventMs
      });
      await this.setCapabilityValue('withings_bed_trips', trips).catch(this.error);
    }

    if (previous === true && !inBed) await this._rememberBedOut(eventMs);

    if (silent && previous !== inBed) {
      this.log(`State reconciled to ${inBed ? 'in bed' : 'out of bed'} without firing Flows.`);
      await this.setCapabilityValue(inBed ? 'withings_bedtime' : 'withings_wakeup_time', this._formatClock(eventMs)).catch(this.error);
      await this.setStoreValue('stateSince', eventMs).catch(this.error);
      await this._updateDurations();
      return false;
    }

    if (previous === inBed) {
      // Same state, but the clock still moved.
      await this._updateDurations();
      return false;
    }

    // Anchor everything to Withings' own event time, not to when the webhook
    // happened to arrive. Delivery lag is small but real, and a replayed or
    // delayed notification would otherwise compute a nonsense duration.
    const clock = this._formatClock(eventMs);

    if (inBed) {
      await this.setCapabilityValue('withings_bedtime', clock).catch(this.error);
      this.log(`Bedtime: ${clock}`);
    } else {
      await this.setCapabilityValue('withings_wakeup_time', clock).catch(this.error);
      this.log(`Got up: ${clock}`);
    }

    // Withings has not scored the night yet; go looking for it shortly. A part of it that
    // ended with a power cut may be there already.
    if (!inBed) this._scheduleSummaryChase(Math.max(sinceMs, this._summarySeenMs || 0));

    // Leaving the bed completes a session worth keeping: one value per night
    // makes a readable Insights series, unlike the sawtooth of a live counter.
    if (previous === true && inBed === false) {
      const minutes = Math.max(0, Math.round((eventMs - sinceMs) / 60000));

      // A few minutes on the edge of the bed is a stay, not a night. The state,
      // the clock times and the Flows still follow it; only the last-night tile
      // is left alone, and a real night this rule misjudges is put right when
      // Withings scores it.
      if (countsAsNight(minutes, this.getSetting('min_night_minutes'))) {
        this._shownSinceMs = sinceMs;
        await this.setCapabilityValue('withings_last_sleep_duration', minutes).catch(this.error);
        await this.setCapabilityValue('withings_last_sleep_text', formatDuration(minutes, this._durationUnits)).catch(this.error);
        this.log(`Completed bed session: ${minutes} min`);
      } else {
        this.log(`Completed bed session: ${minutes} min, too short to count as a night.`);
      }
    }

    await this.setStoreValue('stateSince', eventMs).catch(this.error);
    await this._updateDurations();

    this._startBedFlows(inBed);
    return true;
  }

  _startBedFlows(inBed) {
    const trigger = inBed ? this.driver.bedInTrigger : this.driver.bedOutTrigger;
    trigger.trigger(this).catch(err => this.error('Trigger failed:', err));
  }

  /**
   * The user says whether the bed is occupied. Until a status left wrong by a
   * lost event is put right, the next event is no change and starts no Flows.
   *
   * Flows do start here, unlike when the app corrects itself in silence:
   * someone is standing by, and what those Flows should have done is usually
   * the reason for pressing the button.
   */
  async _correctBedState(inBed) {
    this.log(`Bed status set by hand to ${inBed ? 'in bed' : 'out of bed'}.`);

    let changed = false;
    await this._tell(async atMs => {
      if (this.getCapabilityValue('withings_in_bed') !== inBed && await this._takeBackPress(inBed)) {
        changed = true;
        return;
      }

      const tiles = OVERWRITTEN_TILES.map(id => [id, this.getCapabilityValue(id)]);
      const store = OVERWRITTEN_STORE.map(key => [key, this.getStoreValue(key) ?? null]);
      const known = this._bedKnowledge(atMs);
      changed = await this._setBedState(inBed, atMs);
      if (changed) await this.setStoreValue('lastPress', { atMs, tiles, store, known }).catch(this.error);
    });

    // An event never got here, so the subscription listing proves nothing.
    const done = `notice.${changed ? 'set' : 'already'}_${inBed ? 'in_bed' : 'out_of_bed'}`;
    this._report(this.homey.__(done), async () => [await this._reconnectByHand()])
      .catch(err => this.error('Could not report a correction:', err));
  }

  /**
   * For the Flow card, where a button or another sensor says whether the bed is
   * occupied. As with an event from Withings, Flows start only when that is a
   * change. The notifications are left alone: this can run every night, and an
   * event that comes while they are being rebuilt is lost.
   */
  async setBedStatus(inBed) {
    this.log(`Bed status set by a Flow to ${inBed ? 'in bed' : 'out of bed'}.`);
    await this._tell(async atMs => {
      // Also when it says the same as a button did: that press was right, then.
      await this.unsetStoreValue('lastPress').catch(this.error);
      await this._setBedState(inBed, atMs);
    });
  }

  /**
   * A button or a Flow says how the bed is right now.
   *
   * @param {(atMs: number) => Promise<void>} change
   */
  async _tell(change) {
    const atMs = Date.now();
    await this._inTurn(async () => {
      const startMs = Number(this.getStoreValue('stateSince')) || 0;
      await this.setStoreValue('toldMs', atMs).catch(this.error);
      await change(atMs);

      // Stored, since Withings scores the night later.
      if (this.getStoreValue('stateSince') === atMs && this.getCapabilityValue('withings_in_bed') === false) {
        await this.setStoreValue('toldStay', { startMs, endMs: atMs }).catch(this.error);
      }
    });
  }

  /**
   * When that was last done. What Withings knows from before it is old news,
   * however late it gets here: some mats are minutes behind.
   */
  get _toldMs() {
    return Number(this.getStoreValue('toldMs')) || 0;
  }

  /** The newest sign of how the bed is, also when it changed nothing. */
  get _bedToldMs() {
    return Math.max(
      Number(this.getStoreValue('stateSince')) || 0,
      Number(this.getStoreValue('lastEventMs')) || 0,
      this._toldMs,
      this._seenInBedMs || 0
    );
  }

  /**
   * The wrong button and then the right one: nobody left the bed, or got into it.
   * Everything goes back to what it was, or the mistake would count as a trip and
   * move the bedtime. The Flows start, since those for the wrong status did too.
   *
   * @returns {Promise<boolean>} False when there is no such press to take back.
   */
  async _takeBackPress(inBed) {
    const press = this.getStoreValue('lastPress');
    if (!press || Math.abs(Date.now() - press.atMs) > TAKE_BACK_MS) return false;
    if (new Map(press.tiles).get('withings_in_bed') !== inBed) return false;
    if (press.known !== this._bedKnowledge()) return false;
    // That long in bed means that a bed-out was lost. This is someone who uses
    // both buttons to get into bed anew.
    if (inBed && press.atMs - new Map(press.store).get('stateSince') > NEW_NIGHT_MS) return false;

    this.log('The press before this one is taken back.');
    await this._bedStatusKnown();
    for (const [id, value] of press.tiles) await this.setCapabilityValue(id, value).catch(this.error);
    for (const [key, value] of press.store) await this.setStoreValue(key, value).catch(this.error);
    await this._updateDurations();
    this._startBedFlows(inBed);
    return true;
  }

  /** Another value as soon as the status changes, or a bed event or a night comes in. */
  _bedKnowledge(stateSince = this.getStoreValue('stateSince')) {
    return [stateSince, this.getStoreValue('lastEventMs'), this.getStoreValue('summarySeenMs')].join();
  }

  /**
   * Everything that can be asked of Withings again, in one press. The night comes
   * first and on its own: one that Homey got no bed-out for rebuilds the
   * notifications too, and two rebuilds at once would get in each other's way.
   *
   * Pressed again while it is still at it, both presses wait for the same answer.
   */
  async _refresh() {
    this.log('Update from Withings requested by hand.');

    const update = async () => [...await this._nightByHand(), await this._reconnectByHand()];
    this._report(null, () => {
      this._refreshing = this._refreshing || update().finally(() => { this._refreshing = null; });
      return this._refreshing;
    }).catch(err => this.error('Could not report an update:', err));
  }

  /** Fetches the newest scored night, and says which one that was and what it changed. */
  async _nightByHand() {
    this.api.askForAllFigures();

    try {
      const night = await this._backfillLastNight({ announce: true, byHand: true });
      if (!night) return [this.homey.__('notice.no_night')];
      if (night.left) return [this.homey.__('notice.night_unfinished')];

      return [
        this.homey.__('notice.night', {
          from: this._formatMoment(night.startMs),
          to: this._formatMoment(night.endMs)
        }),
        night.emptiedBed ? this.homey.__('notice.bed_emptied') : null
      ];
    } catch (err) {
      this.error(`Could not fetch the night (status ${err.status ?? 'none'}).`);

      // Trying again does not help with a sign-in that has lapsed.
      const lapsed = err.status === 401 || err.status === 403;
      return [this.homey.__(lapsed ? 'error.reauthorize' : 'notice.night_failed')];
    }
  }

  /**
   * Rebuilds the notifications, and says how that went. Presses close together
   * share one attempt.
   *
   * @returns {Promise<?string>} Null without webhook config: there are none to rebuild.
   */
  async _reconnectByHand() {
    this._reconnecting = this._reconnecting
      || this._rebuildNotifications().finally(() => { this._reconnecting = null; });
    return this._reconnecting;
  }

  async _rebuildNotifications() {
    const { ok, problem } = await this._renewInTurn({ force: true });
    if (!ok) return problem;

    // A profile without a mat gets no notifications however well connected it is.
    await this._probeProfile();
    return this._profileProblem || this.homey.__('notice.connected');
  }

  /**
   * Only one of the two counters runs at a time; the other sits at zero. That
   * keeps each Insights graph about a single thing instead of interleaving two
   * unrelated stretches of time.
   */
  async _updateDurations() {
    const since = this.getStoreValue('stateSince');
    if (!since) return;

    const inBed = this.getCapabilityValue('withings_in_bed') === true;
    const minutes = Math.max(0, Math.floor((Date.now() - since) / 60000));

    await this.setCapabilityValue('withings_time_in_bed', inBed ? minutes : 0).catch(this.error);
    await this.setCapabilityValue('withings_time_out_of_bed', inBed ? 0 : minutes).catch(this.error);

    // The readable twin of each counter. The numbers stay authoritative for
    // Insights and Flow comparisons; these exist only to be read.
    await this.setCapabilityValue('withings_time_in_bed_text', formatDuration(inBed ? minutes : 0, this._durationUnits)).catch(this.error);
    await this.setCapabilityValue('withings_time_out_of_bed_text', formatDuration(inBed ? 0 : minutes, this._durationUnits)).catch(this.error);

    this._logRepeating(
      'durations',
      inBed ? 'in bed' : 'out of bed',
      `Durations: ${inBed ? 'in bed' : 'out of bed'} for ${minutes} min, ${this._sinceLastEvent()}.`
    );
  }

  /**
   * Asks the mat itself, through the one path the callback has nothing to do
   * with, whether a delivery has been dropped.
   *
   * Withings reports `last_session_date` for every device on the profile, and
   * the mat updates it by reporting in, not by the callback firing. So a mat
   * that reported minutes ago while this device has not accepted an event in
   * half a day is proof the pipe is dead, which is exactly the state the
   * subscription listing reports as healthy. Trusting the
   * listing alone can lose whole nights.
   *
   * Costs one request. A failure to reach Withings returns false: this is a
   * second opinion, and an unavailable second opinion must never be read as a
   * verdict.
   *
   * @returns {Promise<boolean>}
   */
  async _deliveryLooksBroken() {
    let reportedAtMs = null;

    try {
      const mats = sleepMonitors(await this.api.getDevices());

      // Highest wins. More than one mat on a profile is a guest bed or a
      // replaced unit, and the question is whether ANY of them reported.
      for (const mat of mats) {
        const ms = toMillis(mat.last_session_date);
        if (ms !== null && (reportedAtMs === null || ms > reportedAtMs)) reportedAtMs = ms;
      }
    } catch (err) {
      this.log(`Could not read the mat's own report, so the callback gets the benefit of the doubt: ${err.message}`);
      return false;
    }

    const broken = isDeliveryBroken({
      reportedAtMs,
      lastEventMs: Number(this.getStoreValue('lastEventMs')) || null,
      subscribedSinceMs: Number(this.getStoreValue('subscribedSinceMs')) || null,
      bedOccupied: this.getCapabilityValue('withings_in_bed') === true,
      nowMs: Date.now()
    });

    if (broken) {
      const age = Math.round((Date.now() - reportedAtMs) / 60000);
      this.log(`The mat reported to Withings ${age} min ago, but no bed event has arrived here `
        + `in ${this._sinceLastEvent()}. Two sources disagree, so the subscription listing is wrong.`);
    }

    return broken;
  }

  /**
   * Verifies the bed-in and bed-out subscriptions still exist at Withings and
   * recreates any that vanished. This is the whole point of the app: the
   * official integration subscribes once at pair time and never checks again.
   *
   * One at a time: a subscription that is revoked to be rebuilt looks lost to
   * another renewal, and two rebuilds undo each other's work.
   *
   * @param {{force?: boolean}} [options] `force` also rebuilds what is listed.
   * @returns {Promise<boolean>} Whether both subscriptions are in place.
   */
  async renewSubscriptions(options) {
    return (await this._renewInTurn(options)).ok;
  }

  /** The same, with the reason when it did not work out. */
  _renewInTurn(options) {
    return this._inRenewalTurn(async () => ({ ok: await this._renew(options), problem: this._renewalProblem }));
  }

  _inRenewalTurn(work) {
    const done = (this._renewalTurn || Promise.resolve()).then(work);
    this._renewalTurn = done.catch(() => {});
    return done;
  }

  async _renew({ force: requested = false } = {}) {
    if (this._stopped) return false;
    this._renewalProblem = null;

    // A rebuild that failed halfway, or was asked for while nothing could be
    // reached. The listing is no proof now either, so the next attempt rebuilds.
    const owed = Boolean(this.getStoreValue('rebuildOwed'));
    if (requested && !owed) await this.setStoreValue('rebuildOwed', true).catch(this.error);

    // Whoever asks for this has seen something go wrong. The last message to get here
    // can be minutes old, and Withings says that all is well whether they do or not.
    if (requested && this.webhookUrl && !await this.homey.app.webhookGetsThrough()) this._webhookUrl = null;

    // Setting up the webhook needs the internet, and the attempt at startup may
    // have come before the router did. Without this, nothing tried again until
    // the app was restarted.
    const wasDeaf = !this.webhookUrl;
    if (wasDeaf) await this._setupWebhook();

    if (!this.webhookUrl) {
      await this.setCapabilityValue('withings_subscription_ok', false).catch(this.error);
      if (this.homey.app.hasWebhookConfig) {
        this._renewalProblem = this.homey.__('error.not_listening');
        if (this._silentTooLong) await this._warn(this._renewalProblem);
        this._scheduleReconnect(WEBHOOK_RETRY_MS);
      }
      return false;
    }

    // They were in place before the outage, and Withings keeps them through it. It is asked
    // in some minutes: after an outage at Homey's cloud, everyone gets here at once.
    if (wasDeaf && this._subscribedMs && !requested && !owed) {
      this._cancelReconnect();
      this._scheduleReconnect([Math.random() * CATCH_UP_MS]);
      await this.setCapabilityValue('withings_subscription_ok', true).catch(this.error);
      await this._warn(null);
      return true;
    }

    // A dead-but-listed subscription announces itself two ways, and only one
    // of them is proof. A night Withings scored that produced no bed-out here
    // means a delivery was dropped; silence past the trusted window only means
    // nobody has slept on the mat, which on this hardware is also what a
    // holiday looks like. Rebuilding is the only repair for either. Decided
    // before the call so the log says which kind of renewal this was even when
    // the call then fails.
    // An explicit request always rebuilds. The spacing rule below exists to
    // stop the regular check from spending calls on a mat that is simply
    // unplugged; it has no business overruling someone who has just pressed
    // the button that asks for exactly this repair, and silently doing nothing
    // is the worst answer a repair button can give.
    const missedEventMs = Number(this.getStoreValue('missedBedOutMs')) || null;
    const lastForcedMs = Number(this.getStoreValue('lastForcedMs')) || null;
    const lastEventMs = Number(this.getStoreValue('lastEventMs')) || null;

    let force = requested || owed || shouldForceResubscribe({
      lastEventMs,
      lastForcedMs,
      missedEventMs,
      nowMs: Date.now(),
      trustedMs: WEBHOOK_TRUSTED_MS
    });

    let disagreed = false;
    // Second source, and the one that catches the fault before a night is
    // lost rather than after. The listing cannot be trusted and
    // silence is weak, but the mat reports to Withings over a path the
    // callback plays no part in, so the two can be made to disagree. Asked at
    // most every six hours, only when the bed is empty and no event has come for
    // two hours, and only when nothing has already decided to rebuild. Nor after
    // a rebuild that no bed event has followed: a mat reports now and then with
    // nobody in bed too, and would have them rebuilt all through a holiday.
    const secondOpinionDue = Date.now() - (this._secondOpinionMs || 0) >= SECOND_OPINION_MS;
    const rebuiltLately = lastForcedMs > lastEventMs && Date.now() - lastForcedMs < WEBHOOK_TRUSTED_MS;
    if (!force && secondOpinionDue && !rebuiltLately && deliveryCheckWorthwhile({
      bedOccupied: this.getCapabilityValue('withings_in_bed') === true,
      lastEventMs,
      subscribedSinceMs: Number(this.getStoreValue('subscribedSinceMs')) || null,
      nowMs: Date.now()
    })) {
      this._secondOpinionMs = Date.now();
      disagreed = await this._deliveryLooksBroken();
      if (disagreed) force = true;
    }

    if (force) {
      const proven = Boolean(missedEventMs) && (!lastForcedMs || missedEventMs > lastForcedMs);

      if (requested) {
        this.log('Rebuild requested by hand. Revoking and resubscribing the bed categories.');
      } else if (owed) {
        this.log('The last rebuild did not finish. Revoking and resubscribing the bed categories.');
      } else if (disagreed) {
        this.log('The mat is reporting to Withings while nothing reaches this device. '
          + 'That is a dropped delivery, not a quiet bed: rebuilding the bed subscriptions.');
      } else if (proven) {
        // Says which evidence it acted on, because the two are worth very
        // different amounts when reading a log after the fact.
        this.log('Withings scored a night this device never got a bed-out for. '
          + 'The callback dropped a delivery, so the listing is worthless: '
          + 'rebuilding the bed subscriptions.');
      } else {
        this.log(`Webhook silent beyond the trusted window (${this._sinceLastEvent()}). `
          + 'Rebuilding the bed subscriptions instead of trusting the listing.');
      }

      await this.setStoreValue('rebuildOwed', true).catch(this.error);
    }

    try {
      const missing = await this.api.ensureSubscriptions(
        this.webhookUrl, WithingsApi.BED_APPLIS, { force });
      const wasOk = this.getCapabilityValue('withings_subscription_ok');

      // Recorded only on success. A rebuild that threw leaves the category
      // missing, which the next ordinary renewal repairs on its own, so it
      // must not consume the window that spaces these out.
      if (force) {
        await this.setStoreValue('lastForcedMs', Date.now()).catch(this.error);
        await this.unsetStoreValue('rebuildOwed').catch(this.error);
      }

      // A device that has never accepted a bed event has nothing for the
      // two-source check to measure against, which is the worst case of all:
      // a subscription that has never once delivered. This is that baseline.
      if (!Number(this.getStoreValue('subscribedSinceMs'))) {
        await this.setStoreValue('subscribedSinceMs', Date.now()).catch(this.error);
      }

      this._cancelReconnect();
      this._subscribedMs = Date.now();
      this._remindedMs = 0;
      await this.setCapabilityValue('withings_subscription_ok', true).catch(this.error);
      await this._warn(null);
      await this.setAvailable().catch(this.error);

      if (!missing.length) this.log('Both bed subscriptions are in place at Withings.');
      else {
        this.log(`Recreated subscriptions for appli: ${missing.join(', ')}`);

        // Only alert if we had previously confirmed a healthy subscription;
        // creating them for the first time is not a fault. One that was listed
        // when it was rebuilt is not among these: whether it was really lost is
        // exactly what we could not find out, and reporting it as lost would
        // turn every quiet spell away from home into an alert. Nor is one that
        // this app revoked itself, just before it was stopped.
        if (wasOk === true && !owed) {
          this.driver.subscriptionLostTrigger.trigger(this).catch(this.error);
        }
      }

      return true;
    } catch (err) {
      this.error(`Subscription renewal failed (status ${err.status ?? 'none'}).`);

      // A lost subscription is a degraded service, not a dead device. Only an
      // authorization that cannot be repaired without the user makes the device
      // genuinely unusable.
      const needsReauth = err.status === 401 || err.status === 403;
      this._renewalProblem = this.homey.__(needsReauth ? 'error.reauthorize' : 'error.subscription_degraded');

      // No answer is no news, unless this was a rebuild: one that failed halfway has
      // left them revoked.
      const trusted = !needsReauth && !force && !err.unsubscribed
        && Date.now() - (this._subscribedMs || 0) < SUBSCRIPTIONS_TRUSTED_MS;
      if (!trusted) this._subscribedMs = 0;
      await this.setCapabilityValue('withings_subscription_ok', trusted).catch(this.error);

      if (needsReauth) {
        // An earlier fault may have planned another attempt, and told about it.
        this._cancelReconnect();
        await this._warn(null);
        await this.setUnavailable(this._renewalProblem).catch(this.error);

        if (Date.now() - (this._remindedMs || 0) >= SIGN_IN_REMINDER_MS) {
          this._remindedMs = Date.now();
          this.driver.reauthorizeTrigger.trigger(this).catch(e => this.error('Reauth trigger failed:', e.message));
        }
      } else {
        // Trying again helps here, unlike with an authorization only the user
        // can renew. The regular check can be an hour away.
        this._scheduleReconnect(WITHINGS_RETRY_MS);
        await this._warn(trusted ? null : this._renewalProblem);
        await this.setAvailable().catch(this.error);
      }

      return false;
    }
  }

  /** Plans one more attempt, waiting longer as they fail. Never more than one. */
  _scheduleReconnect(waitsMs) {
    if (this._stopped || this._reconnectTimer) return;

    const attempt = this._reconnectAttempts || 0;
    const delayMs = waitsMs[Math.min(attempt, waitsMs.length - 1)];
    this._reconnectAttempts = attempt + 1;
    this._logRepeating('reconnect', String(delayMs), `Looking at the notifications again in ${Math.round(delayMs / 1000)}s.`);

    this._reconnectTimer = this.homey.setTimeout(() => {
      this._reconnectTimer = null;
      this.renewSubscriptions().catch(err => this.error('Reconnect failed:', err));
    }, delayMs);
  }

  _cancelReconnect() {
    if (this._reconnectTimer) this.homey.clearTimeout(this._reconnectTimer);
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
  }

  async _poll() {
    // One in flight at a time. A slow request used to let the next interval
    // start another, and a stalled network turned a one-minute poll into a
    // growing pile of open calls against the same account.
    if (this._polling) {
      this.log('Poll skipped, the previous one is still running.');
      return;
    }

    const lastEventMs = Number(this.getStoreValue('lastEventMs')) || null;

    if (!shouldPoll({
      webhookConfigured: this.homey.app.hasWebhookConfig,
      hasWebhook: Boolean(this.webhookUrl),
      reconciled: Boolean(this._reconciled) || this._polls >= FIRST_POLLS,
      lastEventMs,
      foundData: Boolean(this._polledEndMs) && !(this._failedPolls >= FIRST_POLLS),
      lastPollMs: this._polledMs || 0,
      nowMs: Date.now(),
      trustedMs: WEBHOOK_TRUSTED_MS,
      quietMs: POLL_QUIET_MS
    })) {
      this._logRepeating('poll', 'skipped', `Poll skipped, ${this._sinceLastEvent()}.`);
      return;
    }

    this._polling = true;
    this._polledMs = Date.now();
    this._polls = (this._polls || 0) + 1;

    const now = Math.floor(Date.now() / 1000);
    const window = BED_WINDOW_SECONDS;

    try {
      const series = await this.api.getSleepSeries(now - window * 2, now);
      this._failedPolls = 0;

      // The first poll after start is reconciliation, not a live observation:
      // whatever it finds happened before this process was listening. Later
      // polls are the live source for installations without a webhook.
      const silent = !this._reconciled;

      await this._inTurn(async () => {
        let inBed = deriveBedState(series, now, window);
        const latestEndMs = Math.max(0, ...series.map(entry => Number(entry && entry.enddate) || 0)) * 1000;

        // A change takes two looks to tell, also after a start. Data that has ended but
        // still moves on is from someone in bed, on a mat that is minutes behind. Recent
        // data that does not move on can be from someone who has just left.
        const earlierEndMs = this._polledEndMs;
        this._polledEndMs = latestEndMs;
        const movesOn = latestEndMs > earlierEndMs;

        // A mat may hold its data back for half an hour with someone in the bed, and send
        // the rest when they get up. So where bed events come in, only data that moves on
        // with the clock counts, not what leaps, and it never says that the bed is empty:
        // the scored night does. Without them it is all there is, and is taken at its word.
        const hasEvents = Date.now() - (Number(this.getStoreValue('lastEventMs')) || 0) < WEBHOOK_TRUSTED_MS;
        const sure = inBed === null || (hasEvents
          ? inBed && movesOn && latestEndMs - earlierEndMs <= 2 * POLL_MS
          : inBed === this.getCapabilityValue('withings_in_bed') || (inBed ? movesOn : latestEndMs === earlierEndMs));
        this._reconciled = this._reconciled || sure || (!inBed && earlierEndMs !== undefined);
        if (!sure) inBed = null;

        // Sleep data that ends when the bed was left is recent, but it is not
        // someone in bed. A restart just after getting up used to read it as a
        // return, and nothing would correct that until the next night.
        if (inBed && latestEndMs <= (Number(this.getStoreValue('lastBedOutMs')) || 0)) inBed = null;

        // Nor does data from before a button or a Flow said how the bed is change
        // anything. Whoever says that it is empty may be on the way out of it.
        const gettingUpMs = this.getCapabilityValue('withings_in_bed') === false ? window * 1000 : 0;
        if (latestEndMs <= this._toldMs + gettingUpMs) inBed = null;

        // And "empty" is no news when the status says so already. It would only put an end
        // to the doubt after an outage, while someone may be in it on a mat that is behind.
        if (inBed === false && this.getCapabilityValue('withings_in_bed') === false) inBed = null;

        // The one line that shows whether polling sees anything at all: without
        // it a silent webhook and an empty sleep series look identical.
        const verdict = inBed === null ? 'nothing certain, state left as is' : `bed ${inBed ? 'occupied' : 'empty'}`;
        this._logRepeating(
          'poll',
          `${series.length}:${verdict}`,
          `Poll: ${series.length} series entr${series.length === 1 ? 'y' : 'ies'} in the last ${window * 2}s, ${verdict}.`
        );

        // Only a definite reading may move the state. An absent series says
        // nothing about the bed, and the webhook may know better.
        if (inBed !== null) {
          await this._setBedState(inBed, Date.now(), { silent, repeated: true });
          // A night that ends with this data is the one they have just got up from.
          if (inBed) this._seenInBedMs = latestEndMs - window * 1000;
        }
      });
      await this.setAvailable().catch(this.error);
    } catch (err) {
      // A token issued before user.activity was requested cannot read the
      // sleep series. Retrying every interval would only repeat the error, so
      // stop polling and say what would fix it.
      if (err.status === 403) {
        this.log('Polling disabled: the token lacks user.activity. Re-pair the device to enable the polling fallback.');
        if (this._pollTimer) this.homey.clearInterval(this._pollTimer);
        this._pollTimer = null;
        return;
      }

      // A failed request says nothing about the bed, so the state is left
      // exactly as it was. Status only: the message can carry a URL with
      // identifiers in it.
      this.error(`Poll failed (status ${err.status ?? 'none'}).`);
      this._failedPolls = (this._failedPolls || 0) + 1;
    } finally {
      this._polling = false;
    }
  }

  _startTimers() {
    // Removed while it was starting.
    if (this._stopped) return;

    // Polling runs alongside the webhook, not instead of it.
    //
    // A configured webhook is not the same as a delivering one: subscriptions
    // can be active at Withings while callbacks carry nothing, and then a
    // webhook-only device sits frozen with no way to notice. Both paths feed
    // the same state, and the transition guard means whichever arrives second
    // changes nothing, so the cost is API calls rather than duplicate Flows.
    this._pollTimer = this.homey.setInterval(() => this._poll(), POLL_MS);
    this.log(this.homey.app.hasWebhookConfig
      ? 'Live sleep data is a safety net behind the webhook.'
      : `Polling for live sleep data every ${POLL_MS / 1000}s.`);

    this._renewTimer = this.homey.setInterval(
      () => this.renewSubscriptions()
        .then(() => (this._profileProblem ? this._probeProfile() : null))
        .catch(err => this.error(err)),
      RENEW_MS
    );

    // The counters advance on their own between webhooks.
    this._durationTimer = this.homey.setInterval(
      () => this._updateDurations().catch(err => this.error(err)),
      60 * 1000
    );

    // Until now a scored night was only fetched at startup, after a bed-out
    // event, or by hand. A mat that uploads through the phone app rather than
    // over its own Wi-Fi delivers no bed events at all, so for those users the
    // only automatic attempt was the one at startup, which normally happens
    // long before Withings has scored the night. The night then never arrived,
    // even though the app could have had it for the asking.
    this._summaryTimer = this.homey.setInterval(() => {
      // Not in the first hour: no night has come of that stay yet, and the one before it
      // would be taken as seen while its times cannot be shown.
      const stayMs = Date.now() - this.getStoreValue('stateSince');
      const soon = this.getCapabilityValue('withings_in_bed') === true
        && stayMs > SUMMARY_SWEEP_MS && stayMs < STAY_LIMIT_MS;
      // Now, when the next time would be too late. The timer itself can be a little early.
      const due = Date.now() - (this._sweptMs || 0) > SUMMARY_SWEEP_MS - SUMMARY_SWEEP_SOON_MS + 60 * 1000;
      if (soon || due) this._sweepForNewNight();
    }, SUMMARY_SWEEP_SOON_MS);
  }

  _stopTimers() {
    if (this._pollTimer) this.homey.clearInterval(this._pollTimer);
    if (this._renewTimer) this.homey.clearInterval(this._renewTimer);
    if (this._durationTimer) this.homey.clearInterval(this._durationTimer);
    if (this._summaryTimer) this.homey.clearInterval(this._summaryTimer);
    if (this._noticeTimer) this.homey.clearTimeout(this._noticeTimer);
    if (this._catchUpTimer) this.homey.clearTimeout(this._catchUpTimer);
    if (this._startedTimer) this.homey.clearTimeout(this._startedTimer);
    if (this._bedOutTimer) this.homey.clearTimeout(this._bedOutTimer);
    for (const timer of this._chaseTimers || []) this.homey.clearTimeout(timer);
    this._chaseTimers = [];

    this._pollTimer = null;
    this._renewTimer = null;
    this._durationTimer = null;
    this._summaryTimer = null;
    this._noticeTimer = null;
    this._catchUpTimer = null;
    this._startedTimer = null;
    this._bedOutTimer = null;
  }

  async onUninit() {
    this._stopped = true;
    this._cancelReconnect();
    this._stopTimers();
    this.homey.app.unsubscribeWebhook(this);
  }

  async onDeleted() {
    this._stopped = true;
    this._cancelReconnect();
    this._stopTimers();

    // Stop listening, but leave the shared webhook to the app: unregistering
    // it here used to cut off every other mat on this Homey.
    this.homey.app.unsubscribeWebhook(this);

    // The callback URL carries the Homey id, not the device id, so every Sleep
    // device on this Homey subscribes with the same string. Revoking it while
    // another device still relies on it would silently stop that device from
    // receiving bed events, and nothing would report the cause.
    const siblings = this.driver.getDevices().filter(device => device !== this);

    if (!this.homey.app.hasWebhookConfig) return;

    if (siblings.length > 0) {
      this.log(`Leaving the Withings subscription in place: ${siblings.length} other device(s) share this callback.`);
      return;
    }

    // Last one out. Leave Withings tidy so a re-pair starts from a clean slate. Also
    // during an outage at Homey's cloud, when this device has no webhook of its own.
    const url = await this.homey.app.webhookUrl().catch(() => null);
    if (!url) return;
    for (const appli of WithingsApi.BED_APPLIS) {
      await this.api.revoke(url, appli).catch(err =>
        this.error(`Revoke appli ${appli} failed (status ${err.status ?? 'none'}).`));
    }
  }
}

module.exports = SleepAnalyzerDevice;
