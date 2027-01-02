'use strict';

const test = require('node:test');
const assert = require('node:assert');

const english = require('../locales/en.json');
const { makeHome, at, night, liveData, SECOND, MINUTE } = require('../tools/simulated-homey');

const HOUR = 60 * MINUTE;
const NOT_TOLD = english.error.not_listening;
const { notice } = english;
const says = (...lines) => lines.join('\n\n');

/** An evening at home, with nobody in bed since this morning. */
async function evening(t, clock = '22:00') {
  const home = makeHome(t, { now: at(clock) });
  home.values.withings_in_bed = false;
  home.store.stateSince = at('07:00');
  home.store.lastEventMs = at('07:00');
  home.nights = [night(at('00:22'), at('07:02'))];
  home.store.summarySeenMs = at('07:02');
  await home.start();
  return home;
}

// --- noticed, told and put right -------------------------------------------

test('the internet going while Homey keeps running is noticed, told about and put right', async t => {
  const home = await evening(t);
  await home.waitUntil('22:42');
  assert.equal(home.values.withings_subscription_ok, true);

  home.internetGoes();
  await home.waitUntil('22:48');
  assert.equal(home.values.withings_subscription_ok, false);
  await home.bedEvent(true);
  await home.waitUntil('22:55');
  assert.equal(home.warning, NOT_TOLD);

  await home.waitUntil('23:10');
  home.internetReturns();
  await home.waitUntil('23:13');
  assert.equal(home.values.withings_subscription_ok, true);
  assert.match(home.warning, /^Homey got no bed notifications from Nov 3, 22:40 to Nov 3, 23:1\d, so the bed status may be wrong\./);
  assert.deepEqual(home.flows, []);

  await home.press('button.set_in_bed');
  await home.wait(3 * MINUTE);
  assert.equal(home.warning, null);
  await home.wait(7 * HOUR);
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['in', 'out']);
});

test('getting into bed unheard, the morning still starts its Flows', async t => {
  const home = await evening(t);
  await home.waitUntil('22:42');
  home.internetGoes();
  await home.waitUntil('22:50');
  await home.bedEvent(true);
  await home.waitUntil('23:10');
  home.internetReturns();
  await home.wait(8 * HOUR + 8 * MINUTE);
  assert.match(home.warning, /^Homey got no bed notifications/);

  const left = Date.now();
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['out']);
  assert.equal(home.warning, null);
  assert.equal(home.values.withings_wakeup_time, '07:18');
  assert.equal(home.values.withings_time_out_of_bed, 0);
  assert.equal(home.values.withings_last_sleep_duration, 400, 'nobody knows yet how long it was');

  home.nights = [night(at('22:58'), left - 5 * MINUTE)];
  await home.wait(10 * MINUTE);
  assert.equal(home.values.withings_last_sleep_duration, 495);
  assert.equal(home.values.withings_bedtime, '22:58');

  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['out', 'summary'], 'an empty bed is left only once');
});

test('a short stay that ended unheard does not keep bedtime from starting its Flows', async t => {
  const home = await evening(t, '18:00');
  for (const [clock, inBed] of [['19:05', true], ['19:15', false], ['19:30', true]]) {
    await home.waitUntil(clock);
    await home.bedEvent(inBed);
  }
  assert.equal(home.values.withings_bed_trips, 1);
  await home.waitUntil('19:40');
  home.internetGoes();
  await home.waitUntil('20:20');
  home.internetReturns();
  await home.waitUntil('23:00');
  await home.bedEvent(true);
  assert.deepEqual(home.flows, ['in', 'out', 'in', 'in']);
  assert.equal(home.values.withings_bedtime, '23:00');
  assert.equal(home.values.withings_bed_trips, 0);
  assert.equal(home.warning, null);
});

test('a trip at night that began unheard is still a trip', async t => {
  const home = await evening(t);
  await home.waitUntil('23:00');
  await home.bedEvent(true);
  await home.wait(3 * HOUR);
  home.internetGoes();
  await home.wait(90 * MINUTE);
  home.internetReturns();
  await home.wait(15 * MINUTE);
  await home.bedEvent(true);
  assert.deepEqual(home.flows, ['in', 'in']);
  assert.equal(home.values.withings_bed_trips, 1);
});

test('a mat that says how it is when the power is back starts nothing', async t => {
  const home = await evening(t);
  await home.waitUntil('22:30');
  await home.bedEvent(true);
  await home.waitUntil('22:40');
  home.powerCut();
  home.passWithoutPower('23:20');
  await home.start();
  await home.waitUntil('23:25');
  assert.match(home.warning, /^Homey got no bed notifications/);
  await home.bedEvent(true);
  assert.deepEqual(home.flows, ['in']);
  assert.equal(home.values.withings_bedtime, '22:30');
});

test('only the mat itself can prove that someone was in bed', async t => {
  const home = await evening(t);
  home.internetGoes();
  await home.wait(30 * MINUTE);
  home.internetReturns();
  await home.wait(3 * MINUTE);

  // With its power back as well, the mat may begin by saying that the bed is empty.
  const unheard = { ...home.store.unheard };
  await home.bedEvent(false);
  assert.deepEqual(home.flows, []);

  home.store.unheard = unheard;
  await home.wait(HOUR);
  await home.runCard('out_of_bed');
  assert.deepEqual(home.flows, []);

  home.store.unheard = unheard;
  await home.press('button.set_out_of_bed');
  assert.deepEqual(home.flows, []);
  assert.match(home.warning, /^The status already was "Out of bed"/);
});

