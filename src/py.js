/**
 * The Python behaviours the reading and matching rules rely on, written out so the
 * JavaScript gives the same answers the Python did: half-to-even rounding on the exact
 * binary value, %g and str() number formatting, Unicode string tests, set arithmetic,
 * ordered counters and bisect.
 */

// -- numbers ----------------------------------------------------------------

/** The exact decimal digits of |x|: [integer digits, fraction digits], at least `frac` of
 * them. Exact because toFixed works on the binary value itself, not on a printed one. */
function exactDigits(x, frac) {
  const s = Math.abs(x).toFixed(Math.min(100, frac));
  const dot = s.indexOf('.');
  return dot < 0 ? [s, ''] : [s.slice(0, dot), s.slice(dot + 1)];
}

/** Add one to a string of decimal digits ("199" -> "200", "99" -> "100"). */
function incDigits(s) {
  const a = s.split('');
  let i = a.length - 1;
  while (i >= 0) {
    if (a[i] === '9') {
      a[i] = '0';
      i--;
    } else {
      a[i] = String(Number(a[i]) + 1);
      return a.join('');
    }
  }
  return '1' + a.join('');
}

/** Does the rest of the digits (after the cut) send the kept part up, half-to-even? */
function roundsUp(kept, rest) {
  if (!rest || rest[0] < '5') return false;
  if (rest[0] > '5' || /[1-9]/.test(rest.slice(1))) return true;
  // exactly half: to the even side
  return Number(kept[kept.length - 1] || '0') % 2 === 1;
}

/** `x` rounded to `digits` decimals as text, the way Python's "%.{digits}f" does it
 * (half-to-even on the exact binary value; toFixed rounds exact halves up instead). */
export function fixed(x, digits = 0) {
  if (!Number.isFinite(x)) return String(x);
  if (Math.abs(x) >= 1e21) return BigInt(x).toString() + (digits ? '.' + '0'.repeat(digits) : '');
  // 25 digits past the cut: a double that differs from an exact half shows it well
  // before then, so a run of zeros there means the value really is the half
  const [int, frac] = exactDigits(x, digits + 25);
  let kept = int + frac.slice(0, digits);
  if (roundsUp(kept, frac.slice(digits))) kept = incDigits(kept);
  kept = kept.padStart(digits + 1, '0');
  const whole = kept.slice(0, kept.length - digits) || '0';
  const body = digits ? `${whole}.${kept.slice(kept.length - digits)}` : whole;
  return (x < 0 || Object.is(x, -0)) ? `-${body}` : body;
}

/** Python's round(x, digits): halves go to the even side, on the exact binary value, so
 * round(0.5) is 0, round(1.5) is 2, round(0.25, 1) is 0.2 and round(2.675, 2) is 2.67. */
export function pyRound(x, digits = 0) {
  if (!Number.isFinite(x)) return x;
  if (digits < 0) {
    const f = 10 ** -digits;
    return pyRound(x / f) * f;
  }
  const n = Number(fixed(x, digits));
  // round(-0.4) is the int 0; round(-0.0001, 2) is the float -0.0
  return digits === 0 && n === 0 ? 0 : n;
}

/** The significant digits of |x| (`count` of them, half-to-even) and its exponent:
 * 1234.5 with 3 -> ["123", 3]. */
function sigDigits(x, count) {
  const e = Math.abs(x).toExponential(Math.min(100, count + 25)); // "1.2345e+3"
  const [mant, ex] = e.split('e');
  let exp = Number(ex);
  const all = mant.replace('.', '');
  let kept = all.slice(0, count);
  if (roundsUp(kept, all.slice(count))) {
    kept = incDigits(kept);
    if (kept.length > count) {
      kept = kept.slice(0, count);
      exp += 1;
    }
  }
  return [kept, exp];
}

/** Python's f"{x:g}" (or "%.{precision}g"): `precision` significant digits, no trailing
 * zeros, an exponent below 1e-4 or from 10**precision up. */
