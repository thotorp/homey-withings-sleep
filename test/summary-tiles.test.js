'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { summaryOwnsTiles } = require('../lib/bed-state');

const HOUR = 60 * 60 * 1000;
const bedOutAt = Date.UTC(2026, 11, 26, 6, 0); // the live bed-out, 06:00 UTC

test('a scored night sets the tiles when the device is out of bed and the night ended with the bed-out', () => {
  assert.strictEqual(summaryOwnsTiles({
    inBed: false,
    endMs: bedOutAt - 2 * 60 * 1000,
    stateSinceMs: bedOutAt
  }), true);
});

test('while in bed, the live bedtime belongs to the session in progress', () => {
  assert.strictEqual(summaryOwnsTiles({
    inBed: true,
    endMs: bedOutAt,
    stateSinceMs: bedOutAt
  }), false);
});

test('a night that ended the day before does not rewrite the tiles of a later bed-out', () => {
  assert.strictEqual(summaryOwnsTiles({
    inBed: false,
    endMs: bedOutAt - 24 * HOUR,
    stateSinceMs: bedOutAt
  }), false);
});

test('a night ending up to an hour before the state began still counts as the one just finished', () => {
  assert.strictEqual(summaryOwnsTiles({
    inBed: false,
    endMs: bedOutAt - 50 * 60 * 1000,
    stateSinceMs: bedOutAt
  }), true);
});

test('with no recorded state change there is nothing to protect, so the summary may set the tiles', () => {
  assert.strictEqual(summaryOwnsTiles({
    inBed: false,
    endMs: bedOutAt,
    stateSinceMs: 0
  }), true);
});

test('a missing or invalid end time never sets the tiles', () => {
  assert.strictEqual(summaryOwnsTiles({ inBed: false, endMs: NaN, stateSinceMs: bedOutAt }), false);
  assert.strictEqual(summaryOwnsTiles({ inBed: false, endMs: undefined, stateSinceMs: bedOutAt }), false);
});

test('the tolerance can be narrowed by the caller', () => {
  assert.strictEqual(summaryOwnsTiles({
    inBed: false,
    endMs: bedOutAt - 30 * 60 * 1000,
    stateSinceMs: bedOutAt,
    toleranceMs: 10 * 60 * 1000
  }), false);
});