test('a get-up lost in an outage is put right from the night, and nothing locks up', async t => {
  const home = makeHome(t, { now: at('06:00') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('06:31');
  home.internetGoes();
  await home.waitUntil('07:00');
  await home.bedEvent(false);
  await home.waitUntil('07:25');
  home.nights = [night(at('00:15'), at('07:00'))];
  home.internetReturns();

  await home.waitUntil('07:40');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['summary', 'missed']);
  assert.equal(home.values.withings_subscription_ok, true);

  const before = home.subscribeCalls.length;
  await home.wait(3 * HOUR);
  assert.equal(home.subscribeCalls.length - before, 3);
  await home.press('button.refresh');
  assert.match(home.warning, /connected\.$/);
});

test('a router that starts again is not told about, but the webhook is set up anew', async t => {
  const home = makeHome(t);
  await home.start();
  await home.waitUntil('12:19');
  home.internetGoes();
  await home.waitUntil('12:23');
  home.internetReturns();
  await home.waitUntil('12:30');
  assert.equal(home.webhooks, 2);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.deepEqual(home.said, []);
  assert.equal(home.store.unheard, undefined);
});

test('a restart in the middle of an outage remembers when it began', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('22:30');
  home.powerCut();
  home.passWithoutPower('22:33');
  await home.start();
  await home.waitUntil('22:50');
  home.internetReturns();
  await home.waitUntil('22:54');
  assert.match(home.warning, /from Nov 3, 22:10 to Nov 3, 22:5\d/);
});

test('a bed event just before the outage does not hide it', async t => {
  const home = await evening(t);
  await home.waitUntil('22:41');
  await home.bedEvent(true);
  home.internetGoes();
  await home.waitUntil('22:55');
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, NOT_TOLD);
});

test('an outage that lets up for a moment is one outage', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.relay = 'loses them';
  await home.waitUntil('22:30');
  home.device.onWebhookLost({ heardMs: at('22:29'), deafMs: at('22:30') });
  home.relay = 'passes on';
  await home.waitUntil('22:40');
  assert.match(home.warning, /from Nov 3, 22:10 to Nov 3, 22:3\d/);
});

test('a check at Withings that is under way when the outage is noticed does not have the last word', async t => {
  const home = await evening(t);
  await home.waitUntil('22:59');
  home.relay = 'loses them';
  const withingsAnswers = home.keepWaiting();
  await home.waitUntil('23:03');
  await withingsAnswers();
  await home.waitUntil('23:04');
  assert.equal(home.values.withings_subscription_ok, false);

  home.relay = 'passes on';
  await home.waitUntil('23:07');
  assert.equal(home.values.withings_subscription_ok, true);
});

test('told by a button during the outage, only what came after is in doubt', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('22:40');
  await home.press('button.set_in_bed');
  await home.waitUntil('23:00');
  home.internetReturns();
  await home.waitUntil('23:04');
  assert.match(home.warning, /from Nov 3, 22:40 to Nov 3, 23:0\d/);
});

test('told by a button just before it is over, nothing is in doubt', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('22:40');
  await home.press('button.set_in_bed');
  home.internetReturns();
  await home.waitUntil('22:45');
  assert.equal(home.values.withings_subscription_ok, true);
  assert.equal(home.store.unheard, undefined);
  assert.equal(home.warning, null);
});

test('a fault at Withings from before the outage does not hold up the webhook', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 503;
  await home.device.renewSubscriptions({ force: true });
  await home.waitUntil('12:21');
  home.internetGoes();
  await home.waitUntil('12:28');
  home.internetReturns();
  home.withingsStatus = null;
  await home.wait(45 * SECOND);
  assert.equal(home.values.withings_subscription_ok, true);
});

test('an outage right after another is noticed too, when a bed event was the first to get here', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('22:40');
  await home.wait(5 * SECOND);
  home.internetReturns();
  await home.bedEvent(true);
  await home.wait(MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);

  home.internetGoes();
  await home.waitUntil('22:55');
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, NOT_TOLD);
});

test('what gets here in a moment between two outages is no proof for the next webhook', async t => {
  const home = await evening(t, '12:30');
  await home.waitUntil('13:01');
  home.internetGoes();
  await home.waitUntil('13:20');
  home.deliver = home.cutOff;
  await home.bedEvent(true);
  home.deliver = null;
  await home.waitUntil('14:00');

  // The internet is back, and Homey's own connection is not.
  home.internetReturns();
  home.relay = 'loses them';
  await home.waitUntil('14:10');
  assert.equal(home.values.withings_subscription_ok, false);
  home.relay = 'passes on';
  await home.waitUntil('14:13');
  assert.equal(home.values.withings_subscription_ok, true);
  assert.match(home.warning, /to Nov 3, 14:1\d/);
});

test('a bed event and the end of the outage it ends do not get in each other\'s way', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('22:40');
  let goOn;
  home.device._inTurn(() => new Promise(resolve => { goOn = resolve; }));
  home.internetReturns();
  await home.wait(2 * MINUTE);
  assert.equal(home.store.unheard, undefined);
  goOn();
  await home.wait(SECOND);
  assert.ok(home.store.unheard);
  assert.equal(home.store.silentSinceMs, undefined);
});

test('the last mat removed during an outage at the cloud leaves nothing at Withings', async t => {
  const home = makeHome(t);
  await home.start();
  await home.waitUntil('12:04');
  home.relay = 'loses them';
  await home.waitUntil('12:30');
  const revoked = [];
  home.device.api.revoke = async (url, appli) => { revoked.push([url, appli]); };
  await home.device.onDeleted();
  const url = 'https://webhooks.athom.com/webhook/id/?homey=homey-id';
  assert.deepEqual(revoked, [[url, 50], [url, 51]]);
});

test('checks that were turned away do not make a long outage look short', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('12:06');
  home.relay = 429;
  await home.waitUntil('13:16');
  home.relay = 'loses them';
  await home.press('button.refresh');
  await home.wait(20 * SECOND);
  home.relay = 'passes on';
  await home.waitUntil('13:19');
  assert.equal(home.values.withings_subscription_ok, true);
  assert.match(home.warning, /^Homey got no bed notifications from Nov 3, 12:05 to Nov 3, 13:1\d/);
});

// --- what the check proves, and what it does not -----------------------------

test('a webhook that is registered but gets nothing is not taken for one that works', async t => {
  const home = makeHome(t);
  await home.start();
  await home.wait(MINUTE);
  home.relay = 'loses them';
  await home.wait(20 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, NOT_TOLD);

  const { webhooks, checks } = home;
  await home.wait(HOUR);
  assert.equal(home.webhooks - webhooks, 28, 'registered again about every two minutes');
  assert.equal(home.checks - checks, 28, 'with one message each');

  // Nor after a restart, which knows nothing about it.
  home.powerCut();
  home.passWithoutPower('13:22');
  await home.start();
  await home.wait(30 * SECOND);
  assert.equal(home.values.withings_subscription_ok, false);
  await home.waitUntil('13:40');
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, NOT_TOLD);

  home.relay = 'passes on';
  await home.wait(3 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.match(home.warning, /^Homey got no bed notifications/);
});

