/**
 * Shortlisting catalogue items for a quote line.
 *
 * The MYOB catalogue and the customer's wording go through the same normaliser, so
 * "0.42", "300mm", "1.8m", "100 x 75", "4 bends" and "Nightsky" line up with the
 * catalogue's ".42", "300", "1800MM", "100X75", "4FOLD" and "NIGHT SKY". Rare words
 * count for more than common ones (IDF), and synonyms.csv maps the words customers
 * use onto the words the catalogue uses.
 *
 * Port of quote_bridge/matching.py. Where JavaScript differs from Python in a way that can
 * change a result, the Python behaviour is written out here: Python 3.12's sum() of floats
 * (compensated), its set-of-ints iteration order (PyIntSet, for the owner's pinned codes),
 * its str()/None/bool text, its Unicode-aware regular expressions (pyRx) and a correctly
 * rounded log for the IDF.
 */

import { readCsvDicts, UnicodeDecodeError } from './csv.js';
import { pyRound, pyStrip, isDigit, floatStr } from './py.js';

export const SHORTLIST_SIZE = 30;
export const PIN_BONUS = 100.0; // items the owner named by code in synonyms.csv always come first
export const MAX_PINNED = 15; // ...but take at most this many of the shortlist's places
export const PREFIX_WEIGHT = 0.6; // unknown word that starts a catalogue word ("woodland" -> "woodlandgrey")
export const NUMBER_WEIGHT = 1.25; // sizes, girths and fold counts decide between variants
export const IGNORE = 'IGNORE'; // catalogue_says value for things that are never quoted (hand rails)

export const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'of', 'to', 'a', 'x', 'mm', 'm', 'no', 'nos',
  'each', 'off', 'per', 'lm', 'ea', 'qty', 'pcs', 'pc', 'at', 'in', 'on', 'as',
  'or', 'suit', 'suits', 'suitable', 'tba', 'please', 'supply',
]);

// Catalogue misspellings and spelling variants, fixed on both sides.
export const SPELLING = {
  colorond: 'colorbond',
  colourbond: 'colorbond',
  eucalpt: 'eucalypt',
  galvanized: 'galvanised',
  galvanise: 'galvanised',
  galv: 'galvanised',
  glav: 'galvanised',
  gal: 'galvanised',
};

// Written both joined and spaced; always joined after normalising.
export const JOINED = [
  'classic cream', 'cottage green', 'deep ocean', 'dover white', 'evening haze',
  'manor red', 'night sky', 'pale eucalypt', 'shale grey', 'woodland grey',
  'surf mist', 'blue gum', 'paper bark', 'sand bank', '5 rib',
];

// ---------------------------------------------------------------------------
// Python behaviours (exported: quoting.js and store.js use them too)
// ---------------------------------------------------------------------------

/** Python's str() of a value: None -> "None", True -> "True", a whole number as an int
 * (JavaScript can't tell 2 from 2.0), any other number as repr(float). */
export function pyStr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return Math.abs(v) < 1e21 ? String(v) : BigInt(v).toString();
    return floatStr(v);
  }
  if (Array.isArray(v)) return `[${v.map(x => (typeof x === 'string' ? `'${x}'` : pyStr(x))).join(', ')}]`;
  return String(v);
}

/** Python's truthiness. */
export function truthy(v) {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string' || Array.isArray(v)) return v.length > 0;
  if (v instanceof Set || v instanceof Map || v instanceof PyIntSet) return v.size > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

/** str(x or "") */
export const text = v => (truthy(v) ? pyStr(v) : '');

/** dict.get(key, default): a key missing (or undefined) gives the default; a key that is
 * there with None gives null. */
export function get(obj, key, dflt = null) {
  if (obj === null || obj === undefined) return dflt;
  if (obj instanceof Map) return obj.has(key) && obj.get(key) !== undefined ? obj.get(key) : dflt;
  return Object.hasOwn(obj, key) && obj[key] !== undefined ? obj[key] : dflt;
}

/** len(s) in code points. */
export const cpLen = s => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    if (!(u >= 0xdc00 && u <= 0xdfff && i > 0 && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff)) n++;
  }
  return n;
};

/** s[:n] / s[n:] by code point, for a non-negative or negative n as Python slices. */
export function cpSlice(s, start, end) {
  const a = [...s];
  return a.slice(start, end).join('');
}

