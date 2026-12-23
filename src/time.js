// Times and short status wording for cards and feeds. Pure functions (no React) so they are testable.
// `tz` is only for tests; in the app the viewer's own time zone is used.

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const dayKey = (d, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d); // YYYY-MM-DD
const hourOf = (d, tz) => Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false }).format(d)) % 24;

// "in 2h 10m", "in 45m", "in 3d", "starting now"
export function untilLabel(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'starting now';
  if (ms < MIN) return 'in <1m';
  if (ms < HOUR) return `in ${Math.floor(ms / MIN)}m`;
  if (ms < DAY) {
    const h = Math.floor(ms / HOUR);
    const m = Math.floor((ms % HOUR) / MIN);
    return m ? `in ${h}h ${m}m` : `in ${h}h`;
  }
  return `in ${Math.floor(ms / DAY)}d`;
}

// Kickoff in the viewer's local time: "Tonight 8:15 PM", "Today 1:00 PM", "Tomorrow 1:00 PM",
// or "Fri, Dec 25 · 1:00 PM" for later days. null when the date is unreadable.
export function kickoffLabel(iso, now = new Date(), tz) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const time = new Intl.DateTimeFormat([], { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(d);
  const today = dayKey(now, tz);
  const tomorrow = dayKey(new Date(now.getTime() + DAY), tz);
  const day = dayKey(d, tz);
  if (day === today) return `${hourOf(d, tz) >= 17 ? 'Tonight' : 'Today'} ${time}`;
  if (day === tomorrow) return `Tomorrow ${time}`;
  const date = new Intl.DateTimeFormat([], { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' }).format(d);
  return `${date} · ${time}`;
}

// Full card text for an upcoming game: kickoff plus a countdown while it is within two days.
export function kickoffText(iso, now = new Date(), tz) {
  const label = kickoffLabel(iso, now, tz);
  if (!label) return null;
  const until = new Date(iso).getTime() - now.getTime();
  return until > 0 && until < 2 * DAY ? `${label} · ${untilLabel(until)}` : label;
}

// "just now", "12s ago", "3m ago", "2h ago"
export function agoLabel(ms) {
  if (!Number.isFinite(ms) || ms < 5000) return 'just now';
  if (ms < MIN) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < HOUR) return `${Math.floor(ms / MIN)}m ago`;
  return `${Math.floor(ms / HOUR)}h ago`;
}

// "40s", "2m"  (for "retrying in ...")
export function retryLabel(ms) {
  if (!Number.isFinite(ms) || ms <= 1000) return 'a moment';
  if (ms < 90000) return `${Math.ceil(ms / 1000)}s`; // 60 s stays "60s" even if the clock is a few seconds stale
  return `${Math.round(ms / MIN)}m`;
}

// Turns the raw error text into something a person can act on.
export function friendlyError(message) {
  const m = String(message || '');
  const code = (m.match(/status:\s*(\d{3})/) || [])[1];
  if (code === '429') return 'the score service is limiting requests (429)';
  if (code && Number(code) >= 500) return `the score service had a problem (${code})`;
  if (code === '403' || code === '401') return `the score service refused the request (${code})`;
  if (code === '404') return 'that feed was not found (404)';
  if (/failed to fetch|networkerror|load failed|network/i.test(m)) return 'no connection';
  return m || 'request failed';
}
