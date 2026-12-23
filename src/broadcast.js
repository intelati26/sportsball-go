// Where a game can be watched, and finding games by team, network or "prime time".
// Pure functions (no React) so they can be tested on their own.
//
// ESPN puts the channels on each competition in two shapes, and either can be missing:
//   broadcasts:    [{ market: 'national', names: ['NBC', 'Peacock'] }]
//   geoBroadcasts: [{ type: { shortName: 'TV' | 'Web' }, market: { type: 'National' | 'Home' | 'Away' },
//                     media: { shortName: 'NBC' } }]
// Both are read defensively and merged into one list: [{ name, national, stream }].

const STREAMING = /^(peacock|prime video|amazon|netflix|paramount\+?|espn\+|apple tv\+?|youtube|nfl\+|max|hulu|fubo|dazn|victory\+)/i;

export function extractBroadcasts(competition) {
  const found = new Map();
  const add = (name, national, stream) => {
    const clean = String(name || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    const prev = found.get(key);
    found.set(key, {
      name: prev?.name || clean,
      national: Boolean(prev?.national || national),
      stream: Boolean(prev?.stream || stream || STREAMING.test(clean)),
    });
  };

  (competition?.broadcasts || []).forEach((b) => {
    const national = /national/i.test(b?.market?.type || b?.market || '');
    (b?.names || []).forEach((n) => add(n, national, false));
  });

  (competition?.geoBroadcasts || []).forEach((g) => {
    const national = /national/i.test(g?.market?.type || '');
    const stream = /web|stream|online/i.test(g?.type?.shortName || g?.type?.name || '');
    add(g?.media?.shortName || g?.media?.name, national, stream);
  });

  // Older/simpler payloads carry a single string such as "NBC".
  if (!found.size && typeof competition?.broadcast === 'string') add(competition.broadcast, true, false);

  // National networks first, then streaming, then regional.
  return [...found.values()].sort(
    (a, b) => Number(b.national) - Number(a.national) || Number(a.stream) - Number(b.stream)
  );
}

// Kickoff hour in US Eastern time, which is how "prime time" is defined for US TV.
const etHour = (iso) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const hour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(d);
  return Number(hour) % 24;
};

// Prime time: kicks off 7 pm Eastern or later and is on a national network.
export function isPrimetime(game) {
  if (!game?.start || !(game.broadcasts || []).some((b) => b.national)) return false;
  const h = etHour(game.start);
  return h !== null && h >= 19;
}

// Everything a search can match for one game, race or tournament, lower-cased.
export function searchText(item) {
  const t = item?.teams || item?.details?.football?.teams || {};
  const words = [
    item?.title,
    item?.league,
    item?.track,
    item?.course,
    t.away?.name,
    t.away?.code,
    t.home?.name,
    t.home?.code,
    ...(item?.broadcasts || []).map((b) => b.name),
    ...(item?.drivers || []).map((d) => d.name),
    ...(item?.players || []).map((p) => p.name),
    item?.status && String(item.status).toLowerCase(),
    item?.phase,
  ];
  if (item?.status === 'PREGAME') words.push('upcoming');
  if (isPrimetime(item)) words.push('prime', 'primetime', 'prime time');
  if ((item?.broadcasts || []).some((b) => b.national)) words.push('national');
  // Ranked college teams: "ranked", "top 25", or a rank like "#5".
  const t2 = item?.teams || item?.details?.football?.teams || {};
  [t2.away, t2.home].forEach((tm) => {
    const r = Number(tm?.rank);
    if (r >= 1 && r <= 25) words.push('ranked', 'top25', 'top 25', `#${r}`);
  });
  return words.filter(Boolean).join(' ').toLowerCase();
}

// Every word typed must appear somewhere ("nbc chiefs" finds the Chiefs game on NBC).
export function matchesQuery(item, query) {
  const tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const text = searchText(item);
  return tokens.every((tok) => text.includes(tok));
}

// "NBC · Peacock", for the card.
export const broadcastLabel = (broadcasts = []) => broadcasts.map((b) => b.name).join(' · ');
