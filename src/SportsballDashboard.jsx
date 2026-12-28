import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { gameProgress } from './progress.js';
import { OFFICIAL_SOURCES, fetchNascarLive, dataPrefs } from './officialApis.js';
import SettingsPanel from './Settings.jsx';
import { useSettings, useCollapsed } from './settings.js';
import { RANGES, sortGames, orderSections, isToday } from './sorting.js';
import { extractBroadcasts, isPrimetime, matchesQuery, broadcastLabel } from './broadcast.js';
import { kickoffText, agoLabel, retryLabel, friendlyError } from './time.js';
import { pickNextUp, matchupText } from './nextup.js';
import { RANK_MODES, passesRankMode, rankLabel, onNetwork, networkChips, readFilters, anyFilter, FILTERS_KEY } from './filters.js';

/**
 * SPORTSBALL DASHBOARD v2
 * Standalone React + Vite Component
 * Features:
 *  - Top Live Ticker Banner
 *  - Direct ESPN API Football Plugin (NFL & CFB)
 *  - Plugin Manager Modal
 *  - Team sports, NASCAR/F1/IndyCar and golf widgets
 */

// date: 'YYYY-MM-DD' for a past day (history), or '' for today's live board.
// ---- Polling: fast while something is live, slow when idle, and backing off on errors ----
export const IDLE_POLL_MS = 60000; // no live games on the board
const MAX_BACKOFF_MS = 5 * 60000;

// Turns a bad HTTP response into an error that remembers any Retry-After (seconds).
export function httpError(res) {
  const err = new Error(`HTTP error! status: ${res.status}`);
  const retry = Number(res.headers?.get?.('Retry-After'));
  if (retry > 0) err.retryAfterMs = retry * 1000;
  return err;
}

// Runs fetchOnce() on a timer until the returned stop() is called.
//  - fetchOnce resolves true when something is live (poll fast), false otherwise (poll every 60 s)
//  - fetchOnce rejects on failure: wait 60 s, then double each time up to 5 min (a Retry-After
//    from the server wins if longer); the first success goes back to the normal pace.
//  - once: a single fetch and no timer (a past date never changes).
export function startPolling(fetchOnce, { fastMs, idleMs = IDLE_POLL_MS, once = false, onTick, timeoutMs = 20000 }) {
  let timer = null;
  let stopped = false;
  let failures = 0;

  const tick = async () => {
    let next;
    let failure = null;
    try {
      // A request that never answers counts as a failure; without this the feed would stop updating for good.
      let guard;
      const live = await Promise.race([
        fetchOnce(),
        new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('Failed to fetch (timed out)')), timeoutMs); }),
      ]).finally(() => clearTimeout(guard));
      failures = 0;
      next = live ? fastMs : idleMs;
    } catch (err) {
      failure = err;
      failures += 1;
      next = Math.min(MAX_BACKOFF_MS, idleMs * 2 ** (failures - 1));
      if (err?.retryAfterMs) next = Math.min(MAX_BACKOFF_MS, Math.max(next, err.retryAfterMs));
    }
    const done = once && !failure; // a past date needs one good answer, so a failed try is repeated
    if (!stopped) onTick?.({ ok: !failure, error: failure, nextMs: done ? null : next });
    if (!stopped && !done) timer = setTimeout(tick, next);
  };

  tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

// When the feed last answered, and if it is failing: why, and when the next try is.
function usePollStatus() {
  const [status, setStatus] = useState({ updatedAt: null, error: null, retryAt: null });
  const onTick = useCallback((t) => {
    setStatus((prev) =>
      t.ok
        ? { updatedAt: Date.now(), error: null, retryAt: null }
        : { updatedAt: prev.updatedAt, error: friendlyError(t.error?.message), retryAt: t.nextMs ? Date.now() + t.nextMs : null }
    );
  }, []);
  return [status, onTick];
}

const OFFICIAL_RETRY_MS = 5 * 60000;
const officialDownUntil = {};

export function useFootballScoreboard(league = 'nfl', pollIntervalMs = 5000, date = '') {
  const [games, setGames] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [status, onTick] = usePollStatus();

  useEffect(() => {
    let isMounted = true;
    setLoading(true);
    setError(null);
    setGames([]); // never show one date's games under another
    const fetchScores = async () => {
      try {
        const domainParts = ['site', 'api', 'espn', 'com'];
        const host = domainParts.join('.');
        const url = `https://${host}/apis/site/v2/sports/football/${league}/scoreboard${date ? `?dates=${date.replace(/-/g, '')}` : ''}`;
        const res = await fetch(url);
        if (!res.ok) throw httpError(res);
        const data = await res.json();
        
        const normalized = (data.events || []).map((evt) => {
          const competition = evt.competitions?.[0] || {};
          const statusType = evt.status?.type || {};
          const competitors = competition.competitors || [];
          
          const homeTeam = competitors.find((c) => c.homeAway === 'home') || {};
          const awayTeam = competitors.find((c) => c.homeAway === 'away') || {};

          const isLive = statusType.state === 'in';
          const situation = competition.situation || {};

          let downDistance = '';
          if (isLive && situation.downText && situation.distance) {
            downDistance = `${situation.downText} & ${situation.distance}`;
            if (situation.possessionText) {
              downDistance += ` at ${situation.possessionText}`;
            }
          }

          return {
            id: evt.id,
            start: evt.date,
            broadcasts: extractBroadcasts(competition),
            sport: 'Football',
            league: league.toUpperCase(),
            leagueSlug: league,
            sportSlug: 'football',
            regPeriods: 4,
            progress: gameProgress({
              state: statusType.state,
              period: evt.status?.period,
              clock: evt.status?.displayClock,
              regPeriods: 4,
              periodMins: 15,
            }),
            title: evt.name,
            status: isLive ? 'LIVE' : statusType.state === 'post' ? 'FINAL' : 'PREGAME',
            summary: {
              primaryLabel: evt.status?.type?.detail || 'Scheduled',
              secondaryLabel: downDistance || statusType.description || '',
              scoreOrLeader: `${awayTeam.team?.abbreviation || 'AWAY'} ${awayTeam.score || 0} - ${homeTeam.score || 0} ${homeTeam.team?.abbreviation || 'HOME'}`
            },
            details: {
              football: {
                quarter: evt.status?.period || 0,
                clock: evt.status?.displayClock || '0:00',
                down: situation.down || 0,
                distance: situation.distance || 0,
                possession: situation.possession || null,
                inRedZone: situation.isRedZone || false,
                teams: {
                  away: {
                    rank: awayTeam.curatedRank?.current,
                    code: awayTeam.team?.abbreviation || 'AWAY',
                    name: awayTeam.team?.displayName || 'Away',
                    logo: awayTeam.team?.logo,
                    score: awayTeam.score || 0,
                    linescores: (awayTeam.linescores || []).map((l) => l.displayValue ?? l.value),
                  },
                  home: {
                    rank: homeTeam.curatedRank?.current,
                    code: homeTeam.team?.abbreviation || 'HOME',
                    name: homeTeam.team?.displayName || 'Home',
                    logo: homeTeam.team?.logo,
                    score: homeTeam.score || 0,
                    linescores: (homeTeam.linescores || []).map((l) => l.displayValue ?? l.value),
                  }
                }
              }
            }
          };
        });

        if (isMounted) {
          setGames(normalized);
          setError(null);
          setLoading(false);
        }
        return normalized.some((g) => g.status === 'LIVE');
      } catch (err) {
        // Keep what is already on screen; only the error note changes.
        if (isMounted) {
          setError(err.message);
          setLoading(false);
        }
        throw err;
      }
    };

    // A past date never changes: one fetch, no timer.
    const stop = startPolling(fetchScores, { fastMs: pollIntervalMs, once: Boolean(date), onTick });
    return () => {
      isMounted = false;
      stop();
    };
  }, [league, pollIntervalMs, date]);

  return { games, loading, error, status };
}

// NASCAR national series via ESPN's racing scoreboard (same date rules as football).
// Field names are read defensively: ESPN omits fields between sessions.
export const NASCAR_SERIES = {
  nascar: { slug: 'nascar-premier', name: 'NASCAR Cup Series', short: 'CUP', top: 5 },
  'nascar-oreilly': { slug: 'nascar-secondary', name: "NASCAR O'Reilly Auto Parts Series", short: "O'REILLY", top: 1 },
  'nascar-truck': { slug: 'nascar-truck', name: 'NASCAR Truck Series', short: 'TRUCK', top: 1 },
  f1: { slug: 'f1', name: 'Formula 1', short: 'F1', top: 5 },
  indycar: { slug: 'irl', name: 'IndyCar Series', short: 'INDYCAR', top: 5 },
};

const toDrivers = (comp = {}) =>
  (comp.competitors || [])
    .map((c) => ({
      id: c.id || c.athlete?.id,
      position: Number(c.order ?? c.position ?? 0) || 0,
      name: c.athlete?.displayName || c.athlete?.shortName || 'Driver',
      number: c.vehicle?.number || c.athlete?.number || '',
      winner: !!c.winner,
    }))
    .sort((a, b) => (a.position || 99) - (b.position || 99));

