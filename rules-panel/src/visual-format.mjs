const MAX_CACHE = 4096;
const plFormats = new Map();
const enFormats = new Map();
function plFormat(digits) {
  let f = plFormats.get(digits);
  if (!f) {
    f = new Intl.NumberFormat('pl-PL', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    if (plFormats.size >= 32) plFormats.clear();
    plFormats.set(digits, f);
  }
  return f;
}
function enFormat(digits) {
  let f = enFormats.get(digits);
  if (!f) {
    f = new Intl.NumberFormat('en-US', { useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits });
    if (enFormats.size >= 32) enFormats.clear();
    enFormats.set(digits, f);
  }
  return f;
}
export function signedPrice(value, digits = 2) {
  if (!Number.isFinite(value)) return '?';
  const magnitude = Number(enFormat(digits).format(Math.abs(value)));
  return (magnitude === 0 ? '' : value > 0 ? '+' : '−') + plFormat(digits).format(magnitude);
}
const weekdayShortCache = new Map();
const weekdayFullCache = new Map();
const weekendCache = new Map();
const DAYS = ['nd', 'pn', 'wt', 'śr', 'cz', 'pt', 'sb'];
export function weekdayDate(value, short = false) {
  const cache = short ? weekdayShortCache : weekdayFullCache;
  if (typeof value === 'string') {
    const hit = cache.get(value);
    if (hit !== undefined) return hit;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return 'Brak daty';
  const date = new Date(value + 'T12:00:00Z');
  const out = DAYS[date.getUTCDay()] + ' ' + value.slice(8) + '.' + value.slice(5, 7) + (short ? '' : '.' + value.slice(0, 4));
  if (cache.size >= MAX_CACHE) cache.clear();
  cache.set(value, out);
  return out;
}
const monthFmt = new Intl.DateTimeFormat('pl-PL', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const monthCache = new Map();
export function monthLabel(value) {
  if (typeof value === 'string') {
    const hit = monthCache.get(value);
    if (hit !== undefined) return hit;
  }
  const hit = monthFmt.format(new Date(value + '-01T12:00:00Z'));
  if (typeof value === 'string') {
    if (monthCache.size >= 512) monthCache.clear();
    monthCache.set(value, hit);
  }
  return hit;
}
export function isWeekend(value) {
  if (typeof value === 'string') {
    const hit = weekendCache.get(value);
    if (hit !== undefined) return hit;
  }
  const d = new Date(value + 'T12:00:00Z').getUTCDay();
  const hit = d === 0 || d === 6;
  if (typeof value === 'string') {
    if (weekendCache.size >= MAX_CACHE) weekendCache.clear();
    weekendCache.set(value, hit);
  }
  return hit;
}
