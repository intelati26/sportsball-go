import test from 'node:test';
import assert from 'node:assert/strict';
import { extractBroadcasts, isPrimetime, matchesQuery, broadcastLabel } from '../src/broadcast.js';

const game = (extra = {}) => ({
  id: '1',
  status: 'PREGAME',
  league: 'NFL',
  title: 'Chiefs at Broncos',
  start: '2026-12-25T01:15:00Z', // 8:15 pm Eastern
  teams: { away: { name: 'Kansas City Chiefs', code: 'KC' }, home: { name: 'Denver Broncos', code: 'DEN' } },
  broadcasts: [{ name: 'NBC', national: true, stream: false }, { name: 'Peacock', national: true, stream: true }],
  ...extra,
});

test('extractBroadcasts merges broadcasts and geoBroadcasts, national first, deduped', () => {
  const comp = {
    broadcasts: [{ market: 'national', names: ['NBC'] }],
    geoBroadcasts: [
      { type: { shortName: 'TV' }, market: { type: 'National' }, media: { shortName: 'NBC' } },
      { type: { shortName: 'Web' }, market: { type: 'National' }, media: { shortName: 'Peacock' } },
      { type: { shortName: 'TV' }, market: { type: 'Home' }, media: { shortName: 'KUSA' } },
    ],
  };
  const b = extractBroadcasts(comp);
  assert.deepEqual(b.map((x) => x.name), ['NBC', 'Peacock', 'KUSA']);
  assert.equal(b[0].national, true);
  assert.equal(b[1].stream, true);
  assert.equal(b[2].national, false);
});

test('extractBroadcasts: nothing listed -> empty; plain string fallback', () => {
  assert.deepEqual(extractBroadcasts({}), []);
  assert.deepEqual(extractBroadcasts(undefined), []);
  assert.deepEqual(extractBroadcasts({ broadcast: 'ESPN' }).map((x) => x.name), ['ESPN']);
});

test('streaming services are recognised by name even without a type', () => {
  const b = extractBroadcasts({ broadcasts: [{ market: 'national', names: ['Prime Video', 'Netflix'] }] });
  assert.ok(b.every((x) => x.stream));
});

test('isPrimetime: 7 pm Eastern or later on a national network', () => {
  assert.equal(isPrimetime(game()), true);
  assert.equal(isPrimetime(game({ start: '2026-12-24T18:00:00Z' })), false); // 1 pm Eastern
  assert.equal(isPrimetime(game({ broadcasts: [{ name: 'KUSA', national: false }] })), false); // regional only
  assert.equal(isPrimetime(game({ broadcasts: [] })), false);
  assert.equal(isPrimetime(game({ start: undefined })), false);
});

test('matchesQuery: team, code, network, status and prime words all work together', () => {
  const g = game();
  assert.equal(matchesQuery(g, ''), true);
  assert.equal(matchesQuery(g, 'chiefs'), true);
  assert.equal(matchesQuery(g, 'DEN'), true);
  assert.equal(matchesQuery(g, 'nbc chiefs'), true);
  assert.equal(matchesQuery(g, 'prime'), true);
  assert.equal(matchesQuery(g, 'upcoming'), true);
  assert.equal(matchesQuery(g, 'espn'), false);
  assert.equal(matchesQuery(g, 'nbc packers'), false);
  assert.equal(matchesQuery(game({ start: '2026-12-24T18:00:00Z' }), 'prime'), false);
});

test('matchesQuery also reads races and tournaments', () => {
  assert.equal(matchesQuery({ title: 'Daytona 500', track: 'Daytona', drivers: [{ name: 'Kyle Larson' }] }, 'larson'), true);
  assert.equal(matchesQuery({ title: 'The Masters', players: [{ name: 'Scottie Scheffler' }] }, 'scheffler'), true);
  assert.equal(matchesQuery({ title: 'The Masters', players: [] }, 'nbc'), false);
});

test('broadcastLabel joins names', () => {
  assert.equal(broadcastLabel(game().broadcasts), 'NBC · Peacock');
  assert.equal(broadcastLabel(), '');
});