export function useNascarSeries(seriesId = 'nascar', pollIntervalMs = 15000, date = '', enabled = true) {
  const [races, setRaces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [status, onTick] = usePollStatus();
  const slug = NASCAR_SERIES[seriesId]?.slug;

  useEffect(() => {
    if (!slug || !enabled) return undefined;
    let isMounted = true;
    setLoading(true);
    setRaces([]);
    const fetchRaces = async () => {
      try {
        // Today's board: the official NASCAR live feed wins while a race is running.
        if (!date && dataPrefs.officialFirst && Date.now() >= (officialDownUntil[`race:${seriesId}`] || 0)) {
          try {
            const live = await fetchNascarLive(seriesId);
            if (live) {
              if (isMounted) {
                setRaces(live);
                setError(null);
                setLoading(false);
              }
              return true;
            }
            officialDownUntil[`race:${seriesId}`] = 0;
          } catch (e) {
            officialDownUntil[`race:${seriesId}`] = Date.now() + OFFICIAL_RETRY_MS;
          }
        }
        const host = ['site', 'api', 'espn', 'com'].join('.');
        const url = `https://${host}/apis/site/v2/sports/racing/${slug}/scoreboard${
          date ? `?dates=${date.replace(/-/g, '')}` : ''
        }`;
        const res = await fetch(url);
        if (!res.ok) throw httpError(res);
        const data = await res.json();

        const normalized = (data.events || []).map((evt) => {
          const comps = evt.competitions || [];
          const typeText = (c) =>
            [c?.type?.abbreviation, c?.type?.text, c?.type?.name, c?.description].filter(Boolean).join(' ');
          const qual = comps.find((c) => /qual/i.test(typeText(c)));
          // ESPN does not always label the race: an unlabelled last session is the race.
          const lastComp = comps[comps.length - 1];
          const race =
            comps.find((c) => /race/i.test(typeText(c))) || (lastComp && lastComp !== qual ? lastComp : undefined);
          const evtState = evt.status?.type?.state;
          const stateOf = (c) => c?.status?.type?.state || (c === race ? evtState : undefined);

          // Phase: the race decides once it has started; otherwise qualifying.
          let phase = 'UPCOMING';
          let source = qual || race || lastComp;
          if (stateOf(race) === 'post') { phase = 'RESULT'; source = race; }
          else if (stateOf(race) === 'in') { phase = 'LIVE'; source = race; }
          else if (stateOf(qual) === 'in') { phase = 'QUALIFYING LIVE'; source = qual; }
          else if (stateOf(qual) === 'post') { phase = 'QUALIFYING'; source = qual; }

          // Drivers: from the session shown, else from any session that lists competitors.
          const driverSource = source?.competitors?.length ? source : comps.find((c) => c.competitors?.length);

          const poleDriver = toDrivers(qual)[0];
          return {
            id: evt.id,
            start: comps[0]?.date || evt.date,
            end: race?.date || evt.endDate || evt.date,
            title: evt.name || evt.shortName || 'NASCAR race',
            track: evt.circuit?.fullName || evt.venues?.[0]?.fullName || '',
            phase,
            detail: source?.status?.type?.detail || source?.status?.type?.description || evt.status?.type?.detail || '',
            drivers: toDrivers(driverSource),
            pole: poleDriver && stateOf(qual) === 'post' ? poleDriver : null,
          };
        });

        if (isMounted) {
          setRaces(normalized);
          setError(null);
          setLoading(false);
        }
        return normalized.some((r) => r.phase === 'LIVE' || r.phase === 'QUALIFYING LIVE');
      } catch (err) {
        // Keep what is already on screen; only the error note changes.
        if (isMounted) {
          setError(err.message);
          setLoading(false);
        }
        throw err;
      }
    };

    // A past date never changes: one fetch, no timer.
    const stop = startPolling(fetchRaces, { fastMs: pollIntervalMs, once: Boolean(date), onTick });
    return () => {
      isMounted = false;
      stop();
    };
  }, [slug, seriesId, pollIntervalMs, date, enabled]);

  return { races, loading, error, status };
}

const driverLabel = (d) => `${d.number ? `#${d.number} ` : ''}${d.name}`;

const raceHasPinnedDriver = (race, favorites) =>
  race.drivers.some((d) => favorites.includes(driverKey(d.name)));

export const pinRacesFirst = (races, favorites) => [
  ...races.filter((r) => raceHasPinnedDriver(r, favorites)),
  ...races.filter((r) => !raceHasPinnedDriver(r, favorites)),
];

export function NascarCard({ race, seriesId = 'nascar', favorites = [], onToggleFavorite }) {
  const series = NASCAR_SERIES[seriesId];
  const [showField, setShowField] = useState(false);
  const pinnedDrivers = race.drivers.filter((d) => favorites.includes(driverKey(d.name)));
  const driverStar = (d) => {
    const on = favorites.includes(driverKey(d.name));
    return (
      <button
        style={{ ...styles.starBtn, fontSize: '15px', color: on ? '#facc15' : '#64748b' }}
        onClick={() => onToggleFavorite?.(driverKey(d.name))}
        title={on ? `Unpin ${d.name}` : `Pin ${d.name} to the top`}
        aria-pressed={on}
      >
        {on ? '★' : '☆'}
      </button>
    );
  };
  const isLive = race.phase === 'LIVE' || race.phase === 'QUALIFYING LIVE';
  const color = isLive ? '#e53e3e' : race.phase === 'RESULT' ? '#2f855a' : '#4a5568';
  const top = race.drivers.slice(0, series.top);

  // Cup: top 5 of whichever session applies. O'Reilly / Truck: one headline driver.
  const headline = { 'QUALIFYING': 'Pole', 'QUALIFYING LIVE': 'Pole (live)', LIVE: 'Leader', RESULT: 'Winner' }[race.phase];
  const label = { 'QUALIFYING': 'Qualifying', 'QUALIFYING LIVE': 'Qualifying · live', LIVE: 'Live', RESULT: 'Result' }[race.phase];
  const winner = race.phase === 'RESULT' ? race.drivers.find((d) => d.winner) || race.drivers[0] : null;

  return (
    <div className="sb-card" data-live={race.phase === 'LIVE' || race.phase === 'QUALIFYING LIVE' ? '1' : undefined} style={{ ...styles.card, borderColor: pinnedDrivers.length ? '#facc15' : '#334155' }}>
      <div style={styles.cardHeader}>
        <span style={styles.leagueTag}>{series.short}{label ? ` · ${label.toUpperCase()}` : ''}</span>
        <span style={{ ...styles.statusTag, backgroundColor: color }}>
          {isLive ? '🔴 LIVE' : race.phase === 'RESULT' ? 'FINAL' : race.phase === 'UPCOMING' ? 'UPCOMING' : 'POLE SET'}
        </span>
      </div>
      <div style={styles.teamName}>{race.title}</div>
      {race.track && <div style={styles.pluginDesc}>{race.track}</div>}
      {race.detail && <div style={styles.situationBox}>{race.detail}</div>}

      {series.top > 1 && top.length > 0 && (
        <ol style={styles.driverList}>
          {top.map((d) => (
            <li key={d.id || d.name} style={styles.driverRow}>
              <span style={styles.driverPos}>{d.position || '–'}</span>
              <span>{driverLabel(d)}{d.winner ? ' 🏆' : ''}</span>
              {driverStar(d)}
            </li>
          ))}
        </ol>
      )}

      {series.top === 1 && headline && top.length > 0 && (
        <div style={styles.driverList}>
          <div style={styles.driverRow}>
            <span style={styles.headlineTag}>{headline}</span>
            <span>{driverLabel(winner || top[0])}{winner ? ' 🏆' : ''}</span>
          </div>
          {race.phase !== 'QUALIFYING' && race.phase !== 'QUALIFYING LIVE' && race.pole && (
            <div style={styles.driverRow}>
              <span style={styles.headlineTag}>Pole</span>
              <span>{driverLabel(race.pole)}</span>
            </div>
          )}
        </div>
      )}

      {pinnedDrivers.length > 0 && (
        <div style={styles.driverList}>
          {pinnedDrivers.map((d) => (
            <div key={d.id || d.name} style={styles.driverRow}>
              <span style={{ ...styles.headlineTag, color: '#facc15' }}>★ P{d.position || '–'}</span>
              <span>{driverLabel(d)}</span>
              {driverStar(d)}
            </div>
          ))}
        </div>
      )}

      {race.drivers.length > 0 && (
        <button style={styles.boxBtn} onClick={() => setShowField((v) => !v)}>
          {showField ? 'Hide field' : '📋 Full field (pin drivers)'}
        </button>
      )}
      {showField && (
        <ol style={{ ...styles.driverList, maxHeight: '260px', overflowY: 'auto' }}>
          {race.drivers.map((d) => (
            <li key={d.id || d.name} style={styles.driverRow}>
              <span style={styles.driverPos}>{d.position || '–'}</span>
              <span>{driverLabel(d)}</span>
              {driverStar(d)}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// Basketball and hockey: same ESPN scoreboard, simple team-vs-team games.
export const TEAM_FEEDS = {
  ncaab: { sport: 'basketball', league: 'mens-college-basketball', label: "NCAA Men's Basketball", tag: 'NCAAM', icon: '🏀', regPeriods: 2, query: 'groups=50&limit=200' },
  ncaaw: { sport: 'basketball', league: 'womens-college-basketball', label: "NCAA Women's Basketball", tag: 'NCAAW', icon: '🏀', regPeriods: 4, query: 'groups=50&limit=200' },
  ncaabase: { sport: 'baseball', league: 'college-baseball', label: 'NCAA Baseball', tag: 'NCAA BSB', icon: '⚾', regPeriods: 9, query: 'limit=200' },
  ncaasoft: { sport: 'baseball', league: 'college-softball', label: 'NCAA Softball', tag: 'NCAA SB', icon: '🥎', regPeriods: 7, query: 'limit=200' },
  ncaamhockey: { sport: 'hockey', league: 'mens-college-hockey', label: "NCAA Men's Hockey", tag: 'NCAAM HKY', icon: '🏒', regPeriods: 3, query: 'limit=200' },
  ncaawhockey: { sport: 'hockey', league: 'womens-college-hockey', label: "NCAA Women's Hockey", tag: 'NCAAW HKY', icon: '🏒', regPeriods: 3, query: 'limit=200' },
  ncaamsoccer: { sport: 'soccer', league: 'usa.ncaa.m.1', label: "NCAA Men's Soccer", tag: 'NCAAM SOC', icon: '⚽', regPeriods: 2, query: 'limit=200' },
  ncaawsoccer: { sport: 'soccer', league: 'usa.ncaa.w.1', label: "NCAA Women's Soccer", tag: 'NCAAW SOC', icon: '⚽', regPeriods: 2, query: 'limit=200' },
  ncaawvolley: { sport: 'volleyball', league: 'womens-college-volleyball', label: "NCAA Women's Volleyball", tag: 'NCAAW VB', icon: '🏐', regPeriods: 5, query: 'limit=200' },
  ncaamvolley: { sport: 'volleyball', league: 'mens-college-volleyball', label: "NCAA Men's Volleyball", tag: 'NCAAM VB', icon: '🏐', regPeriods: 5, query: 'limit=200' },
  ncaamlax: { sport: 'lacrosse', league: 'mens-college-lacrosse', label: "NCAA Men's Lacrosse", tag: 'NCAAM LAX', icon: '🥍', regPeriods: 4, query: 'limit=200' },
  ncaawlax: { sport: 'lacrosse', league: 'womens-college-lacrosse', label: "NCAA Women's Lacrosse", tag: 'NCAAW LAX', icon: '🥍', regPeriods: 2, query: 'limit=200' },
  nhl: { sport: 'hockey', league: 'nhl', label: 'NHL Hockey', tag: 'NHL', icon: '🏒', regPeriods: 3, query: '' },
  nba: { sport: 'basketball', league: 'nba', label: 'NBA Basketball', tag: 'NBA', icon: '🏀', regPeriods: 4, query: '' },
  wnba: { sport: 'basketball', league: 'wnba', label: 'WNBA Basketball', tag: 'WNBA', icon: '🏀', regPeriods: 4, query: '' },
  mlb: { sport: 'baseball', league: 'mlb', label: 'MLB Baseball', tag: 'MLB', icon: '⚾', regPeriods: 9, query: '' },
  mls: { sport: 'soccer', league: 'usa.1', label: 'MLS', tag: 'MLS', icon: '⚽', regPeriods: 2, query: '' },
  epl: { sport: 'soccer', league: 'eng.1', label: 'Premier League', tag: 'EPL', icon: '⚽', regPeriods: 2, query: '' },
  laliga: { sport: 'soccer', league: 'esp.1', label: 'La Liga', tag: 'LA LIGA', icon: '⚽', regPeriods: 2, query: '' },
  bundesliga: { sport: 'soccer', league: 'ger.1', label: 'Bundesliga', tag: 'BUNDES', icon: '⚽', regPeriods: 2, query: '' },
  seriea: { sport: 'soccer', league: 'ita.1', label: 'Serie A', tag: 'SERIE A', icon: '⚽', regPeriods: 2, query: '' },
  ligue1: { sport: 'soccer', league: 'fra.1', label: 'Ligue 1', tag: 'LIGUE 1', icon: '⚽', regPeriods: 2, query: '' },
  ligamx: { sport: 'soccer', league: 'mex.1', label: 'Liga MX', tag: 'LIGA MX', icon: '⚽', regPeriods: 2, query: '' },
  ucl: { sport: 'soccer', league: 'uefa.champions', label: 'Champions League', tag: 'UCL', icon: '⚽', regPeriods: 2, query: '' },
  worldcup: { sport: 'soccer', league: 'fifa.world', label: 'FIFA World Cup', tag: 'WORLD CUP', icon: '🌍', regPeriods: 2, query: '' },
  cfl: { sport: 'football', league: 'cfl', label: 'CFL Football', tag: 'CFL', icon: '🏈', regPeriods: 4, query: '' },
  ufl: { sport: 'football', league: 'ufl', label: 'UFL Football', tag: 'UFL', icon: '🏈', regPeriods: 4, query: '' },
};

// Shown on by default; the rest are one tap away in the plugin manager.
const DEFAULT_PLUGINS = ['nfl', 'cfb', 'ncaab', 'nba', 'nhl', 'nascar', 'nascar-oreilly', 'nascar-truck'];

// ESPN scoreboard (backup source) for team-vs-team feeds.
async function fetchEspnTeamGames(feed, date) {
  const host = ['site', 'api', 'espn', 'com'].join('.');
  const params = [feed.query, date ? `dates=${date.replace(/-/g, '')}` : ''].filter(Boolean).join('&');
  const url = `https://${host}/apis/site/v2/sports/${feed.sport}/${feed.league}/scoreboard${params ? `?${params}` : ''}`;
  const res = await fetch(url);
  if (!res.ok) throw httpError(res);
  const data = await res.json();
  return (data.events || []).map((evt) => {
    const comp = evt.competitions?.[0] || {};
    const statusType = evt.status?.type || {};
    const competitors = comp.competitors || [];
    const side = (ha) => {
      const c = competitors.find((x) => x.homeAway === ha) || {};
      return {
        rank: c.curatedRank?.current,
        code: c.team?.abbreviation || ha.toUpperCase(),
        name: c.team?.displayName || ha,
        logo: c.team?.logo,
        score: c.score || 0,
        linescores: (c.linescores || []).map((l) => l.displayValue ?? l.value),
      };
    };
    const away = side('away');
    const home = side('home');
    const isLive = statusType.state === 'in';
    return {
      id: evt.id,
      source: 'espn',
      start: evt.date,
      broadcasts: extractBroadcasts(comp),
      sportSlug: feed.sport,
      leagueSlug: feed.league,
      regPeriods: feed.regPeriods,
      league: feed.tag,
      title: evt.name,
      status: isLive ? 'LIVE' : statusType.state === 'post' ? 'FINAL' : 'PREGAME',
      summary: {
        primaryLabel: statusType.detail || 'Scheduled',
        secondaryLabel: '',
        scoreOrLeader: `${away.code} ${away.score} - ${home.score} ${home.code}`,
      },
      progress: gameProgress({
        state: statusType.state,
        period: evt.status?.period,
        clock: evt.status?.displayClock,
        regPeriods: feed.regPeriods,
        periodMins: periodMinutesFor(feed),
        countsUp: feed.sport === 'soccer',
      }),
      details: {},
      teams: { away, home },
    };
  });
}

export function useTeamScoreboard(feedId, pollIntervalMs = 10000, date = '', enabled = true) {
  const [games, setGames] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [status, onTick] = usePollStatus();
  const feed = TEAM_FEEDS[feedId];

  useEffect(() => {
    if (!feed || !enabled) return undefined; // off in the plugin manager: no requests
    let isMounted = true;
    setLoading(true);
    setGames([]);
    const fetchScores = async () => {
      try {
        // Official league API first; ESPN is only the backup (on any error from the official feed).
        const official = OFFICIAL_SOURCES[feedId];
        let normalized = null;
        if (official && dataPrefs.officialFirst && Date.now() >= (officialDownUntil[feedId] || 0)) {
          try {
            normalized = await official.fetch(feed, date);
            officialDownUntil[feedId] = 0;
          } catch (e) {
            // Back off the official feed for a while so a blocked/down API isn't hit every poll.
            officialDownUntil[feedId] = Date.now() + OFFICIAL_RETRY_MS;
            normalized = null; // fall through to ESPN
          }
        }
        if (!normalized) normalized = await fetchEspnTeamGames(feed, date);

        if (isMounted) {
          setGames(normalized);
          setError(null);
          setLoading(false);
        }
        return normalized.some((g) => g.status === 'LIVE');
      } catch (err) {
        // Keep what is already on screen; only the error note changes.
        if (isMounted) {
          setError(err.message);
          setLoading(false);
        }
        throw err;
      }
    };

    // A past date never changes: one fetch, no timer.
    const stop = startPolling(fetchScores, { fastMs: pollIntervalMs, once: Boolean(date), onTick });
    return () => {
      isMounted = false;
      stop();
    };
  }, [feedId, pollIntervalMs, date, enabled]);

  return { games, loading, error, status };
}

// ---- Golf: PGA / LPGA tournament leaderboards ----
export const GOLF_TOURS = {
  pga: { slug: 'pga', name: 'PGA Tour', short: 'PGA' },
  lpga: { slug: 'lpga', name: 'LPGA Tour', short: 'LPGA' },
};
export const playerKey = (name) => `player:${name}`;

export function useGolfTour(tourId = 'pga', pollIntervalMs = 30000, date = '', enabled = true) {
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [status, onTick] = usePollStatus();
  const slug = GOLF_TOURS[tourId]?.slug;

  useEffect(() => {
    if (!slug || !enabled) return undefined;
    let isMounted = true;
    setLoading(true);
    setEvents([]);
    const fetchEvents = async () => {
      try {
        const host = ['site', 'api', 'espn', 'com'].join('.');
        const url = `https://${host}/apis/site/v2/sports/golf/${slug}/scoreboard${
          date ? `?dates=${date.replace(/-/g, '')}` : ''
        }`;
        const res = await fetch(url);
        if (!res.ok) throw httpError(res);
        const data = await res.json();

        const normalized = (data.events || []).map((evt) => {
          const comp = evt.competitions?.[0] || {};
          const statusType = evt.status?.type || comp.status?.type || {};
          const players = (comp.competitors || [])
            .map((c, i) => ({
              id: c.id || c.athlete?.id,
              position: Number(c.order ?? c.sortOrder ?? i + 1) || i + 1,
              name: c.athlete?.displayName || c.athlete?.shortName || 'Player',
              score: c.score?.displayValue ?? c.score ?? '',
              thru: c.status?.thru ?? c.status?.displayThru ?? '',
            }))
            .sort((a, b) => a.position - b.position);
          return {
            id: evt.id,
            start: evt.date,
            end: evt.endDate || evt.date,
            title: evt.name || evt.shortName || 'Tournament',
            course: comp.venue?.fullName || evt.courses?.[0]?.name || '',
            status: statusType.state === 'in' ? 'LIVE' : statusType.state === 'post' ? 'FINAL' : 'UPCOMING',
            detail: statusType.detail || statusType.description || '',
            players,
          };
        });

        if (isMounted) {
          setEvents(normalized);
          setError(null);
          setLoading(false);
        }
        return normalized.some((e) => e.status === 'LIVE');
      } catch (err) {
        if (isMounted) {
          setError(err.message);
          setLoading(false);
        }
        throw err;
      }
    };

    const stop = startPolling(fetchEvents, { fastMs: pollIntervalMs, once: Boolean(date), onTick });
    return () => {
      isMounted = false;
      stop();
    };
  }, [slug, pollIntervalMs, date, enabled]);

  return { events, loading, error, status };
}

const eventHasPinnedPlayer = (e, favorites) =>
  e.players.some((p) => favorites.includes(playerKey(p.name)));

export const pinEventsFirst = (events, favorites) => [
  ...events.filter((e) => eventHasPinnedPlayer(e, favorites)),
  ...events.filter((e) => !eventHasPinnedPlayer(e, favorites)),
];

export function GolfCard({ event, tourId = 'pga', favorites = [], onToggleFavorite }) {
  const tour = GOLF_TOURS[tourId];
  const [showAll, setShowAll] = useState(false);
  const isLive = event.status === 'LIVE';
  const pinned = event.players.filter((p) => favorites.includes(playerKey(p.name)));
  const top = event.players.slice(0, 10);
  const rows = showAll ? event.players : top;
  const star = (pl) => {
    const on = favorites.includes(playerKey(pl.name));
    return (
      <button
        style={{ ...styles.starBtn, fontSize: '15px', color: on ? '#facc15' : '#64748b' }}
        onClick={() => onToggleFavorite?.(playerKey(pl.name))}
        title={on ? `Unpin ${pl.name}` : `Pin ${pl.name} to the top`}
        aria-pressed={on}
      >
        {on ? '★' : '☆'}
      </button>
    );
  };
  const row = (pl) => (
    <li key={pl.id || pl.name} style={styles.driverRow}>
      <span style={styles.driverPos}>{pl.position}</span>
      <span style={{ flex: 1 }}>{pl.name}</span>
      <span style={styles.pluginDesc}>{pl.thru ? `thru ${pl.thru}` : ''}</span>
      <span style={{ fontWeight: 'bold', width: '36px', textAlign: 'right' }}>{pl.score}</span>
      {star(pl)}
    </li>
  );

  return (
    <div className="sb-card" data-live={event.status === 'LIVE' ? '1' : undefined} style={{ ...styles.card, borderColor: pinned.length ? '#facc15' : '#334155' }}>
      <div style={styles.cardHeader}>
        <span style={styles.leagueTag}>{tour.short}</span>
        <span style={{ ...styles.statusTag, backgroundColor: isLive ? '#e53e3e' : event.status === 'FINAL' ? '#2f855a' : '#4a5568' }}>
          {isLive ? '🔴 LIVE' : event.status}
        </span>
      </div>
      <div style={styles.teamName}>{event.title}</div>
      {event.course && <div style={styles.pluginDesc}>{event.course}</div>}
      {event.detail && <div style={styles.situationBox}>{event.detail}</div>}

      {pinned.length > 0 && (
        <ol style={styles.driverList}>
          {pinned.map((pl) => (
            <li key={pl.id || pl.name} style={{ ...styles.driverRow, color: '#facc15' }}>
              <span style={styles.driverPos}>{pl.position}</span>
              <span style={{ flex: 1 }}>★ {pl.name}</span>
              <span style={{ fontWeight: 'bold' }}>{pl.score}</span>
            </li>
          ))}
        </ol>
      )}
      {rows.length > 0 && (
        <ol style={{ ...styles.driverList, maxHeight: showAll ? '320px' : 'none', overflowY: 'auto' }}>
          {rows.map(row)}
        </ol>
      )}
      {event.players.length > 10 && (
        <button style={styles.boxBtn} onClick={() => setShowAll((v) => !v)}>
          {showAll ? 'Show top 10' : `📋 Full field (${event.players.length}) — pin players`}
        </button>
      )}
    </div>
  );
}

// ---- How far through a game is (0..1), so the ticker can lead with games about to finish ----
export { gameProgress };

const periodMinutesFor = (feed) =>
  ({ hockey: 20, soccer: 45, football: 15, lacrosse: 15 })[feed.sport] ??
  (feed.sport === 'basketball' ? (feed.regPeriods === 2 ? 20 : feed.league === 'nba' ? 12 : 10) : null);

// Ticker order: live games nearest the finish first (pinned teams win ties), then the rest.
export function tickerOrder(games, favorites = [], limit = 40) {
  const live = games.filter((g) => g.status === 'LIVE');
  const pool = live.length
    ? live
    : games.filter((g) => g.status === 'FINAL').concat(games.filter((g) => g.status === 'PREGAME'));
  return pool
    .map((g, i) => ({ g, i, fav: isFavoriteGame(g, favorites) }))
    .sort((a, b) => (b.g.progress ?? 0) - (a.g.progress ?? 0) || Number(b.fav) - Number(a.fav) || a.i - b.i)
    .map((x) => x.g)
    .slice(0, limit);
}

const TICKER_CSS = `
@keyframes sportsball-marquee { from { transform: translateX(0); } to { transform: translateX(-50%); } }
.sportsball-marquee { display: flex; width: max-content; animation: sportsball-marquee var(--marquee-secs, 60s) linear infinite; }
.sportsball-marquee:hover { animation-play-state: paused; }
@media (prefers-reduced-motion: reduce) { .sportsball-marquee { animation: none; } }
`;

// Scrolls on its own (pauses on hover/touch-hold). Pass games already ordered by priority.
export function TickerBanner({ games = [] }) {
  if (!games || games.length === 0) return null;
  const anyLive = games.some((g) => g.status === 'LIVE');
  const items = games.map((g) => {
    const isLive = g.status === 'LIVE';
    return (
      <div key={g.id} style={styles.tickerItem}>
        <span style={{ ...styles.tickerStatus, backgroundColor: isLive ? '#e53e3e' : '#4a5568' }}>
          {isLive ? '🔴 LIVE' : g.status}
        </span>
        <span style={styles.tickerLeague}>{g.league}</span>
        <span style={styles.tickerScore}>{g.status === 'PREGAME' && gameTeams(g).away ? matchupText(g) : g.summary?.scoreOrLeader}</span>
        {(g.summary?.secondaryLabel || (isLive && g.summary?.primaryLabel)) && (
          <span style={styles.tickerDetail}>({g.summary.secondaryLabel || g.summary.primaryLabel})</span>
        )}
      </div>
    );
  });
  // Two copies side by side so the loop is seamless; ~4 s per game keeps it readable.
  return (
    <div style={styles.tickerContainer}>
      <style>{TICKER_CSS}</style>
      <div style={styles.tickerBadge}>{anyLive ? 'LIVE · NEAREST FINISH FIRST' : 'SCORES'}</div>
      <div style={{ overflow: 'hidden', flex: 1 }}>
        <div className="sportsball-marquee" style={{ '--marquee-secs': `${Math.max(20, games.length * 4)}s` }}>
          <div style={styles.tickerHalf}>{items}</div>
          <div style={styles.tickerHalf} aria-hidden="true">{items}</div>
        </div>
      </div>
    </div>
  );
}

// ---- Alerts for pinned teams / drivers / players: scores, starts and finals ----
// Works while the app or tab is open (polling feeds it). A first sighting of a game is only a
// baseline, so opening the app never fires a burst of old news.
const ALERTS_KEY = 'sportsball.alertsOn';

export function useAlertsSetting() {
  const [on, setOn] = useState(() => {
    try {
      return localStorage.getItem(ALERTS_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggle = async () => {
    const next = !on;
    if (next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try {
        await Notification.requestPermission();
      } catch {
        /* in-app toasts still work */
      }
    }
    try {
      localStorage.setItem(ALERTS_KEY, next ? '1' : '0');
    } catch {
      /* not remembered */
    }
    setOn(next);
  };
  return [on, toggle];
}

// candidates: [{ id, status: 'PREGAME'|'LIVE'|'FINAL', scoreKey, describe(kind, prev) -> {title, body} }]
export function useScoreAlerts(candidates, enabled, onAlert) {
  const prevRef = useRef(new Map());
  useEffect(() => {
    const seen = new Set();
    candidates.forEach((c) => {
      seen.add(c.id);
      const p = prevRef.current.get(c.id);
      if (p && enabled) {
        let kind = null;
        if (c.status === 'FINAL' && p.status !== 'FINAL') kind = 'final';
        else if (c.status === 'LIVE' && p.status === 'PREGAME') kind = 'start';
        else if (c.status !== 'PREGAME' && c.scoreKey !== p.scoreKey) kind = 'score';
        if (kind) onAlert(c.describe(kind, p), c.id);
      }
      prevRef.current.set(c.id, c);
    });
    // Forget unpinned / gone games so pinning one later starts from a fresh baseline.
    [...prevRef.current.keys()].forEach((k) => {
      if (!seen.has(k)) prevRef.current.delete(k);
    });
  });
}

export function gameAlertCandidate(g) {
  const { away, home } = gameTeams(g);
  const num = (v) => Number(v) || 0;
  return {
    id: `g:${g.leagueSlug}:${g.id}`,
    status: g.status,
    scoreKey: `${away?.score}-${home?.score}`,
    away,
    home,
    describe(kind, prev) {
      const line = `${away?.code} ${away?.score} - ${home?.score} ${home?.code}`;
      if (kind === 'start') return { title: `▶ ${g.league}: game started`, body: `${away?.name} at ${home?.name}` };
      if (kind === 'final') return { title: `🏁 Final · ${g.league}`, body: line };
      const scorer =
        num(away?.score) > num(prev?.away?.score) ? away : num(home?.score) > num(prev?.home?.score) ? home : null;
      return {
        title: `${scorer ? `★ ${scorer.code} scores` : `Score update`} · ${g.league}`,
        body: `${line}${g.summary?.primaryLabel ? ` · ${g.summary.primaryLabel}` : ''}`,
      };
    },
  };
}

// Races and tournaments: start and final only (positions change too often to announce).
export function fieldAlertCandidate({ id, status, title, pinned, noun }) {
  const list = pinned.map((x) => `★ ${x.name} ${x.position ? `P${x.position}` : ''}${x.score ? ` (${x.score})` : ''}`).join(', ');
  return {
    id,
    status,
    scoreKey: '',
    describe(kind) {
      return kind === 'final'
        ? { title: `🏁 Final · ${title}`, body: list }
        : { title: `▶ ${noun} underway · ${title}`, body: list };
    },
  };
}

// Football games keep teams under details.football; other sports put them at game.teams.
const gameTeams = (g) => g.teams || g.details?.football?.teams || {};

// ---- Android: favorites + persistent background watcher (native foreground service) ----
// Favorites are also kept in the app's native storage, which Android Auto Backup restores
// after a reinstall. In a browser or on desktop these are all no-ops.
export const nativeWatcher = Capacitor.isNativePlatform() ? registerPlugin('Watcher') : null;

// What the background service needs to know, built from the pins and the switched-on widgets.
export function buildWatchConfig(favorites, activePlugins) {
  const feedForLeague = (league) => {
    if (league === 'nfl') return activePlugins.includes('nfl') ? { sport: 'football', league, query: '' } : null;
    if (league === 'college-football') return activePlugins.includes('cfb') ? { sport: 'football', league, query: '' } : null;
    const hit = Object.entries(TEAM_FEEDS).find(([, f]) => f.league === league);
    return hit && activePlugins.includes(hit[0]) ? { sport: hit[1].sport, league, query: hit[1].query } : null;
  };
  const teams = favorites
    .filter((k) => !k.startsWith('driver:') && !k.startsWith('player:'))
    .map((k) => {
      const i = k.indexOf(':');
      const feed = feedForLeague(k.slice(0, i));
      return feed ? { ...feed, code: k.slice(i + 1) } : null;
    })
    .filter(Boolean);
  return {
    teams,
    drivers: favorites.filter((k) => k.startsWith('driver:')).map((k) => k.slice(7)),
    players: favorites.filter((k) => k.startsWith('player:')).map((k) => k.slice(7)),
    racing: Object.entries(NASCAR_SERIES).filter(([id]) => activePlugins.includes(id)).map(([, sr]) => sr.slug),
    golf: Object.entries(GOLF_TOURS).filter(([id]) => activePlugins.includes(id)).map(([, t]) => t.slug),
  };
}

// ---- Favorites (pinned teams and drivers), remembered on this device ----
const FAV_KEY = 'sportsball.favoriteTeams';
export const teamKey = (leagueSlug, code) => `${leagueSlug}:${code}`;
export const driverKey = (name) => `driver:${name}`;

export function useFavorites() {
  const [favorites, setFavorites] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(FAV_KEY) || '[]');
    } catch {
      return [];
    }
  });
  const [nativeReady, setNativeReady] = useState(!nativeWatcher);
  const [watcherOn, setWatcherOn] = useState(false);

  const remember = (list) => {
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify(list));
    } catch {
      /* storage unavailable: pins last for this session only */
    }
  };

  // Android: merge in what native storage kept (e.g. restored after a reinstall).
  useEffect(() => {
    if (!nativeWatcher) return;
    nativeWatcher
      .getState()
      .then((st) => {
        setWatcherOn(Boolean(st.enabled));
        setFavorites((prev) => {
          const merged = [...new Set([...prev, ...(st.favorites || [])])];
          remember(merged);
          return merged;
        });
      })
      .catch(() => {})
      .finally(() => setNativeReady(true));
  }, []);

  // Keep native storage in step, but only after the merge above so an empty list never wins.
  useEffect(() => {
    if (nativeWatcher && nativeReady) nativeWatcher.save({ favorites }).catch(() => {});
  }, [favorites, nativeReady]);

  const toggleFavorite = (key) =>
    setFavorites((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      remember(next);
      return next;
    });

  const toggleWatcher = async () => {
    if (!nativeWatcher) return;
    const next = !watcherOn;
    await nativeWatcher.setEnabled({ enabled: next });
    setWatcherOn(next);
  };

  return { favorites, toggleFavorite, nativeReady, watcherOn, toggleWatcher };
}

const isFavoriteGame = (g, favorites) => {
  const { away, home } = gameTeams(g);
  return (
    favorites.includes(teamKey(g.leagueSlug, away?.code)) ||
    favorites.includes(teamKey(g.leagueSlug, home?.code))
  );
};

// Pinned teams' games first; otherwise keep ESPN's order.
export const pinFavoritesFirst = (games, favorites) => [
  ...games.filter((g) => isFavoriteGame(g, favorites)),
  ...games.filter((g) => !isFavoriteGame(g, favorites)),
];

// ---- Box score: line score from the scoreboard, team stats + leaders from the game summary ----
function useGameSummary(game, enabled) {
  const [state, setState] = useState({ loading: false, error: null, data: null });
  useEffect(() => {
    if (!enabled) return undefined;
    let isMounted = true;
    setState({ loading: true, error: null, data: null });
    (async () => {
      try {
        const host = ['site', 'api', 'espn', 'com'].join('.');
        const res = await fetch(
          `https://${host}/apis/site/v2/sports/${game.sportSlug || 'football'}/${game.leagueSlug}/summary?event=${game.id}`
        );
        if (!res.ok) throw httpError(res);
        const data = await res.json();
        if (isMounted) setState({ loading: false, error: null, data });
      } catch (err) {
        if (isMounted) setState({ loading: false, error: err.message, data: null });
      }
    })();
    return () => {
      isMounted = false;
    };
  }, [enabled, game.id, game.leagueSlug]);
  return state;
}

export function BoxScore({ game }) {
  const { loading, error, data } = useGameSummary(game, game.source !== 'official');
  const { away, home } = gameTeams(game);
  const periods = Math.max(away?.linescores?.length || 0, home?.linescores?.length || 0);

  const boxTeams = data?.boxscore?.teams || [];
  const statsFor = (code) =>
    boxTeams.find((t) => t.team?.abbreviation === code)?.statistics || [];
  const awayStats = statsFor(away?.code);
  const homeStats = statsFor(home?.code);

  const playerGroups = data?.boxscore?.players || [];
  const leaders = playerGroups.flatMap((tp) =>
    (tp.statistics || []).map((cat) => {
      const top = cat.athletes?.[0];
      return top
        ? {
            key: `${tp.team?.abbreviation}-${cat.name}`,
            team: tp.team?.abbreviation,
            category: cat.name,
            name: top.athlete?.displayName,
            line: (top.stats || []).join(' · '),
          }
        : null;
    })
  ).filter(Boolean);

  return (
    <div style={styles.boxScore}>
      {periods > 0 && (
        <table style={styles.boxTable}>
          <thead>
            <tr>
              <th style={styles.boxTeamCell} />
              {Array.from({ length: periods }, (_, i) => (
                <th key={i} style={styles.boxNum}>{i < (game.regPeriods || 4) ? i + 1 : 'OT'}</th>
              ))}
              <th style={styles.boxNum}>T</th>
            </tr>
          </thead>
          <tbody>
            {[away, home].map((t) => (
              <tr key={t?.code}>
                <td style={styles.boxTeamCell}>{t?.code}</td>
                {Array.from({ length: periods }, (_, i) => (
                  <td key={i} style={styles.boxNum}>{t?.linescores?.[i] ?? '–'}</td>
                ))}
                <td style={{ ...styles.boxNum, fontWeight: 800 }}>{t?.score}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {loading && <div style={styles.pluginDesc}>Loading box score…</div>}
      {error && <div style={styles.pluginDesc}>Full box score unavailable ({error}).</div>}

      {awayStats.length > 0 && (
        <table style={styles.boxTable}>
          <thead>
            <tr>
              <th style={styles.boxNum}>{away?.code}</th>
              <th style={styles.boxStatCell} />
              <th style={styles.boxNum}>{home?.code}</th>
            </tr>
          </thead>
          <tbody>
            {awayStats.map((st, i) => (
              <tr key={st.name || i}>
                <td style={styles.boxNum}>{st.displayValue}</td>
                <td style={styles.boxStatCell}>{st.label || st.name}</td>
                <td style={styles.boxNum}>
                  {homeStats.find((h) => h.name === st.name)?.displayValue ?? '–'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {leaders.length > 0 && (
        <div style={styles.leaderList}>
          {leaders.map((l) => (
            <div key={l.key} style={styles.leaderRow}>
              <span style={{ ...styles.headlineTag, width: '110px' }}>{l.team} {l.category}</span>
              <span>{l.name} <span style={styles.pluginDesc}>{l.line}</span></span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Re-renders every `ms` so countdowns and "updated 12s ago" stay current.
function useNow(ms = 10000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

// One slim line: is the data fresh, or is a feed failing (and when is the next try)?
function StatusBar({ entries, now, show }) {
  if (!show) return null;
  const failing = entries.filter((e) => e.error);
  const lastOk = Math.max(0, ...entries.map((e) => e.updatedAt || 0));
  const lastText = lastOk ? agoLabel(now - lastOk) : null;
  if (failing.length === 0) {
    return lastText ? (
      <div className="sb-status" style={styles.statusOk} aria-live="off">
        <span style={styles.statusDot}>●</span> Updated {lastText}
      </div>
    ) : null;
  }
  const limited = failing.some((e) => /\(429\)/.test(e.error));
  const nextAt = Math.min(...failing.map((e) => e.retryAt || Infinity));
  const names = failing.map((e) => e.name);
  const who = names.length === 1 ? names[0] : `${names.length} feeds`;
  const line = `${limited ? '⏳ API limit hit' : `⚠ ${who} not loading (${failing[0].error})`} — ${limited ? 'pausing, ' : ''}retrying${Number.isFinite(nextAt) ? ` in ${retryLabel(nextAt - now)}` : ''}${limited && names.length === 1 ? ` · ${who}` : ''}`;
  return (
    <div className="sb-status" style={styles.statusWarn} role="status" aria-live="polite" title={`${line}. Affected: ${names.join(', ')}`}>
      {line}
    </div>
  );
}

// "On now / Next up": live games first, then the next kickoffs. Tap one to jump to its sport.
function NextUpStrip({ live, upcoming, sectionOf, onJump, now, isFav }) {
  if (live.length === 0 && upcoming.length === 0) return null;
  const chip = (g, kind) => {
    const net = (g.broadcasts || []).find((b) => b.national) || (g.broadcasts || [])[0];
    return (
      <button
        key={`${kind}-${g.leagueSlug}-${g.id}`}
        className="sb-nu-chip"
        style={{ ...styles.nuChip, ...(isFav(g) ? styles.nuFav : {}), ...(kind === 'live' ? styles.nuLive : {}) }}
        onClick={() => onJump(sectionOf.get(g))}
        title={g.title}
      >
        <span>
          {isFav(g) ? '★ ' : ''}
          {kind === 'live' ? <span style={styles.nuLiveDot}>●</span> : null}
          <strong>{matchupText(g)}</strong>
        </span>
        <span style={styles.nuMeta}>
          {kind === 'live'
            ? g.summary?.primaryLabel || 'Live'
            : kickoffText(g.start, new Date(now)) || ''}
          {net ? ` · ${net.name}` : ''}
        </span>
      </button>
    );
  };
  return (
    <div className="sb-nextup" style={styles.nextUp} aria-label="On now and next up">
      {live.length > 0 && <span style={styles.nuLabel}>On now</span>}
      {live.map((g) => chip(g, 'live'))}
      {upcoming.length > 0 && <span style={styles.nuLabel}>Next up</span>}
      {upcoming.map((g) => chip(g, 'up'))}
    </div>
  );
}

export function FootballCard({ game, favorites = [], onToggleFavorite, compact = false, now }) {
  const fb = game.details?.football || {};
  const { away, home } = gameTeams(game);
  const isLive = game.status === 'LIVE';
  const [showBox, setShowBox] = useState(false);
  const [expanded, setExpanded] = useState(false); // list view: row opened into the full card
  const pinned = isFavoriteGame(game, favorites);
  const star = (t) => {
    const k = teamKey(game.leagueSlug, t?.code);
    const on = favorites.includes(k);
    return (
      <button
        style={{ ...styles.starBtn, color: on ? '#facc15' : '#64748b' }}
        onClick={() => onToggleFavorite?.(k)}
        title={on ? `Unpin ${t?.name}` : `Pin ${t?.name} to the top`}
        aria-pressed={on}
      >
        {on ? '★' : '☆'}
      </button>
    );
  };

  // Upcoming games show the kickoff in the viewer's own time zone, with a countdown when it is close.
  const statusLabel =
    game.status === 'PREGAME' && game.start
      ? kickoffText(game.start, now ? new Date(now) : new Date()) || game.summary?.primaryLabel || game.status
      : game.summary?.primaryLabel || game.status;
  const pillColor = isLive ? '#e53e3e' : game.status === 'FINAL' ? '#4a5568' : '#3182ce';

  if (compact && !expanded) {
    const net = (game.broadcasts || []).filter((b) => b.national).map((b) => b.name).join(' · ');
    return (
      <div
        className="sb-row"
        data-live={isLive ? '1' : undefined}
        style={{ ...styles.rowCard, borderColor: fb.inRedZone ? '#f56565' : pinned ? '#facc15' : '#334155' }}
      >
        <div style={styles.rowMain}>
          <button style={styles.rowArrow} onClick={() => setExpanded(true)} aria-expanded={false} aria-label="Expand game" title="Expand">▸</button>
          <span style={{ ...styles.rowPill, backgroundColor: pillColor }}>{statusLabel}</span>
          {star(away)}
          <span style={styles.rowTeams}>
            {rankLabel(away) && <span style={styles.rankTag}>{rankLabel(away)}</span>}
            {matchupText(game)}
            {rankLabel(home) && <span style={{ ...styles.rankTag, marginLeft: 6, marginRight: 0 }}>{rankLabel(home)}</span>}
          </span>
          {star(home)}
          {isPrimetime(game) && <span aria-label="Prime time" title="Prime time">🌙</span>}
          {net && <span style={styles.rowNet}>📺 {net}</span>}
          {game.status !== 'PREGAME' && (
            <button style={styles.rowBox} onClick={() => setShowBox((v) => !v)} aria-expanded={showBox} title="Box score">
              📋
            </button>
          )}
        </div>
        {showBox && <BoxScore game={game} />}
      </div>
    );
  }

  return (
    <div className="sb-card" data-live={isLive ? '1' : undefined} style={{
      ...styles.card,
      borderColor: fb.inRedZone ? '#f56565' : pinned ? '#facc15' : '#2d3748',
      boxShadow: fb.inRedZone ? '0 0 12px rgba(245, 101, 101, 0.4)' : 'none'
    }}>
      <div style={styles.cardHeader}>
        {compact && <button style={styles.rowArrow} onClick={() => setExpanded(false)} aria-expanded="true" aria-label="Collapse game" title="Collapse">▾</button>}
        <span style={styles.leagueTag}>{game.league}</span>
        {fb.inRedZone && <span style={styles.redZoneBadge}>🚨 RED ZONE</span>}
        <span style={{ ...styles.statusTag, backgroundColor: pillColor }}>
          {statusLabel}
        </span>
      </div>

      {(game.broadcasts?.length > 0 || isPrimetime(game)) && (
        <div style={styles.watchRow} title="Where to watch">
          {isPrimetime(game) && <span style={styles.primeBadge}>🌙 Prime time</span>}
          {game.broadcasts?.length > 0 && (
            <span style={styles.watchText}>
              📺 {game.broadcasts.map((b, i) => (
                <span key={b.name} style={b.national ? styles.watchNational : styles.watchLocal}>
                  {i > 0 ? ' · ' : ''}{b.stream ? '▶ ' : ''}{b.name}
                </span>
              ))}
            </span>
          )}
        </div>
      )}

      <div className="sb-matchup" style={styles.matchupRow}>
        <div className="sb-teamcol" style={styles.teamCol}>
          {away?.logo ? <img src={away.logo} alt={away.code} className="sb-logo" style={styles.logo} /> : <div className="sb-logo" style={styles.logoPlaceholder}>{away?.code?.[0]}</div>}
          {star(away)}
          <span className="sb-teamname" style={styles.gameTeamName}>{rankLabel(away) && <span style={styles.rankTag}>{rankLabel(away)}</span>}{away?.name}</span>
          <span className="sb-score" style={styles.teamScore}>{game.status === 'PREGAME' ? '–' : away?.score}</span>
        </div>
        <div className="sb-teamcol" style={styles.teamCol}>
          <span className="sb-score" style={styles.teamScore}>{game.status === 'PREGAME' ? '–' : home?.score}</span>
          <span className="sb-teamname" style={styles.gameTeamName}>{rankLabel(home) && <span style={styles.rankTag}>{rankLabel(home)}</span>}{home?.name}</span>
          {star(home)}
          {home?.logo ? <img src={home.logo} alt={home.code} className="sb-logo" style={styles.logo} /> : <div className="sb-logo" style={styles.logoPlaceholder}>{home?.code?.[0]}</div>}
        </div>
      </div>

      {isLive && game.summary?.secondaryLabel && (
        <div style={styles.situationBox}>
          <span>🏈 {game.summary.secondaryLabel}</span>
        </div>
      )}

      {game.status !== 'PREGAME' && (
        <button style={styles.boxBtn} onClick={() => setShowBox((v) => !v)}>
          {showBox ? 'Hide box score' : '📋 Box score'}
        </button>
      )}
      {showBox && <BoxScore game={game} />}
    </div>
  );
}

export const AVAILABLE_PLUGINS = [
  { id: 'nfl', name: 'NFL Football', category: 'Gridiron', desc: 'Live scores, clock & down/distance' },
  { id: 'cfb', name: 'College Football (CFB)', category: 'Gridiron', desc: 'AP Top 25 & FBS games' },
  ...Object.entries(TEAM_FEEDS).map(([id, f]) => ({
    id,
    name: f.label,
    category: f.league.includes('college') || f.league.includes('ncaa') ? 'NCAA' : f.sport === 'soccer' ? 'Soccer' : 'Pro',
    desc: 'Scores, line scores & box scores',
  })),
  ...Object.entries(NASCAR_SERIES).map(([id, sr]) => ({
    id,
    name: sr.name,
    category: 'Motorsport',
    desc: sr.top > 1 ? 'Qualifying / live / result top 5' : 'Pole / live leader / winner',
  })),
  ...Object.entries(GOLF_TOURS).map(([id, t]) => ({
    id,
    name: t.name,
    category: 'Golf',
    desc: 'Leaderboard with pinned players on top',
  })),
];

export default function SportsballDashboard() {
  const { settings, update, togglePlugin, setPlugins, reset } = useSettings(DEFAULT_PLUGINS);
  const activePlugins = settings.plugins;
  dataPrefs.officialFirst = settings.officialFirst;
  const [settingsOpen, setSettingsOpen] = useState(false);

  const { favorites, toggleFavorite, nativeReady, watcherOn, toggleWatcher } = useFavorites();
  const [selectedDate, setSelectedDate] = useState(''); // '' = today / live
  const isHistory = selectedDate !== '';
  // One day back or forward from the date shown; stepping forward onto today returns to the live view.
  const stepDay = (n) => {
    const d = new Date((selectedDate || todayStr) + 'T12:00:00');
    d.setDate(d.getDate() + n);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    setSelectedDate(iso >= todayStr ? '' : iso);
  };
  const todayStr = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, local time

  const { games: nflGames, loading: nflLoading, status: nflStatus } = useFootballScoreboard('nfl', 5000, selectedDate);
  const { games: cfbGames, loading: cfbLoading, status: cfbStatus } = useFootballScoreboard('college-football', 10000, selectedDate);
  const now = useNow(10000);
  // Fixed list of feeds, so the hook order never changes; switched-off feeds make no requests.
  const teamFeeds = Object.fromEntries(
    Object.keys(TEAM_FEEDS).map((id) => [
      id,
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useTeamScoreboard(id, 10000, selectedDate, activePlugins.includes(id)),
    ])
  );
  const nascarFeeds = Object.fromEntries(
    Object.keys(NASCAR_SERIES).map((id) => [
      id,
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useNascarSeries(id, 15000, selectedDate, activePlugins.includes(id)),
    ])
  );
  const golfFeeds = Object.fromEntries(
    Object.keys(GOLF_TOURS).map((id) => [
      id,
      // eslint-disable-next-line react-hooks/rules-of-hooks
      useGolfTour(id, 30000, selectedDate, activePlugins.includes(id)),
    ])
  );
  const emptyText = (name) =>
    isHistory ? `No ${name} games on ${selectedDate}.` : todayOnly ? `No ${name} games today. Switch to the week view for the rest.` : `No live ${name} games right now.`;

  const feedStatus = {
    nfl: nflStatus,
    cfb: cfbStatus,
    ...Object.fromEntries(Object.keys(TEAM_FEEDS).map((id) => [id, teamFeeds[id].status])),
    ...Object.fromEntries(Object.keys(NASCAR_SERIES).map((id) => [id, nascarFeeds[id].status])),
    ...Object.fromEntries(Object.keys(GOLF_TOURS).map((id) => [id, golfFeeds[id].status])),
  };
  // What to say in a section that has nothing to show because its feed is failing (null when it is not).
  const feedNote = (id) => {
    const st = feedStatus[id];
    if (!st?.error) return null;
    return `Couldn't load — ${st.error}. Retrying${st.retryAt ? ` in ${retryLabel(st.retryAt - now)}` : ''}.`;
  };

  const allActiveGames = [
    ...(activePlugins.includes('nfl') ? nflGames : []),
    ...(activePlugins.includes('cfb') ? cfbGames : []),
    ...Object.keys(TEAM_FEEDS).flatMap((id) => (activePlugins.includes(id) ? teamFeeds[id].games : [])),
  ];

  // ---- Sorting: which sports lead, and how games order inside each sport ----
  const { sportSort, gameSort, range } = settings;
  // Week overview is the default view; today-only narrows to today's games (and anything live).
  const todayOnly = range === 'today' && !isHistory;
  // Search (teams, networks, "prime"...) and the prime-time filter narrow every sport at once.
  const [filters, setFilters] = useState(() => {
    try {
      return readFilters(localStorage);
    } catch {
      return readFilters({ getItem: () => null });
    }
  });
  const setFilter = (patch) =>
    setFilters((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
      } catch {
        /* not remembered */
      }
      return next;
    });
  const { query, primeOnly, mineOnly, rank: rankMode, network } = filters;
  const searching = anyFilter(filters);
  // Phones start with the filters tucked away behind one button, so games get the screen.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterCount = (query.trim() ? 1 : 0) + (primeOnly ? 1 : 0) + (mineOnly ? 1 : 0) + (rankMode !== 'off' ? 1 : 0) + (network ? 1 : 0);
  const pinnedItem = (x) =>
    x.drivers ? raceHasPinnedDriver(x, favorites) : x.players ? eventHasPinnedPlayer(x, favorites) : isFavoriteGame(x, favorites);
  const passesSearch = (x) =>
    matchesQuery(x, query) &&
    (!primeOnly || isPrimetime(x)) &&
    (!mineOnly || pinnedItem(x)) &&
    passesRankMode(x, rankMode === 'off' ? 'off' : x.drivers || x.players ? 'both' : rankMode) &&
    onNetwork(x, network);
  const inRange = (list) => {
    const ranged = todayOnly ? list.filter((g) => isToday(g) || /LIVE/.test(g.phase || '')) : list;
    return searching ? ranged.filter(passesSearch) : ranged;
  };
  const isFav = (g) => isFavoriteGame(g, favorites);
  const sortList = (list) => sortGames(list, gameSort, isFav);
  const gameItems = (list) => list.map((g) => ({ status: g.status, pinned: isFav(g) }));
  const raceStatus = (r) => (r.phase === 'LIVE' || r.phase === 'QUALIFYING LIVE' ? 'LIVE' : r.phase === 'RESULT' ? 'FINAL' : 'PREGAME');
  const sectionItems = {
    nfl: gameItems(inRange(nflGames)),
    cfb: gameItems(inRange(cfbGames)),
    ...Object.fromEntries(Object.keys(TEAM_FEEDS).map((id) => [id, gameItems(inRange(teamFeeds[id].games))])),
    ...Object.fromEntries(
      Object.keys(NASCAR_SERIES).map((id) => [
        id,
        inRange(nascarFeeds[id].races).map((r) => ({ status: raceStatus(r), pinned: raceHasPinnedDriver(r, favorites) })),
      ])
    ),
    ...Object.fromEntries(
      Object.keys(GOLF_TOURS).map((id) => [
        id,
        inRange(golfFeeds[id].events).map((e) => ({
          status: e.status === 'UPCOMING' ? 'PREGAME' : e.status,
          pinned: eventHasPinnedPlayer(e, favorites),
        })),
      ])
    ),
  };
  const sectionIds = AVAILABLE_PLUGINS.map((pl) => pl.id).filter((id) => activePlugins.includes(id));
  const sectionOrder = orderSections(sectionIds.map((id) => ({ id, items: sectionItems[id] || [] })), isHistory ? 'default' : sportSort);
  const anyLoading = sectionIds.some((id) => (id === 'nfl' ? nflLoading : id === 'cfb' ? cfbLoading : (teamFeeds[id] || nascarFeeds[id] || golfFeeds[id])?.loading));
  const orderOf = (id) => ({ order: sectionOrder.indexOf(id) });

  // Collapse a sport, or show only what is live right now.
  const fold = useCollapsed();
  const activeOnly = settings.activeOnly && !isHistory; // nothing is live on a past date
  const liveCount = (id) => (sectionItems[id] || []).filter((x) => x.status === 'LIVE').length;
  const rawLists = {
    nfl: nflGames,
    cfb: cfbGames,
    ...Object.fromEntries(Object.keys(TEAM_FEEDS).map((id) => [id, teamFeeds[id].games])),
    ...Object.fromEntries(Object.keys(NASCAR_SERIES).map((id) => [id, nascarFeeds[id].races])),
    ...Object.fromEntries(Object.keys(GOLF_TOURS).map((id) => [id, golfFeeds[id].events])),
  };
  // While searching, sports with no match drop out of the page and the skip bar.
  const hasMatch = (id) => !searching || (rawLists[id] || []).some(passesSearch);
  const showSection = (id) =>
    activePlugins.includes(id) && (!activeOnly || liveCount(id) > 0) && hasMatch(id) &&
    ((sectionItems[id] || []).length > 0 || !!feedNote(id)); // no empty sections
  // Network chips come from the games on screen; the count is everything the filters leave.
  const chips = networkChips(allActiveGames);
  const matchTotal = sectionIds.reduce((n, id) => n + (rawLists[id] || []).filter(passesSearch).length, 0);

  // Press "/" anywhere (outside a text box) to jump to the search box.
  const searchRef = useRef(null);
  useEffect(() => {
    const onKey = (e) => {
      const tag = (e.target?.tagName || '').toLowerCase();
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const onlyLive = (list, statusOf = (x) => x.status) => {
    const ranged = inRange(list);
    return activeOnly ? ranged.filter((x) => statusOf(x) === 'LIVE') : ranged;
  };
  const compact = settings.density === 'list';
  const gridCls = compact ? 'sb-grid sb-listgrid' : 'sb-grid';
  const gridOf = (id) => ({ ...styles.cardsGrid, ...(fold.isCollapsed(id) ? { display: 'none' } : {}) });
  const sectionHead = (id, title) => {
    const open = !fold.isCollapsed(id);
    const total = (sectionItems[id] || []).length;
    const live = liveCount(id);
    return (
      <h2 style={styles.sectionTitle}>
        <button
          style={styles.sectionToggle}
          onClick={() => fold.toggle(id)}
          aria-expanded={open}
          title={open ? 'Collapse this sport' : 'Expand this sport'}
        >
          <span aria-hidden="true">{open ? '▾' : '▸'}</span> {title}
        </button>
        <span style={styles.sectionCount}>
          {live > 0 ? `${live} live · ` : ''}{total} {total === 1 ? 'game' : 'games'}
        </span>
      </h2>
    );
  };

  const [alertsOn, toggleAlerts] = useAlertsSetting();
  const [toasts, setToasts] = useState([]);
  const pushAlert = (a, id) => {
    const toast = { key: `${id}-${Date.now()}`, ...a };
    setToasts((prev) => [...prev, toast].slice(-4));
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.key !== toast.key)), 9000);
    try {
      if (!watcherOn && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        new Notification(a.title, { body: a.body, tag: id });
      }
    } catch {
      /* some webviews cannot construct Notification: the toast above still shows */
    }
  };
  const alertCandidates = isHistory
    ? []
    : [
        ...allActiveGames.filter((g) => isFavoriteGame(g, favorites)).map(gameAlertCandidate),
        ...Object.entries(NASCAR_SERIES).flatMap(([sid, sr]) =>
          activePlugins.includes(sid)
            ? nascarFeeds[sid].races
                .map((r) => ({ r, pinned: r.drivers.filter((d) => favorites.includes(driverKey(d.name))) }))
                .filter((x) => x.pinned.length)
                .map(({ r, pinned }) =>
                  fieldAlertCandidate({
                    id: `r:${sid}:${r.id}`,
                    status: r.phase === 'RESULT' ? 'FINAL' : r.phase === 'LIVE' || r.phase === 'QUALIFYING LIVE' ? 'LIVE' : 'PREGAME',
                    title: r.title,
                    pinned,
                    noun: 'Race',
                  })
                )
            : []
        ),
        ...Object.keys(GOLF_TOURS).flatMap((gid) =>
          activePlugins.includes(gid)
            ? golfFeeds[gid].events
                .map((e) => ({ e, pinned: e.players.filter((pl) => favorites.includes(playerKey(pl.name))) }))
                .filter((x) => x.pinned.length)
                .map(({ e, pinned }) =>
                  fieldAlertCandidate({
                    id: `t:${gid}:${e.id}`,
                    status: e.status === 'UPCOMING' ? 'PREGAME' : e.status,
                    title: e.title,
                    pinned,
                    noun: 'Tournament',
                  })
                )
            : []
        ),
      ];
  useScoreAlerts(alertCandidates, alertsOn, pushAlert);

  // Tell the background service what to watch whenever pins or widgets change.
  useEffect(() => {
    if (nativeWatcher && nativeReady) {
      nativeWatcher.save({ config: buildWatchConfig(favorites, activePlugins) }).catch(() => {});
    }
  }, [favorites, activePlugins, nativeReady]);

  // "On now / Next up" strip (follows the search filters) and the live-game jump chip.
  const sectionOfGame = new Map();
  const poolGames = [];
  const addPool = (id, list) => list.forEach((g) => { sectionOfGame.set(g, id); poolGames.push(g); });
  if (activePlugins.includes('nfl')) addPool('nfl', nflGames);
  if (activePlugins.includes('cfb')) addPool('cfb', cfbGames);
  Object.keys(TEAM_FEEDS).forEach((id) => activePlugins.includes(id) && addPool(id, teamFeeds[id].games));
  const nextUp = pickNextUp(searching ? poolGames.filter(passesSearch) : poolGames, { isFav, now });
  const liveTotal = sectionOrder.filter(showSection).reduce((n, id) => n + liveCount(id), 0);
  const liveIdx = useRef(0);
  const jumpToLive = () => {
    const ids = sectionOrder.filter(showSection).filter((id) => liveCount(id) > 0);
    if (ids.length === 0) return;
    if (fold.collapsed.some((c) => ids.includes(c))) fold.setAll(fold.collapsed.filter((c) => !ids.includes(c)));
    setTimeout(() => {
      const els = [...document.querySelectorAll('[data-live="1"]')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      if (els.length === 0) return;
      els[liveIdx.current % els.length].scrollIntoView({ behavior: 'smooth', block: 'center' });
      liveIdx.current += 1;
    }, 0);
  };

  const skipTo = (id) => {
    fold.expand(id);
    setTimeout(() => document.getElementById(`section-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  };


  return (
    <div className="sb-app" style={styles.container}>
      <style>{RESPONSIVE_CSS}</style>
      {!isHistory && <TickerBanner games={tickerOrder(allActiveGames, favorites)} />}

      <header className="sb-header" style={styles.header}>
        <div>
          <h1 className="sb-title" style={styles.title}>🏟️ Sportsball<span className="sb-hide-m"> Dashboard</span></h1>
          <p className="sb-subtitle" style={styles.subtitle}>Open-source live sports scoreboard & local ticker</p>
        </div>
        <div className="sb-date" style={styles.dateControls}>
          <button style={styles.dayBtn} onClick={() => stepDay(-1)} aria-label="Previous day" title="Previous day">‹</button>
          <label style={styles.dateLabel}>
            📅
            <input
              type="date"
              style={styles.dateInput}
              value={selectedDate}
              max={todayStr}
              onChange={(e) => setSelectedDate(e.target.value)}
              aria-label="Show games on this date"
            />
          </label>
          <button style={{ ...styles.dayBtn, opacity: isHistory ? 1 : 0.35 }} onClick={() => stepDay(1)} disabled={!isHistory} aria-label="Next day" title="Next day">›</button>
          {isHistory && (
            <button style={styles.todayBtn} onClick={() => setSelectedDate('')}>
              Today
            </button>
          )}
        </div>
        <button className="sb-settings" style={styles.pluginMgrBtn} onClick={() => setSettingsOpen(true)} aria-label="Open settings">
          ⚙️<span className="sb-hide-m"> Settings</span>
        </button>
      </header>

      <div className={`sb-filterbar${filtersOpen ? '' : ' sb-fcollapsed'}`} style={styles.sortBar}>
        <input
          ref={searchRef}
          type="search"
          style={styles.searchInput}
          value={query}
          onChange={(e) => setFilter({ query: e.target.value })}
          placeholder="Search teams, networks (NBC, Prime), ranked…  ( / )"
          aria-label="Search games"
        />
        <div className="sb-toggles">
        <button
          style={{ ...styles.sortSelect, cursor: 'pointer', backgroundColor: mineOnly ? '#b7791f' : '#1e293b' }}
          onClick={() => setFilter({ mineOnly: !mineOnly })}
          aria-pressed={mineOnly}
          title="Only games with a pinned team, driver or golfer"
        >
          ⭐ My teams
        </button>
        <button
          style={{ ...styles.sortSelect, cursor: 'pointer', backgroundColor: primeOnly ? '#5b21b6' : '#1e293b' }}
          onClick={() => setFilter({ primeOnly: !primeOnly })}
          aria-pressed={primeOnly}
          title="Only games that kick off at 7 pm Eastern or later on a national network"
        >
          🌙 Prime time
        </button>
        <button
          style={{ ...styles.sortSelect, cursor: 'pointer', backgroundColor: rankMode !== 'off' ? '#1d4ed8' : '#1e293b' }}
          onClick={() => setFilter({ rank: RANK_MODES[(RANK_MODES.findIndex((m) => m.id === rankMode) + 1) % RANK_MODES.length].id })}
          aria-pressed={rankMode !== 'off'}
          title="Tap to cycle: off, any Top 25 team, Top 25 vs Top 25"
        >
          {RANK_MODES.find((m) => m.id === rankMode)?.label}
        </button>
        {searching && (
          <button style={{ ...styles.sortSelect, cursor: 'pointer' }} onClick={() => setFilter({ query: '', primeOnly: false, mineOnly: false, rank: 'off', network: '' })}>
            ✕ Clear
          </button>
        )}
        <div style={styles.segment} role="group" aria-label="View">
          {RANGES.map((o) => (
            <button
              key={o.id}
              style={{ ...styles.segBtn, ...(range === o.id && !isHistory ? styles.segOn : {}) }}
              onClick={() => update({ range: o.id })}
              aria-pressed={range === o.id}
              disabled={isHistory}
            >
              {o.id === 'week' ? 'Week' : 'Today'}
            </button>
          ))}
        </div>
        <button
          style={{ ...styles.sortSelect, cursor: 'pointer', backgroundColor: activeOnly ? '#2f855a' : '#1e293b' }}
          onClick={() => update({ activeOnly: !settings.activeOnly })}
          aria-pressed={activeOnly}
          disabled={isHistory}
          title="Hide finished and upcoming games; sports with nothing live are hidden"
        >
          🔴 Active only
        </button>
        <button
          style={{ ...styles.sortSelect, cursor: 'pointer' }}
          onClick={() => fold.setAll(fold.collapsed.length < sectionOrder.length ? [...sectionOrder] : [])}
        >
          {fold.collapsed.length < sectionOrder.length ? '▸ Collapse all' : '▾ Expand all'}
        </button>
        </div>
      </div>

      {(chips.length > 0 || searching) && (
        <div className={`sb-chipbar${filtersOpen ? '' : ' sb-fcollapsed'}`} style={styles.chipBar} aria-label="Filter by network">
          {chips.map((c) => (
            <button
              key={c.name}
              style={{ ...styles.skipBtn, ...(network === c.name ? styles.chipOn : {}) }}
              onClick={() => setFilter({ network: network === c.name ? '' : c.name })}
              aria-pressed={network === c.name}
            >
              📺 {c.name} <span style={styles.chipCount}>{c.count}</span>
            </button>
          ))}
          {searching && (
            <span className="sb-count" style={styles.matchCount} aria-live="polite">
              {matchTotal} {matchTotal === 1 ? 'match' : 'matches'}
            </span>
          )}
        </div>
      )}

      <nav className="sb-skip" style={styles.skipNav} aria-label="Skip to a widget">
        <button
          className="sb-only-m"
          style={{ ...styles.skipBtn, ...(filtersOpen || filterCount > 0 ? styles.chipOn : {}) }}
          onClick={() => setFiltersOpen((v) => !v)}
          aria-expanded={filtersOpen}
        >
          🔍 Filters{filterCount > 0 ? ` · ${filterCount}` : ''}
        </button>
        {!isHistory && liveTotal > 0 && (
          <button style={{ ...styles.skipBtn, ...styles.skipLive }} onClick={jumpToLive} title="Jump to a live game (tap again for the next one)">
            🔴 Live ({liveTotal})
          </button>
        )}
        <button
          style={styles.skipBtn}
          onClick={() => update({ density: compact ? 'cards' : 'list' })}
          aria-pressed={compact}
          title={compact ? 'Show full game cards' : 'Show one line per game'}
        >
          {compact ? '▦ Cards' : '☰ List'}
        </button>
        <button style={styles.skipBtn} onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>
          ↑ Top
        </button>
        {sectionOrder.filter(showSection).map((id) => AVAILABLE_PLUGINS.find((pl) => pl.id === id)).filter(Boolean).map((pl) => (
          <button key={pl.id} style={styles.skipBtn} onClick={() => skipTo(pl.id)}>
            {pl.name}
          </button>
        ))}
      </nav>

      <main className="sb-main" style={styles.mainGrid}>
        <StatusBar
          show={!isHistory}
          now={now}
          entries={sectionIds.map((id) => ({ ...(feedStatus[id] || {}), name: AVAILABLE_PLUGINS.find((pl) => pl.id === id)?.name || id }))}
        />
        {!isHistory && <NextUpStrip live={nextUp.live} upcoming={nextUp.upcoming} sectionOf={sectionOfGame} onJump={(id) => id && skipTo(id)} now={now} isFav={isFav} />}
        {showSection('nfl') && (
          <section id="section-nfl" style={{ ...styles.section, ...orderOf('nfl') }}>
            {sectionHead('nfl', '🏈 NFL Football')}
            <div className={gridCls} style={gridOf('nfl')}>
              {onlyLive(nflGames).length > 0 ? (
                sortList(onlyLive(nflGames)).map((g) => (
                  <FootballCard key={g.id} game={g} favorites={favorites} onToggleFavorite={toggleFavorite} compact={compact} now={now} />
                ))
              ) : (
                <div style={styles.emptyCard}>{feedNote('nfl') || (nflLoading ? 'Loading…' : emptyText('NFL'))}</div>
              )}
            </div>
          </section>
        )}

        {showSection('cfb') && (
          <section id="section-cfb" style={{ ...styles.section, ...orderOf('cfb') }}>
            {sectionHead('cfb', '🎓 College Football (CFB)')}
            <div className={gridCls} style={gridOf('cfb')}>
              {onlyLive(cfbGames).length > 0 ? (
                sortList(onlyLive(cfbGames)).map((g) => (
                  <FootballCard key={g.id} game={g} favorites={favorites} onToggleFavorite={toggleFavorite} compact={compact} now={now} />
                ))
              ) : (
                <div style={styles.emptyCard}>{feedNote('cfb') || (cfbLoading ? 'Loading…' : emptyText('CFB'))}</div>
              )}
            </div>
          </section>
        )}

        {Object.keys(TEAM_FEEDS).map((id) => {
          const { games: list, loading: isLoading } = teamFeeds[id];
          return showSection(id) ? (
            <section key={id} id={`section-${id}`} style={{ ...styles.section, ...orderOf(id) }}>
              {sectionHead(id, `${TEAM_FEEDS[id].icon} ${TEAM_FEEDS[id].label}`)}
              <div className={gridCls} style={gridOf(id)}>
                {onlyLive(list).length > 0 ? (
                  sortList(onlyLive(list)).map((g) => (
                    <FootballCard key={g.id} game={g} favorites={favorites} onToggleFavorite={toggleFavorite} compact={compact} now={now} />
                  ))
                ) : (
                  <div style={styles.emptyCard}>
                    {feedNote(id) || (isLoading ? 'Loading…' : isHistory ? `No ${TEAM_FEEDS[id].label} games on ${selectedDate}.` : `No ${TEAM_FEEDS[id].label} games today.${todayOnly ? ' Switch to the week view for the rest.' : ''}`)}
                  </div>
                )}
              </div>
            </section>
          ) : null;
        })}

        {Object.entries(NASCAR_SERIES).map(([id, series]) =>
          showSection(id) ? (
            <section key={id} id={`section-${id}`} style={{ ...styles.section, ...orderOf(id) }}>
              {sectionHead(id, `🏎️ ${series.name}`)}
              <div className={gridCls} style={gridOf(id)}>
                {sectionItems[id].length > 0 ? (
                  pinRacesFirst(onlyLive(nascarFeeds[id].races, raceStatus), favorites).map((r) => (
                    <NascarCard key={r.id} race={r} seriesId={id} favorites={favorites} onToggleFavorite={toggleFavorite} />
                  ))
                ) : (
                  <div style={styles.emptyCard}>
                    {feedNote(id)
                      ? feedNote(id)
                      : nascarFeeds[id].loading
                      ? 'Loading…'
                      : isHistory
                        ? `No ${series.name} race on ${selectedDate}.`
                        : `No ${series.name} session on the schedule today.`}
                  </div>
                )}
              </div>
            </section>
          ) : null
        )}

        {Object.entries(GOLF_TOURS).map(([id, tour]) =>
          showSection(id) ? (
            <section key={id} id={`section-${id}`} style={{ ...styles.section, ...orderOf(id) }}>
              {sectionHead(id, `⛳ ${tour.name}`)}
              <div className={gridCls} style={gridOf(id)}>
                {sectionItems[id].length > 0 ? (
                  pinEventsFirst(onlyLive(golfFeeds[id].events), favorites).map((e) => (
                    <GolfCard key={e.id} event={e} tourId={id} favorites={favorites} onToggleFavorite={toggleFavorite} />
                  ))
                ) : (
                  <div style={styles.emptyCard}>
                    {feedNote(id)
                      ? feedNote(id)
                      : golfFeeds[id].loading
                      ? 'Loading…'
                      : isHistory
                        ? `No ${tour.name} event on ${selectedDate}.`
                        : `No ${tour.name} event this week.`}
                  </div>
                )}
              </div>
            </section>
          ) : null
        )}
        {!sectionIds.some(showSection) && (
          <div style={{ ...styles.emptyCard, gridColumn: '1 / -1' }}>
            {anyLoading ? 'Loading…' : searching ? 'No games match your search.' : isHistory ? `No games on ${selectedDate}.` : activeOnly ? 'Nothing is live right now.' : todayOnly ? 'No games today. Switch to the week view for the rest.' : 'No games to show.'}
          </div>
        )}
      </main>

      <div style={styles.toastStack} aria-live="polite">
        {toasts.map((t) => (
          <div key={t.key} style={styles.toast}>
            <div style={{ fontWeight: 'bold' }}>{t.title}</div>
            <div style={styles.pluginDesc}>{t.body}</div>
          </div>
        ))}
      </div>

      <SettingsPanel
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        plugins={AVAILABLE_PLUGINS}
        settings={settings}
        update={update}
        togglePlugin={togglePlugin}
        setPlugins={setPlugins}
        alerts={{ on: alertsOn, toggle: toggleAlerts }}
        watcher={nativeWatcher ? { on: watcherOn, toggle: toggleWatcher } : null}
        onReset={reset}
      />
    </div>
  );
}

// Phone layout: compact header, filters behind one button, one column of tighter cards.
// Class names (sb-*) are hooks for these rules; the media query wins over inline styles via !important.
const RESPONSIVE_CSS = `
.sb-only-m { display: none; }
.sb-listgrid { grid-template-columns: repeat(auto-fill, minmax(440px, 1fr)) !important; gap: 6px !important; }
.sb-nextup { scrollbar-width: thin; }
.sb-row .sb-rowstar { padding: 0; }
.sb-toggles { display: contents; }
/* Names are as big as the scores, so each team gets its own line: logo, star, name, score. */
.sb-matchup { flex-direction: column; align-items: stretch !important; gap: 6px; }
.sb-teamcol .sb-logo { order: -2; flex-shrink: 0; }
.sb-teamcol button { order: -1; }
.sb-teamcol .sb-score { order: 1; }
@media (max-width: 640px) {
  .sb-only-m { display: inline-flex !important; }
  .sb-hide-m { display: none; }
  .sb-header { padding: calc(8px + env(safe-area-inset-top, 0px)) calc(12px + env(safe-area-inset-right, 0px)) 8px calc(12px + env(safe-area-inset-left, 0px)) !important; gap: 8px; }
  .sb-header { flex-wrap: wrap; }
  .sb-date { order: 3; flex: 1 0 100%; margin: 0 !important; }
  .sb-title { font-size: 18px !important; white-space: nowrap; }
  .sb-subtitle { display: none !important; }
  .sb-date input { font-size: 13px !important; padding: 6px 8px !important; width: 128px; }
  .sb-settings { padding: 8px 10px !important; }
  .sb-filterbar { padding: 8px 12px 0 !important; gap: 6px !important; }
  .sb-fcollapsed { display: none !important; }
  .sb-filterbar input[type=search] { flex: 1 0 100% !important; max-width: none !important; min-width: 0 !important; }
  .sb-toggles { display: flex; gap: 6px; overflow-x: auto; flex: 1 0 100%; padding-bottom: 6px; scrollbar-width: none; }
  .sb-toggles > * { flex: 0 0 auto; }
  .sb-chipbar { padding: 6px 12px !important; flex-wrap: nowrap !important; overflow-x: auto; scrollbar-width: none; }
  .sb-chipbar > * { flex: 0 0 auto; }
  .sb-chipbar .sb-count { order: -1; margin-left: 0 !important; }
  .sb-skip { padding: 6px 12px !important; scrollbar-width: none; }
  .sb-main { padding: 10px 12px 24px !important; gap: 14px !important; }
  .sb-grid { grid-template-columns: minmax(0, 1fr) !important; gap: 8px !important; }
  .sb-listgrid { gap: 4px !important; }
  .sb-nextup { scrollbar-width: none; margin-top: -6px; }
  .sb-nu-chip { padding: 4px 8px !important; font-size: 12px !important; }
  .sb-status { margin: 0 !important; }
  .sb-card { min-width: 0; }
  .sb-matchup > * { min-width: 0; }
  .sb-teamname { overflow-wrap: break-word; }
  .sb-teamcol { gap: 4px !important; }
  .sb-score { font-size: 18px !important; }
  .sb-card { padding: 10px 12px !important; gap: 6px !important; }
  .sb-matchup { margin: 2px 0 !important; }
  .sb-logo { width: 22px !important; height: 22px !important; }
  .sb-teamname { font-size: 18px !important; line-height: 1.15; }
}
`;

const styles = {
  container: { backgroundColor: '#0f172a', color: '#f8fafc', minHeight: '100vh', fontFamily: 'system-ui, sans-serif' },
  tickerContainer: { display: 'flex', alignItems: 'center', backgroundColor: '#1e293b', borderBottom: '1px solid #334155', height: '40px', overflow: 'hidden' },
  tickerBadge: { backgroundColor: '#e53e3e', color: '#fff', fontWeight: 'bold', fontSize: '11px', padding: '0 12px', height: '100%', display: 'flex', alignItems: 'center' },
  tickerScrollTrack: { display: 'flex', gap: '24px', overflowX: 'auto', padding: '0 16px', whiteSpace: 'nowrap', alignItems: 'center' },
  tickerHalf: { display: 'flex', gap: '24px', alignItems: 'center', flexShrink: 0, paddingRight: '24px', paddingLeft: '8px' },
  tickerLeague: { fontSize: '10px', color: '#64748b', fontWeight: 'bold' },
  tickerItem: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' },
  tickerStatus: { fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 'bold' },
  tickerScore: { fontWeight: '600' },
  tickerDetail: { color: '#94a3b8', fontSize: '12px' },
  header: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 'calc(20px + env(safe-area-inset-top, 0px))', paddingBottom: '20px', paddingLeft: 'calc(32px + env(safe-area-inset-left, 0px))', paddingRight: 'calc(32px + env(safe-area-inset-right, 0px))', borderBottom: '1px solid #1e293b' },
  title: { margin: 0, fontSize: '24px' },
  subtitle: { margin: '4px 0 0', color: '#94a3b8', fontSize: '14px' },
  toastStack: { position: 'fixed', right: '16px', bottom: '16px', display: 'flex', flexDirection: 'column', gap: '8px', zIndex: 2000, maxWidth: '340px' },
  toast: { backgroundColor: '#1e293b', border: '1px solid #facc15', borderRadius: '10px', padding: '10px 14px', boxShadow: '0 4px 16px rgba(0,0,0,0.5)', fontSize: '13px' },
  dateControls: { display: 'flex', alignItems: 'center', gap: '8px', marginLeft: 'auto', marginRight: '16px' },
  dateLabel: { display: 'flex', alignItems: 'center', gap: '6px' },
  dateInput: { backgroundColor: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px', colorScheme: 'dark' },
  dayBtn: { backgroundColor: '#1e293b', color: '#e2e8f0', border: '1px solid #334155', width: '34px', height: '34px', borderRadius: '8px', cursor: 'pointer', fontSize: '18px', lineHeight: 1 },
  todayBtn: { backgroundColor: '#2563eb', color: '#fff', border: 'none', padding: '8px 12px', borderRadius: '8px', cursor: 'pointer', fontWeight: '600' },
  driverList: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '13px' },
  driverRow: { display: 'flex', gap: '10px' },
  headlineTag: { width: '56px', color: '#94a3b8', fontWeight: 'bold', fontSize: '12px', textTransform: 'uppercase' },
  driverPos: { width: '22px', color: '#94a3b8', fontWeight: 'bold', textAlign: 'right' },
  watchRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', fontSize: '12px' },
  primeBadge: { backgroundColor: '#5b21b6', color: '#fff', fontSize: '10px', fontWeight: 'bold', padding: '2px 6px', borderRadius: '4px' },
  watchText: { color: '#94a3b8' },
  watchNational: { color: '#e2e8f0', fontWeight: '600' },
  watchLocal: { color: '#94a3b8' },
  searchInput: { backgroundColor: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '8px 10px', minWidth: '220px', flex: '1 1 220px', maxWidth: '360px' },
  rankTag: { color: '#facc15', fontWeight: '800', fontSize: '12px', marginRight: '4px' },
  chipBar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', padding: '8px 32px', borderBottom: '1px solid #1e293b' },
  chipOn: { backgroundColor: '#1d4ed8', borderColor: '#3b82f6', color: '#fff' },
  chipCount: { color: '#64748b', marginLeft: '2px' },
  matchCount: { marginLeft: 'auto', color: '#94a3b8', fontSize: '12px', fontWeight: '600' },
  starBtn: { background: 'none', border: 'none', cursor: 'pointer', fontSize: '18px', padding: 0, lineHeight: 1 },
  boxBtn: { backgroundColor: '#334155', color: '#fff', border: 'none', padding: '8px 12px', borderRadius: '8px', cursor: 'pointer', fontWeight: '600', fontSize: '12px' },
  boxScore: { display: 'flex', flexDirection: 'column', gap: '12px', fontSize: '12px' },
  boxTable: { width: '100%', borderCollapse: 'collapse' },
  boxTeamCell: { textAlign: 'left', fontWeight: 'bold', padding: '3px 6px' },
  boxStatCell: { textAlign: 'center', color: '#94a3b8', padding: '3px 6px' },
  boxNum: { textAlign: 'center', padding: '3px 6px' },
  leaderList: { display: 'flex', flexDirection: 'column', gap: '4px' },
  leaderRow: { display: 'flex', gap: '10px' },
  pluginMgrBtn: { backgroundColor: '#334155', color: '#fff', border: 'none', padding: '10px 16px', borderRadius: '8px', cursor: 'pointer', fontWeight: '600' },
  mainGrid: { padding: '32px', display: 'flex', flexDirection: 'column', gap: '32px' },
  sortBar: { display: 'flex', gap: '8px', flexWrap: 'wrap', padding: '10px 32px 0' },
  segment: { display: 'inline-flex', border: '1px solid #334155', borderRadius: '8px', overflow: 'hidden' },
  segBtn: { backgroundColor: '#1e293b', color: '#cbd5e1', border: 'none', padding: '6px 12px', fontSize: '12px', fontWeight: '600', cursor: 'pointer' },
  segOn: { backgroundColor: '#2563eb', color: '#fff' },
  sortSelect: { backgroundColor: '#1e293b', color: '#f8fafc', border: '1px solid #334155', borderRadius: '8px', padding: '6px 10px', fontSize: '12px', fontWeight: '600' },
  skipNav: { position: 'sticky', top: 0, zIndex: 50, display: 'flex', gap: '8px', overflowX: 'auto', padding: '10px 32px', backgroundColor: '#0f172a', borderBottom: '1px solid #1e293b' },
  skipBtn: { flex: '0 0 auto', backgroundColor: '#1e293b', color: '#cbd5e1', border: '1px solid #334155', borderRadius: '999px', padding: '6px 12px', cursor: 'pointer', fontSize: '12px', fontWeight: '600', whiteSpace: 'nowrap' },
  section: { scrollMarginTop: '64px', display: 'flex', flexDirection: 'column', gap: '16px' },
  sectionTitle: { fontSize: '18px', color: '#cbd5e1', margin: 0, display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' },
  sectionToggle: { background: 'none', border: 'none', color: 'inherit', font: 'inherit', cursor: 'pointer', padding: 0, textAlign: 'left' },
  sectionCount: { fontSize: '12px', color: '#94a3b8', fontWeight: 'normal' },
  cardsGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '16px' },
  card: { backgroundColor: '#1e293b', borderRadius: '12px', padding: '16px', border: '1px solid #334155', display: 'flex', flexDirection: 'column', gap: '12px' },
  cardHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
  leagueTag: { fontSize: '11px', fontWeight: 'bold', color: '#94a3b8' },
  redZoneBadge: { backgroundColor: '#9b2c2c', color: '#fff', fontSize: '10px', padding: '2px 6px', borderRadius: '4px', fontWeight: 'bold' },
  statusTag: { color: '#fff', fontSize: '11px', padding: '2px 8px', borderRadius: '4px', fontWeight: 'bold' },
  matchupRow: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '8px 0' },
  teamCol: { display: 'flex', alignItems: 'center', gap: '8px', flex: 1 },
  teamName: { fontWeight: 'bold', fontSize: '15px' },
  gameTeamName: { fontWeight: 'bold', fontSize: '20px', lineHeight: 1.15 }, // same size as teamScore
  teamScore: { fontSize: '20px', fontWeight: '800', marginLeft: 'auto' },
  logo: { width: '28px', height: '28px', objectFit: 'contain' },
  logoPlaceholder: { width: '28px', height: '28px', backgroundColor: '#334155', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 'bold' },
  situationBox: { backgroundColor: '#0f172a', padding: '8px 12px', borderRadius: '6px', fontSize: '12px', color: '#cbd5e1', textAlign: 'center' },
  statusOk: { color: '#64748b', fontSize: '12px', marginBottom: '-18px' },
  statusDot: { color: '#22c55e', fontSize: '10px' },
  statusWarn: { backgroundColor: '#422006', color: '#fcd34d', border: '1px solid #92400e', borderRadius: '8px', padding: '6px 12px', fontSize: '13px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  nextUp: { display: 'flex', alignItems: 'center', gap: '8px', overflowX: 'auto', paddingBottom: '4px' },
  nuLabel: { flex: '0 0 auto', color: '#94a3b8', fontSize: '11px', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.05em' },
  nuChip: { flex: '0 0 auto', display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px', backgroundColor: '#1e293b', color: '#e2e8f0', border: '1px solid #334155', borderRadius: '10px', padding: '6px 10px', cursor: 'pointer', fontSize: '13px', textAlign: 'left' },
  nuLive: { borderColor: '#7f1d1d' },
  nuFav: { borderColor: '#facc15' },
  nuLiveDot: { color: '#ef4444', fontSize: '10px', marginRight: '4px' },
  nuMeta: { color: '#94a3b8', fontSize: '11px', whiteSpace: 'nowrap' },
  skipLive: { borderColor: '#7f1d1d', color: '#fecaca' },
  rowCard: { backgroundColor: '#1e293b', borderRadius: '8px', padding: '6px 10px', border: '1px solid #334155', display: 'flex', flexDirection: 'column', gap: '6px' },
  rowMain: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '14px' },
  rowPill: { color: '#fff', borderRadius: '6px', padding: '2px 8px', fontSize: '11px', fontWeight: '700', whiteSpace: 'nowrap' },
  rowTeams: { fontWeight: '700', display: 'inline-flex', alignItems: 'center' },
  rowNet: { color: '#94a3b8', fontSize: '12px' },
  rowArrow: { background: 'none', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: '14px', padding: '0 2px' },
  rowBox: { marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', fontSize: '14px', padding: 0 },
  emptyCard: { backgroundColor: '#1e293b', color: '#94a3b8', borderRadius: '12px', padding: '24px', textAlign: 'center', border: '1px dashed #334155' },
  pluginDesc: { fontSize: '12px', color: '#94a3b8', marginTop: '2px' },
};