/** Python 3.12's sum() of floats: the first added to 0, the rest with Neumaier's
 * compensation, the compensation added at the end. (For whole numbers it is exact, as
 * Python's int sum is.) */
export function pySum(xs) {
  let i = 0;
  let f = 0;
  let c = 0;
  for (const x of xs) {
    if (i++ === 0) {
      f = 0 + x;
      continue;
    }
    const t = f + x;
    if (Math.abs(f) >= Math.abs(x)) c += (f - t) + x;
    else c += (x - t) + f;
    f = t;
  }
  if (c && Number.isFinite(c)) f += c;
  return f;
}

// Python's \s: Unicode White_Space plus \x1c-\x1f (JavaScript's \s takes ﻿, Python's doesn't)
export const PY_SPACE = '\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
// Python's \w: letters, numbers (any script) and _
const PY_WORD = '\\p{L}\\p{N}_';

/**
 * A Python `re` pattern as a JavaScript RegExp that matches the same text: \d is any
 * Unicode decimal digit, \s Python's whitespace, \w and \b Unicode-aware, "." anything
 * but "\n", "$" also before a final "\n". `flags`: "i" (re.I; "i" then also matches the
 * dotless and dotted I, as Python's does), "g" for sub/findall.
 */
export function pyRx(src, flags = '') {
  const ci = flags.includes('i');
  let out = '';
  let cls = null; // the character class being copied, or null outside one
  let clsRaw = '';
  for (let k = 0; k < src.length; k++) {
    const c = src[k];
    if (c === '\\') {
      const n = src[++k];
      if (cls !== null) {
        clsRaw += n;
        if (n === 'd') cls += '\\p{Nd}';
        else if (n === 's') cls += PY_SPACE;
        else if (n === 'w') cls += PY_WORD;
        else if ('DSWbB'.includes(n)) throw new Error(`pyRx: \\${n} in a class is not supported`);
        else cls += `\\${n}`;
        continue;
      }
      if (n === 'd') out += '\\p{Nd}';
      else if (n === 'D') out += '\\P{Nd}';
      else if (n === 's') out += `[${PY_SPACE}]`;
      else if (n === 'S') out += `[^${PY_SPACE}]`;
      else if (n === 'w') out += `[${PY_WORD}]`;
      else if (n === 'W') out += `[^${PY_WORD}]`;
      else if (n === 'b') out += `(?:(?<=[${PY_WORD}])(?![${PY_WORD}])|(?<![${PY_WORD}])(?=[${PY_WORD}]))`;
      else if (n === 'B') out += `(?:(?<=[${PY_WORD}])(?=[${PY_WORD}])|(?<![${PY_WORD}])(?![${PY_WORD}]))`;
      else if (n === 'A') out += '(?<![\\s\\S])';
      else if (n === 'Z') out += '(?![\\s\\S])';
      else if (ci && (n === 'i' || n === 'I')) out += '[iIıİ]';
      else out += `\\${n}`;
      continue;
    }
    if (cls !== null) {
      if (c === ']' && cls !== '[' && cls !== '[^') {
        if (ci && /[iI]|a-z|A-Z/.test(clsRaw)) cls += 'ıİ';
        out += `${cls}]`;
        cls = null;
      } else {
        cls += c;
        clsRaw += c;
      }
      continue;
    }
    if (c === '[') {
      cls = '[';
      clsRaw = '';
      if (src[k + 1] === '^') {
        cls = '[^';
        k++;
      }
    } else if (c === '.') out += '[^\\n]';
    else if (c === '$') out += '(?=\\n?(?![\\s\\S]))';
    else if (ci && (c === 'i' || c === 'I')) out += '[iIıİ]';
    else out += c;
  }
  if (cls !== null) throw new Error('pyRx: unterminated class');
  return new RegExp(out, `u${ci ? 'i' : ''}${flags.includes('g') ? 'g' : ''}`);
}

/** The value of a Unicode decimal digit ("٣" -> 3): decimal digits come in runs of ten
 * from zero. */
function digitValue(ch) {
  let cp = ch.codePointAt(0);
  if (cp >= 48 && cp <= 57) return cp - 48;
  let n = 0;
  while (/\p{Nd}/u.test(String.fromCodePoint(cp - 1))) {
    cp--;
    n++;
  }
  return n % 10;
}

/** Text whose \d digits (any script) are written as ASCII digits, so Number() reads what
 * Python's int() and float() read. */
