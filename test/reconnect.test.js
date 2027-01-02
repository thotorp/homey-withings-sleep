'use strict';

const test = require('node:test');
const assert = require('node:assert');

const manifest = require('../app.json');
const english = require('../locales/en.json');
const { WithingsApi } = require('../lib/withings-api');
const { lastAliveMs } = require('../lib/bed-state');
const { makeHome, at, night, liveData, SECOND, MINUTE } = require('../tools/simulated-homey');

const LANGUAGES = ['en', 'no', 'nl', 'de', 'fr', 'it', 'sv', 'es', 'da', 'ru', 'pl', 'ko', 'ar'];
const BUTTONS = ['button.set_in_bed', 'button.set_out_of_bed', 'button.refresh'];
const { notice } = english;

/** What the device says after a press, a paragraph each. */
const says = (...lines) => lines.join('\n\n');
const nightFrom = (from, to) => notice.night.replace('__from__', from).replace('__to__', to);

test('the night of the power cut, from the lost event to getting up', async t => {
  const home = makeHome(t, { now: at('01:00') });
  home.store.stateSince = at('01:00') - 6 * 60 * MINUTE;
  home.values.withings_in_bed = false;
  home.values.withings_time_out_of_bed = 6 * 60;
  await home.start();
  assert.equal(home.warning, null);
  await home.waitUntil('03:30');

  // The power goes. Homey is back after eight minutes, the internet is not.
  home.powerCut();
  home.online = false;
  home.passWithoutPower('03:38');
  await home.start();
  assert.equal(home.values.withings_subscription_ok, false);
  assert.match(home.warning, /^Homey is not told when someone gets into or out of bed right now/);

  await home.waitUntil('04:00');
  await home.bedEvent(true);
  assert.equal(home.values.withings_in_bed, false, 'nothing was listening');

  // No restart of the app: it finds its own way back.
  await home.waitUntil('04:20');
  home.online = true;
  await home.waitUntil('04:25');
  assert.equal(home.values.withings_subscription_ok, true);
  assert.match(home.warning, /^Homey got no bed notifications from Nov 3, 03:30 to Nov 3, 04:2\d, so the bed status may be wrong\./);
  assert.deepEqual(home.flows, []);

  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_in_bed, true);
  assert.deepEqual(home.flows, ['in']);
  assert.equal(home.subscribeCalls.at(-1).force, true, 'the button also renews the connection');
  assert.equal(home.warning, says(notice.set_in_bed, notice.connected));
  await home.wait(2 * MINUTE);
  assert.equal(home.warning, null, 'nothing is in doubt any more');

  await home.waitUntil('08:30');
  await home.bedEvent(false);
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['in', 'out']);
});

test('the internet coming back during the first ten minutes is noticed within half a minute', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await home.wait(8 * MINUTE + 10 * SECOND);
  assert.equal(home.webhooks, 0);

  home.online = true;
  await home.wait(30 * SECOND);
  assert.equal(home.webhooks, 1);
  assert.equal(home.values.withings_subscription_ok, true);

  await home.bedEvent(true);
  assert.deepEqual(home.flows, ['in']);
});

test('a webhook still being set up is not taken for one that works', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();

  // The next attempt is under way when something else asks for a renewal. Withings
  // answers by then, while the attempt goes on to fail.
  const fail = home.keepWebhookWaiting();
  await home.wait(30 * SECOND);
  home.online = true;
  const renewal = home.device.renewSubscriptions();
  await fail();
  await renewal;
  await home.wait(5 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  await home.bedEvent(true);
  assert.deepEqual(home.flows, ['in'], 'active means that bed events get here');
});

test('without internet the attempts thin out to one every two minutes and never stop', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();

  const attempts = async ms => {
    const before = setup.mock.callCount();
    await home.wait(ms);
    return setup.mock.callCount() - before;
  };
  const setup = t.mock.method(home.device, '_setupWebhook');

  assert.equal(await attempts(10 * MINUTE), 20);
  assert.equal(await attempts(60 * MINUTE), 31);
  assert.equal(await attempts(24 * 60 * MINUTE), 24 * 30 + 24, 'and the check every hour');
  assert.equal(home.subscribeCalls.length, 0, 'Withings is not asked while nothing can be delivered');
});

test('Withings failing with the webhook in place is asked again, calmly', async t => {
  const home = makeHome(t);
  home.withingsStatus = 503;
  await home.start();
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, english.error.subscription_degraded);

  const before = home.subscribeCalls.length;
  await home.wait(10 * MINUTE);
  assert.ok(home.subscribeCalls.length - before <= 3);

  home.withingsStatus = null;
  await home.wait(10 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.equal(home.warning, null);
});

test('after a long wait for the webhook, a failing Withings is not left for half an hour', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await home.wait(8 * MINUTE);

  home.online = true;
  home.withingsStatus = 503;
  await home.wait(30 * SECOND);
  home.withingsStatus = null;
  await home.wait(MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
});

test('overlapping checks leave one attempt waiting, not several', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await Promise.all([1, 2, 3].map(() => home.device.renewSubscriptions()));
  assert.equal(home.retries(), 1);
});

test('an authorization only the user can renew is not retried', async t => {
  const home = makeHome(t);
  home.withingsStatus = 401;
  await home.start();
  assert.equal(home.retries(), 0);
});

test('without webhook config there is nothing to reconnect and nothing to doubt', async t => {
  const home = makeHome(t, { configured: false });
  await home.start();
  await home.wait(20 * MINUTE);
  assert.equal(home.retries(), 0);
  assert.equal(home.warning, null);
  assert.equal(home.store.silentSinceMs, undefined);
});

test('a stopped device drops the waiting attempt and plans no new one', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await home.device.onUninit();
  assert.equal(home.timers.length, 0);

  home.online = true;
  assert.equal(await home.device.renewSubscriptions(), false);
  assert.equal(home.timers.length, 0);
  assert.equal(home.webhooks, 0);
});

test('a device stopped in the middle of an attempt plans no new one either', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 503;
  const attempt = home.device.renewSubscriptions();
  await home.device.onUninit();
  await attempt;
  assert.equal(home.timersLeft(), 0);
});

test('a plain restart is no reason for a message', async t => {
  const home = makeHome(t);
  await home.start();
  await home.wait(60 * MINUTE);

  home.powerCut();
  home.passWithoutPower('13:03');
  await home.start();
  assert.equal(home.warning, null);
});

test('a router a little behind Homey is no reason for one either', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await home.wait(4 * MINUTE);
  assert.equal(home.warning, null);
});

test('a real bed event settles the doubt', async t => {
  const home = makeHome(t);
  await home.start();
  home.powerCut();
  home.passWithoutPower('12:30');
  await home.start();
  assert.match(home.warning, /^Homey got no bed notifications/);

  await home.bedEvent(true);
  assert.equal(home.warning, null);
  assert.equal(home.values.withings_in_bed, true);
  assert.deepEqual(home.flows, ['in']);
});

test('the doubt outlives a restart of the app, and the first gap still counts', async t => {
  const home = makeHome(t);
  await home.start();
  home.powerCut();
  home.passWithoutPower('12:30');
  await home.start();

  home.powerCut();
  home.passWithoutPower('12:32');
  await home.start();
  assert.match(home.warning, /from Nov 3, 12:00 to Nov 3, 12:30,/);

  home.powerCut();
  home.passWithoutPower('13:30');
  await home.start();
  assert.match(home.warning, /from Nov 3, 12:00 to Nov 3, 13:30,/);
});