test('one message that is lost on the way proves nothing', async t => {
  const home = makeHome(t);
  await home.start();
  await home.waitUntil('12:04');
  home.relay = 'loses them';
  await home.waitUntil('12:05');
  await home.wait(20 * SECOND);
  home.relay = 'passes on';
  await home.waitUntil('12:30');
  assert.equal(home.webhooks, 1);
  assert.deepEqual(home.said, []);
});

test('messages that are slow get here all the same', async t => {
  const home = makeHome(t);
  await home.start();
  home.relay = 'is slow';
  await home.wait(5 * HOUR);
  assert.equal(home.webhooks, 1);
  assert.deepEqual(home.said, []);
});

test('where the check has never worked, nothing is concluded from it', async t => {
  const home = await evening(t, '12:00');
  home.appSettings = {};
  home.relay = 'loses checks';
  await home.wait(5 * HOUR);
  await home.bedEvent(true);
  await home.wait(5 * HOUR);
  assert.equal(home.webhooks, 1);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.deepEqual(home.said, []);
});

test('bed events in the meantime work as ever, and do not make the three hours longer', async t => {
  const home = await evening(t, '21:00');
  home.relay = 'loses checks';
  await home.waitUntil('23:02');
  assert.equal(home.warning, NOT_TOLD);

  await home.bedEvent(true);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.equal(home.warning, null);
  assert.deepEqual(home.flows, ['in']);

  await home.wait(80 * MINUTE);
  const { webhooks } = home;
  assert.equal(home.values.withings_subscription_ok, true);
  await home.wait(5 * HOUR);
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['in', 'out']);

  home.powerCut();
  await home.start();
  await home.wait(5 * HOUR);
  assert.equal(home.webhooks, webhooks + 1);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.equal(home.warning, null);
});

test('when it is only its own messages that are stopped, the app gives up on them after three hours', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('12:04');
  home.relay = 'loses checks';
  home.lost = [50, 51];
  await home.waitUntil('15:05');
  assert.equal(home.warning, NOT_TOLD);
  assert.deepEqual(home.flows, []);

  await home.waitUntil('15:12');
  assert.equal(home.values.withings_subscription_ok, true);
  await home.waitUntil('16:05');
  assert.deepEqual(home.flows, ['lost'], 'the subscriptions are looked after again');

  const { webhooks } = home;
  await home.wait(24 * HOUR);
  assert.equal(home.webhooks, webhooks);
  assert.equal(home.values.withings_subscription_ok, true);

  // Once they get here again, they mean something again.
  home.relay = 'passes on';
  await home.wait(6 * MINUTE);
  home.relay = 'loses them';
  await home.wait(10 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, false);
});

test('those three hours do not go while the internet is away', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('12:04');
  home.relay = 'loses them';
  await home.waitUntil('12:30');
  home.internetGoes();
  await home.waitUntil('18:00');
  home.internetReturns();
  await home.waitUntil('18:10');
  assert.equal(home.values.withings_subscription_ok, false);
});

test('a cloud that can no longer be reached for an answer does not stop the checks', async t => {
  const home = await evening(t);
  home.device.homey.cloud.getHomeyId = () => new Promise(() => {});
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('22:25');
  assert.equal(home.warning, NOT_TOLD);
});

test('being turned away by the cloud says nothing about the webhook, also after a restart', async t => {
  const home = makeHome(t);
  await home.start();
  home.relay = 429;
  await home.wait(2 * HOUR);
  home.powerCut();
  await home.start();
  await home.wait(2 * HOUR);
  assert.equal(home.webhooks, 2);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.deepEqual(home.said, []);
});

test('a bed event between two lost checks is proof enough', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('12:04');
  home.relay = 'loses checks';
  await home.waitUntil('12:05');
  await home.wait(15 * SECOND);
  await home.bedEvent(true);
  await home.wait(2 * MINUTE);
  assert.equal(home.webhooks, 1);
  assert.deepEqual(home.flows, ['in']);
});

test('a check that is lost while the webhook is set up again after an outage proves nothing', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.relay = 'loses them';
  await home.waitUntil('22:40');
  assert.equal(home.warning, NOT_TOLD);

  // The first thing that gets here is a bed event. It sets everything going at once.
  home.relay = 'loses checks';
  await home.bedEvent(true);
  await home.wait(5 * SECOND);
  home.relay = 'passes on';
  await home.wait(MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);

  home.relay = 'loses them';
  await home.wait(8 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, false);
});

test('nor is a webhook taken for one that works because something got here before the last attempt failed', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.relay = 'loses them';
  await home.waitUntil('22:40');

  // The internet goes again just as a bed event has got here and the webhook is set up again.
  home.relay = 'passes on';
  const event = home.bedEvent(true);
  home.internetGoes();
  await event;
  await home.wait(5 * MINUTE);
  home.internetReturns();
  home.relay = 'loses them';
  await home.wait(2 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, false);
});

test('nor does one lost check and a bed event hide the outage that comes next', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('12:04');
  home.relay = 'loses them';
  await home.waitUntil('12:05');
  await home.wait(15 * SECOND);
  home.relay = 'passes on';
  await home.bedEvent(true);
  await home.waitUntil('12:06');
  home.internetGoes();
  await home.waitUntil('12:13');
  assert.equal(home.values.withings_subscription_ok, false);
});

test('an app that stops in the middle of a check leaves nothing behind', async t => {
  const home = makeHome(t);
  await home.start();
  await home.waitUntil('12:04');
  home.internetGoes();
  await home.waitUntil('12:05');
  await home.device.onUninit();
  await home.app.onUninit();
  await home.wait(10 * MINUTE);
  assert.equal(home.timers.length, 0);
  assert.equal(home.webhooks, 1);
});

// --- asked for by hand ---------------------------------------------------------

