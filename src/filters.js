// Quick filters for finding games: ranked teams, "my teams", and one network.
// Pure functions (no React) so they can be tested on their own.

export const RANK_MODES = [
  { id: 'off', label: '🏆 Ranked: off' },
  { id: 'any', label: '🏆 Top 25' },
  { id: 'both', label: '🏆 Top 25 vs Top 25' },
];

// ESPN's AP/Coaches rank is 1-25; 99 (or nothing) means unranked.
export const rankValue = (r) => {
  const n = Number(r);
  return Number.isFinite(n) && n >= 1 && n <= 25 ? n : null;
};

const sides = (g) => {
  const t = g?.teams || g?.details?.football?.teams || {};
  return [t.away, t.home];
};

export const isRanked = (g) => sides(g).some((t) => rankValue(t?.rank) !== null);
export const isRankedMatchup = (g) => sides(g).every((t) => rankValue(t?.rank) !== null) && sides(g).length === 2 && Boolean(sides(g)[0]);

// "#5 Ohio State" style prefix, or '' when unranked.
export const rankLabel = (team) => (rankValue(team?.rank) !== null ? `#${rankValue(team.rank)}` : '');

export function passesRankMode(g, mode) {
  if (mode === 'any') return isRanked(g);
  if (mode === 'both') return isRankedMatchup(g);
  return true;
}

// One network chip: matches any listed channel for the game (national or regional).
export const onNetwork = (g, name) =>
  !name || (g?.broadcasts || []).some((b) => b.name.toLowerCase() === String(name).toLowerCase());

// Networks to offer as chips, from the games on screen: national ones, most games first.
export function networkChips(items, limit = 10) {
  const counts = new Map();
  items.forEach((g) =>
    (g?.broadcasts || []).forEach((b) => {
      if (!b.national) return;
      const key = b.name;
      counts.set(key, (counts.get(key) || 0) + 1);
    })
  );
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, count }));
}

// Filters survive a reload. Validated so a damaged saved value never breaks the page.
export const FILTERS_KEY = 'sportsball.filters.v1';
export const defaultFilters = { query: '', primeOnly: false, mineOnly: false, rank: 'off', network: '' };

export function readFilters(storage) {
  let raw = null;
  try {
    raw = JSON.parse(storage.getItem(FILTERS_KEY) || 'null');
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== 'object') return { ...defaultFilters };
  return {
    query: typeof raw.query === 'string' ? raw.query.slice(0, 100) : '',
    primeOnly: raw.primeOnly === true,
    mineOnly: raw.mineOnly === true,
    rank: RANK_MODES.some((m) => m.id === raw.rank) ? raw.rank : 'off',
    network: typeof raw.network === 'string' ? raw.network.slice(0, 40) : '',
  };
}

export const anyFilter = (f) => f.query.trim() !== '' || f.primeOnly || f.mineOnly || f.rank !== 'off' || f.network !== '';