test('what is wrong now is said before what may have been missed', async t => {
  const home = makeHome(t);
  await home.start();
  home.powerCut();
  home.passWithoutPower('12:30');
  await home.start();
  assert.match(home.warning, /^Homey got no bed notifications/);

  home.withingsStatus = 503;
  await home.device.renewSubscriptions({ force: true });
  assert.equal(home.warning, english.error.subscription_degraded);

  home.withingsStatus = null;
  await home.wait(2 * MINUTE);
  assert.match(home.warning, /^Homey got no bed notifications/);
});

test('an app restarted again before it got to listen remembers the whole gap', async t => {
  const home = makeHome(t);
  await home.start();
  await home.wait(10 * MINUTE);

  home.powerCut();
  home.online = false;
  home.passWithoutPower('12:20');
  await home.start();
  await home.wait(20 * MINUTE);

  home.powerCut();
  home.passWithoutPower('12:41');
  await home.start();
  home.online = true;
  await home.wait(MINUTE);
  assert.match(home.warning, /from Nov 3, 12:10 to Nov 3, 12:4\d,/);
});

test('a clock that is behind until the internet is back does not hide the gap', async t => {
  const home = makeHome(t);
  await home.start();
  await home.wait(10 * MINUTE);

  home.powerCut();
  home.online = false;
  home.passWithoutPower('11:00');
  await home.start();
  assert.equal(home.warning, null);

  home.passWithoutPower('13:00');
  home.online = true;
  await home.wait(MINUTE);
  assert.match(home.warning, /from Nov 3, 12:10 to Nov 3, 13:0\d,/);
});

test('pressing the button that matches the status starts no Flows but settles the doubt', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = true;
  await home.start();
  home.powerCut();
  home.passWithoutPower('12:30');
  await home.start();

  await home.press('button.set_in_bed');
  assert.deepEqual(home.flows, []);
  assert.equal(home.subscribeCalls.at(-1).force, true);
  assert.equal(home.warning, says(notice.already_in_bed, notice.connected));
  await home.wait(2 * MINUTE);
  assert.equal(home.warning, null);
});

test('the other button empties the bed and starts the Flows for getting up', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = true;
  await home.start();
  await home.press('button.set_out_of_bed');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['out']);
});

test('a correction without internet keeps saying that nothing is heard', async t => {
  const home = makeHome(t);
  await home.start();
  home.powerCut();
  home.online = false;
  home.passWithoutPower('12:30');
  await home.start();

  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_in_bed, true);
  assert.deepEqual(home.flows, ['in']);
  assert.equal(home.warning, says(notice.set_in_bed, english.error.not_listening));
  await home.wait(2 * MINUTE);
  assert.equal(home.warning, english.error.not_listening);

  // Everything up to the correction is settled, so only what follows can be in doubt.
  home.online = true;
  await home.wait(2 * MINUTE);
  assert.equal(home.warning, null);
});

test('the update button fetches the night, rebuilds the notifications and says so on the device', async t => {
  const home = makeHome(t);
  home.nights = [night(at('00:10'), at('07:20'))];
  home.values.withings_in_bed = false;
  await home.start();

  await home.press('button.refresh');
  assert.deepEqual(home.said, [
    notice.working,
    says(nightFrom('Nov 3, 00:10', 'Nov 3, 07:20'), notice.connected)
  ]);
  assert.equal(home.subscribeCalls.at(-1).force, true);
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, []);

  await home.wait(MINUTE);
  assert.notEqual(home.warning, null, 'still there for whoever takes a moment to get to it');
  await home.wait(MINUTE);
  assert.equal(home.warning, null);
});

test('the device says that it is asking for as long as Withings takes to answer', async t => {
  const home = makeHome(t);
  await home.start();

  const release = home.keepWaiting();
  await home.press('button.refresh');
  assert.equal(home.warning, notice.working);
  await home.wait(5 * MINUTE);
  assert.equal(home.warning, notice.working);

  await release();
  assert.equal(home.warning, says(notice.no_night, notice.connected));
});

test('a correction is told at once, before Withings has answered', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = false;
  await home.start();

  const release = home.keepWaiting();
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.warning, says(notice.set_in_bed, notice.working));
  await release();
  assert.equal(home.warning, says(notice.set_in_bed, notice.connected));
});

test('a night first found with the button starts its Flow, once', async t => {
  const home = makeHome(t);
  await home.start();
  home.nights = [night(at('00:10'), at('07:20'))];

  await home.press('button.refresh');
  assert.deepEqual(home.flows, ['summary']);
  assert.equal(home.values.withings_last_sleep_duration, 430);

  await home.press('button.refresh');
  await home.wait(3 * 60 * MINUTE);
  assert.deepEqual(home.flows, ['summary']);
});

test('nor does a night from before tonight that had not been seen', async t => {
  const home = makeHome(t, { now: at('06:00') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('06:00') - 7 * 60 * MINUTE;
  await home.start();
  await home.waitUntil('07:00');
  await home.bedEvent(false);

  home.nights = [night(at('06:30') - 32 * 60 * MINUTE, at('06:30') - 24 * 60 * MINUTE)];
  await home.waitUntil('07:05');
  await home.press('button.refresh');
  assert.deepEqual(home.flows, ['out', 'summary']);

  home.nights.push(night(at('06:00') - 7 * 60 * MINUTE, at('07:00')));
  await home.waitUntil('07:11');
  assert.deepEqual(home.flows, ['out', 'summary', 'summary']);
  assert.equal(home.values.withings_last_sleep_duration, 480);
});

test('the button does not end the wait for the night that is not scored yet', async t => {
  const home = makeHome(t);
  home.nights = [night(at('00:10'), at('07:20'))];
  home.values.withings_in_bed = true;
  await home.start();
  await home.waitUntil('12:20');
  await home.bedEvent(false);
  await home.press('button.refresh');

  // Scored before the first look ten minutes later, and long before the hourly one.
  home.nights = [night(at('09:00'), at('12:20'))];
  await home.waitUntil('12:31');
  assert.deepEqual(home.flows, ['out', 'summary']);
});

test('pressed before tonight is scored, the button leaves the length of it alone', async t => {
  const home = makeHome(t);
  home.nights = [night(at('00:10'), at('06:40'))];
  await home.start();
  assert.equal(home.values.withings_last_sleep_duration, 390);

  await home.wait(12 * 60 * MINUTE);
  await home.bedEvent(true);
  await home.wait(8 * 60 * MINUTE);
  await home.bedEvent(false);
  await home.wait(3 * MINUTE);
  await home.press('button.refresh');
  assert.equal(home.values.withings_last_sleep_duration, 480, 'not the night before');

  const midnight = at('00:00') + 24 * 60 * MINUTE;
  home.nights.push(night(midnight + 5 * MINUTE, midnight + 475 * MINUTE));
  await home.press('button.refresh');
  assert.equal(home.values.withings_last_sleep_duration, 470, 'as Withings scored it');
});

test('a night without a bed-out empties the bed, without the Flows for getting up', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  home.nights = [night(at('00:10'), at('07:20'))];

  await home.press('button.refresh');
  assert.equal(home.values.withings_in_bed, false);
  assert.equal(home.values.withings_wakeup_time, '07:20');
  assert.deepEqual(home.flows, ['summary', 'missed']);
  assert.equal(home.warning, says(nightFrom('Nov 3, 00:10', 'Nov 3, 07:20'), notice.bed_emptied, notice.connected));
});

test('Withings not answering is said, and the fault stays when the outcome goes', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 503;
  home.nightsStatus = 503;
  await home.press('button.refresh');
  assert.equal(home.warning, says(notice.night_failed, english.error.subscription_degraded));
  await home.wait(2 * MINUTE);
  assert.equal(home.warning, english.error.subscription_degraded);

  home.withingsStatus = null;
  await home.wait(5 * MINUTE);
  assert.equal(home.warning, null);
});