test('a press says at once that nothing gets here, before the app has found out', async t => {
  const home = await evening(t);
  await home.waitUntil('23:01');
  home.internetGoes();
  await home.press('button.set_in_bed');
  assert.equal(home.warning, says(notice.set_in_bed, notice.working));
  await home.wait(10 * SECOND);
  assert.equal(home.warning, says(notice.set_in_bed, NOT_TOLD));
  assert.equal(home.values.withings_subscription_ok, false);

  home.internetReturns();
  const before = home.subscribeCalls.length;
  await home.wait(MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.deepEqual(home.subscribeCalls.slice(before), [{ force: true }], 'the rebuild that was asked for');
});

test('a press that finds nothing getting here connects again, and says how that went', async t => {
  const home = await evening(t);
  await home.waitUntil('22:31');
  // The cloud has lost the webhook, and says ok to Withings all the same.
  home.deliver = null;
  const before = home.subscribeCalls.length;
  await home.press('button.set_in_bed');
  await home.wait(11 * SECOND);
  assert.equal(home.warning, says(notice.set_in_bed, notice.connected));
  assert.equal(home.webhooks, 2);
  assert.deepEqual(home.subscribeCalls.slice(before), [{ force: true }]);

  await home.wait(8 * HOUR);
  await home.bedEvent(false);
  assert.ok(home.flows.includes('out'));
});

test('a press while the app is finding out itself does not make it start over twice', async t => {
  const home = makeHome(t);
  await home.start();
  const lost = t.mock.method(home.device, 'onWebhookLost');
  await home.waitUntil('12:04');
  home.relay = 'loses them';
  await home.waitUntil('12:06');
  await home.wait(5 * SECOND);
  await home.press('button.set_in_bed');
  await home.wait(MINUTE);
  assert.equal(lost.mock.callCount(), 1);
});

test('a press does not wait for a check that cannot tell', async t => {
  const home = await evening(t);
  home.appSettings = {};
  home.relay = 'loses checks';
  await home.press('button.set_in_bed');
  assert.equal(home.warning, says(notice.set_in_bed, notice.connected));
  assert.equal(home.webhooks, 1);
});

// --- two mats ------------------------------------------------------------------

test('with two mats, both are told, and the other need not wait its turn', async t => {
  const home = makeHome(t, { now: at('22:00') });
  const other = home.addMat('other');
  for (const mat of [home, other]) mat.values.withings_in_bed = false;
  await home.start();
  assert.equal(home.webhooks, 1, 'one webhook for both');

  await home.waitUntil('22:31');
  home.internetGoes();
  await home.waitUntil('23:00');
  for (const mat of [home, other]) assert.equal(mat.warning, NOT_TOLD);

  home.internetReturns();
  await home.press('button.set_in_bed');
  for (const mat of [home, other]) assert.equal(mat.values.withings_subscription_ok, true);
  assert.match(other.warning, /from Nov 3, 22:30 to Nov 3, 23:00/);

  await home.wait(MINUTE);
  await home.bedEvent(true, Date.now(), other);
  assert.deepEqual(other.flows, ['in']);
  assert.equal(other.warning, null);
});

// --- late notifications ----------------------------------------------------------

test('a notification that Withings had to send again an hour later still counts', async t => {
  const home = await evening(t);
  await home.waitUntil('23:50');
  await home.bedEvent(true, at('22:50'));
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_bedtime, '22:50');
  assert.equal(home.values.withings_time_in_bed, 60);
  assert.deepEqual(home.flows, ['in']);
});