export function asciiDigits(s) {
  return /[^\x00-\x7f]/.test(s) ? s.replace(/\p{Nd}/gu, ch => String(digitValue(ch))) : s;
}

/** int(s) of a string of \d digits (as a regular expression captured it). */
export const intOf = s => Number(asciiDigits(s));

// -- Python's set of ints, in its own iteration order -------------------------
// The owner's pinned codes are a set of item positions in Python. Where they have no other
// score, the order the set is walked in is the order they reach the shortlist, so this
// keeps CPython's hash table (setobject.c: hash(i) == i, linear probes then perturbation)
// to walk it in the same order.
const LINEAR_PROBES = 9;
const PERTURB_SHIFT = 5;

function insertClean(table, mask, key) {
  let perturb = key;
  let i = key & mask;
  for (;;) {
    if (table[i] === null) {
      table[i] = key;
      return;
    }
    if (i + LINEAR_PROBES <= mask) {
      for (let j = 1; j <= LINEAR_PROBES; j++) {
        if (table[i + j] === null) {
          table[i + j] = key;
          return;
        }
      }
    }
    perturb = Math.floor(perturb / 2 ** PERTURB_SHIFT);
    i = (i * 5 + 1 + perturb) & mask;
  }
}

export class PyIntSet {
  constructor(items = null) {
    this.mask = 7;
    this.table = new Array(8).fill(null);
    this.fill = 0;
    this.used = 0;
    this.members = new Set();
    if (items) for (const x of items) this.add(x);
  }

  get size() {
    return this.used;
  }

  has(x) {
    return this.members.has(x);
  }

  _resize(minused) {
    let size = 8;
    while (size <= minused) size *= 2;
    const old = this.table;
    this.table = new Array(size).fill(null);
    this.mask = size - 1;
    for (const k of old) if (k !== null) insertClean(this.table, this.mask, k);
  }

  /** set.add (set_add_entry) */
  add(key) {
    if (this.members.has(key)) return;
    const mask = this.mask;
    let i = key & mask;
    let perturb = key;
    for (;;) {
      const probes = i + LINEAR_PROBES <= mask ? LINEAR_PROBES : 0;
      for (let j = 0; j <= probes; j++) {
        if (this.table[i + j] === null) {
          this.table[i + j] = key;
          this.members.add(key);
          this.fill++;
          this.used++;
          if (this.fill * 5 >= mask * 3) this._resize(this.used > 50000 ? this.used * 2 : this.used * 4);
          return;
        }
      }
      perturb = Math.floor(perturb / 2 ** PERTURB_SHIFT);
      i = (i * 5 + 1 + perturb) & mask;
    }
  }

  /** set |= other (set_merge) */
  update(other) {
    if (other === this || other.used === 0) return;
    if ((this.fill + other.used) * 5 >= this.mask * 3) this._resize((this.used + other.used) * 2);
    if (this.fill === 0 && this.mask === other.mask) {
      this.table = other.table.slice();
      this.fill = other.fill;
      this.used = other.used;
      for (const k of other.members) this.members.add(k);
      return;
    }
    if (this.fill === 0) {
      for (const k of other.table) {
        if (k !== null) {
          insertClean(this.table, this.mask, k);
          this.members.add(k);
        }
      }
      this.fill = other.used;
      this.used = other.used;
      return;
    }
    for (const k of other.table) if (k !== null) this.add(k);
  }

  * [Symbol.iterator]() {
    for (const k of this.table) if (k !== null) yield k;
  }
}

// -- frozensets of words --------------------------------------------------------
/** A frozenset of words: a Set with a `key` (its words sorted) for equality, as Python
 * compares frozensets by their members. */
export function frozen(words) {
  const s = new Set(words);
  s.key = [...s].sort(cmpCp).join('\u0000');
  return s;
}

