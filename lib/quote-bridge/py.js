/**
 * The handful of Python behaviours the reader and the matcher rely on, written out so
 * the ported rules keep giving the same answers: half-to-even rounding, %g number
 * formatting, set arithmetic, ordered counters and bisect.
 */

/** Python's round(): halves go to the even side, so round(0.5) is 0 and round(1.5) is 2. */
export function pyRound(x, digits = 0) {
  if (!isFinite(x)) return x;
  const f = 10 ** digits;
  const scaled = x * f;
  // pull the value back onto the decimal grid before looking at the half
  const near = Number(scaled.toPrecision(15));
  const floor = Math.floor(near);
  const rest = near - floor;
  let n;
  if (Math.abs(rest - 0.5) < 1e-9) n = floor % 2 === 0 ? floor : floor + 1;
  else n = Math.round(near);
  return digits ? n / f : n;
}

/** Python's f"{x:g}": up to six significant digits, no trailing zeros. */
export function fmtG(x) {
  const n = Number(x);
  if (!isFinite(n)) return String(x);
  if (n === 0) return '0';
  const exp = Math.floor(Math.log10(Math.abs(n)));
  if (exp < -4 || exp >= 6) {
    return n.toExponential(5).replace(/\.?0+e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2');
  }
  let s = n.toFixed(Math.max(0, 5 - exp));
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  return s;
}

/** Python's str() of a number: 6 stays "6", 6.5 stays "6.5". */
export function numStr(v) {
  const f = Number(v);
  if (!isFinite(f)) return String(v);
  return Number.isInteger(f) ? String(f) : String(f);
}

export function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\]/g, '\$&');
}

export const isAlpha = s => s.length > 0 && !/[^a-zA-Z]/.test(s);
export const isDigit = s => s.length > 0 && !/[^0-9]/.test(s);
export const startsDigit = s => /^[0-9]/.test(String(s || ''));

// -- sets -------------------------------------------------------------------

export const setOf = it => (it instanceof Set ? it : new Set(it || []));

export function union(...sets) {
  const out = new Set();
  for (const s of sets) for (const v of s) out.add(v);
  return out;
}

export function intersect(a, b) {
  const out = new Set();
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) if (big.has(v)) out.add(v);
  return out;
}

export function difference(a, b) {
  const out = new Set();
  for (const v of a) if (!b.has(v)) out.add(v);
  return out;
}

export function isSubset(a, b) {
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

export function hasAny(a, b) {
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const v of small) if (big.has(v)) return true;
  return false;
}

/** Sorted, then joined: two sets of the same words share a key. */
export const setKey = s => [...s].sort().join('\u0000');

// -- little collections -----------------------------------------------------

/** Counts, in the order first seen (Python's Counter over a dict). */
export class Counter extends Map {
  add(key, n = 1) {
    this.set(key, (this.get(key) || 0) + n);
    return this;
  }

  total() {
    let n = 0;
    for (const v of this.values()) n += v;
    return n;
  }

  /** The most counted, ties going to whichever was seen first. */
  mostCommon() {
    let best = null;
    for (const [k, v] of this) if (best === null || v > best[1]) best = [k, v];
    return best;
  }
}

/** Index of the first item in a sorted array that is not less than `value`. */
export function bisectLeft(sorted, value, key = x => x) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(sorted[mid]) < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Python's `max(xs, key=...)` / `min(...)`: the first of equals wins. */
export function maxBy(xs, key, fallback = null) {
  let best = fallback;
  let bestKey = null;
  for (const x of xs) {
    const k = key(x);
    if (bestKey === null || k > bestKey) {
      best = x;
      bestKey = k;
    }
  }
  return best;
}

export function minBy(xs, key, fallback = null) {
  let best = fallback;
  let bestKey = null;
  for (const x of xs) {
    const k = key(x);
    if (bestKey === null || k < bestKey) {
      best = x;
      bestKey = k;
    }
  }
  return best;
}

/** Compare two arrays the way Python compares tuples. */
export function cmpTuple(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return a.length - b.length;
}

export const sortByKey = (xs, key) => xs.slice().sort((a, b) => cmpTuple(key(a), key(b)));

/** Python's round(x, 3) on a value that came from floating point arithmetic. */
export function round3(x) {
  return pyRound(Number(x), 3);
}
