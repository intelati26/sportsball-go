import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rankValue, isRanked, isRankedMatchup, rankLabel, passesRankMode, onNetwork, networkChips,
  readFilters, defaultFilters, anyFilter, FILTERS_KEY,
} from '../src/filters.js';
import { matchesQuery } from '../src/broadcast.js';

const game = (a, h, extra = {}) => ({
  id: 'x', status: 'PREGAME', league: 'COLLEGE-FOOTBALL', title: 'A at B',
  teams: { away: { name: 'Away U', code: 'AWY', rank: a }, home: { name: 'Home U', code: 'HOM', rank: h } },
  broadcasts: [{ name: 'ESPN', national: true }, { name: 'WXYZ', national: false }],
  ...extra,
});

test('rankValue: 1-25 count, 99 / missing / junk do not', () => {
  assert.equal(rankValue(1), 1);
  assert.equal(rankValue(25), 25);
  assert.equal(rankValue(26), null);
  assert.equal(rankValue(99), null);
  assert.equal(rankValue(undefined), null);
  assert.equal(rankValue('abc'), null);
});

test('ranked vs ranked needs both teams in the top 25', () => {
  assert.equal(isRanked(game(8, 9)), true);
  assert.equal(isRankedMatchup(game(8, 9)), true);
  assert.equal(isRanked(game(13, 99)), true);
  assert.equal(isRankedMatchup(game(13, 99)), false);
  assert.equal(isRanked(game(99, 99)), false);
  assert.equal(isRankedMatchup(game(undefined, undefined)), false);
  assert.equal(isRankedMatchup({}), false);
});

test('passesRankMode', () => {
  assert.equal(passesRankMode(game(99, 99), 'off'), true);
  assert.equal(passesRankMode(game(13, 99), 'any'), true);
  assert.equal(passesRankMode(game(13, 99), 'both'), false);
  assert.equal(passesRankMode(game(5, 12), 'both'), true);
});

test('rankLabel', () => {
  assert.equal(rankLabel({ rank: 5 }), '#5');
  assert.equal(rankLabel({ rank: 99 }), '');
  assert.equal(rankLabel(undefined), '');
});

test('onNetwork matches any listed channel, case-insensitive; empty means any', () => {
  assert.equal(onNetwork(game(1, 2), 'espn'), true);
  assert.equal(onNetwork(game(1, 2), 'WXYZ'), true);
  assert.equal(onNetwork(game(1, 2), 'NBC'), false);
  assert.equal(onNetwork(game(1, 2), ''), true);
});

test('networkChips: national networks only, most games first', () => {
  const games = [
    game(1, 2), game(1, 2),
    game(1, 2, { broadcasts: [{ name: 'NBC', national: true }, { name: 'Peacock', national: true }] }),
  ];
  assert.deepEqual(networkChips(games), [
    { name: 'ESPN', count: 2 }, { name: 'NBC', count: 1 }, { name: 'Peacock', count: 1 },
  ]);
  assert.deepEqual(networkChips([]), []);
});

test('search understands ranked words and rank numbers', () => {
  assert.equal(matchesQuery(game(5, 99), 'ranked'), true);
  assert.equal(matchesQuery(game(5, 99), 'top 25'), true);
  assert.equal(matchesQuery(game(5, 99), '#5'), true);
  assert.equal(matchesQuery(game(99, 99), 'ranked'), false);
});

test('readFilters: defaults, saved values, and damaged values', () => {
  const mem = (v) => ({ getItem: () => v });
  assert.deepEqual(readFilters(mem(null)), defaultFilters);
  assert.deepEqual(readFilters(mem('not json')), defaultFilters);
  const saved = JSON.stringify({ query: 'nbc', primeOnly: true, mineOnly: false, rank: 'both', network: 'NBC' });
  assert.deepEqual(readFilters(mem(saved)), { query: 'nbc', primeOnly: true, mineOnly: false, rank: 'both', network: 'NBC' });
  const bad = JSON.stringify({ query: 5, primeOnly: 'yes', rank: 'nope', network: {} });
  assert.deepEqual(readFilters(mem(bad)), defaultFilters);
  assert.equal(FILTERS_KEY, 'sportsball.filters.v1');
});

test('anyFilter', () => {
  assert.equal(anyFilter(defaultFilters), false);
  assert.equal(anyFilter({ ...defaultFilters, rank: 'any' }), true);
  assert.equal(anyFilter({ ...defaultFilters, query: ' ' }), false);
  assert.equal(anyFilter({ ...defaultFilters, mineOnly: true }), true);
});