test('without internet since the start, the button says that nothing is heard', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  assert.equal(home.warning, null, 'too early to mention without being asked');
  await home.press('button.refresh');
  assert.equal(home.warning, says(notice.night_failed, english.error.not_listening));
});

test('an authorization only the user can renew is what the button tells about', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 401;
  await home.press('button.refresh');
  assert.equal(home.warning, says(notice.no_night, english.error.reauthorize));
  assert.equal(home.unavailable, english.error.reauthorize);
});

test('once the authorization is gone, nothing more is tried or promised', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 503;
  await home.device.renewSubscriptions({ force: true });
  assert.equal(home.warning, english.error.subscription_degraded);
  assert.equal(home.retries(), 1);

  home.withingsStatus = 401;
  await home.device.renewSubscriptions({ force: true });
  assert.equal(home.unavailable, english.error.reauthorize);
  assert.equal(home.warning, null);
  assert.equal(home.retries(), 0);
  await home.wait(60 * MINUTE);
  assert.deepEqual(home.flows, ['reauthorize']);
});

test('with the sign-in gone, the update button does not say that it tries again', async t => {
  for (const configured of [true, false]) {
    const home = makeHome(t, { configured });
    await home.start();
    home.withingsStatus = 401;
    home.nightsStatus = 401;
    await home.press('button.refresh');
    assert.equal(home.warning, english.error.reauthorize);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a press asks for all the figures again, and the hourly look does not', async t => {
  const home = makeHome(t);
  const all = t.mock.method(WithingsApi.prototype, 'askForAllFigures');
  await home.start();
  await home.wait(2 * 60 * MINUTE);
  assert.equal(all.mock.callCount(), 0);
  await home.press('button.refresh');
  assert.equal(all.mock.callCount(), 1);
});

test('a repair takes away what a press said about the old sign-in', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 401;
  await home.press('button.refresh');
  assert.match(home.warning, /authorized again/);

  home.withingsStatus = null;
  await home.device.applyTokens({ accessToken: 'new' });
  await home.wait(SECOND);
  assert.equal(home.warning, null);
  assert.equal(home.unavailable, null);
});

test('renewals take turns, so that a subscription being rebuilt is not taken for lost', async t => {
  const home = makeHome(t);
  await home.start();
  const before = home.subscribeCalls.length;

  const release = home.keepWaiting();
  await home.press('button.set_in_bed');
  const regular = home.device.renewSubscriptions();
  await home.wait(MINUTE);
  assert.equal(home.subscribeCalls.length - before, 1);
  await release();
  assert.equal(await regular, true);
  assert.equal(home.subscribeCalls.length - before, 2);
});

test('a rebuild that failed is made up for at the next attempt, once', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 503;
  await home.press('button.set_in_bed');
  home.withingsStatus = null;
  await home.wait(MINUTE + SECOND);
  await home.wait(60 * MINUTE);
  assert.deepEqual(home.subscribeCalls.slice(-3).map(call => call.force), [true, true, false]);
});

test('one asked for without internet is made up for once there is some', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await home.press('button.set_in_bed');
  assert.equal(home.subscribeCalls.length, 0);
  home.online = true;
  await home.wait(MINUTE);
  assert.deepEqual(home.subscribeCalls, [{ force: true }]);
});

test('a restart in the middle of a rebuild does not make the subscription a lost one', async t => {
  const home = makeHome(t);
  await home.start();
  home.keepWaiting();
  await home.press('button.set_in_bed');
  home.powerCut();
  home.answers = Promise.resolve();
  home.lost = [50];
  await home.start();
  assert.deepEqual(home.subscribeCalls.at(-1), { force: true });
  assert.deepEqual(home.flows, ['in']);

  home.lost = [50];
  await home.wait(6 * 60 * MINUTE);
  assert.deepEqual(home.flows, ['in', 'lost'], 'gone by itself');
});

test('a subscription that is found missing is told about, also when a button finds it', async t => {
  const home = makeHome(t);
  await home.start();
  await home.press('button.refresh');
  assert.deepEqual(home.flows, [], 'rebuilt, which is not the same as lost');

  home.lost = [50, 51];
  await home.press('button.refresh');
  assert.deepEqual(home.flows, ['lost']);
  assert.equal(home.warning, says(notice.no_night, notice.connected));
});

test('a bed event shows that there is a mat after all', async t => {
  const home = makeHome(t);
  home.mats = [];
  await home.start();
  assert.equal(home.warning, english.error.no_mat);
  await home.bedEvent(true);
  assert.equal(home.warning, null);
});

test('a profile without a mat is told about until it has one', async t => {
  const home = makeHome(t);
  home.mats = [];
  await home.start();
  assert.equal(home.warning, english.error.no_mat);
  await home.wait(13 * 60 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.equal(home.warning, english.error.no_mat, 'the regular check changes nothing about that');

  home.mats = [{ type: 'Sleep Monitor', deviceid: 'mat' }];
  await home.wait(6 * 60 * MINUTE);
  assert.equal(home.warning, null);
});

test('a profile without a mat is not called connected, and keeps its warning', async t => {
  const home = makeHome(t);
  home.mats = [];
  await home.start();
  assert.equal(home.warning, english.error.no_mat);

  for (const [id, first] of [['button.refresh', notice.no_night], ['button.set_in_bed', notice.set_in_bed]]) {
    await home.press(id);
    assert.equal(home.warning, says(first, english.error.no_mat));
    await home.wait(2 * MINUTE);
    assert.equal(home.warning, english.error.no_mat);
  }

  home.mats = [{ type: 'Sleep Monitor', deviceid: 'mat' }];
  await home.press('button.refresh');
  assert.equal(home.warning, says(notice.no_night, notice.connected), 'looked at again');
});

test('pressed again while it is at it, the button asks no more than once', async t => {
  const home = makeHome(t);
  await home.start();
  const before = home.subscribeCalls.length;
  const nightsBefore = home.nightsAsked();

  const release = home.keepWaiting();
  await home.press('button.refresh');
  await home.press('button.refresh');
  assert.equal(home.nightsAsked() - nightsBefore, 1);
  await release();
  assert.equal(home.subscribeCalls.length - before, 1);

  await home.press('button.refresh');
  assert.equal(home.subscribeCalls.length - before, 2, 'and is ready again afterwards');
});

test('two corrections in a row share one rebuild, and the last one has the word', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = false;
  await home.start();
  const before = home.subscribeCalls.length;

  const release = home.keepWaiting();
  await home.press('button.set_in_bed');
  await home.press('button.set_out_of_bed');
  await release();
  assert.deepEqual(home.flows, ['in', 'out']);
  assert.equal(home.subscribeCalls.length - before, 1);
  assert.equal(home.warning, says(notice.set_out_of_bed, notice.connected));
});

test('an update still going on does not talk over a correction made after it', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = false;
  await home.start();

  const release = home.keepWaiting();
  await home.press('button.refresh');
  await home.press('button.set_in_bed');
  await release();
  assert.equal(home.warning, says(notice.set_in_bed, notice.connected));
});

test('pressed again after a correction, the update tells about the night after all', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = false;
  await home.start();
  const nightsBefore = home.nightsAsked();

  const release = home.keepWaiting();
  await home.press('button.refresh');
  await home.press('button.set_in_bed');
  await home.press('button.refresh');
  assert.equal(home.warning, notice.working);
  assert.equal(home.nightsAsked() - nightsBefore, 1);
  await release();
  assert.equal(home.warning, says(notice.no_night, notice.connected));
});

