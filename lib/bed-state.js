'use strict';

const { WithingsApi } = require('./withings-api');
const { SLEEP_METRICS } = require('./sleep-metrics');

const { BED_IN, BED_OUT } = WithingsApi.APPLI;

/**
 * The fields of a form-encoded message. Depending on how the webhook layer handles
 * that content type it arrives already parsed or as a raw string.
 */
function payloadFields(payload) {
  if (typeof payload === 'string') return Object.fromEntries(new URLSearchParams(payload));
  return payload && typeof payload === 'object' ? payload : {};
}

/**
 * Withings posts notifications as form-encoded fields. Everything arrives as a
 * string, and only `appli` distinguishes getting in from getting out.
 *
 * @param {object} body Parsed request body.
 * @returns {?{userId: string, appli: number, inBed: boolean, date: ?number}}
 *   Null when the payload is not a bed event.
 */
function parseNotification(body) {
  const fields = payloadFields(body);
  const appli = Number(fields.appli);
  if (appli !== BED_IN && appli !== BED_OUT) return null;

  const userId = fields.userid === undefined ? null : String(fields.userid);
  if (!userId) return null;

  // Real bed events carry `date`; the documented sample payloads use
  // startdate/enddate. Accept whichever is present.
  const date = Number(fields.date ?? fields.startdate ?? fields.enddate);

  return {
    userId,
    appli,
    deviceId: fields.deviceid ? String(fields.deviceid) : null,
    inBed: appli === BED_IN,
    date: Number.isFinite(date) && date > 0 ? date : null
  };
}

/**
 * Polling fallback for when no cloud webhook is configured.
 *
 * The mat only produces sleep series while someone is on it, so a series entry
 * that is still being extended means the bed is occupied. Anything older than
 * `freshnessSeconds` is treated as an empty bed.
 *
 * @param {Array<{startdate: number, enddate: number}>} series
 * @param {number} nowSeconds Unix seconds.
 * @param {number} freshnessSeconds How recent an entry must be to count.
 * @returns {boolean}
 */
function deriveBedState(series, nowSeconds, freshnessSeconds = 300) {
  // No data is not the same as an empty bed. The mat only produces a series
  // while someone is on it, but it also produces nothing when Withings has not
  // scored anything yet, or when the account has gone quiet. Returning false
  // here would let a poll assert "out of bed" every minute and overwrite a
  // webhook that correctly said otherwise. Null means: leave the state alone.
  if (!Array.isArray(series) || series.length === 0) return null;

  const latestEnd = series.reduce((max, entry) => {
    const end = Number(entry && entry.enddate);
    return Number.isFinite(end) && end > max ? end : max;
  }, 0);

  if (latestEnd === 0) return null;

  return nowSeconds - latestEnd <= freshnessSeconds;
}

/**
 * When the app last ran, read off the counter it updates every minute. Good to
 * the minute, and it saves writing a timestamp to storage all day long. Not
 * held against the clock, which can be behind until a power cut is over.
 *
 * @param {object} state
 * @param {?number} state.stateSinceMs When the bed status last changed.
 * @param {?boolean} state.inBed Which of the two counters was running.
 * @param {?number} state.minutesInBed
 * @param {?number} state.minutesOutOfBed
 * @returns {?number} Null when nothing is known.
 */
function lastAliveMs({ stateSinceMs, inBed, minutesInBed, minutesOutOfBed }) {
  const since = Number(stateSinceMs) || 0;
  const minutes = inBed === true ? minutesInBed : minutesOutOfBed;
  if (!since || !Number.isFinite(minutes)) return null;

  return since + minutes * 60000;
}

/**
 * A stable identity for one physical bed event.
 *
 * Withings retries a callback until it is acknowledged, so the same event can
 * arrive several times. Identity is derived from what the payload actually
 * carries rather than from arrival time, so a retry an hour later is still
 * recognised as the same event. Events without a timestamp cannot be told
 * apart this way and are deliberately given a null key: they fall back to the
 * state-transition guard instead of being deduped wrongly.
 */