export function fmtG(x, precision = 6) {
  const n = Number(x);
  if (Number.isNaN(n)) return 'nan';
  if (!Number.isFinite(n)) return n > 0 ? 'inf' : '-inf';
  const p = precision === 0 ? 1 : precision;
  const sign = n < 0 || Object.is(n, -0) ? '-' : '';
  if (n === 0) return `${sign}0`;
  const [digits, exp] = sigDigits(n, p);
  if (exp >= -4 && exp < p) {
    let s;
    if (exp >= 0) {
      s = digits.slice(0, exp + 1).padEnd(exp + 1, '0') + '.' + digits.slice(exp + 1);
    } else {
      s = '0.' + '0'.repeat(-exp - 1) + digits;
    }
    s = s.replace(/0+$/, '').replace(/\.$/, '');
    return sign + s;
  }
  let mant = digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '');
  mant = mant.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  const es = (exp < 0 ? '-' : '+') + String(Math.abs(exp)).padStart(2, '0');
  return `${sign}${mant}e${es}`;
}

/** Python's repr()/str() of a float: the shortest digits that read back the same, "2.0"
 * for a whole number, an exponent from 1e16 up and below 1e-4 ("1e-05", "1e+16"). */
export function floatStr(x) {
  const n = Number(x);
  if (Number.isNaN(n)) return 'nan';
  if (!Number.isFinite(n)) return n > 0 ? 'inf' : '-inf';
  if (n === 0) return Object.is(n, -0) ? '-0.0' : '0.0';
  const sign = n < 0 ? '-' : '';
  const [mant, ex] = Math.abs(n).toExponential().split('e');
  const digits = mant.replace('.', '');
  const exp = Number(ex);
  if (exp >= -4 && exp < 16) {
    let s;
    if (exp >= 0) {
      const int = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
      s = `${int}.${digits.slice(exp + 1) || '0'}`;
    } else {
      s = '0.' + '0'.repeat(-exp - 1) + digits;
    }
    return sign + s;
  }
  const m = digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '');
  return `${sign}${m}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
}

/** Python's str() of a number that may be an int or a float. JavaScript can't tell 6 from
 * 6.0, so say which: str(6) is "6", str(6.0) is "6.0". */
export function numStr(v, isFloat = !Number.isInteger(Number(v))) {
  const f = Number(v);
  if (!Number.isFinite(f)) return floatStr(f);
  return isFloat ? floatStr(f) : String(f);
}

/** Python's int(s) on text: surrounding whitespace allowed, underscores between digits,
 * a sign; anything else is "not a number" -> null (where Python raises ValueError). */
export function pyInt(s) {
  if (typeof s === 'number') return Number.isFinite(s) ? Math.trunc(s) : null;
  const t = pyStrip(String(s ?? ''));
  if (!/^[+-]?\d+(?:_\d+)*$/.test(t)) return null;
  return Number(t.replace(/_/g, ''));
}

/** Python's float(s) on text -> null where Python raises ValueError. */
export function pyFloat(s) {
  if (typeof s === 'number') return s;
  const t = pyStrip(String(s ?? '')).replace(/(?<=\d)_(?=\d)/g, '');
  if (/^[+-]?(?:inf|infinity)$/i.test(t)) return t.startsWith('-') ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(t)) return NaN;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return null;
  return Number(t);
}

/** Python's a // b and a % b (the result takes the divisor's sign). */
export const floorDiv = (a, b) => Math.floor(a / b);
export const pyMod = (a, b) => ((a % b) + b) % b;

// -- strings ----------------------------------------------------------------

/** Text made literal inside a regular expression (also valid with the `u` flag, which
 * refuses needless escapes such as \-). For use inside [...], take escapeClass. */
export function escapeRx(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
}

/** Characters made literal inside a [...] character class (u flag too). */
export function escapeClass(s) {
  return String(s).replace(/[\\\]\[^-]/g, '\\$&');
}

// Python's str.isspace(): Unicode White_Space plus the ASCII separators \x1c-\x1f
// (JavaScript's \s also takes ﻿, which Python does not)
const SPACE = '\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const SPACE_RUN = new RegExp(`[${SPACE}]+`, 'u');
const LEAD = new RegExp(`^[${SPACE}]+`, 'u');
const TRAIL = new RegExp(`[${SPACE}]+$`, 'u');

/** Python's s.strip(chars): no chars = whitespace; chars = those characters, not a substring. */
export function pyStrip(s, chars = null) {
  return pyRstrip(pyLstrip(s, chars), chars);
}

export function pyLstrip(s, chars = null) {
  s = String(s);
  if (chars === null || chars === undefined) return s.replace(LEAD, '');
  const set = new Set(chars);
  let i = 0;
  const a = [...s];
  while (i < a.length && set.has(a[i])) i++;
  return a.slice(i).join('');
}

export function pyRstrip(s, chars = null) {
  s = String(s);
  if (chars === null || chars === undefined) return s.replace(TRAIL, '');
  const set = new Set(chars);
  const a = [...s];
  let j = a.length;
  while (j > 0 && set.has(a[j - 1])) j--;
  return a.slice(0, j).join('');
}

/** Python's s.split() with no separator: runs of whitespace, no empty ends; maxsplit too. */
export function pySplit(s, maxsplit = -1) {
  const t = pyLstrip(String(s));
  if (!t) return [];
  if (maxsplit < 0) return pyRstrip(t).split(SPACE_RUN);
  const out = [];
  let rest = t;
  while (out.length < maxsplit) {
    const m = SPACE_RUN.exec(rest);
    if (!m) break;
    out.push(rest.slice(0, m.index));
    rest = pyLstrip(rest.slice(m.index + m[0].length));
    if (!rest) return out;
  }
  if (rest) out.push(maxsplit < 0 ? pyRstrip(rest) : rest);
  return out;
}

/** Python's s.isspace(). */
const ALL_SPACE = new RegExp(`^[${SPACE}]+$`, 'u');
export const isSpace = s => ALL_SPACE.test(String(s));

// Python's str.isdigit() also takes superscripts and circled digits ("m²" has a digit)
const DIGIT = '\\p{Nd}\\u00b2\\u00b3\\u00b9\\u1369-\\u1371\\u19da\\u2070\\u2074-\\u2079\\u2080-\\u2089'
  + '\\u2460-\\u2468\\u2474-\\u247c\\u2488-\\u2490\\u24ea\\u24f5-\\u24fd\\u24ff\\u2776-\\u277e'
  + '\\u2780-\\u2788\\u278a-\\u2792';
const ISDIGIT = new RegExp(`^[${DIGIT}]+$`, 'u');

/** Python's s.isdigit() (Unicode: "²" is a digit). */
export const isDigit = s => ISDIGIT.test(String(s));
/** Python's s.isdecimal(): \p{Nd} only. */
export const isDecimal = s => /^\p{Nd}+$/u.test(String(s));
/** Python's s.isalpha(): every character a letter (any script). */
export const isAlpha = s => /^\p{L}+$/u.test(String(s));
/** Python's s.isalnum(). */
export const isAlnum = s => /^[\p{L}\p{N}]+$/u.test(String(s));
/** Python's s.isnumeric(). */
export const isNumeric = s => /^\p{N}+$/u.test(String(s));
/** Python's s[0].isdigit() on a possibly empty string. */
export const startsDigit = s => {
  const c = [...String(s ?? '')][0];
  return c !== undefined && isDigit(c);
};

const CASED = /[\p{Lu}\p{Ll}\p{Lt}]/u;
/** Python's s.isupper(): at least one cased character and no lowercase one. */
export const isUpper = s => CASED.test(s) && ![...s].some(c => c !== c.toUpperCase() && c === c.toLowerCase() && /\p{Ll}/u.test(c));
/** Python's s.islower(). */
export const isLower = s => CASED.test(s) && ![...s].some(c => /[\p{Lu}\p{Lt}]/u.test(c));

/** Python's s.title(): a capital after every character that isn't a letter ("3Rd", "O'Neil"
 * -> "O'Neil", "they're" -> "They'Re"). */
export function pyTitle(s) {
  let out = '';
  let prevCased = false;
  for (const c of String(s)) {
    const cased = CASED.test(c);
    out += cased ? (prevCased ? c.toLowerCase() : c.toUpperCase()) : c;
    prevCased = cased;
  }
  return out;
}

/** Python's s.capitalize(): the first character upper, the rest lower. */
export function pyCapitalize(s) {
  const a = [...String(s)];
  if (!a.length) return '';
  return a[0].toUpperCase() + a.slice(1).join('').toLowerCase();
}

/** Python's "x".center(width, fill). */
export function pyCenter(s, width, fill = ' ') {
  s = String(s);
  const n = [...s].length;
  if (width <= n) return s;
  const total = width - n;
  // CPython: left = total // 2 + (total & width & 1)
  const left = Math.floor(total / 2) + (total & width & 1);
  return fill.repeat(left) + s + fill.repeat(total - left);
}

// -- sets -------------------------------------------------------------------

export const setOf = it => (it instanceof Set ? it : new Set(it || []));

export function union(...sets) {
  const out = new Set();
  for (const s of sets) for (const v of s) out.add(v);
  return out;
}

export function intersect(a, b) {
  // in the order of `a`, as Python's a & b mostly is not ordered at all: don't rely on it
  const out = new Set();
  for (const v of a) if (b.has(v)) out.add(v);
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
export const setKey = s => [...s].sort(cmpStr).join('\u0000');

// -- little collections -----------------------------------------------------

/** collections.Counter: counts in the order first seen. */
export class Counter extends Map {
  constructor(items = null) {
    super();
    if (items) for (const k of items) this.add(k);
  }

  add(key, n = 1) {
    this.set(key, (this.get(key) || 0) + n);
    return this;
  }

  /** counter[key]: 0 for a key never counted (Python's Counter does not raise). */
  count(key) {
    return this.get(key) || 0;
  }

  total() {
    let n = 0;
    for (const v of this.values()) n += v;
    return n;
  }

  /** Counter.most_common(n): [key, count] pairs, most first, ties in first-seen order. */
  most_common(n = null) {
    const all = [...this.entries()].sort((a, b) => b[1] - a[1]);
    return n === null ? all : all.slice(0, Math.max(0, n));
  }

  /** The most counted [key, count], ties going to whichever was seen first; null if empty. */
  mostCommon() {
    return this.most_common(1)[0] || null;
  }
}

/** collections.defaultdict: get(key) makes the default the first time. */
export class DefaultMap extends Map {
  constructor(make) {
    super();
    this.make = make;
  }

  get(key) {
    if (!this.has(key)) this.set(key, this.make());
    return super.get(key);
  }
}

/** bisect.bisect_left: the first index whose item is not less than `value`. */
export function bisectLeft(sorted, value, key = x => x, cmp = cmpAny) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(key(sorted[mid]), value) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** bisect.bisect_right. */
export function bisectRight(sorted, value, key = x => x, cmp = cmpAny) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmp(value, key(sorted[mid])) < 0) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

// -- comparing and sorting --------------------------------------------------

/** Strings compared by code point, as Python does (JavaScript's < compares UTF-16 units,
 * which differs only past ￿). */
export function cmpStr(a, b) {
  if (a === b) return 0;
  const A = [...a];
  const B = [...b];
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const x = A[i].codePointAt(0);
    const y = B[i].codePointAt(0);
    if (x !== y) return x < y ? -1 : 1;
  }
  return A.length - B.length < 0 ? -1 : A.length > B.length ? 1 : 0;
}

/** One Python comparison: numbers, strings, booleans (as 0/1), null below everything
 * (Python would raise; here it sorts first), arrays as tuples. */
export function cmpAny(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) return cmpTuple(a, b);
  if (typeof a === 'boolean') a = Number(a);
  if (typeof b === 'boolean') b = Number(b);
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'string' && typeof b === 'string') return cmpStr(a, b);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compare two arrays the way Python compares tuples. */
export function cmpTuple(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = cmpAny(a[i], b[i]);
    if (c) return c;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

/** sorted(xs, key=key, reverse=reverse): stable, and with reverse the equal items keep
 * their order too (Python reverses the comparison, not the result). */
export function sortByKey(xs, key = x => x, reverse = false) {
  const keyed = [...xs].map((x, i) => [key(x), i, x]);
  keyed.sort((a, b) => (reverse ? cmpAny(b[0], a[0]) : cmpAny(a[0], b[0])) || a[1] - b[1]);
  return keyed.map(k => k[2]);
}

/** max(xs, key=...): the FIRST of the best wins; `fallback` for an empty list (Python's
 * default=), else an error as Python raises. */
export function maxBy(xs, key = x => x, fallback = undefined) {
  let best;
  let bestKey;
  let any = false;
  for (const x of xs) {
    const k = key(x);
    if (!any || cmpAny(k, bestKey) > 0) {
      best = x;
      bestKey = k;
      any = true;
    }
  }
  if (!any) {
    if (fallback === undefined) throw new Error('max() arg is an empty sequence');
    return fallback;
  }
  return best;
}

/** min(xs, key=...): the first of the best wins. */
export function minBy(xs, key = x => x, fallback = undefined) {
  let best;
  let bestKey;
  let any = false;
  for (const x of xs) {
    const k = key(x);
    if (!any || cmpAny(k, bestKey) < 0) {
      best = x;
      bestKey = k;
      any = true;
    }
  }
  if (!any) {
    if (fallback === undefined) throw new Error('min() arg is an empty sequence');
    return fallback;
  }
  return best;
}

/** Python 3.12's sum() of numbers: floats are added with Neumaier's compensation, so
 * sum([0.1] * 10) is 1.0, not 0.9999999999999999. (Python adds an int met after a float
 * without the compensation; JavaScript can't tell 1 from 1.0, so lists that mix whole
 * numbers into a float sum may differ in the last bit. All-int and all-float lists match.) */
export function sum(xs) {
  let f = 0;
  let c = 0;
  for (const x of xs) {
    const t = f + x;
    if (Math.abs(f) >= Math.abs(x)) c += (f - t) + x;
    else c += (x - t) + f;
    f = t;
  }
  // don't lose the sign of a negative result, or turn an overflowed sum into NaN
  if (c && Number.isFinite(c)) f += c;
  return f;
}

/** Python's round(x, 3) on a value that came from floating point arithmetic. */
export function round3(x) {
  return pyRound(Number(x), 3);
}

/** Python's truthiness: 0, "", [], {}, empty Set/Map, null are false. */
export function truthy(v) {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string' || Array.isArray(v)) return v.length > 0;
  if (v instanceof Set || v instanceof Map) return v.size > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

// -- dates ------------------------------------------------------------------

/** datetime.now().isoformat(timespec="seconds") with the local offset (Python's
 * datetime.now().astimezone()): "2026-12-14T14:36:46+05:30". Without `offset`, as a naive
 * datetime.now() prints it: "2026-12-14T14:36:46". */
export function isoNow(offset = true, date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  const s = `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
  if (!offset) return s;
  const off = -date.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  return `${s}${sign}${p(Math.floor(Math.abs(off) / 60))}:${p(Math.abs(off) % 60)}`;
}
