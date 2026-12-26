'use strict';

/**
 * When a Withings device last reported in, and how long ago that was.
 *
 * This exists because of a two-day outage in December 2026 where every signal
 * the app could show looked healthy: the subscriptions were in place, Withings'
 * own callback probes reached the Homey, and not a line of the webhook path had
 * changed. The mat had simply stopped reporting to Withings at all, and the one
 * field that said so, `last_session_date` from getdevice, was never read.
 *
 * Kept apart from api.js so the arithmetic can be tested without a Homey.
 */

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Two days of silence is stated as a fact, nothing more. A mat in daily use
 * reports at least once a night, so the threshold does not trip over a single
 * night away, and staying under it is never reported as good news: the whole
 * point of this screen is to show the number and let the reader judge it.
 */
const SILENT_AFTER = 2 * DAY;

/**
 * Withings counts in seconds since the epoch; everything else here counts in
 * milliseconds. A missing or unusable field becomes null rather than a guess,
 * because "we do not know when" and "it reported just now" must never look
 * the same on screen.
 */
function toMillis(seconds) {
  const n = typeof seconds === 'string' ? Number(seconds) : seconds;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 1000);
}

/**
 * How long ago, in words: minutes below an hour, hours below a day, then days.
 * The question being answered is "is this thing still reporting", and no one
 * needs "2 days 7 hours" to answer it, so each unit is floored to whole steps.
 *
 * `translate` is Homey's __() passed in, which keeps this function free of both
 * the DOM and the Homey runtime.
 */
function formatAge(ms, now, translate) {
  if (ms === null || ms === undefined) return null;

  // A clock that disagrees with Withings must not produce a negative age.
  const age = Math.max(0, now - ms);

  if (age < MINUTE) return translate('settings.profiles_age_now');

  if (age < HOUR) {
    const n = Math.floor(age / MINUTE);
    return translate(n === 1 ? 'settings.profiles_age_minute' : 'settings.profiles_age_minutes', { n: String(n) });
  }

  if (age < DAY) {
    const n = Math.floor(age / HOUR);
    return translate(n === 1 ? 'settings.profiles_age_hour' : 'settings.profiles_age_hours', { n: String(n) });
  }

  const n = Math.floor(age / DAY);
  return translate(n === 1 ? 'settings.profiles_age_day' : 'settings.profiles_age_days', { n: String(n) });
}

/**
 * How recently the mat must have reported to Withings for its report to say
 * anything about the callback. Past this the mat itself has gone quiet, which
 * is a different fault with a different repair, and rebuilding a subscription
 * would not help.
 */
// A day, not six hours. The check only runs when the six-hourly renewal does,
// and a six-hour window let a mat report from the morning go unseen whenever no
// renewal fell in the few hours after it. Four renewals now get a look at each
// report before it ages out.
const FRESH_REPORT = 24 * HOUR;

/**
 * How far the app's last accepted event must lag behind the mat's report
 * before the gap counts as a dropped delivery rather than ordinary skew.
 * A healthy bed-out and the report that follows it land within minutes of
 * each other, so two hours is far outside normal and far inside a lost night.
 */
const MIN_DELIVERY_LAG = 2 * HOUR;

/**
 * Whether it is worth spending an API request to check the mat's own report.
 *
 * Decided from local state alone, so the ordinary healthy case costs nothing.
 * The bed must look empty: a bed the app believes is occupied cannot be
 * compared this way, because the mat keeps reporting for as long as someone is
 * on it, and the lag would grow through the night with nothing wrong. That
 * failure, a bed-in with no bed-out behind it, is the one `missedEventMs` in
 * bed-state already covers.
 *
 * `subscribedSinceMs` stands in for a device that has never accepted an event
 * at all. Without it the worst case, a subscription that has never once
 * delivered, could never be detected: there is no last event to lag behind.
 */
function deliveryCheckWorthwhile({
  bedOccupied, lastEventMs, subscribedSinceMs, nowMs, minLagMs = MIN_DELIVERY_LAG
}) {
  if (bedOccupied) return false;

  const since = lastEventMs || subscribedSinceMs || null;
  if (!since) return false;

  return nowMs - since >= minLagMs;
}

/**
 * Whether the callback has stopped delivering, judged by two sources that
 * cannot both be wrong in the same direction.
 *
 * Withings lists a subscription whether or not it still delivers to it, so
 * asking Withings whether one exists is worthless on its own: in December 2026
 * that answer stayed yes through three nights in which nothing arrived. But the
 * mat reports to Withings independently of the callback, and
 * `last_session_date` carries when it last did. A mat that reported minutes ago
 * while the app has not seen an event in half a day is a dropped delivery,
 * whatever the listing claims.
 *
 * @param {object} state
 * @param {?number} state.reportedAtMs When the mat last reported to Withings.
 * @param {?number} state.lastEventMs When the app last accepted a bed event.
 * @param {?number} state.subscribedSinceMs Fallback for a device with none.
 * @param {boolean} state.bedOccupied Whether the app believes the bed is in use.
 * @param {number} state.nowMs
 * @returns {boolean}
 */
function isDeliveryBroken({
  reportedAtMs, lastEventMs, subscribedSinceMs, bedOccupied, nowMs,
  freshReportMs = FRESH_REPORT, minLagMs = MIN_DELIVERY_LAG
}) {
  if (!deliveryCheckWorthwhile({ bedOccupied, lastEventMs, subscribedSinceMs, nowMs, minLagMs })) {
    return false;
  }

  // No report means Withings has nothing to say about this mat, which is not
  // evidence of anything. Never guess from a missing field.
  if (!reportedAtMs) return false;

  // A mat that has itself gone quiet is a separate fault with a separate
  // repair, and this one would not fix it. Say nothing.
  if (nowMs - reportedAtMs > freshReportMs) return false;

  const since = lastEventMs || subscribedSinceMs;
  return reportedAtMs - since >= minLagMs;
}

/** Whether the device has been silent long enough to be worth saying so. */
function isSilent(ms, now) {
  if (ms === null || ms === undefined) return false;
  return now - ms >= SILENT_AFTER;
}

module.exports = {
  toMillis, formatAge, isSilent, deliveryCheckWorthwhile, isDeliveryBroken,
  SILENT_AFTER, FRESH_REPORT, MIN_DELIVERY_LAG, MINUTE, HOUR, DAY
};