/** Strings by code point, as Python sorts them (JavaScript's < compares UTF-16 units). */
export function cmpCp(a, b) {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      // a surrogate (an astral character) is above every character of the BMP
      if (x >= 0xd800 && x <= 0xdfff && y >= 0xe000) return 1;
      if (y >= 0xd800 && y <= 0xdfff && x >= 0xe000) return -1;
      return x < y ? -1 : 1;
    }
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function bisectLeftStr(arr, value, key = x => x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmpCp(key(arr[mid]), value) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// -- the IDF's log ------------------------------------------------------------------
// Math.log and the C library's log Python uses differ in the last bit for one value in
// thirteen; the correctly rounded log differs from Python's for about one in six hundred.
const PREC = 200n;
let LN2 = null;

function atanhFixed(num, den) {
  // atanh(num/den) * 2**PREC, |num/den| small
  if (num < 0n) return -atanhFixed(-num, den);
  const z = (num << PREC) / den;
  const z2 = (z * z) >> PREC;
  let term = z;
  let sum = 0n;
  for (let k = 1n; term !== 0n; k += 2n) {
    sum += term / k;
    term = (term * z2) >> PREC;
  }
  return sum;
}

/** ln(x) for a finite x > 0, correctly rounded. */
export function crLog(x) {
  if (!(x > 0) || !Number.isFinite(x)) return Math.log(x);
  if (x === 1) return 0;
  if (LN2 === null) LN2 = 2n * atanhFixed(1n, 3n);
  // x = m * 2**e, m an integer of 53 bits
  let e = Math.floor(Math.log2(x));
  while (2 ** e > x) e--;
  while (2 ** (e + 1) <= x) e++;
  // m / 2**52 in [1, 2)
  const m = BigInt(x / 2 ** (e - 52));
  let d = 1n << 52n;
  if (m * m > (d * d) * 2n) { // above sqrt(2): use m / 2**53, in (0.7, 1]
    d <<= 1n;
    e += 1;
  }
  const lnR = 2n * atanhFixed(m - d, m + d);
  const total = lnR + BigInt(e) * LN2;
  return Number(total) / 2 ** Number(PREC);
}

// ---------------------------------------------------------------------------
// The normaliser
// ---------------------------------------------------------------------------

// Python's \s on ASCII text (the normaliser works on ASCII only)
const AS = '[\\t\\n\\v\\f\\r \\x1c-\\x1f]';
const METRES = '(?:m|mt|mtr|mtrs|metre|metres|meter|meters)\\b';
const _NUMERIC = /^\.?\d+(?:\.\d+)?(?:x\.?\d+(?:\.\d+)?)*[a-z]*$/;

function _mm(metres) {
  const n = pyRound(Number(metres) * 1000);
  return BigInt(n).toString();
}

// "12x25 Metal Teck Screws", "25mm screw": a screw's size written before its name
export const SCREW_SIZE_FIRST = pyRx(
  '^\\s*(\\d{1,2}\\s*[x×-]\\s*\\d{2,3}(?:\\s*mm)?|\\d{2,3}\\s*mm)\\s+((?=.*\\bscrews?\\b)\\S.*)$', 'i');

/** A screw's size moved after its name, the way synonyms.csv writes it ("roofing
 * screw 12x65", "screw 25mm"): "25mm Screws" -> "Screws 25mm". Anything else as it is. */
export function screw_size_last(txt) {
  const m = SCREW_SIZE_FIRST.exec(text(txt));
  return m ? `${m[2]} ${m[1]}` : txt;
}

const RX = {
  commas: /(?<=\d),(?=\d{3}(?!\d))/g,
  thickness: new RegExp(`(?<![\\d.])0?(\\.\\d+)(?:${AS}*(?:mm|bmt))?(?![\\d.])(?!${AS}*${METRES})`, 'g'),
  millimetres: new RegExp(`(\\d)${AS}*(?:mm|lm|l/m)(?:\\b|(?=x\\d))`, 'g'),
  metres: new RegExp(`(?<![\\d.])(\\d*\\.?\\d+)${AS}*${METRES}`, 'g'),
  dimensions: new RegExp(`(?<![\\d.])(\\d+(?:\\.\\d+)?)${AS}*(?:x|\\*|by)${AS}*(?=\\d)`, 'g'),
  folds: new RegExp(`\\b(\\d{1,2})${AS}*-?${AS}*(?:folds?|bends?|f)\\b`, 'g'),
  hyphen: /(\d)-(?=[a-z])/g,
  za: new RegExp(`\\bz${AS}*/${AS}*a\\b`, 'g'),
  other: /[^a-z0-9.\t\n\v\f\r \x1c-\x1f]/g,
  space: new RegExp(`${AS}+`, 'g'),
};
const SPELLING_PAIRS = Object.entries(SPELLING).map(([w, r]) => [` ${w} `, ` ${r} `]);
const JOINED_PAIRS = JOINED.map(p => [` ${p} `, ` ${p.replaceAll(' ', '')} `]);

export function normalise(txt) {
  // "™" would turn into "TM" and join the word before it ("CLASSIC CREAM™" -> "creamtm")
  const s = text(txt).replaceAll('™', ' ').replaceAll('℠', ' ');
  let t = s.normalize('NFKD').replace(/[^\x00-\x7f]/g, '').toLowerCase();
  t = t.replaceAll('&', ' and ');
  // thousands separators: "6,500mm" -> "6500mm"
  t = t.replace(RX.commas, '');
  // thickness: "0.42", "0.42mm", ".42bmt" -> ".42"  (but "0.6m" is a length)
  t = t.replace(RX.thickness, '$1');
  // millimetres and lineal metres: "300mm" -> "300", "36 lm" -> "36", "1200mmx600mm" -> "1200x600"
  t = t.replace(RX.millimetres, '$1');
  // metres: "1.8m", "6.5 metres", "6mt", "0.6m" -> "1800", "6500", "6000", "600"
  t = t.replace(RX.metres, (_, g1) => _mm(g1));
  // dimensions: "100 x 75", "100X75", "300 by 300" -> "100x75", "300x300"
  // (not ".48 x 20", which is a thickness and a count)
  t = t.replace(RX.dimensions, '$1x');
  // fold counts: "4 folds", "3 bend", "3-fold", "6F" -> "4fold"
  t = t.replace(RX.folds, '$1fold');
  // number glued to a word by a hyphen: "5-rib" -> "5rib"
  t = t.replace(RX.hyphen, '$1');
  t = t.replace(RX.za, ' zincalume ');
  t = t.replace(RX.other, ' ');
  t = ` ${t.replace(RX.space, ' ').replace(/^ +| +$/g, '')} `;
  for (const [wrong, right] of SPELLING_PAIRS) t = t.replaceAll(wrong, right);
  for (const [phrase, joined] of JOINED_PAIRS) t = t.replaceAll(phrase, joined);
  return t.replace(/^ +| +$/g, '');
}

function _stem(w) {
  if (w.length <= 3 || !/^[a-z]+$/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('xes') || w.endsWith('ches') || w.endsWith('shes') || w.endsWith('sses')) return w.slice(0, -2);
  if (w.endsWith('s') && !(w.endsWith('ss') || w.endsWith('us') || w.endsWith('is'))) return w.slice(0, -1);
  return w;
}

export function tokens(txt) {
  const out = [];
  const norm = normalise(txt);
  if (!norm) return out;
  for (const raw of norm.split(' ')) {
    if (_NUMERIC.test(raw)) {
      const tok = raw.replace(/\.+$/, '');
      out.push(tok);
      // "1500x3000" should still meet "1500 WIDE x 3000 LENGTH"
      if (tok.includes('x')) for (const p of tok.split('x')) if (/^[0-9]/.test(p)) out.push(p);
      continue;
    }
    for (const part of raw.split('.')) if (part) out.push(_stem(part));
  }
  return out.filter(t => t.length > 1 && !STOP_WORDS.has(t));
}

const RX_ALL_SPACE = new RegExp(`[${PY_SPACE}]+`, 'gu');

export function code_key(code) {
  return text(code).toLowerCase().replace(RX_ALL_SPACE, '');
}

export function _num(v) {
  let f = null;
  if (typeof v === 'number') f = v;
  else if (typeof v === 'boolean') f = Number(v);
  else if (typeof v === 'string') {
    const t = pyStrip(asciiDigits(v)).replace(/(?<=\d)_(?=\d)/g, '');
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(t)) f = Number(t);
    else if (/^[+-]?(?:inf|infinity)$/i.test(t)) f = t.startsWith('-') ? -Infinity : Infinity;
    else if (/^[+-]?nan$/i.test(t)) f = NaN;
  }
  if (f === null || Number.isNaN(f)) return pyStr(v); // float() raised, or int(nan) did
  if (!Number.isFinite(f)) throw new RangeError('cannot convert float infinity to integer'); // as Python
  return Number.isInteger(f) ? pyStr(f) : floatStr(f);
}

