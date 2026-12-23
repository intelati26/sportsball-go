import test from 'node:test';
import assert from 'node:assert/strict';
import { untilLabel, kickoffLabel, kickoffText, agoLabel, retryLabel, friendlyError } from '../src/time.js';

const ET = 'America/New_York';
const MIN = 60000, HOUR = 3600000, DAY = 86400000;

test('untilLabel', () => {
  assert.equal(untilLabel(-5), 'starting now');
  assert.equal(untilLabel(30 * 1000), 'in <1m');
  assert.equal(untilLabel(45 * MIN), 'in 45m');
  assert.equal(untilLabel(2 * HOUR + 10 * MIN), 'in 2h 10m');
  assert.equal(untilLabel(3 * HOUR), 'in 3h');
  assert.equal(untilLabel(3 * DAY + HOUR), 'in 3d');
  assert.equal(untilLabel(NaN), 'starting now');
});

test('kickoffLabel: tonight / today / tomorrow / later, in the viewer time zone', () => {
  const now = new Date('2026-12-24T15:00:00Z'); // 10:00 AM ET on Dec 24
  assert.equal(kickoffLabel('2026-12-25T01:15:00Z', now, ET), 'Tonight 8:15 PM'); // 8:15 PM ET Dec 24
  assert.equal(kickoffLabel('2026-12-24T18:00:00Z', now, ET), 'Today 1:00 PM');
  assert.equal(kickoffLabel('2026-12-25T18:00:00Z', now, ET), 'Tomorrow 1:00 PM');
  assert.match(kickoffLabel('2026-12-27T18:00:00Z', now, ET), /^Sun, Dec 27 · 1:00 PM$/);
  assert.equal(kickoffLabel('garbage', now, ET), null);
});

test('kickoffLabel follows the viewer time zone, not ESPN\'s', () => {
  const now = new Date('2026-12-24T15:00:00Z');
  // 8:15 PM ET is 5:15 PM in Los Angeles: still "Tonight" (after 5 pm); 1 PM ET is 10 AM there.
  assert.equal(kickoffLabel('2026-12-25T01:15:00Z', now, 'America/Los_Angeles'), 'Tonight 5:15 PM');
  assert.equal(kickoffLabel('2026-12-24T18:00:00Z', now, 'America/Los_Angeles'), 'Today 10:00 AM');
});

test('kickoffText adds a countdown within two days only', () => {
  const now = new Date('2026-12-24T22:00:00Z');
  assert.equal(kickoffText('2026-12-25T01:15:00Z', now, ET), 'Tonight 8:15 PM · in 3h 15m');
  assert.match(kickoffText('2026-12-30T18:00:00Z', now, ET), /^Wed, Dec 30 · 1:00 PM$/);
  assert.equal(kickoffText('2026-12-24T20:00:00Z', now, ET), 'Today 3:00 PM'); // already started: no countdown
});

test('agoLabel and retryLabel', () => {
  assert.equal(agoLabel(1000), 'just now');
  assert.equal(agoLabel(12000), '12s ago');
  assert.equal(agoLabel(3 * MIN + 5000), '3m ago');
  assert.equal(agoLabel(2 * HOUR), '2h ago');
  assert.equal(retryLabel(500), 'a moment');
  assert.equal(retryLabel(40000), '40s');
  assert.equal(retryLabel(65000), '65s');
  assert.equal(retryLabel(120000), '2m');
  assert.equal(retryLabel(300000), '5m');
});

test('friendlyError', () => {
  assert.match(friendlyError('HTTP error! status: 429'), /limiting requests/);
  assert.match(friendlyError('HTTP error! status: 503'), /problem \(503\)/);
  assert.match(friendlyError('HTTP error! status: 403'), /refused/);
  assert.equal(friendlyError('Failed to fetch'), 'no connection');
  assert.equal(friendlyError(''), 'request failed');
});