function eventKey(event) {
  if (!event || !event.date) return null;
  return `${event.appli}:${event.userId}:${event.deviceId || '-'}:${event.date}`;
}

const MAX_SEEN_EVENTS = 20;

/**
 * Decide whether a bed event should be acted on.
 *
 * Two independent guards, because they catch different failures:
 *
 *   - `duplicate`: this exact event has been handled before. Withings retried.
 *   - `stale`: an older event arrived after a newer one. Network reordering.
 *     Letting it through would put a Bed in from 22:00 on top of a Bed out
 *     from 06:00 and report the bed as occupied all day.
 *
 * Equal timestamps are accepted: two events can legitimately share a second,
 * and the duplicate guard already covers a true repeat.
 *
 * @param {object} event Parsed notification.
 * @param {{seen: string[], lastEventMs: ?number}} state
 * @returns {{accept: boolean, reason: ?string, key: ?string}}
 */
function shouldAcceptEvent(event, { seen = [], lastEventMs = null } = {}) {
  const key = eventKey(event);

  if (key && seen.includes(key)) {
    return { accept: false, reason: 'duplicate', key };
  }

  const eventMs = event && event.date ? event.date * 1000 : null;
  if (eventMs !== null && lastEventMs !== null && eventMs < lastEventMs) {
    return { accept: false, reason: 'stale', key };
  }

  return { accept: true, reason: null, key };
}

/** Append a key to the bounded dedupe list, newest last. */
function rememberEvent(key, seen = []) {
  if (!key) return seen.slice(-MAX_SEEN_EVENTS);
  return [...seen.filter(k => k !== key), key].slice(-MAX_SEEN_EVENTS);
}

/**
 * The numbers this app shows from a scored night: sleep score, heart and
 * breathing rate, and the stage, efficiency and count metrics in SLEEP_METRICS.
 *
 * Every field is optional: Withings omits what the mat did not measure, and a
 * missing value must stay missing rather than becoming zero, which would read
 * as a measured resting pulse of nothing.
 *
 * Snoring was removed in 1.6.1. Withings answers 0 rather than omitting it for
 * mats without snoring detection, so the app could not tell "did not snore"
 * from "never measured", and displayed the first while meaning the second.
 *
 * @param {?object} data The `data` object of a summary entry.
 */