function _cell(v) {
  if (Array.isArray(v)) v = v.filter(x => x).join(','); // an unquoted comma spills into extra fields
  return pyStrip(truthy(v) ? v : '');
}

/** synonyms.csv: customer_says, catalogue_says, note. A missing or unreadable file
 * means no synonyms, never a server that won't start. */
export function load_synonyms(path) {
  for (const encoding of ['utf-8-sig', 'cp1252']) {
    try {
      const rows = [];
      for (const row of readCsvDicts(path, encoding)) {
        const extra = _cell(row.has(null) ? row.get(null) : null);
        row.delete(null);
        const low = new Map();
        for (const [k, v] of row) low.set(pyStrip(k || '').toLowerCase(), _cell(v));
        const say = low.get('customer_says') ?? '';
        const cat = low.get('catalogue_says') ?? '';
        const note = [low.get('note') ?? '', extra].filter(x => x).join(',');
        if (say && cat && !say.startsWith('#')) rows.push({ say, cat, note });
      }
      return rows;
    } catch (exc) {
      if (exc && exc.code === 'ENOENT') return [];
      if (exc instanceof UnicodeDecodeError) continue;
      return [];
    }
  }
  return [];
}

function _contains(qt, phrase) {
  const n = phrase.length;
  for (let k = 0; k <= qt.length - n; k++) {
    let same = true;
    for (let j = 0; j < n; j++) {
      if (qt[k + j] !== phrase[j]) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

const startsWithDigit = v => v.length > 0 && isDigit(String.fromCodePoint(v.codePointAt(0)));
const RX_DASH = new RegExp(`[${PY_SPACE}]*-[${PY_SPACE}]*`, 'gu');
const RX_CODE_WORD = /\.?[a-z0-9][a-z0-9.\-/]*[a-z0-9]/g;
const RX_SPACE_RUN = new RegExp(`[${PY_SPACE}]+`, 'gu');

export class Catalogue {
  constructor(items, synonyms = []) {
    this.items = items;
    const n = items.length;
    this.toks = [];
    this.codeKeys = items.map(it => code_key(it.code));
    const post = new Map();
    items.forEach((it, i) => {
      const ts = new Set(tokens(`${pyStr(get(it, 'desc', ''))} ${pyStr(get(it, 'class', ''))}`));
      ts.add(this.codeKeys[i]);
      this.toks.push(ts);
      for (const t of ts) {
        let p = post.get(t);
        if (!p) post.set(t, (p = []));
        p.push(i);
      }
    });
    this.post = post;
    const logs = new Map();
    this.idf = new Map();
    for (const [t, p] of post) {
      let v = logs.get(p.length);
      if (v === undefined) logs.set(p.length, (v = crLog(1 + (n - p.length + 0.5) / (p.length + 0.5))));
      this.idf.set(t, v);
    }
    this.vocab = [...post.keys()].sort(cmpCp);
    this.by_code = new Map();
    items.forEach((it, i) => this.by_code.set(this.codeKeys[i], it));
    this.code_keys = this.codeKeys.map((k, i) => [k, i]).sort((a, b) => cmpCp(a[0], b[0]) || a[1] - b[1]);
    this._pos = new Map();
    items.forEach((it, i) => this._pos.set(it, i));
    this.dup_key = items.map(it => `${pyStrip(pyStr(get(it, 'desc', ''))).toUpperCase().replace(RX_SPACE_RUN, ' ')}\u0000${pyStr(get(it, 'uom', '')).toUpperCase()}`);
    this.synonyms = [];
    this.ignore = [];
    for (const row of synonyms) {
      const say = tokens(row.say);
      if (!say.length) continue;
      if (pyStrip(row.cat).toUpperCase() === IGNORE) {
        this.ignore.push(say);
        continue;
      }
      // A value names items by code when written "code:FASCCB" or when it looks like a
      // code (has a digit); "cb -> colorbond" stays a word though a code starts COLORBOND.
      // An exact code names just that item, otherwise every code starting with it.
      let value = pyStrip(row.cat);
      const explicit = value.toLowerCase().startsWith('code:');
      if (explicit) value = pyStrip(cpSlice(value, 5));
      const prefix = code_key(value);
      let pins = new PyIntSet();
      if (explicit || (cpLen(prefix) >= 4 && [...prefix].some(ch => isDigit(ch)))) {
        const exact = this.by_code.get(prefix);
        if (exact) pins = new PyIntSet([this._pos.get(exact)]);
        else this.codeKeys.forEach((k, i) => { if (k.startsWith(prefix)) pins.add(i); });
      }
      const cat = pins.size ? new Set() : new Set(tokens(value));
      if (pins.size || cat.size) this.synonyms.push([say, cat, pins]);
    }
  }

  /** True for things the owner never quotes (synonyms.csv rows marked IGNORE). */
  ignored(line) {
    const qt = tokens(['description', 'product'].map(k => text(get(line, k))).join(' '));
    return this.ignore.some(phrase => _contains(qt, phrase));
  }

  // -- query ---------------------------------------------------------------
  /** Query words as groups of alternatives; each group scores once. Where mappings
   * overlap, the longest applies: "roofing screw 12x65" (the 65 mm screws) over
   * "roofing screw" (the 50 mm ones). Returns [groups (frozen Sets), pins (PyIntSet)]. */
  _groups(txt) {
    const qt = tokens(txt);
    const found = [];
    this.synonyms.forEach(([say], order) => {
      const n = say.length;
      for (let k = 0; k <= qt.length - n; k++) {
        let same = true;
        for (let j = 0; j < n; j++) {
          if (qt[k + j] !== say[j]) {
            same = false;
            break;
          }
        }
        if (same) found.push([-n, order, k]);
      }
    });
    found.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
    const used = new Set();
    const groups = [];
    const pins = new PyIntSet();
    for (const [negN, order, k] of found) {
      const [say, cat, pin] = this.synonyms[order];
      let clash = false;
      for (let j = k; j < k - negN; j++) if (used.has(j)) clash = true;
      if (clash) continue;
      for (let j = k; j < k - negN; j++) used.add(j);
      pins.update(pin);
      if (cat.size) groups.push(frozen(negN === -1 ? [...cat, ...say] : cat));
    }
    qt.forEach((t, k) => {
      if (!used.has(k)) groups.push(frozen([t]));
    });
    const seen = new Set();
    const unique = groups.filter(g => !seen.has(g.key) && seen.add(g.key));
    return [unique, pins];
  }

  _prefix_matches(t) {
    if (t.length < 4 || !/^\p{L}+$/u.test(t)) return [];
    const lo = bisectLeftStr(this.vocab, t);
    const out = [];
    for (const v of this.vocab.slice(lo, lo + 50)) {
      if (!v.startsWith(t)) break;
      if (v !== t) out.push(v);
    }
    return out;
  }

  /** Catalogue codes written out in the line itself ("as per invoice: FC300G4F-MO"). */
  codes_in(txt) {
    const t = text(txt).toLowerCase().replace(RX_DASH, '-');
    const found = [];
    for (const m of t.matchAll(RX_CODE_WORD)) {
      const k = m[0].replace(/\.+$/, '');
      // word-like codes ("CUSTOM", "QUADSZIN") are left to normal scoring
      const looksLikeCode = k.length >= 5 && (/[0-9]/.test(k) || k.includes('-'));
      const it = looksLikeCode ? this.by_code.get(k) : undefined;
      if (it && !found.includes(it)) found.push(it);
    }
    return found;
  }

  query_text(line) {
    const parts = ['description', 'product', 'material', 'colour', 'profile'].map(k => text(get(line, k)));
    if (truthy(get(line, 'thickness'))) parts.push(pyStr(line.thickness));
    if (truthy(get(line, 'girth_mm'))) parts.push(`${_num(line.girth_mm)} girth`);
    if (truthy(get(line, 'folds'))) parts.push(`${_num(line.folds)} folds`);
    if (truthy(get(line, 'length_mm'))) parts.push(_num(line.length_mm));
    if (truthy(get(line, 'size'))) parts.push(pyStr(line.size));
    return parts.join(' ');
  }

  _cand(it) {
    const cand = { code: it.code, desc: get(it, 'desc', ''), uom: get(it, 'uom', '') };
    if (truthy(get(it, 'class'))) cand.class = it.class;
    return cand;
  }

  shortlist(line, top = SHORTLIST_SIZE) {
    const exact = this.codes_in(get(line, 'description'));
    const [groups] = this._groups(this.query_text(line));
    // What the line itself says counts in full. Material, colour and profile it only
    // inherited from elsewhere in the document ("115 Quad Gutter" on a spring clip)
    // count for half, and owner mappings by code apply only to what it says
    // ("Metal Fascia" on a fascia corner must not pull in fascia covers).
    const saidFields = ['description', 'product', 'thickness', 'girth_mm', 'folds', 'length_mm', 'size'];
    const own = {};
    for (const k of saidFields) own[k] = get(line, k);
    const [saidGroups, pins] = this._groups(this.query_text(own));
    const said = new Set(saidGroups.map(g => g.key));
    const scores = new Map();
    for (const alts of groups) {
      const groupWeight = said.has(alts.key) ? 1.0 : 0.5;
      const best = new Map();
      for (const t of alts) {
        const hits = this.post.has(t) ? [[t, 1.0]] : this._prefix_matches(t).map(v => [v, PREFIX_WEIGHT]);
        for (const [v, factor] of hits) {
          // sizes, girths and fold counts decide between variants; thickness
          // (".55") is missing from many descriptions, so it gets no boost
          const w = this.idf.get(v) * factor * (startsWithDigit(v) ? NUMBER_WEIGHT : 1.0);
          for (const i of this.post.get(v)) {
            const ws = best.get(i);
            if (ws) ws.push(w);
            else best.set(i, [w]);
          }
        }
      }
      for (const [i, ws] of best) {
        ws.sort((a, b) => b - a);
        scores.set(i, (scores.get(i) ?? 0) + (ws[0] + 0.3 * pySum(ws.slice(1))) * groupWeight);
      }
    }
    for (const i of pins) scores.set(i, (scores.get(i) ?? 0) + PIN_BONUS);

    const qset = new Set();
    for (const g of groups) for (const t of g) qset.add(t);
    let ranked = [...scores.entries()];
    ranked.sort((a, b) => b[1] - a[1]);
    ranked = ranked.slice(0, top * 10);
    // equal scores: an item in the default colour first when the line names no colour
    // (quoting._default_colour), then the item with the least left unexplained
    // ("slotted" over "non slotted")
    const prefer = truthy(get(line, 'colour')) ? new Set() : new Set(tokens(text(get(line, '_default_colour'))));
    const keyed = ranked.map(p => {
      const ts = this.toks[p[0]];
      let preferred = false;
      for (const t of prefer) if (ts.has(t)) preferred = true;
      const rest = [];
      for (const t of ts) if (!qset.has(t)) rest.push(this.idf.get(t));
      return [p, -pyRound(p[1], 6), preferred ? 0 : 1, pySum(rest)];
    });
    keyed.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || a[2] - b[2] || (a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0));
    ranked = keyed.map(k => k[0]);

    const picked = exact.map(it => this._pos.get(it));
    const exactAt = new Set(picked);
    for (const [i] of ranked) if (!exactAt.has(i)) picked.push(i);

    const out = [];
    const seen = new Map();
    let nPinned = 0;
    for (const i of picked) {
      if (pins.has(i)) {
        // a mapped code family never takes the whole shortlist
        if (nPinned >= MAX_PINNED) continue;
        nPinned += 1;
      }
      const it = this.items[i];
      const key = this.dup_key[i];
      if (seen.has(key)) {
        const first = seen.get(key);
        if (!Object.hasOwn(first, 'same_as')) first.same_as = [];
        first.same_as.push(it.code);
        continue;
      }
      seen.set(key, this._cand(it));
      out.push(seen.get(key));
      if (out.length >= top) break;
    }
    return out;
  }

  /** Manual search: codes starting with what was typed come first, then the best matches. */
  search(q, limit = 30) {
    const key = code_key(q);
    const out = [];
    const seen = new Set();
    if (cpLen(key) >= 2) {
      const lo = bisectLeftStr(this.code_keys, key, e => e[0]);
      for (const [k, i] of this.code_keys.slice(lo, lo + limit)) {
        if (!k.startsWith(key)) break;
        out.push(this._cand(this.items[i]));
        seen.add(this.items[i].code);
      }
    }
    for (const c of this.shortlist({ description: screw_size_last(q) }, limit)) {
      if (out.length >= limit) break;
      if (!seen.has(c.code)) {
        out.push(c);
        seen.add(c.code);
      }
    }
    return out;
  }

  /** The catalogue item for a code, tolerant of case and stray spaces. */
  get(code) {
    return this.by_code.get(code_key(code)) ?? null;
  }

  /** A code as the model wrote it -> the catalogue's exact code, or null. */
  resolve(code) {
    const it = this.get(code);
    return it ? it.code : null;
  }
}

export function glossary(synonymRows) {
  const lines = [];
  for (const r of synonymRows) {
    if (pyStrip(r.cat).toUpperCase() === IGNORE) continue;
    lines.push(`- "${r.say}" means ${r.cat}${r.note ? ` (${r.note})` : ''}`);
  }
  return lines.join('\n');
}