test('but it says nothing about what was lost after it happened', async t => {
  for (const first of ['the outage ends', 'it gets here']) {
    const home = await evening(t);
    await home.waitUntil('22:11');
    home.internetGoes();
    await home.waitUntil('23:30');
    home.internetReturns();
    if (first === 'the outage ends') await home.wait(5 * MINUTE);
    await home.bedEvent(true, at('22:20'));
    await home.wait(5 * MINUTE);
    assert.match(home.warning, /^Homey got no bed notifications from .* to Nov 3, 23:3\d/, first);
    assert.deepEqual(home.flows, ['in']);

    // One from now on does.
    await home.bedEvent(false);
    assert.equal(home.warning, null);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('an event that was on its way when the outage ended settles it', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.internetGoes();
  await home.waitUntil('23:30');
  home.internetReturns();
  await home.wait(2 * MINUTE);
  assert.match(home.warning, /^Homey got no bed notifications/);

  await home.bedEvent(true, at('23:29'));
  assert.equal(home.warning, null);
  assert.deepEqual(home.flows, ['in']);
});

test('a night that ended just before the outage did does not', async t => {
  const home = makeHome(t, { now: at('02:07') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('05:30');
  home.internetGoes();
  await home.waitUntil('06:10');
  // Up at 06:07 and back at 06:09, and both are lost.
  home.internetReturns();
  await home.waitUntil('06:20');
  home.nights = [night(at('00:15'), at('06:07'))];
  await home.waitUntil('07:00');
  assert.equal(home.values.withings_in_bed, false);
  assert.match(home.warning, /^Homey got no bed notifications/);

  await home.waitUntil('08:00');
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['summary', 'missed', 'out']);
});

test('a get-up that is minutes behind starts its Flows, though Withings has the night already', async t => {
  const home = makeHome(t, { now: at('02:05') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('07:04');
  home.nights = [night(at('00:15'), at('07:01'))];
  await home.waitUntil('07:22');
  await home.bedEvent(false, at('07:00'));
  assert.deepEqual(home.flows, ['out']);
  assert.equal(home.values.withings_in_bed, false);
  await home.wait(HOUR);
  assert.deepEqual(home.flows, ['out', 'summary']);
});

test('a short power cut ends the night at Withings, and the get-up still starts its Flows', async t => {
  const home = makeHome(t, { now: at('00:30') });
  Object.assign(home.values, { withings_in_bed: true, withings_time_in_bed: 20 });
  Object.assign(home.store, { stateSince: at('00:10'), lastEventMs: at('00:10') });
  await home.start();
  await home.waitUntil('02:00');
  home.powerCut();
  home.passWithoutPower('02:04');
  await home.start();
  assert.equal(home.warning, null, 'too short to tell about');

  home.nights = [night(at('00:15'), at('02:00'))];
  await home.waitUntil('03:30');
  assert.equal(home.values.withings_in_bed, false, 'nothing says that they sleep on');
  await home.bedEvent(false, at('02:08'));
  assert.deepEqual(home.flows, ['summary', 'missed'], 'that is the get-up the night ended with');

  await home.waitUntil('07:00');
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['summary', 'missed', 'out']);
  assert.equal(home.values.withings_wakeup_time, '07:00');

  await home.waitUntil('08:00');
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['summary', 'missed', 'out'], 'known to be empty from then on');
});

// Withings may count the night from some minutes after they lay down.
for (const began of ['22:30', '22:55']) {
  test(`nor does it stop them when getting into bed went unheard, for a night from ${began}`, async t => {
    const home = await evening(t);
    await home.waitUntil('22:10');
    home.internetGoes();
    await home.waitUntil('22:50');
    home.internetReturns();
    await home.waitUntil('23:30');
    assert.match(home.warning, /^Homey got no bed notifications/);

    // The mat loses its power for a moment at 02:00, and Withings scores what it has.
    const cutMs = at('23:30') + 2.5 * HOUR;
    await home.wait(3 * HOUR);
    home.nights = [night(at(began), cutMs)];
    await home.wait(1.5 * HOUR);
    assert.equal(home.warning, null);
    await home.wait(3 * HOUR);
    await home.bedEvent(false);
    assert.deepEqual(home.flows, ['summary', 'out']);
  });
}

test('a night slept elsewhere after an outage does not change how long the bed has been empty', async t => {
  const home = await evening(t, '18:00');
  const leftMs = home.store.stateSince;
  await home.waitUntil('18:10');
  home.internetGoes();
  await home.waitUntil('18:40');
  home.internetReturns();
  await home.wait(13 * HOUR);
  assert.match(home.warning, /^Homey got no bed notifications/);
  home.nights = [night(at('23:30'), Date.now())];
  await home.wait(2 * HOUR);
  assert.equal(home.warning, null);
  assert.equal(home.values.withings_time_out_of_bed, Math.round((Date.now() - leftMs) / MINUTE));
});

test('the rest of a night that a power cut has ended once is there soon after the get-up', async t => {
  const home = makeHome(t, { now: at('01:15') });
  home.values.withings_in_bed = true;
  Object.assign(home.store, { stateSince: at('00:10'), lastEventMs: at('00:10'), summarySeenMs: at('00:10') - 17 * HOUR });
  await home.start();
  await home.waitUntil('02:05');
  await home.bedEvent(true);
  home.nights = [night(at('00:20'), at('02:00'))];
  await home.waitUntil('06:50');
  assert.deepEqual(home.flows, ['summary']);
  await home.bedEvent(false);
  home.nights = [night(at('02:05'), at('06:50'))];
  await home.waitUntil('07:01');
  assert.deepEqual(home.flows, ['summary', 'out', 'summary']);
});

test('a mat that never sends bed events does not keep the message', async t => {
  for (const finished of [true, false]) {
    const home = makeHome(t, { now: at('00:30') });
    await home.start();
    await home.waitUntil('01:00');
    home.internetGoes();
    await home.waitUntil('01:40');
    home.internetReturns();
    await home.waitUntil('02:00');
    assert.match(home.warning, /^Homey got no bed notifications/);

    home.nights = [{ ...night(at('01:30'), at('07:00')), completed: finished }];
    await home.waitUntil('08:30');
    assert.equal(home.warning === null, finished);
    assert.deepEqual(home.flows, ['summary']);

    // Withings can take its time to finish it.
    home.nights[0].completed = true;
    await home.waitUntil('09:35');
    assert.equal(home.warning, null);
    assert.equal(home.values.withings_in_bed, undefined);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

// --- what is asked of Withings -----------------------------------------------------

test('the subscriptions are checked every hour, and one that is gone is back within it', async t => {
  const home = makeHome(t);
  await home.start();
  const before = home.subscribeCalls.length;
  await home.wait(6 * HOUR);
  assert.equal(home.subscribeCalls.length - before, 6);

  home.lost = [50];
  await home.wait(HOUR);
  assert.deepEqual(home.flows, ['lost']);
});

test('Withings being down for an hour is no reason to doubt the notifications, longer is', async t => {
  const home = makeHome(t);
  await home.start();
  await home.waitUntil('12:59');
  home.withingsStatus = 503;
  await home.waitUntil('13:55');
  assert.equal(home.values.withings_subscription_ok, true);
  assert.deepEqual(home.said, []);

  await home.waitUntil('14:31');
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, english.error.subscription_degraded);

  home.withingsStatus = null;
  await home.wait(30 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  assert.equal(home.warning, null);
});

test('a subscription that is gone and cannot be set up again is told about at once', async t => {
  const home = makeHome(t);
  await home.start();
  home.lost = [50];
  home.withingsStatus = 503;
  await home.wait(HOUR);
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, english.error.subscription_degraded);
});

test('Withings being down when the outage ends does not keep the message about the outage', async t => {
  const home = await evening(t);
  await home.waitUntil('22:16');
  home.internetGoes();
  await home.waitUntil('22:45');
  assert.equal(home.warning, NOT_TOLD);

  home.withingsStatus = 503;
  home.internetReturns();
  await home.waitUntil('22:48');
  assert.equal(home.values.withings_subscription_ok, true, 'checked less than two hours ago');
  assert.match(home.warning, /^Homey got no bed notifications/);
});

test('a sign-in that has lapsed is brought up every six hours, not at every check', async t => {
  const home = makeHome(t);
  await home.start();
  home.withingsStatus = 401;
  await home.wait(24 * HOUR);
  assert.deepEqual(home.flows, Array(4).fill('reauthorize'));

  // At once when it lapses again, however soon.
  for (const status of [null, 401, null, 401]) {
    home.withingsStatus = status;
    await home.device.renewSubscriptions();
  }
  assert.equal(home.flows.length, 6);

  // Withings being down as well does not make it good again.
  home.withingsStatus = 503;
  await home.device.renewSubscriptions();
  assert.equal(home.values.withings_subscription_ok, false);
  assert.equal(home.warning, english.error.subscription_degraded);
});

test('where no webhook is configured, the bed is looked at every minute', async t => {
  const home = makeHome(t, { configured: false });
  await home.start();
  await home.wait(HOUR);
  assert.equal(home.polls().length, 60);
  assert.equal(home.checks, 0);
  assert.deepEqual(home.said, []);
});

test('a get-up that was lost is put right from the night, once it can no longer be on its way', async t => {
  const home = makeHome(t, { now: at('02:07') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('07:05');
  home.nights = [night(at('00:15'), at('07:00'))];
  await home.waitUntil('07:30');
  assert.equal(home.values.withings_in_bed, true);
  await home.waitUntil('07:45');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['summary', 'missed']);

  // With someone waiting for the answer, at once.
  await home.runCard('in_bed');
  home.nights.push(night(at('07:50'), at('09:00')));
  await home.waitUntil('09:10');
  await home.press('button.refresh');
  assert.equal(home.values.withings_in_bed, false);
});

test('a night that Withings has not finished waits until it has, or until nothing is added to it', async t => {
  for (const finished of [true, false]) {
    const home = makeHome(t, { now: at('02:07') });
    home.values.withings_in_bed = true;
    home.store.stateSince = at('00:10');
    await home.start();
    for (const clock of ['03:00', '04:00', '05:00', '06:00', '07:00']) {
      home.nights = [{ ...night(at('00:15'), at(clock)), completed: false }];
      await home.waitUntil(clock);
      await home.wait(10 * MINUTE);
      await home.press('button.refresh');
      assert.equal(home.warning, says(notice.night_unfinished, notice.connected));
      await home.wait(20 * MINUTE);
    }
    assert.equal(home.values.withings_in_bed, true);
    assert.deepEqual(home.flows, []);

    home.nights[0].completed = finished;
    await home.waitUntil('08:55');
    assert.equal(home.values.withings_in_bed, !finished);
    await home.waitUntil('09:15');
    assert.equal(home.values.withings_in_bed, false);
    assert.deepEqual(home.flows, ['summary', 'missed']);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('nor does it say that an empty bed is empty', async t => {
  const home = await evening(t);
  await home.waitUntil('22:42');
  home.internetGoes();
  await home.waitUntil('23:10');
  home.internetReturns();
  await home.wait(4 * HOUR);
  home.nights = [{ ...night(at('22:58'), Date.now() - 20 * MINUTE), completed: false }];
  await home.wait(HOUR);
  assert.match(home.warning, /^Homey got no bed notifications/);
  assert.deepEqual(home.flows, ['summary'], 'the figures do not wait when nobody is in bed');
  await home.wait(3 * HOUR);
  await home.bedEvent(false);
  assert.ok(home.flows.includes('out'));
});

test('the night is looked for every quarter of an hour in bed, and otherwise every hour', async t => {
  const home = await evening(t, '12:00');
  await home.wait(2 * HOUR);
  const asked = async ms => {
    const before = home.nightsAsked();
    await home.wait(ms);
    return home.nightsAsked() - before;
  };
  assert.equal(await asked(10 * HOUR), 10);

  // No night has come of a stay that has only begun.
  await home.runCard('in_bed');
  assert.equal(await asked(HOUR), 1);
  assert.equal(await asked(8 * HOUR), 32);

  // A status that is still there the day after is not one a night will put right.
  await home.wait(16 * HOUR);
  assert.equal(await asked(10 * HOUR), 10);
});

test('sitting on the bed in the morning does not use up the night', async t => {
  const home = makeHome(t, { now: at('02:07') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('07:00');
  await home.bedEvent(false);
  await home.waitUntil('07:31');
  await home.bedEvent(true);
  home.nights = [night(at('00:15'), at('07:00'))];
  await home.waitUntil('07:50');
  await home.bedEvent(false);
  await home.waitUntil('08:30');
  assert.equal(home.values.withings_bedtime, '00:15');
  assert.equal(home.values.withings_wakeup_time, '07:00');
  assert.deepEqual(home.flows, ['out', 'in', 'out', 'summary']);
});

test('a night that is scored an hour after the get-up is there within half an hour', async t => {
  const home = makeHome(t, { now: at('02:07') });
  home.values.withings_in_bed = true;
  home.store.stateSince = at('00:10');
  await home.start();
  await home.waitUntil('07:00');
  await home.bedEvent(false);
  await home.waitUntil('08:05');
  home.nights = [night(at('00:15'), at('07:00'))];
  await home.waitUntil('08:31');
  assert.deepEqual(home.flows, ['out', 'summary']);
});

test('after an outage the night is fetched once, at a moment of its own', async t => {
  const home = await evening(t);
  await home.waitUntil('22:16');
  home.internetGoes();
  await home.waitUntil('22:31');
  home.internetReturns();
  await home.wait(2 * MINUTE);
  assert.equal(home.values.withings_subscription_ok, true);
  const before = { nights: home.nightsAsked(), polls: home.polls().length };
  assert.equal(home.subscribeCalls.length, 1, 'after an outage at the cloud, everyone would ask at once');
  await home.wait(6 * MINUTE);
  assert.equal(home.nightsAsked() - before.nights, 1);
  assert.equal(home.polls().length - before.polls, 1);
  assert.equal(home.subscribeCalls.length, 2);

  // From then on, within the hour as always.
  await home.wait(53 * MINUTE);
  assert.equal(home.nightsAsked() - before.nights, 2);
  assert.equal(home.subscribeCalls.length, 3);
});

test('after a start they have just been looked at, and are not again', async t => {
  const home = makeHome(t);
  await home.start();
  await home.wait(20 * MINUTE);
  assert.equal(home.subscribeCalls.length, 1);
});

test('a three week holiday costs Withings little', async t => {
  const home = await evening(t, '12:00');
  home.store.lastEventMs = Date.now();
  await home.wait(31 * HOUR);
  const before = {
    polls: home.polls().length,
    nights: home.nightsAsked(),
    checks: home.subscribeCalls.length
  };
  await home.wait(20 * 24 * HOUR);
  const perDay = (now, then) => (now - then) / 20;
  assert.ok(perDay(home.polls().length, before.polls) <= 96, 'looks at live data');
  assert.ok(perDay(home.nightsAsked(), before.nights) <= 25, 'looks for a night');
  assert.ok(perDay(home.subscribeCalls.length, before.checks) <= 25, 'checks of the subscriptions');
  assert.ok(home.matsAsked() <= 6, 'looks at what the mat has reported, in all');
});

test('a mat that reports from an empty house has the subscriptions rebuilt once, not all the time', async t => {
  const home = await evening(t, '12:00');
  home.store.lastEventMs = Date.now();
  home.mats = [{ type: 'Sleep Monitor', deviceid: 'mat', get last_session_date() { return Date.now() / 1000 - 600; } }];
  await home.wait(29 * HOUR);
  assert.equal(home.subscribeCalls.filter(call => call.force).length, 1);
  await home.wait(10 * 24 * HOUR);
  assert.ok(home.subscribeCalls.filter(call => call.force).length <= 10, 'about one every thirty hours');

  // A bed event shows that they work, and makes the next silence count again.
  await home.bedEvent(true);
  await home.bedEvent(false);
  const before = home.subscribeCalls.filter(call => call.force).length;
  await home.wait(9 * HOUR);
  assert.equal(home.subscribeCalls.filter(call => call.force).length - before, 1);
});

test('live data that Withings refuses is not asked for every minute for ever', async t => {
  const home = await evening(t, '12:00');
  t.mock.method(Object.getPrototypeOf(home.device.api), 'getSleepSeries', async () => {
    throw Object.assign(new Error('too many requests'), { status: 601 });
  });
  const { mock } = home.device.api.getSleepSeries;
  await home.wait(HOUR);
  assert.ok(mock.callCount() <= 14, `${mock.callCount()} times`);
});

test('nor when it did answer before', async t => {
  const home = makeHome(t);
  home.values.withings_in_bed = true;
  home.store.lastEventMs = Date.now() - 31 * HOUR;
  liveData(home, at('11:00'), 0);
  await home.start();
  await home.wait(HOUR);
  assert.equal(home.polls().length, 60);

  const refuse = t.mock.method(Object.getPrototypeOf(home.device.api), 'getSleepSeries', async () => {
    throw Object.assign(new Error('too many requests'), { status: 601 });
  });
  await home.wait(HOUR);
  assert.ok(refuse.mock.callCount() <= 14, `${refuse.mock.callCount()} times`);
});

// --- mats with live data -------------------------------------------------------------

test('someone who got into bed during the outage is found, without the Flows', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('13:01');
  home.internetGoes();
  liveData(home, at('13:20'), 2 * MINUTE);
  await home.waitUntil('14:00');
  home.internetReturns();
  await home.waitUntil('14:12');
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.warning, null);
  assert.deepEqual(home.flows, []);
});

test('nor does a look at it before the webhook is back start them', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('13:01');
  home.internetGoes();
  liveData(home, at('13:20'), 2 * MINUTE);
  await home.waitUntil('14:00');
  home.internetReturns();
  home.relay = 'loses them';
  await home.waitUntil('14:17');
  assert.equal(home.values.withings_in_bed, true);
  assert.deepEqual(home.flows, []);
});

test('while it is only the cloud that is away, they start as always', async t => {
  const home = await evening(t, '12:00');
  await home.waitUntil('13:01');
  home.relay = 'loses them';
  await home.waitUntil('13:40');
  liveData(home, at('13:40'), 0);
  await home.waitUntil('14:00');
  assert.deepEqual(home.flows, ['in']);
});

for (const [mat, heardMs] of [['a mat', at('07:00')], ['one that has sent no bed events', null]]) {
  test(`someone who did, and has just left again, is not, on ${mat}`, async t => {
    const home = await evening(t, '12:00');
    home.store.lastEventMs = heardMs;
    t.mock.method(Math, 'random', () => 0);
    await home.waitUntil('13:01');
    home.internetGoes();
    liveData(home, at('13:20'), 0, at('13:58'));
    await home.waitUntil('14:00');
    home.internetReturns();
    await home.waitUntil('14:20');
    assert.equal(home.values.withings_in_bed, false);
    await home.waitUntil('23:00');
    await home.bedEvent(true);
    assert.deepEqual(home.flows, ['in']);
  });
}

test('a night that ended before live data saw someone in bed does not empty it', async t => {
  const home = await evening(t, '23:00');
  await home.waitUntil('23:10');
  await home.bedEvent(true);
  liveData(home, at('23:10'), 0);
  await home.wait(2 * HOUR);
  home.internetGoes();
  const left = Date.now();
  await home.wait(HOUR);
  home.internetReturns();
  await home.wait(12 * MINUTE);
  home.nights = [night(at('23:12'), left)];
  await home.wait(3 * HOUR);
  assert.equal(home.values.withings_in_bed, true);
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['in', 'summary', 'out']);
});

test('live data that comes a part at a time does not start the Flows over and over', async t => {
  for (const [behind, part] of [[2, 5], [4, 3], [1, 8], [0, 30]]) {
    const home = await evening(t);
    await home.waitUntil('22:10');
    await home.bedEvent(true);
    liveData(home, at('22:10'), behind * MINUTE, Infinity, part * MINUTE);
    await home.waitUntil('22:42');
    home.relay = 'loses them';
    await home.waitUntil('23:45');
    assert.equal(home.values.withings_in_bed, true);
    home.relay = 'passes on';
    await home.wait(7 * HOUR);
    await home.bedEvent(false);
    assert.deepEqual(home.flows, ['in', 'out'], `${behind} minutes behind, ${part} at a time`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('the last of it, which comes when someone gets up, is not someone getting into bed', async t => {
  const home = await evening(t);
  await home.waitUntil('22:11');
  home.relay = 'loses them';
  liveData(home, at('22:12'), 0, at('22:30'), 30 * MINUTE);
  await home.waitUntil('22:50');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, []);
});

test('nor is sitting on the bed again in the morning, when each get-up sends its own', async t => {
  const home = makeHome(t, { now: at('05:00') });
  home.appSettings.webhookCheckWorks = true;
  home.values.withings_in_bed = true;
  Object.assign(home.store, { stateSince: at('00:10'), lastEventMs: at('00:10') });
  await home.start();
  liveData(home, at('00:10'), 0, at('06:56'), 24 * HOUR);
  await home.waitUntil('06:20');
  home.relay = 'loses them';
  await home.waitUntil('07:06');
  liveData(home, at('00:10'), 0, at('07:06'), 24 * HOUR);
  await home.waitUntil('07:40');
  home.nights = [night(at('00:20'), at('06:56'))];
  await home.waitUntil('08:10');
  home.relay = 'passes on';
  await home.waitUntil('08:30');
  assert.equal(home.values.withings_in_bed, false);
  assert.deepEqual(home.flows, ['summary', 'missed']);
});

test('data too old to tell who is in bed leaves the doubt, and the morning starts its Flows', async t => {
  for (const [behind, lastEventMs] of [[6, at('07:00')], [8, at('07:00')], [6, null], [8, null]]) {
    const home = await evening(t);
    home.store.lastEventMs = lastEventMs;
    await home.waitUntil('22:42');
    home.internetGoes();
    liveData(home, at('22:50'), behind * MINUTE);
    await home.waitUntil('23:10');
    home.internetReturns();
    await home.waitUntil('23:40');
    assert.match(home.warning, /^Homey got no bed notifications/, `${behind} minutes behind`);
    await home.wait(7 * HOUR);
    await home.bedEvent(false);
    assert.deepEqual(home.flows, ['out'], `${behind} minutes behind`);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('someone who got up just before the power came back does not stay in bed all day', async t => {
  // Seen once, or with the last minute of it coming in between two looks.
  for (const [behind, doubted] of [[2, true], [4, false]]) {
    const home = makeHome(t, { now: at('05:00') });
    home.values.withings_in_bed = true;
    Object.assign(home.store, { stateSince: at('00:10'), lastEventMs: at('00:10') });
    await home.start();
    await home.waitUntil('05:30');
    home.powerCut();
    home.passWithoutPower('06:14');
    liveData(home, at('00:10'), behind * MINUTE, at('06:12'));
    await home.start();
    await home.waitUntil('06:40');
    assert.equal(Boolean(home.warning), doubted);

    home.nights = [night(at('00:20'), at('06:12'))];
    await home.waitUntil('07:30');
    assert.equal(home.values.withings_in_bed, false, `${behind} minutes behind`);
    assert.deepEqual(home.flows, ['summary', 'missed']);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('what was seen before the outage does not make old data new', async t => {
  const home = makeHome(t, { now: at('02:07') });
  home.values.withings_in_bed = true;
  Object.assign(home.store, { stateSince: at('00:10'), lastEventMs: at('00:10') });
  t.mock.method(Math, 'random', () => 0);
  liveData(home, at('00:10'), 0, at('06:58'));
  await home.start();
  await home.waitUntil('06:20');
  home.internetGoes();
  await home.waitUntil('07:00');
  home.internetReturns();
  await home.waitUntil('07:20');
  assert.equal(home.values.withings_in_bed, true);
  assert.match(home.warning, /^Homey got no bed notifications/, 'they have got up in the meantime');
});

// --- a mat that calibrates after a power cut -------------------------------

/** Asleep since 23:00 when the power goes at 02:00. Homey is back at 02:03. */
const cutAtNight = async t => {
  const home = await evening(t);
  await home.waitUntil('23:00');
  await home.bedEvent(true);
  await home.wait(3 * HOUR);
  home.powerCut();
  t.mock.timers.setTime(Date.now() + 3 * MINUTE);
  await home.start();
  return home;
};

test('a mat that wrongly says the bed is empty after a power cut, and takes it back, starts nothing', async t => {
  const home = await cutAtNight(t);
  await home.wait(5 * MINUTE);
  await home.bedEvent(false);
  assert.equal(home.values.withings_in_bed, true);
  await home.wait(131 * SECOND);
  await home.bedEvent(true);
  await home.wait(HOUR);
  assert.deepEqual(home.flows, ['in']);
  assert.equal(home.values.withings_in_bed, true);
  assert.equal(home.values.withings_bedtime, '23:00');
  assert.equal(home.values.withings_bed_trips, 0);

  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['in', 'out'], 'later on, a get-up counts at once');
});

test('also when the outage was long enough to tell about', async t => {
  const home = await evening(t);
  await home.waitUntil('23:00');
  await home.bedEvent(true);
  await home.wait(HOUR);
  home.powerCut();
  t.mock.timers.setTime(Date.now() + 20 * MINUTE);
  await home.start();
  await home.wait(12 * MINUTE);
  assert.match(home.warning, /^Homey got no bed notifications/);
  await home.bedEvent(false);
  await home.wait(2 * MINUTE);
  await home.bedEvent(true);
  await home.wait(HOUR);
  assert.deepEqual(home.flows, ['in']);
  assert.equal(home.values.withings_bedtime, '23:00');
  assert.equal(home.warning, null);
});

test('a real get-up just after a start counts four minutes later, from when it happened', async t => {
  const home = await cutAtNight(t);
  await home.wait(5 * MINUTE);
  const upAt = Date.now();
  await home.bedEvent(false);
  await home.wait(4 * MINUTE - SECOND);
  assert.deepEqual(home.flows, ['in']);
  await home.wait(2 * SECOND);
  assert.deepEqual(home.flows, ['in', 'out']);
  assert.equal(home.values.withings_in_bed, false);
  assert.equal(home.store.stateSince, upAt);
});

test('a get-up that waits when the app stops is not lost', async t => {
  const home = await cutAtNight(t);
  await home.wait(5 * MINUTE);
  await home.bedEvent(false);
  home.powerCut();
  await home.start();
  await home.wait(5 * MINUTE);
  assert.deepEqual(home.flows, ['in', 'out']);
  assert.equal(home.store.waitingBedOutMs, undefined);
});

test('a button or a Flow does not wait, and decides over a get-up that does', async t => {
  const home = await cutAtNight(t);
  await home.wait(5 * MINUTE);
  await home.bedEvent(false);
  await home.runCard('out_of_bed');
  assert.deepEqual(home.flows, ['in', 'out']);
  await home.wait(MINUTE);
  await home.runCard('in_bed');
  await home.wait(HOUR);
  assert.deepEqual(home.flows, ['in', 'out', 'in']);
  assert.equal(home.values.withings_in_bed, true);
});

test('a get-up counts at once when Homey has been on for 20 minutes', async t => {
  const home = await cutAtNight(t);
  await home.wait(21 * MINUTE);
  await home.bedEvent(false);
  assert.deepEqual(home.flows, ['in', 'out']);
});