/** In bed since 23:10 after one trip, and then the wrong button at three. */
async function pressedOutByMistake(t) {
  const home = makeHome(t, { now: at('00:30') });
  Object.assign(home.values, {
    withings_in_bed: true,
    withings_bedtime: '23:10',
    withings_wakeup_time: '23:04',
    withings_bed_trips: 1,
    withings_last_sleep_duration: 455,
    withings_last_sleep_text: '7 h 35 min'
  });
  Object.assign(home.store, { stateSince: at('00:30') - 80 * MINUTE, lastBedOutMs: at('00:30') - 86 * MINUTE });
  await home.start();
  await home.waitUntil('03:00');
  const before = { values: { ...home.values }, store: { ...home.store } };
  await home.press('button.set_out_of_bed');
  assert.equal(home.values.withings_wakeup_time, '03:00');
  assert.equal(home.values.withings_last_sleep_duration, 230);
  return { home, before };
}

test('the wrong button and then the right one leave the night as it was', async t => {
  const { home, before } = await pressedOutByMistake(t);
  await home.wait(3 * MINUTE);
  await home.press('button.set_in_bed');

  for (const id of ['withings_in_bed', 'withings_bedtime', 'withings_wakeup_time', 'withings_bed_trips',
    'withings_last_sleep_duration', 'withings_last_sleep_text']) {
    assert.equal(home.values[id], before.values[id], id);
  }
  assert.equal(home.values.withings_time_in_bed, 233, 'counted from when the bed was taken');
  assert.equal(home.values.withings_time_out_of_bed, 0);
  assert.equal(home.store.lastBedOutMs, before.store.lastBedOutMs);
  assert.deepEqual(home.flows, ['out', 'in'], 'what the first press did is undone too');

  // A real trip afterwards is counted as any other.
  await home.waitUntil('04:00');
  await home.bedEvent(false);
  await home.waitUntil('04:05');
  await home.bedEvent(true);
  assert.equal(home.values.withings_bed_trips, 2);
});

test('the same the other way around, with the bed empty', async t => {
  const home = makeHome(t, { now: at('08:00') });
  Object.assign(home.values, {
    withings_in_bed: false, withings_bedtime: '23:10', withings_wakeup_time: '07:20', withings_bed_trips: 2
  });
  Object.assign(home.store, { stateSince: at('07:20'), lastBedOutMs: at('07:20') });
  await home.start();
  await home.waitUntil('12:00');
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 0, 'a new night, had it been right');
  await home.wait(MINUTE);
  await home.press('button.set_out_of_bed');

  assert.equal(home.values.withings_bedtime, '23:10');
  assert.equal(home.values.withings_wakeup_time, '07:20');
  assert.equal(home.values.withings_bed_trips, 2);
  assert.equal(home.values.withings_time_out_of_bed, 281);
  assert.deepEqual(home.flows, ['in', 'out']);
});

test('a press is not taken back once the bed has really been left', async t => {
  const { home } = await pressedOutByMistake(t);
  await home.wait(MINUTE);
  await home.bedEvent(false);
  await home.wait(3 * MINUTE);
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 2);
  assert.equal(home.values.withings_bedtime, '03:04');
});

test('nor when a night has come in since', async t => {
  const { home } = await pressedOutByMistake(t);
  home.nights = [night(at('00:30') - 80 * MINUTE, at('02:55'))];
  await home.press('button.refresh');
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 2);
  assert.equal(home.values.withings_wakeup_time, '02:55', 'what Withings says stays');
});

test('a restart in between does not keep a press from being taken back', async t => {
  const { home, before } = await pressedOutByMistake(t);
  home.powerCut();
  await home.start();
  await home.wait(3 * MINUTE);
  await home.press('button.set_in_bed');
  for (const id of ['withings_bedtime', 'withings_bed_trips', 'withings_last_sleep_duration']) {
    assert.equal(home.values[id], before.values[id], id);
  }
});

test('nor when live data has said otherwise since', async t => {
  const { home } = await pressedOutByMistake(t);
  for (const inBed of [true, false]) {
    await home.wait(MINUTE);
    await home.device._setBedState(inBed, Date.now(), { repeated: true });
  }
  await home.wait(MINUTE);
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 3);
  assert.equal(home.values.withings_bedtime, '03:03');
});

test('nor is one that a Flow has confirmed', async t => {
  const { home } = await pressedOutByMistake(t);
  await home.wait(MINUTE);
  await home.runCard('out_of_bed');
  await home.wait(2 * MINUTE);
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 2);
  assert.equal(home.values.withings_bedtime, '03:03');
});

test('nor when a Flow has told something since', async t => {
  const { home } = await pressedOutByMistake(t);
  await home.wait(MINUTE);
  await home.runCard('in_bed');
  await home.wait(MINUTE);
  await home.runCard('out_of_bed');
  await home.wait(MINUTE);
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 3);
  assert.equal(home.values.withings_bedtime, '03:03');
});

test('nor after ten minutes', async t => {
  const { home } = await pressedOutByMistake(t);
  await home.wait(11 * MINUTE);
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bed_trips, 2);
  assert.equal(home.values.withings_bedtime, '03:11');
});

test('nor when a night lands in the middle of it', async t => {
  const home = makeHome(t, { now: at('02:00') });
  home.values.withings_in_bed = true;
  home.values.withings_bedtime = '23:04';
  home.store.stateSince = at('02:00') - 176 * MINUTE;
  await home.start();

  const write = home.device.setCapabilityValue;
  home.device.setCapabilityValue = async (id, value) => {
    if (id === 'withings_in_bed') home.store.summarySeenMs = at('01:55');
    await write(id, value);
  };
  await home.press('button.set_out_of_bed');
  home.device.setCapabilityValue = write;
  await home.wait(MINUTE);
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_bedtime, '02:01');
});

test('nor to a stay that began the day before', async t => {
  const home = makeHome(t, { now: at('22:50') });
  home.values.withings_in_bed = true;
  home.values.withings_bedtime = '22:50';
  home.store.stateSince = at('22:50') - 24 * 60 * MINUTE;
  await home.start();
  await home.waitUntil('23:10');
  await home.press('button.set_out_of_bed');
  await home.wait(MINUTE);
  await home.press('button.set_in_bed');
  assert.deepEqual(home.flows, ['out', 'in']);
  assert.equal(home.values.withings_bedtime, '23:11');
  await home.wait(8 * 60 * MINUTE);
  await home.press('button.set_out_of_bed');
  assert.equal(home.values.withings_last_sleep_duration, 480);
});