function readMetrics(data) {
  const num = value => {
    // Guarded before Number(), which turns null and '' into 0 and would
    // present a measurement that was never taken as a reading of zero.
    if (value === null || value === undefined || value === '') return null;

    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  const d = data || {};

  const metrics = {
    sleepScore: num(d.sleep_score),
    heartRate: num(d.hr_average),
    breathingRate: num(d.rr_average)
  };

  for (const metric of SLEEP_METRICS) {
    const n = num(d[metric.field]);
    metrics[metric.key] = n === null ? null : metric.convert(n);
  }

  return metrics;
}

/** What Withings calls the source of a night: 16 for a watch, 32 for a sleep mat. */
const WATCH_MODEL = 16;

/**
 * Pick the most recent night out of a getsummary response.
 *
 * Withings returns one entry per night, oldest first, but a request spanning
 * two calendar days can also return a nap, and an entry whose scoring is not
 * finished can be missing enddate. Choose by latest enddate rather than by
 * position, and reject anything that is not a usable interval: a caller that
 * gets null leaves the capabilities untouched, which is the honest outcome
 * when there is nothing to show.
 *
 * @param {Array<{startdate: number, enddate: number}>} series
 * @param {object} [options]
 * @param {boolean} [options.skipWatch] Leave out nights that a watch has recorded.
 * @returns {?{startMs: number, endMs: number, minutes: number, completed: boolean}}
 */
function summariseLastNight(series, { skipWatch = false } = {}) {
  if (!Array.isArray(series) || series.length === 0) return null;

  const usable = series.filter(entry => {
    if (skipWatch && Number(entry && entry.model) === WATCH_MODEL) return false;
    const start = Number(entry && entry.startdate);
    const end = Number(entry && entry.enddate);
    return Number.isFinite(start) && Number.isFinite(end) && end > start;
  });

  if (usable.length === 0) return null;

  const latest = usable.reduce((best, entry) =>
    Number(entry.enddate) > Number(best.enddate) ? entry : best);

  const startMs = Number(latest.startdate) * 1000;
  const endMs = Number(latest.enddate) * 1000;

  return {
    startMs,
    endMs,
    minutes: Math.round((endMs - startMs) / 60000),
    completed: latest.completed !== false,
    metrics: readMetrics(latest.data)
  };
}

/**
 * Minutes as something a person reads at a glance: "7 h 7 min".
 *
 * Homey does not translate capability values, so the caller passes the unit
 * words it looked up for this Homey's language. Below an hour the hour part is
 * dropped entirely, and a whole number of hours drops the minutes, because
 * "2 h 0 min" reads worse than "2 h".
 *
 * @param {?number} minutes
 * @param {{hour?: string, minute?: string}} [units] Defaults are the neutral
 *   abbreviations, so a caller without a translator still gets sane output.
 * @returns {?string} Null when there is nothing to show, so the caller can
 *   leave the capability blank rather than displaying a fake zero.
 */
function formatDuration(minutes, { hour = 'h', minute = 'min' } = {}) {
  // Checked before Number(), which turns null and '' into 0 and would report
  // "0 min" for a value that was never measured.
  if (minutes === null || minutes === undefined || minutes === '') return null;

  const total = Number(minutes);
  if (!Number.isFinite(total) || total < 0) return null;

  const hours = Math.floor(total / 60);
  const rest = Math.round(total % 60);

  if (hours === 0) return `${rest} ${minute}`;
  if (rest === 0) return `${hours} ${hour}`;
  return `${hours} ${hour} ${rest} ${minute}`;
}

/**
 * Whether a scheduled poll should spend a request on Withings.
 *
 * Polling is a safety net behind the webhook, and on this hardware it has
 * never caught anything the webhook did not: the raw sleep series is not
 * published in near real time, so a poll during an occupied bed reads empty.
 * At one request a minute per device it is also the overwhelming majority of
 * an installation's API traffic, which is what runs an application into
 * Withings' rate limit long before it runs out of users.
 *
 * So it stays, but only where it can help. Nothing is asked when the webhook has
 * proved itself by delivering an accepted bed event recently. Without that, an
 * empty answer makes the next question wait: nobody may be there for weeks. An
 * answer with data is followed every minute, or the end of it would be missed.
 * The first poll after a start or an outage is reconciliation rather than
 * observation, and always runs.
 *
 * @param {object} state
 * @param {boolean} state.webhookConfigured Without one, live data is all there is,
 *   and it is asked for with the user's own Withings application.
 * @param {boolean} state.hasWebhook Whether the webhook is set up right now.
 * @param {boolean} state.reconciled Whether the startup poll has already run.
 * @param {?number} state.lastEventMs When a bed event was last accepted.
 * @param {boolean} state.foundData Whether the last poll returned any sleep data.
 * @param {number} state.lastPollMs
 * @param {number} state.nowMs
 * @param {number} state.trustedMs How long an event vouches for the webhook.
 * @param {number} state.quietMs How long to wait after an empty answer.
 * @returns {boolean}
 */
function shouldPoll({
  webhookConfigured, hasWebhook, reconciled, lastEventMs, foundData, lastPollMs, nowMs, trustedMs, quietMs
}) {
  if (!webhookConfigured || !reconciled) return true;

  // Silence outlasting the window is the webhook failing quietly, which is the
  // one case the safety net exists for. A day and a bit covers a normal night
  // plus a long evening, so an ordinary waking day never trips it.
  if (hasWebhook && lastEventMs && nowMs - lastEventMs < trustedMs) return false;

  return foundData || nowMs - lastPollMs >= quietMs;
}

/**
 * Whether a renewal should tear the bed subscriptions down and rebuild them.
 *
 * Withings lists a subscription whether or not it still delivers to it, so a
 * callback pipe that died quietly looks identical to a healthy one from the
 * outside. `ensureSubscriptions` only creates what is missing, which means a
 * listed-but-dead subscription is never repaired, and the renewal reports
 * success forever while no bed event ever arrives again.
 *
 * There are two kinds of evidence, and they are not equally good.
 *
 * The first is proof. Withings scoring a completed night that this device
 * never received a bed-out for means a notification was owed and never
 * arrived, whatever the listing claims. `missedEventMs` carries when that
 * night ended, and it forces a rebuild immediately: nothing is gained by
 * waiting, and the next bed event due is the one tonight.
 *
 * The second is silence, which is far weaker. Once no bed event has been
 * accepted for longer than an event vouches for the webhook, the listing has
 * stopped being evidence of anything, and recreating it is the one action
 * that can tell a dead pipe from a quiet one. On a device that reports one
 * night per day that window is longer than a night, so silence alone cannot
 * save the night it is measuring. It is the backstop for a mat nobody has
 * slept on, not the main detector.
 *
 * Recreating costs a revoke and a subscribe per category, so it is spaced at
 * the same window rather than repeated on every renewal: a mat that is simply
 * unplugged must not spend those calls every hour forever. A proven miss
 * is spaced by comparison instead, so one missed night rebuilds exactly once.
 *
 * @param {object} state
 * @param {?number} state.lastEventMs When a bed event was last accepted.
 * @param {?number} state.lastForcedMs When the subscriptions were last rebuilt.
 * @param {?number} [state.missedEventMs] When a night ended that no bed-out
 *   ever arrived for. Proof that a delivery was dropped.
 * @param {number} state.nowMs
 * @param {number} state.trustedMs How long an event vouches for the webhook.
 * @returns {boolean}
 */
function shouldForceResubscribe({ lastEventMs, lastForcedMs, missedEventMs, nowMs, trustedMs }) {
  // Proof first, and it does not care how recently an event arrived: the
  // bed-in at the start of the missed night is itself a recent event, and
  // under the silence rule alone it would vouch for a pipe that has just been
  // caught dropping the other half of the same night.
  if (missedEventMs && (!lastForcedMs || missedEventMs > lastForcedMs)) return true;

  // A device that has never accepted a bed event has nothing to compare
  // against. Its subscriptions may be minutes old, and the ordinary path
  // already creates whatever is missing.
  if (!lastEventMs) return false;
  if (nowMs - lastEventMs < trustedMs) return false;
  if (lastForcedMs && nowMs - lastForcedMs < trustedMs) return false;

  return true;
}

/**
 * Whether a scored night should set the bedtime and wake-up tiles.
 *
 * Out of bed, the tiles describe the night that just ended, and Withings'
 * own start and end for that night are the right pair. A bed-in during the
 * night overwrites bedtime with the return to bed, so the live value can be
 * hours too late while the summary still knows when the night began.
 *
 * Not while in bed: then bedtime belongs to the session in progress. And not
 * for a night that ended well before the current state began, because that is
 * history and must not rewrite the tiles.
 *
 * @param {object} state
 * @param {?boolean} state.inBed Current withings_in_bed value.
 * @param {number} state.endMs End of the scored night.
 * @param {?number} state.stateSinceMs When the current state began.
 * @param {number} [state.toleranceMs] How far before stateSince a night may end
 *   and still count as the one just finished.
 * @returns {boolean}
 */
function summaryOwnsTiles({ inBed, endMs, stateSinceMs, toleranceMs = 60 * 60 * 1000 }) {
  if (inBed === true) return false;
  if (!Number.isFinite(endMs)) return false;
  return endMs >= (Number(stateSinceMs) || 0) - toleranceMs;
}

/** Away longer than this, and the next bed-in starts a new night. */
const MAX_TRIP_MS = 60 * 60 * 1000;

/** Two bed-ins this far apart with no bed-out between them are two nights. */
const NEW_NIGHT_MS = 12 * 60 * 60 * 1000;

/**
 * Times out of bed tonight, as of someone getting into bed.
 *
 * Withings has its own count, but it arrives after the night and only covers
 * the stretch Withings chose to score, so a trip that ends the scored stretch
 * is missing from it. This one is made from the bed events themselves.
 *
 * Counted on the way back, not on the way out: only the return tells a trip to
 * the bathroom apart from getting up for the day.
 *
 * @param {object} state
 * @param {?number} state.trips The count so far.
 * @param {?number} state.outMs When the bed was left, null when not known.
 * @param {number} state.inMs When it was occupied again.
 * @returns {number}
 */
function tripsAfterReturn({ trips, outMs, inMs }) {
  if (!outMs || inMs - outMs > MAX_TRIP_MS) return 0;
  return (Number(trips) || 0) + 1;
}

/**
 * The same count worked out from remembered event keys, so a device that gets
 * the tile in an update can show the night it is in the middle of.
 *
 * @param {string[]} keys Keys from eventKey(), oldest first.
 * @returns {?number} Null when no bed-in is remembered.
 */
function tripsFromEvents(keys) {
  const events = (keys || [])
    .map(key => String(key).split(':'))
    .map(parts => ({ appli: Number(parts[0]), ms: Number(parts[parts.length - 1]) * 1000 }))
    .filter(e => (e.appli === BED_IN || e.appli === BED_OUT) && e.ms > 0)
    .sort((a, b) => a.ms - b.ms);

  let trips = null;
  let outMs = null;
  let inMs = null;

  for (const { appli, ms } of events) {
    if (appli === BED_OUT) {
      // The latest one, also when the bed-in before it was never delivered.
      outMs = ms;
      inMs = null;
    } else if (inMs === null) {
      trips = tripsAfterReturn({ trips, outMs, inMs: ms });
      inMs = ms;
    } else if (ms - inMs > NEW_NIGHT_MS) {
      trips = 0;
      inMs = ms;
    }
  }

  return trips;
}

/** What the "shortest night" setting means until the user chooses otherwise. */
const DEFAULT_MIN_NIGHT_MINUTES = 180;

/**
 * The "shortest night" setting as a usable number of minutes.
 *
 * Zero is a choice, it turns the filter off, so it must survive. A device
 * paired before the setting existed has no stored value, and Number(null) is
 * also zero, so a missing value is caught before the conversion or every
 * existing device would silently run with the filter off.
 *
 * @param {*} setting The raw value from getSetting().
 * @returns {number}
 */
function minNightMinutes(setting) {
  if (setting === null || setting === undefined || setting === '') return DEFAULT_MIN_NIGHT_MINUTES;

  const n = Number(setting);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_NIGHT_MINUTES;
}

/**
 * Whether a stay in bed is long enough to be shown as last night.
 *
 * Sitting on the bed for a few minutes used to replace the whole night. This
 * only decides what the last-night tile shows: bed presence, the clock times
 * and the Flows react to every stay, however short.
 *
 * @param {number} minutes Length of the stay.
 * @param {*} setting The raw value from getSetting().
 * @returns {boolean}
 */
function countsAsNight(minutes, setting) {
  return minutes >= minNightMinutes(setting);
}

module.exports = {
  payloadFields,
  parseNotification,
  shouldPoll,
  shouldForceResubscribe,
  deriveBedState,
  lastAliveMs,
  NEW_NIGHT_MS,
  summariseLastNight,
  summaryOwnsTiles,
  tripsAfterReturn,
  tripsFromEvents,
  countsAsNight,
  minNightMinutes,
  DEFAULT_MIN_NIGHT_MINUTES,
  readMetrics,
  formatDuration,
  eventKey,
  shouldAcceptEvent,
  rememberEvent,
  MAX_SEEN_EVENTS
};
