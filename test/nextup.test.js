import test from 'node:test';
import assert from 'node:assert/strict';
import { pickNextUp, matchupText } from '../src/nextup.js';

const mk = (id, status, start, a = 0, h = 0, code = id) => ({
  id, status, start,
  teams: { away: { code: `${code}A`, score: a }, home: { code: `${code}H`, score: h } },
});
const NOW = Date.parse('2026-12-24T12:00:00Z');
const at = (h) => new Date(NOW + h * 3600000).toISOString();

test('matchupText', () => {
  assert.equal(matchupText(mk('x', 'LIVE', at(0), 21, 17, 'K')), 'KA 21 – 17 KH');
  assert.equal(matchupText(mk('x', 'PREGAME', at(2), 0, 0, 'K')), 'KA @ KH');
  assert.equal(matchupText({ status: 'LIVE' }), '? 0 – 0 ?');
});

test('live games: pinned first, then tightest score', () => {
  const games = [mk('a', 'LIVE', at(-1), 30, 3), mk('b', 'LIVE', at(-1), 10, 9), mk('c', 'LIVE', at(-1), 20, 0), mk('d', 'FINAL', at(-5))];
  const r = pickNextUp(games, { now: NOW, isFav: (g) => g.id === 'c' });
  assert.deepEqual(r.live.map((g) => g.id), ['c', 'b', 'a']);
});

test('upcoming: soonest first, past/started ones dropped, capped', () => {
  const games = [mk('late', 'PREGAME', at(30)), mk('soon', 'PREGAME', at(1)), mk('mid', 'PREGAME', at(5)), mk('stale', 'PREGAME', at(-3)), mk('fin', 'FINAL', at(-9))];
  const r = pickNextUp(games, { now: NOW, upMax: 2 });
  assert.deepEqual(r.upcoming.map((g) => g.id), ['soon', 'mid']);
});

test('upcoming: a pinned game claims a slot even if it is far off, still shown in kickoff order', () => {
  const games = [mk('a', 'PREGAME', at(1)), mk('b', 'PREGAME', at(2)), mk('c', 'PREGAME', at(3)), mk('fav', 'PREGAME', at(100))];
  const r = pickNextUp(games, { now: NOW, upMax: 3, isFav: (g) => g.id === 'fav' });
  assert.deepEqual(r.upcoming.map((g) => g.id), ['a', 'b', 'fav']);
});

test('games without a start time are not "upcoming"; empty input is fine', () => {
  assert.deepEqual(pickNextUp([mk('n', 'PREGAME', undefined)], { now: NOW }).upcoming, []);
  assert.deepEqual(pickNextUp([], { now: NOW }), { live: [], upcoming: [] });
});