test('told long after getting up, the clock times follow Withings once the night is scored', async t => {
  for (const how of ['button', 'button, and a restart', 'Flow card', 'button, and once more by mistake']) {
    const home = makeHome(t, { now: at('06:00') });
    home.values.withings_in_bed = true;
    home.values.withings_bedtime = '23:00';
    home.store.stateSince = at('06:00') - 7 * 60 * MINUTE;
    await home.start();
    await home.waitUntil('09:45');
    if (how === 'Flow card') await home.runCard('out_of_bed');
    else await home.press('button.set_out_of_bed');
    assert.equal(home.values.withings_wakeup_time, '09:45', 'nothing better is known');

    if (how.endsWith('restart')) {
      home.powerCut();
      await home.start();
    }
    if (how.endsWith('mistake')) {
      await home.waitUntil('10:15');
      await home.press('button.set_in_bed');
      await home.wait(MINUTE);
      await home.press('button.set_out_of_bed');
    }

    home.nights = [night(at('06:00') - 415 * MINUTE, at('07:00'))];
    await home.press('button.refresh');
    assert.equal(home.values.withings_bedtime, '23:05', how);
    assert.equal(home.values.withings_wakeup_time, '07:00', how);
    assert.equal(home.values.withings_last_sleep_duration, 475, how);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a night from before the stay that was ended by hand leaves the clock times alone', async t => {
  const home = makeHome(t, { now: at('12:00') });
  Object.assign(home.values, { withings_in_bed: true, withings_bedtime: '12:00' });
  await home.start();
  await home.waitUntil('15:30');
  await home.press('button.set_out_of_bed');
  home.nights = [night(at('00:10'), at('07:20'))];
  await home.press('button.refresh');
  assert.equal(home.values.withings_bedtime, '12:00');
  assert.equal(home.values.withings_wakeup_time, '15:30');
});

test('a night scored while the app was away starts its Flow, once', async t => {
  for (const [seenMs, flows] of [[at('06:00') - 24 * 60 * MINUTE, ['summary']], [undefined, []]]) {
    const home = makeHome(t, { now: at('09:40') });
    Object.assign(home.store, { stateSince: at('07:00'), lastEventMs: at('07:00'), lastBedOutMs: at('07:00'), summarySeenMs: seenMs });
    home.values.withings_in_bed = false;
    home.nights = [night(at('00:10'), at('07:00'))];
    await home.start();
    await home.wait(3 * 60 * MINUTE);
    home.powerCut();
    await home.start();
    await home.wait(3 * 60 * MINUTE);
    assert.deepEqual(home.flows, flows);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a night that ended a little before the bed-out is found at the first look', async t => {
  const home = makeHome(t, { now: at('04:30') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:00');
  home.nights = [night(at('00:05') - 24 * 60 * MINUTE, at('07:00') - 24 * 60 * MINUTE)];
  await home.start();
  await home.waitUntil('07:02');
  await home.bedEvent(false, at('07:01') + 10 * SECOND);
  home.nights.push(night(at('00:05'), at('07:00')));
  await home.waitUntil('07:13');
  assert.deepEqual(home.flows, ['out', 'summary']);
});

test('a night from before the one on display does not lend it its length', async t => {
  const home = makeHome(t, { now: at('06:00') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('06:00') - 7 * 60 * MINUTE;
  await home.start();
  await home.waitUntil('07:00');
  await home.bedEvent(false);
  home.nights = [night(at('01:00') - 24 * 60 * MINUTE, at('06:20') - 24 * 60 * MINUTE)];
  await home.press('button.refresh');
  assert.equal(home.values.withings_last_sleep_duration, 480);

  // Back on the edge of the bed, which is no night.
  await home.waitUntil('09:00');
  await home.bedEvent(true);
  await home.wait(3 * MINUTE);
  await home.bedEvent(false);
  home.nights.push(night(at('06:00') - 415 * MINUTE, at('06:58')));
  await home.press('button.refresh');
  assert.equal(home.values.withings_last_sleep_duration, 473, 'as Withings scored it');
});

test('sitting down on the bed after getting up does not hold the night back', async t => {
  const home = makeHome(t, { now: at('04:30') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:00');
  await home.start();
  await home.waitUntil('06:32');
  await home.bedEvent(false);
  home.nights = [night(at('00:05'), at('06:32'))];
  await home.waitUntil('06:38');
  await home.bedEvent(true);
  await home.waitUntil('06:40');
  await home.bedEvent(false);
  await home.waitUntil('06:51');
  assert.deepEqual(home.flows, ['out', 'in', 'out', 'summary']);

  // The wait goes on, for a night that this stay could belong to.
  const asked = home.nightsAsked();
  await home.waitUntil('07:11');
  assert.equal(home.nightsAsked() - asked, 1);
});

test('once the night is there, the looks for it stop', async t => {
  const home = makeHome(t, { now: at('04:35') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:00');
  await home.start();
  await home.waitUntil('07:00');
  await home.bedEvent(false);
  home.nights = [night(at('00:05'), at('06:58'))];
  await home.waitUntil('07:11');
  assert.deepEqual(home.flows, ['out', 'summary']);
  const asked = home.nightsAsked();
  await home.waitUntil('07:34');
  assert.equal(home.nightsAsked(), asked);
});

test('on a new device there is nothing to go back to', async t => {
  const home = makeHome(t);
  await home.start();
  await home.press('button.set_in_bed');
  await home.press('button.set_out_of_bed');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['in', 'out']);
});

test('the Flow card changes the status like the mat would, and leaves the notifications alone', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = false;
  await home.start();
  const before = home.subscribeCalls.length;

  await home.runCard('in_bed');
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_bedtime, '12:00');
  assert.deepEqual(home.flows, ['in']);

  // What the mat says a little later is no news, and neither is the same card again.
  await home.wait(2 * MINUTE);
  await home.bedEvent(true);
  await home.runCard('in_bed');
  assert.deepEqual(home.flows, ['in']);
  assert.equal(home.values.withings_bedtime, '12:00');

  await home.runCard('out_of_bed');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['in', 'out']);
  assert.equal(home.subscribeCalls.length, before);
  assert.deepEqual(home.said, [], 'nobody is there to read a message');
});

test('a mat that never sends anything leaves the status of the Flow card alone', async t => {
  const home = makeHome(t, { now: at('23:00') });
  home.values.withings_in_bed = false;
  await home.start();
  home.nights = [night(at('23:00') - 24 * 60 * MINUTE, at('23:00') - 16 * 60 * MINUTE)];
  await home.runCard('in_bed');

  await home.wait(8 * 60 * MINUTE);
  assert.ok(home.polls().length >= 32, 'asked time and again, with no live data to be had');
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_time_in_bed, 480);

  await home.runCard('out_of_bed');
  assert.equal(home.values.withings_last_sleep_duration, 480);
  assert.deepEqual(home.flows.filter(name => name !== 'summary'), ['in', 'out']);
});

test('events from before the card was used come too late to change anything', async t => {
  const home = makeHome(t, { now: at('03:00') });
  home.values.withings_in_bed = true;
  home.values.withings_bed_trips = 0;
  home.store.stateSince = at('00:10');
  await home.start();

  const left = Date.now();
  await home.runCard('out_of_bed');
  await home.wait(90 * SECOND);
  const back = Date.now();
  await home.runCard('in_bed');

  // The mat tells the same, two minutes late.
  await home.wait(30 * SECOND);
  await home.bedEvent(false, left - SECOND);
  await home.wait(90 * SECOND);
  await home.bedEvent(true, back - SECOND);
  assert.deepEqual(home.flows, ['out', 'in']);
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_bed_trips, 1);
  assert.match(home.values.withings_last_bed_event, /03:01/, 'they did get here');

  await home.waitUntil('07:00');
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['out', 'in', 'out']);
});

test('of two events that arrive together, the newest decides', async t => {
  const home = makeHome(t, { now: at('03:05') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();

  const newest = home.bedEvent(true, at('03:02'));
  await home.bedEvent(false, at('03:00'));
  await newest;
  assert.equal(home.values.withings_in_bed, true);
  assert.deepEqual(home.flows, []);
  assert.match(home.values.withings_last_bed_event, /03:02/);
});

/** The three who can say that someone gets into bed. */
const GETTING_IN = {
  mat: home => home.bedEvent(true),
  card: home => home.runCard('in_bed'),
  button: home => home.press('button.set_in_bed')
};

test('after more than half a day in bed, getting into it is a new night', async t => {
  for (const [who, getIn] of Object.entries(GETTING_IN)) {
    const home = makeHome(t, { now: at('08:00') });
    home.values.withings_in_bed = true;
    home.values.withings_bed_trips = 2;
    home.store.stateSince = at('00:10');
    await home.start();

    // Nothing was heard of getting up at seven.
    await home.waitUntil('22:50');
    await getIn(home);
    assert.deepEqual(home.flows, ['in'], who);
    assert.equal(home.values.withings_bedtime, '22:50', who);
    assert.equal(home.values.withings_bed_trips, 0, who);
    if (who === 'button') assert.equal(home.warning, says(notice.set_in_bed, notice.connected));

    // That night is scored at last, and says nothing about this one.
    home.nights = [night(at('00:15'), at('07:00'))];
    await home.waitUntil('23:55');
    assert.equal(home.values.withings_in_bed, true, who);
    assert.equal(home.values.withings_time_in_bed, 65, who);
    assert.equal(home.values.withings_last_sleep_duration, 405, who);

    await home.wait(8 * 60 * MINUTE);
    await home.bedEvent(false);
    assert.equal(home.values.withings_last_sleep_duration, 545, who);
    assert.deepEqual(home.flows, ['in', 'summary', 'out'], who);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('live data that goes on for that long is one and the same stay', async t => {
  const home = makeHome(t, { configured: false });
  liveData(home, at('11:00'), 0);
  await home.start();
  await home.wait(14 * 60 * MINUTE);
  assert.equal(home.values.withings_in_bed, true);
  assert.deepEqual(home.flows, []);
  assert.ok(home.values.withings_time_in_bed > 13 * 60);
});

test('live data and a Flow card do not get in each other\'s way', async t => {
  const home = makeHome(t, { configured: false });
  home.values.withings_in_bed = false;
  await home.start();
  await home.wait(MINUTE);

  const write = home.device.setCapabilityValue;
  let goOn;
  home.device.setCapabilityValue = async (id, value) => {
    if (id === 'withings_bedtime' && !goOn) await new Promise(resolve => { goOn = resolve; });
    await write(id, value);
  };
  const now = Date.now() / 1000;
  home.series = [{ startdate: now - 60, enddate: now + 15 * 60, state: 1 }];
  await home.wait(15 * MINUTE);
  home.series = [];
  const told = home.runCard('out_of_bed');
  for (let i = 0; i < 40; i += 1) await new Promise(resolve => setImmediate(resolve));
  goOn();
  await told;
  assert.deepEqual(home.flows, ['in', 'out']);
  assert.equal(home.values.withings_in_bed, false);
});

test('a power cut at the mat ends a night, but does not empty the bed', async t => {
  for (const [who, getIn] of Object.entries(GETTING_IN)) {
    const home = makeHome(t, { now: at('02:00') });
    home.values.withings_in_bed = true;
    home.values.withings_bedtime = '23:10';
    home.store.stateSince = at('02:00') - 170 * MINUTE;
    await home.start();

    // Without power from 03:30. Nobody has left the bed.
    await home.waitUntil('04:21');
    await getIn(home);
    assert.deepEqual(home.flows, [], who);

    home.nights = [night(at('02:00') - 170 * MINUTE, at('03:30'))];
    await home.waitUntil('06:00');
    assert.equal(home.values.withings_in_bed, true, who);
    assert.deepEqual(home.flows, ['summary'], who);

    await home.waitUntil('07:10');
    await home.bedEvent(false);
    assert.deepEqual(home.flows, ['summary', 'out'], who);
    assert.equal(home.values.withings_bedtime, '23:10', who);
    assert.equal(home.values.withings_last_sleep_duration, 480, who);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a bed event waits for a night that is halfway through emptying the bed', async t => {
  const home = makeHome(t, { now: at('06:30') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('08:00');

  const write = home.device.setStoreValue;
  let goOn;
  home.device.setStoreValue = async (key, value) => {
    if (key === 'stateSince' && !goOn) await new Promise(resolve => { goOn = resolve; });
    await write(key, value);
  };
  home.nights = [night(at('00:15'), at('07:00'))];
  const fetched = home.device._backfillLastNight();
  while (!goOn) await new Promise(resolve => setImmediate(resolve));
  await home.bedEvent(true);
  assert.deepEqual(home.flows, []);
  goOn();
  await fetched;
  await home.wait(MINUTE);
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_time_in_bed, 1);
  assert.deepEqual(home.flows.sort(), ['in', 'missed']);
});

test('a get-up that was lost has the notifications rebuilt at once', async t => {
  const home = makeHome(t, { now: at('06:30') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('07:35');
  const before = home.subscribeCalls.length;
  home.nights = [night(at('00:15'), at('07:00'))];
  await home.waitUntil('07:50');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['summary', 'missed']);
  assert.deepEqual(home.subscribeCalls.slice(before), [{ force: true }]);
});

test('live data from before the card was used does not change it back', async t => {
  const home = makeHome(t, { now: at('22:45') });
  home.values.withings_in_bed = false;
  await home.start();
  await home.waitUntil('22:50');
  home.series = [{ startdate: at('22:40') / 1000, enddate: at('22:44') / 1000 }];
  await home.waitUntil('22:52');
  assert.equal(home.values.withings_in_bed, false);

  await home.runCard('in_bed');
  await home.wait(MINUTE);
  assert.equal(home.values.withings_in_bed, true, 'sat on the bed a while ago, and now in it');

  // Said on the way up, and up half a minute later.
  await home.waitUntil('23:30');
  await home.runCard('out_of_bed');
  home.series = [{ startdate: at('22:55') / 1000, enddate: (at('23:30') + 30 * SECOND) / 1000 }];
  await home.wait(10 * MINUTE);
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['in', 'out']);

  // Back in bed without a word, and that is seen.
  home.series = [{ startdate: at('23:41') / 1000, enddate: at('23:46') / 1000 }];
  await home.waitUntil('23:47');
  assert.equal(home.values.withings_in_bed, true);
});

test('live data that is minutes behind does not put anyone out of bed', async t => {
  for (const behind of [2, 6, 8]) {
    const home = makeHome(t, { now: at('22:55') });
    home.values.withings_in_bed = false;
    await home.start();
    await home.waitUntil('23:01');
    await home.runCard('in_bed');
    liveData(home, at('23:00'), behind * MINUTE, at('23:40'));
    await home.waitUntil('23:40');
    assert.deepEqual(home.flows, ['in'], `${behind} minutes behind`);
    await home.waitUntil('23:50');
    assert.deepEqual(home.flows, ['in', 'out'], `${behind} minutes behind`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('nor after a restart, and a bed left while the app was away is for the scored night to find', async t => {
  for (const leftMs of [Infinity, at('02:10')]) {
    const home = makeHome(t, { now: at('02:15') });
    Object.assign(home.values, { withings_in_bed: true, withings_wakeup_time: '06:50' });
    Object.assign(home.store, { stateSince: at('00:00'), lastEventMs: at('00:00') });
    liveData(home, at('00:00'), leftMs === Infinity ? 6 * MINUTE : 0, leftMs);
    await home.start();
    await home.wait(4 * MINUTE);
    assert.equal(home.values.withings_in_bed, true);
    assert.equal(home.values.withings_wakeup_time, '06:50');
    assert.deepEqual(home.flows, []);

    const looks = home.polls().length;
    assert.equal(looks, 2, 'the notifications are trusted from then on');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('on a mat without bed events, live data finds it', async t => {
  const home = makeHome(t, { now: at('02:15') });
  Object.assign(home.values, { withings_in_bed: true, withings_wakeup_time: '06:50' });
  home.store.stateSince = at('00:00');
  liveData(home, at('00:00'), 0, at('02:10'));
  await home.start();
  await home.wait(4 * MINUTE);
  assert.equal(home.values.withings_in_bed, false);
  assert.equal(home.values.withings_wakeup_time, '02:17');
  assert.deepEqual(home.flows, [], 'found, not seen');
});

test('live data from before the last bed event says nothing', async t => {
  const home = makeHome(t, { now: at('23:02') });
  Object.assign(home.values, { withings_in_bed: true, withings_bedtime: '23:01' });
  Object.assign(home.store, { stateSince: at('23:01'), lastEventMs: at('23:01'), lastBedOutMs: at('22:57') });
  liveData(home, at('22:50'), 0, at('22:57'));
  await home.start();
  await home.wait(5 * MINUTE);
  assert.equal(home.values.withings_in_bed, true);
});

test('nor does the last of it, when it comes in after the get-up', async t => {
  const home = makeHome(t, { now: at('07:02') });
  Object.assign(home.values, { withings_in_bed: false, withings_wakeup_time: '07:00' });
  Object.assign(home.store, { stateSince: at('07:00'), lastEventMs: at('07:00'), lastBedOutMs: at('07:00') });
  liveData(home, at('00:10'), 4 * MINUTE, at('07:00'));
  await home.start();
  await home.wait(5 * MINUTE);
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, []);
});

test('someone found in bed after a start has a bedtime of their own', async t => {
  const home = makeHome(t, { now: at('23:30') });
  Object.assign(home.values, { withings_in_bed: false, withings_bedtime: '22:15' });
  Object.assign(home.store, { stateSince: at('07:00'), lastEventMs: at('07:00'), lastBedOutMs: at('07:00') });
  liveData(home, at('23:00'), MINUTE);
  await home.start();
  await home.wait(2 * MINUTE);
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_bedtime, '23:32');
  assert.deepEqual(home.flows, []);
});

test('an event from before the night that emptied the bed comes too late', async t => {
  const home = makeHome(t, { now: at('06:30') });
  Object.assign(home.values, { withings_in_bed: true, withings_bed_trips: 0 });
  home.store.stateSince = at('00:00');
  await home.start();
  home.nights = [night(at('00:05'), at('07:00'))];
  await home.waitUntil('08:00');
  assert.deepEqual(home.flows, ['summary', 'missed']);
  await home.bedEvent(true, at('06:40'));
  assert.equal(home.values.withings_in_bed, false);
  assert.equal(home.values.withings_bed_trips, 0);
  assert.deepEqual(home.flows, ['summary', 'missed']);
  await home.bedEvent(true);
  assert.deepEqual(home.flows, ['summary', 'missed', 'in']);
});

test('out and in again with the Flow card is a trip, not a press taken back', async t => {
  const home = makeHome(t, { now: at('03:00') });
  Object.assign(home.values, { withings_in_bed: true, withings_bed_trips: 0 });
  await home.start();
  await home.runCard('out_of_bed');
  await home.wait(3 * MINUTE);
  await home.runCard('in_bed');
  assert.equal(home.values.withings_bed_trips, 1);
  assert.equal(home.values.withings_bedtime, '03:03');
});

test('without webhook config the buttons say nothing about notifications', async t => {
  const home = makeHome(t, { configured: false });
  await home.start();
  await home.press('button.refresh');
  assert.equal(home.warning, notice.no_night);
  await home.press('button.set_in_bed');
  assert.equal(home.warning, notice.set_in_bed);
});

test('webhook config that is taken away leaves no old reason behind', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  home.online = true;
  home.device.homey.app._config = () => undefined;
  await home.press('button.refresh');
  assert.equal(home.warning, notice.no_night);
});

test('a device stopped while it is asking leaves nothing behind', async t => {
  const home = makeHome(t);
  await home.start();
  const release = home.keepWaiting();
  await home.press('button.refresh');
  await home.device.onUninit();
  await release();
  assert.equal(home.timersLeft(), 0);
});

test('a device stopped while the webhook is being set up does not try again', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  const fail = home.keepWebhookWaiting();
  await home.wait(30 * SECOND);
  await home.device.onUninit();
  await fail();
  assert.equal(home.timers.length, 0);
});

test('a device stopped while the outcome is up leaves nothing behind either', async t => {
  const home = makeHome(t);
  await home.start();
  await home.press('button.refresh');
  await home.device.onUninit();
  assert.equal(home.timersLeft(), 0);
});

test('a scored night settles the doubt only when it ended after the time in doubt', async t => {
  for (const [ended, settled] of [['07:20', false], ['10:30', true]]) {
    const home = makeHome(t, { now: at('05:59') });
    home.values.withings_in_bed = true;
    home.values.withings_time_in_bed = 359;
    home.store.stateSince = at('00:00');
    await home.start();
    await home.waitUntil('06:00');
    home.powerCut();
    home.passWithoutPower('10:00');
    await home.start();
    assert.match(home.warning, /^Homey got no bed notifications from Nov 3, 0\d:\d\d to Nov 3, 10:00/);

    await home.waitUntil('10:40');
    home.nights = [night(at('00:00'), at(ended))];
    await home.waitUntil('11:05');
    assert.equal(home.values.withings_in_bed, false, ended);
    assert.equal(home.warning === null, settled, ended);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('with the bed empty, the doubt goes with the next night that is scored', async t => {
  const home = makeHome(t, { now: at('05:59') });
  home.values.withings_in_bed = false;
  home.values.withings_time_out_of_bed = 359;
  home.store.stateSince = at('00:00');
  await home.start();
  await home.waitUntil('06:00');
  home.powerCut();
  home.passWithoutPower('06:20');
  await home.start();
  assert.match(home.warning, /^Homey got no bed notifications/);

  // This mat sends no bed events.
  home.nights = [night(at('00:30'), at('05:50'))];
  await home.waitUntil('08:00');
  assert.match(home.warning, /^Homey got no bed notifications/, 'from before the time in doubt');
  home.nights.push(night(at('12:00'), at('15:30')));
  await home.waitUntil('17:00');
  assert.equal(home.warning, null);
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['summary', 'summary']);
});

test('a message is not sent again for every failed attempt', async t => {
  const home = makeHome(t);
  home.online = false;
  await home.start();
  await home.wait(60 * MINUTE);
  assert.deepEqual(home.said, [english.error.not_listening]);
});

test('choices made in settings that are gone change nothing', async t => {
  const home = makeHome(t);
  home.settings = { poll_interval_seconds: 0, bed_freshness_seconds: 60, resubscribe_hours: 168 };
  await home.start();
  const before = home.subscribeCalls.length;

  await home.wait(5 * MINUTE);
  assert.equal(home.polls().length, 1);
  const [from, to] = home.polls().at(-1).arguments;
  assert.equal(to - from, 600, 'twice the five minutes that count as recent');

  await home.wait(6 * 60 * MINUTE);
  assert.equal(home.subscribeCalls.length - before, 6);
});

test('the last-event tile shows deliveries only, not corrections', async t => {
  const home = makeHome(t);
  await home.start();
  await home.press('button.set_in_bed');
  assert.equal(home.values.withings_last_bed_event, undefined);
  assert.equal(home.store.lastEventMs, undefined);
});

test('a device paired before the buttons existed gets them, as maintenance actions', async t => {
  const home = makeHome(t);
  for (const id of BUTTONS) home.capabilities.delete(id);
  await home.start();

  for (const id of BUTTONS) {
    assert.ok(home.capabilities.has(id));
    assert.equal(home.options[id].maintenanceAction, true);
    assert.equal(home.options[id].title.no, manifest.drivers[0].capabilitiesOptions[id].title.no);
    assert.equal(typeof home.listeners[id], 'function');
  }
});

test('the time the app last ran is read off the running counter', () => {
  const stateSinceMs = at('08:00');
  const base = { stateSinceMs, minutesInBed: 30, minutesOutOfBed: 90 };
  assert.equal(lastAliveMs({ ...base, inBed: true }), at('08:30'));
  assert.equal(lastAliveMs({ ...base, inBed: false }), at('09:30'));
  assert.equal(lastAliveMs({ ...base, inBed: null }), at('09:30'));
  assert.equal(lastAliveMs({ ...base, inBed: false, minutesOutOfBed: 0 }), stateSinceMs);
  assert.equal(lastAliveMs({ ...base, inBed: false, minutesOutOfBed: null }), null);
  assert.equal(lastAliveMs({ ...base, stateSinceMs: null }), null);
});

test('the buttons sit under maintenance and name the status and the Flow card as Homey shows them', () => {
  const driver = manifest.drivers[0];
  const status = driver.capabilitiesOptions.withings_in_bed;
  const card = id => manifest.flow.triggers.find(trigger => trigger.id === id).titleFormatted;
  const expected = {
    'button.set_in_bed': [status.titleTrue, card('withings_bed_in')],
    'button.set_out_of_bed': [status.titleFalse, card('withings_bed_out')]
  };

  for (const [id, [words, cardTitle]] of Object.entries(expected)) {
    const options = driver.capabilitiesOptions[id];
    assert.ok(driver.capabilities.includes(id));
    assert.equal(options.maintenanceAction, true);
    for (const language of LANGUAGES) {
      assert.ok(options.title[language].includes(words[language]), `${id} title ${language}`);
      assert.ok(options.desc[language].includes(cardTitle[language]), `${id} desc ${language}`);
    }
  }
});

test('every button says in every language what it does and where the outcome shows', () => {
  const { capabilities, capabilitiesOptions } = manifest.drivers[0];
  assert.deepEqual(capabilities.filter(id => id.startsWith('button.')), BUTTONS);

  const lastSentence = text => text.match(/[^.]+\.$/)[0].trim();
  for (const language of LANGUAGES) {
    const texts = BUTTONS.map(id => capabilitiesOptions[id]);
    assert.ok(texts.every(({ maintenanceAction, uiQuickAction }) => maintenanceAction === true && uiQuickAction === false));
    assert.equal(new Set(texts.map(({ title }) => title[language])).size, BUTTONS.length, language);
    assert.equal(new Set(texts.map(({ desc }) => lastSentence(desc[language]))).size, 1, language);
  }
});

test('the Flow card offers the status as the tile shows it, and names the cards it starts', () => {
  const { triggers, actions } = manifest.flow;
  const card = actions.find(({ id }) => id === 'withings_set_bed_status');
  const status = manifest.drivers[0].capabilitiesOptions.withings_in_bed;
  const [, choice] = card.args;
  assert.deepEqual(choice.values, [{ id: 'in_bed', title: status.titleTrue }, { id: 'out_of_bed', title: status.titleFalse }]);

  for (const language of LANGUAGES) {
    assert.match(card.titleFormatted[language], /\[\[status\]\]/, language);
    assert.ok(choice.title[language], language);
    for (const id of ['withings_bed_in', 'withings_bed_out']) {
      assert.ok(card.hint[language].includes(triggers.find(trigger => trigger.id === id).titleFormatted[language]), `${id} ${language}`);
    }
  }
});

test('what Flows already made refer to on the cards stays as it was', () => {
  const contract = Object.fromEntries(Object.entries(manifest.flow).map(([kind, cards]) => [kind, cards.map(card => [
    card.id,
    card.args.map(arg => `${arg.name}:${arg.type}${arg.values ? `:${arg.values.map(({ id }) => id)}` : ''}`).join(' '),
    (card.tokens || []).map(token => `${token.name}:${token.type}`).join(' ')
  ].join(' | ').trim())]));
  const night = ['minutes:number', 'readable:string', ...['score', 'heart_rate', 'breathing_rate', 'total_sleep', 'awake_time',
    'wakeup_count', 'light_sleep', 'deep_sleep', 'rem_sleep', 'sleep_efficiency', 'sleep_latency', 'waso', 'out_of_bed_count'
  ].map(name => `${name}:number`)].join(' ');
  assert.deepEqual(contract, {
    triggers: [
      'withings_bed_in | device:device |',
      'withings_bed_out | device:device |',
      'withings_bed_out_missed | device:device | clock:string late_minutes:number',
      'withings_subscription_lost | device:device |',
      `withings_summary_ready | device:device | ${night}`,
      'withings_reauthorize_needed | device:device |'
    ],
    conditions: ['withings_is_in_bed | device:device |', 'withings_in_bed_longer_than | device:device minutes:number |'],
    actions: ['withings_set_bed_status | device:device status:dropdown:in_bed,out_of_bed |', 'withings_resubscribe | device:device |']
  });
});

test('every Flow card is explained in every language, and names other cards and the status as Homey shows them', () => {
  const { triggers, conditions, actions } = manifest.flow;
  const shown = id => triggers.find(card => card.id === id);
  const status = manifest.drivers[0].capabilitiesOptions.withings_in_bed;
  for (const card of [...triggers, ...conditions, ...actions]) {
    assert.deepEqual(Object.keys(card.hint).sort(), [...LANGUAGES].sort(), card.id);
    for (const token of card.tokens || []) assert.equal(typeof token.example, 'string', `${card.id} ${token.name}`);
  }
  for (const language of LANGUAGES) {
    assert.ok(shown('withings_bed_in').hint[language].includes(status.titleTrue[language]), language);
    assert.ok(shown('withings_bed_out').hint[language].includes(shown('withings_bed_out_missed').titleFormatted[language]), language);
  }
});

test('advanced settings hold only what the code reads, and the code reads only those', () => {
  const source = require('fs').readFileSync(require.resolve('../drivers/sleep_analyzer/device'), 'utf8');
  const read = new Set([...source.matchAll(/getSetting\('([^']+)'\)/g)].map(match => match[1]));
  const offered = manifest.drivers[0].settings.flatMap(setting => setting.children || [setting]).map(({ id }) => id);
  assert.deepEqual(offered, ['min_night_minutes', 'skip_watch_nights']);
  assert.deepEqual([...read].sort(), offered);
});

test('the messages on the device exist in every language, with both times', () => {
  for (const language of LANGUAGES) {
    const { error } = require(`../locales/${language}.json`);
    assert.ok(error.not_listening, language);
    assert.match(error.events_missed, /__from__/, language);
    assert.match(error.events_missed, /__to__/, language);
    if (language !== 'en') {
      assert.notEqual(error.not_listening, english.error.not_listening, language);
      assert.notEqual(error.events_missed, english.error.events_missed, language);
      assert.notEqual(error.subscription_degraded, english.error.subscription_degraded, language);
    }
  }
});

test('the outcomes exist in every language and name the status and the Flow card as Homey shows them', () => {
  const status = manifest.drivers[0].capabilitiesOptions.withings_in_bed;
  const card = id => manifest.flow.triggers.find(trigger => trigger.id === id).titleFormatted;
  for (const language of LANGUAGES) {
    const words = require(`../locales/${language}.json`).notice;
    assert.deepEqual(Object.keys(words), Object.keys(notice), language);
    assert.match(words.night, /__from__.*__to__/, language);
    for (const key of ['set_in_bed', 'already_in_bed']) assert.ok(words[key].includes(status.titleTrue[language]), `${key} ${language}`);
    for (const key of ['set_out_of_bed', 'already_out_of_bed']) assert.ok(words[key].includes(status.titleFalse[language]), `${key} ${language}`);
    assert.ok(words.set_in_bed.includes(card('withings_bed_in')[language]), language);
    assert.ok(words.set_out_of_bed.includes(card('withings_bed_out')[language]), language);
    for (const name of [status.titleTrue, status.titleFalse, card('withings_bed_out')]) {
      assert.ok(words.bed_emptied.includes(name[language]), `bed_emptied ${language}`);
    }
    if (language !== 'en') {
      for (const key of Object.keys(notice)) assert.notEqual(words[key], notice[key], `${key} ${language}`);
    }
  }
});
