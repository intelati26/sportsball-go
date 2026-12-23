// "On now / Next up" strip and the one-line list rows. Pure functions (no React) so they are testable.
import { scoreMargin } from './sorting.js';

const teamsOf = (g) => g.teams || g.details?.football?.teams || {};

// "HOU 0 – 0 PHI" style line for a live/final game; "HOU @ PHI" for one that has not started.
export function matchupText(g) {
  const { away, home } = teamsOf(g);
  const a = away?.code || '?';
  const h = home?.code || '?';
  if (g.status === 'PREGAME') return `${a} @ ${h}`;
  return `${a} ${away?.score ?? 0} – ${home?.score ?? 0} ${h}`;
}

// Chooses what the strip shows.
//  live:     everything in progress, pinned first, then the tightest score
//  upcoming: games that have not started; pinned ones get first claim on the slots,
//            then the soonest kickoffs; shown in kickoff order
export function pickNextUp(games, { isFav = () => false, now = Date.now(), liveMax = 8, upMax = 5 } = {}) {
  const live = games
    .filter((g) => g.status === 'LIVE')
    .map((g, i) => ({ g, i }))
    .sort((a, b) => Number(isFav(b.g)) - Number(isFav(a.g)) || scoreMargin(a.g) - scoreMargin(b.g) || a.i - b.i)
    .map((x) => x.g)
    .slice(0, liveMax);

  const future = games
    .filter((g) => g.status === 'PREGAME' && g.start && Date.parse(g.start) > now - 15 * 60000)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const pinned = future.filter(isFav).slice(0, 3);
  const rest = future.filter((g) => !pinned.includes(g));
  const chosen = new Set([...pinned, ...rest.slice(0, Math.max(0, upMax - pinned.length))]);
  const upcoming = future.filter((g) => chosen.has(g));
  return { live, upcoming };
}
