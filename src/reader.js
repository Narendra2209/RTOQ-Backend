/**
 * Reading a quote request or roof report on this computer, without any AI service.
 *
 * The PDF's text is read with src/pdf.js (pdfplumber's algorithms) and the lines to quote
 * are pulled out with rules:
 *
 * - tables with a quantity column and a description column (order forms, quote requests),
 *   ruled or just lined up in columns; footer rows (GST, discount, balance) are skipped
 * - cutting lists ("Gutter  4/6500 2/5200  Total 36.4 m", "Ridge capping 3 @ 6.1m", or a
 *   heading with the cut lengths underneath, "12/5200" or "2 x 6.5m", even across a page
 *   break): one LM line per item, every cut length kept
 * - measured elements from a roof report summary ("Ridge: 18.4 m", "Hips  28.6 m")
 * - written lines with a quantity at the start or the end ("12 x Corrugated 6500mm",
 *   "30 lm 115 quad gutter", "Barge flashing 300 cut 3 bend - 24 LM", "Downpipes x 6",
 *   "Roofing screws - 1,500", "Downpipe 100x75 qty: 4")
 *
 * Each line's material, colour, profile, thickness, girth, folds and length are read from
 * its wording. Details a document gives once ("Gutter: Colorbond Quad 115 Colour: NIGHTSKY",
 * "Roof: Klip-Lok 0.48 Surfmist") are passed to the lines they belong to, and accessories
 * take them from their item: stop ends, corners, brackets, spring clips and over straps
 * from the gutter, fascia corners from the fascia, barge and other flashing accessories
 * from the flashings, roofing screws from the roof sheets. A roof area goes into the notes
 * unless it is all there is to quote, and a report's summary figures are dropped when its
 * cutting list covers the same items.
 *
 * The result has the shape the rest of the app uses:
 * {"customer", "site_address", "reference", "notes", "lines": [...]}.
 *
 * Photos and scanned PDFs have no text in them and can't be read this way.
 *
 * Ported from quote_bridge/reader.py: every name kept. The rules are written with Python's
 * regular expressions (`pyre` below gives them Python's meaning: Unicode \d \w \s \b, `$`
 * before a final newline, `.` not matching only "\n"), so each one reads as in the Python.
 */

import { tokens } from './matching.js';
import {
  pyRound, floatStr, pyFloat, pyStrip, pySplit, isAlpha, startsDigit, sortByKey, maxBy, minBy, truthy,
} from './py.js';

// --------------------------------------------------------------------------
// Python's re, for the rules below
// --------------------------------------------------------------------------

// Python's \s (str.isspace), \w (str.isalnum or "_") and \d (Unicode decimal digits)
const _SPACE = String.raw`\t\n\v\f\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const _WORD = String.raw`\p{L}\p{N}_`;
const _BOUND = `(?:(?<=[${_WORD}])(?![${_WORD}])|(?<![${_WORD}])(?=[${_WORD}]))`;
const _NOT_BOUND = `(?:(?<=[${_WORD}])(?=[${_WORD}])|(?<![${_WORD}])(?![${_WORD}]))`;
// characters JavaScript lets a backslash escape with the u flag
const _SYNTAX = new Set('^$\\.*+?()[]{}|/');

/** A Python pattern as a JavaScript one (u flag) with the same meaning. */
function _translate(src, dotall) {
  let out = '';
  let inClass = false;
  let classStart = false; // just after "[" or "[^": a "]" there is a literal
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\\') {
      const n = src[++i];
      if (n === undefined) throw new SyntaxError(`bad escape (end of pattern): ${src}`);
      classStart = false;
      if (n === 'd') out += String.raw`\p{Nd}`;
      else if (n === 'D') out += String.raw`\P{Nd}`;
      else if (n === 'w') out += inClass ? _WORD : `[${_WORD}]`;
      else if (n === 's') out += inClass ? _SPACE : `[${_SPACE}]`;
      else if (n === 'W' || n === 'S') {
        if (inClass) throw new SyntaxError(`\\${n} inside a class is not supported: ${src}`);
        out += n === 'W' ? `[^${_WORD}]` : `[^${_SPACE}]`;
      } else if (n === 'b') out += inClass ? String.raw`\x08` : _BOUND;
      else if (n === 'B') out += _NOT_BOUND;
      else if (n === 'A') out += '^';
      else if (n === 'Z') out += '$';
      else if ('ntrfv0'.includes(n)) out += `\\${n}`;
      else if (n === 'x') {
        out += `\\x${src.slice(i + 1, i + 3)}`;
        i += 2;
      } else if (n === 'u') {
        out += `\\u${src.slice(i + 1, i + 5)}`;
        i += 4;
      } else if (/[1-9]/.test(n)) out += `\\${n}`;
      else if (/[A-Za-z0-9_]/.test(n)) throw new SyntaxError(`bad escape \\${n}: ${src}`);
      else if (_SYNTAX.has(n) || (inClass && n === '-')) out += `\\${n}`;
      else out += n;
      continue;
    }
    if (inClass) {
      if (c === ']' && !classStart) {
        inClass = false;
        out += ']';
      } else if (c === ']' || c === '[') {
        out += `\\${c}`;
      } else {
        out += c;
      }
      classStart = false;
      continue;
    }
    if (c === '[') {
      inClass = true;
      classStart = true;
      out += '[';
      if (src[i + 1] === '^') {
        out += '^';
        i++;
      }
      continue;
    }
    if (c === '(' && src.startsWith('(?P<', i)) {
      out += '(?<';
      i += 3;
      continue;
    }
    if (c === '(' && src.startsWith('(?P=', i)) {
      const j = src.indexOf(')', i);
      out += `\\k<${src.slice(i + 4, j)}>`;
      i = j;
      continue;
    }
    if (c === '$') {
      // Python: the end, or just before a newline at the end
      out += '(?=\\n?$)';
      continue;
    }
    if (c === '.') {
      out += dotall ? String.raw`[\s\S]` : String.raw`[^\n]`;
      continue;
    }
    if (c === '{') {
      const q = /^\{(\d*)(,?)(\d*)\}/.exec(src.slice(i));
      if (q && (q[1] || (q[2] && q[3]))) {
        out += q[2] ? `{${q[1] || '0'},${q[3]}}` : `{${q[1]}}`;
        i += q[0].length - 1;
      } else {
        out += '\\{';
      }
      continue;
    }
    if (c === '}' || c === ']') {
      out += `\\${c}`;
      continue;
    }
    out += c;
  }
  return out;
}

/** A match, with Python's Match methods. Unmatched groups are null, as Python's None. */
export class PyMatch {
  constructor(m) {
    this._m = m;
  }

  group(...ns) {
    if (!ns.length) return this._m[0];
    if (ns.length === 1) return this._one(ns[0]);
    return ns.map(n => this._one(n));
  }

  _one(n) {
    const v = typeof n === 'string' ? (this._m.groups || {})[n] : this._m[n];
    return v === undefined ? null : v;
  }

  groups() {
    return Array.from(this._m).slice(1).map(v => (v === undefined ? null : v));
  }

  groupdict() {
    const out = {};
    for (const [k, v] of Object.entries(this._m.groups || {})) out[k] = v === undefined ? null : v;
    return out;
  }

  start() {
    return this._m.index;
  }

  end() {
    return this._m.index + this._m[0].length;
  }
}

/** A compiled pattern, with Python's Pattern methods (positions are JavaScript string
 * indices: use them on the same string). */
export class PyPattern {
  constructor(pattern, flags = 0) {
    if (flags & 8) throw new Error('re.M is not supported');
    this.pattern = pattern;
    this.flags = flags;
    const js = _translate(pattern, Boolean(flags & 16));
    const f = `u${flags & 2 ? 'i' : ''}`;
    this._js = js;
    this._f = f;
    this._search = new RegExp(js, `${f}g`);
    this._sticky = new RegExp(js, `${f}y`);
    this._full = new RegExp(`(?:${js})$`, `${f}y`);
  }

  search(s, pos = 0) {
    this._search.lastIndex = pos;
    const m = this._search.exec(s);
    return m ? new PyMatch(m) : null;
  }

  match(s, pos = 0) {
    this._sticky.lastIndex = pos;
    const m = this._sticky.exec(s);
    return m ? new PyMatch(m) : null;
  }

  fullmatch(s) {
    this._full.lastIndex = 0;
    const m = this._full.exec(s);
    return m ? new PyMatch(m) : null;
  }

  /** Every match, as an array (Python gives an iterator). */
  finditer(s) {
    return Array.from(s.matchAll(new RegExp(this._js, `${this._f}g`)), m => new PyMatch(m));
  }

  /** re.findall: whole matches, the one group, or tuples of groups ("" when unmatched). */
  findall(s) {
    return Array.from(s.matchAll(new RegExp(this._js, `${this._f}g`)), m => {
      if (m.length === 1) return m[0];
      if (m.length === 2) return m[1] ?? '';
      return Array.from(m).slice(1).map(v => v ?? '');
    });
  }

  /** re.sub: `repl` a string (\1 and \g<name> expanded) or a function of the match. */
  sub(repl, s, count = 0) {
    let out = '';
    let last = 0;
    let n = 0;
    for (const m of s.matchAll(new RegExp(this._js, `${this._f}g`))) {
      if (count && n >= count) break;
      const pm = new PyMatch(m);
      out += s.slice(last, m.index) + (typeof repl === 'function' ? repl(pm) : _expand(repl, pm));
      last = m.index + m[0].length;
      n++;
    }
    return out + s.slice(last);
  }

  /** re.split: the pieces between matches, with the groups' text between them. */
  split(s, maxsplit = 0) {
    const out = [];
    let last = 0;
    let n = 0;
    for (const m of s.matchAll(new RegExp(this._js, `${this._f}g`))) {
      if (maxsplit && n >= maxsplit) break;
      out.push(s.slice(last, m.index), ...Array.from(m).slice(1).map(v => (v === undefined ? null : v)));
      last = m.index + m[0].length;
      n++;
    }
    out.push(s.slice(last));
    return out;
  }
}

function _expand(repl, m) {
  if (!repl.includes('\\')) return repl;
  return repl.replace(/\\(?:g<(\w+)>|(\d{1,2})|(.))/gs, (all, name, num, ch) => {
    if (name !== undefined) return m.group(/^\d+$/.test(name) ? Number(name) : name) ?? '';
    if (num !== undefined) return m.group(Number(num)) ?? '';
    return { n: '\n', t: '\t', r: '\r', f: '\f', v: '\v', '\\': '\\' }[ch] ?? `\\${ch}`;
  });
}

const _cache = new Map();

function _compile(pattern, flags = 0) {
  if (pattern instanceof PyPattern) return pattern;
  const key = `${flags}\u0000${pattern}`;
  let p = _cache.get(key);
  if (!p) {
    if (_cache.size >= 512) _cache.clear();
    p = new PyPattern(pattern, flags);
    _cache.set(key, p);
  }
  return p;
}

// re.escape (Python 3.7+): these characters get a backslash
const _ESCAPED = new Set('()[]{}?*+-|^$\\.&~# \t\n\r\v\f');

/** Python's `re` module, for the rules (and orders.js). Flags: pyre.I, pyre.S. */
export const pyre = {
  I: 2,
  IGNORECASE: 2,
  S: 16,
  DOTALL: 16,
  compile: (p, flags = 0) => _compile(p, flags),
  search: (p, s, flags = 0) => _compile(p, flags).search(s),
  match: (p, s, flags = 0) => _compile(p, flags).match(s),
  fullmatch: (p, s, flags = 0) => _compile(p, flags).fullmatch(s),
  findall: (p, s, flags = 0) => _compile(p, flags).findall(s),
  finditer: (p, s, flags = 0) => _compile(p, flags).finditer(s),
  sub: (p, repl, s, count = 0, flags = 0) => _compile(p, flags).sub(repl, s, count),
  split: (p, s, maxsplit = 0, flags = 0) => _compile(p, flags).split(s, maxsplit),
  escape: s => Array.from(String(s), c => (_ESCAPED.has(c) ? `\\${c}` : c)).join(''),
};
const re = pyre;

// --------------------------------------------------------------------------
// Python string and number behaviour the rules rely on
// --------------------------------------------------------------------------

const _SURROGATE = /[\uD800-\uDFFF]/;

/** len(s): code points, as Python counts. */
export function _len(s) {
  return _SURROGATE.test(s) ? Array.from(s).length : s.length;
}

/** s[a:b] by code points. */
export function _cpSlice(s, a, b = undefined) {
  return _SURROGATE.test(s) ? Array.from(s).slice(a, b).join('') : s.slice(a, b);
}

/** A JavaScript index into `s` as Python's (code point) index. */
function _cpIndex(s, i) {
  return _SURROGATE.test(s) ? Array.from(s.slice(0, i)).length : i;
}

/** str.splitlines(). */
export function splitlines(s) {
  const out = String(s).split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (out.at(-1) === '') out.pop();
  return out;
}

/** str(x): None, True, an int ("6") or a float ("6.5"). The numbers here are whole only
 * when Python has them as ints (_tidy makes whole floats ints), so whole prints as an int. */
export function _str(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return Math.abs(v) >= 1e21 ? BigInt(v).toString() : String(v);
    return floatStr(v);
  }
  return String(v);
}

/** str(x or ""). */
export function _s(v) {
  return truthy(v) ? _str(v) : '';
}

/** Unicode decimal digits as ASCII ones: Python's int() and float() read "\u0663" as 3. */
function _ascii(s) {
  if (!/[^\x00-\x7f]/.test(s)) return s;
  return s.replace(/\p{Nd}/gu, d => {
    const cp = d.codePointAt(0);
    let start = cp;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    return String((cp - start) % 10);
  });
}

/** float(s) on text a pattern took as a number. */
export function _float(s) {
  if (typeof s === 'number') return s;
  const v = pyFloat(_ascii(String(s)));
  if (v === null) throw new Error(`could not convert string to float: '${s}'`);
  return v;
}

/** int(s) on text a pattern took as digits. */
export function _int(s) {
  if (typeof s === 'number') return Math.trunc(s);
  const t = pyStrip(_ascii(String(s)));
  if (!/^[+-]?\d+$/.test(t)) throw new Error(`invalid literal for int() with base 10: '${s}'`);
  return Number(t);
}

/** float(x) where Python catches TypeError and ValueError: null for "not a number". */
function _floatOrNull(x) {
  if (typeof x === 'number') return x;
  if (typeof x === 'boolean') return Number(x);
  if (typeof x !== 'string') return null;
  return pyFloat(_ascii(x));
}

/** sum() of ints (exact in Python, and here while below 2**53). */
function _sum(xs) {
  let s = 0;
  for (const x of xs) s += x;
  return s;
}

/** Python 3.12's sum() of a list mixing ints and floats, each given as [value, is a float]:
 * the ints before the first float are added exactly, the first float plainly, the floats
 * after it with Neumaier's compensation and the ints after it plainly (CPython's
 * builtin_sum). py.js's sum() treats every number as a float, which differs when a whole
 * number Python holds as an int comes first. */
export function _pysum(items) {
  let i = 0;
  let f = null;
  let c = 0;
  for (const [v, isFloat] of items) {
    if (f === null) {
      if (isFloat) f = i + v;
      else i += v;
      continue;
    }
    if (isFloat) {
      const t = f + v;
      if (Math.abs(f) >= Math.abs(v)) c += (f - t) + v;
      else c += (v - t) + f;
      f = t;
    } else {
      f += v;
    }
  }
  if (f === null) return i;
  if (c && Number.isFinite(c)) f += c;
  return f;
}

function _setdefault(map, key, value) {
  if (!map.has(key)) map.set(key, value);
  return map.get(key);
}

const _hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** `t in container` for a dict (object or Map) or a set. */
function _in(container, t) {
  if (container instanceof Map || container instanceof Set) return container.has(t);
  if (Array.isArray(container)) return container.includes(t);
  return container !== null && container !== undefined && _hasOwn(container, t);
}

export class UnreadableDocument extends Error {
  /** Nothing on this computer can read it: a photo, a scan, a locked or broken PDF. */
  constructor(message, options = undefined) {
    super(message, options);
    this.name = 'UnreadableDocument';
  }
}

export const PHOTO_MSG = ("Only PDFs can be read on this computer; photos need text recognition (OCR), "
  + "which isn't set up. Save the document as a PDF, or type the lines in with 'Add a line'.");
export const SCAN_MSG = ('This PDF has no text in it: it is a scan or a photo saved as a PDF, and those need '
  + "text recognition (OCR), which isn't set up. Use the original PDF (as emailed or "
  + 'exported from the roof report software), or type the lines in.');
export const PASSWORD_MSG = 'This PDF is password protected. Save or print it without the password, then drop it in.';

// --------------------------------------------------------------------------
// Words and numbers
// --------------------------------------------------------------------------

export const NUM = String.raw`\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?`;
// "no.s" and "no's" as well as "no." and "nos" ("Pops  6 No.s" on some roof reports)
export const UNIT_WORD = (String.raw`m2|m²|sq\.?\s?m|sqm|l/m|lm|lin\.?\s?m|mtrs?|metres?|meters?|m|no(?:\.?'?s)?\.?|ea|each|pcs?`
  + String.raw`|pieces?|off|sheets?|shts?|lengths?|lgths?|rolls?|box(?:es)?|packs?|pkts?|bags?`);
export const UNIT_END = String.raw`(?![a-z0-9²])`;
// A count named after the thing counted, after the figure only: "Klip-lok Clips  50 Clips",
// "Batten Zips  70 Clips" (the 2 Victory Street, Croydon report). Never before an item
// ("50 Clips Klip-lok" is not 50 Klip-lok sheets), so it isn't one of UNIT_WORD.
export const COUNT_WORD = String.raw`clips?|screws?|zips?`;
export const TRAIL_UNIT = `${UNIT_WORD}|${COUNT_WORD}`;

/** A unit as written ("mtrs", "no.", "sheets") -> LM, EA, SHT, M2, ROLL, BOX or PACK. */
export function _unit(word) {
  const w = re.sub(String.raw`[\s.']`, '', _s(word).toLowerCase());
  if (!w) return '';
  if (['m2', 'm²', 'sqm'].includes(w) || w.startsWith('sq')) return 'M2';
  if (['l/m', 'lm', 'linm', 'm', 'mtr', 'mtrs', 'metre', 'metres', 'meter', 'meters'].includes(w)) return 'LM';
  if (['no', 'nos', 'ea', 'each', 'pc', 'pcs', 'piece', 'pieces', 'off', 'x', '×',
    'clip', 'clips', 'screw', 'screws', 'zip', 'zips'].includes(w)) return 'EA';
  if (['sheet', 'sht', 'length', 'lgth'].some(p => w.startsWith(p))) return 'SHT';
  if (w.startsWith('roll')) return 'ROLL';
  if (['box', 'bx'].some(p => w.startsWith(p))) return 'BOX';
  if (['pack', 'pkt', 'pk', 'bag'].some(p => w.startsWith(p))) return 'PACK';
  return '';
}

export function _number(text) {
  const m = re.search(NUM, _s(text));
  if (!m) return null;
  return _tidy(_float(m.group().replaceAll(',', '')));
}

/** round(x, 3), an int when whole (JavaScript has one number type: the value is the same). */
export function _tidy(x) {
  if (x === null || x === undefined) return null;
  const v = pyRound(_float(typeof x === 'boolean' ? Number(x) : x), 3);
  return v === 0 ? 0 : v;
}

/** A cut length: "5500" is millimetres, "0.700", "6.5" or a bare "6" is metres.
 * CUT_TOKEN only matches a bare length as three to five digits (millimetres) or as one
 * or two digits in front of "m" ("3 @ 6 m"), so under 100 is always metres. */
export function _mm(text) {
  const value = _float(text);
  return text.includes('.') || value < 100 ? pyRound(value * 1000) : Math.trunc(value);
}

/** The length in "2 x 6.5m" / "2 x 6500mm". */
export function _x_mm(text) {
  const value = _float(re.search(String.raw`\d+(?:\.\d+)?`, text).group());
  return text.toLowerCase().includes('mm') ? Math.trunc(value) : pyRound(value * 1000);
}

// --------------------------------------------------------------------------
// What a line is: material, colour, profile, sizes, kind of product
// --------------------------------------------------------------------------

export const MATERIALS = [
  [String.raw`colou?rbond|colorond|\bc\s?/?\s?b\b`, 'Colorbond'],
  [String.raw`zincalume|zinc\s*alume|\bzinc\b|\bz\s?/\s?a\b|\bza\b`, 'Zincalume'],
  [String.raw`galvani[sz]ed|\bgalv\b|\bgal\b|\bglav\b`, 'Galvanised'],
  [String.raw`alumin(?:i)?um|\bali\b|\balu\b`, 'Aluminium'],
  [String.raw`\bcopper\b`, 'Copper'],
  [String.raw`stainless`, 'Stainless steel'],
];

// Colorbond colours, current and older ones still asked for.
export const COLOURS = [
  'Surfmist', 'Evening Haze', 'Shale Grey', 'Dune', 'Paperbark', 'Classic Cream', 'Southerly',
  'Windspray', 'Blue Gum', 'Wallaby', 'Gully', 'Jasper', 'Basalt', 'Woodland Grey', 'Ironstone',
  'Terrain', 'Manor Red', 'Mangrove', 'Pale Eucalypt', 'Cottage Green', 'Deep Ocean', 'Monument',
  'Night Sky', 'Dover White', 'Sand Bank', 'Wilderness', 'Headland', 'Riversand', 'Merino',
  'Beige', 'Hawthorn Green', 'Loft', 'Ghost', 'Wheatfield', 'Surf Mist', 'Bushland', 'Plantation',
];
const _COLOUR_NAMES = { 'Surf Mist': 'Surfmist', 'Sand Bank': 'Sandbank', 'Blue Gum': 'Bluegum' };
export const _COLOUR_RX = sortByKey(COLOURS, c => _len(c), true).map(c => [
  re.compile(String.raw`\b` + pySplit(c.toLowerCase()).map(re.escape).join(String.raw`\s*`) + String.raw`\b`),
  _hasOwn(_COLOUR_NAMES, c) ? _COLOUR_NAMES[c] : c,
]);

export const PROFILES = [
  [String.raw`custom\s*orb|corrugated|corodek|\bcorro\b`, 'Corrugated'],
  [String.raw`trim\s*-?\s*dek|trimdek|\b5\s*-?\s*rib\b`, 'Trimdek'],
  // Klip-Lok, Kliplok, Clip Lock, Clip-Lok, Cliplok
  [String.raw`klip\s*-?\s*lok|clip\s*-?\s*lo(?:c?k)`, 'Klip-Lok'],
  [String.raw`spandek`, 'Spandek'],
  [String.raw`longline`, 'Longline'],
  [String.raw`\bquad\b`, 'Quad'],
  [String.raw`half\s*round`, 'Half Round'],
  [String.raw`square\s*-?\s*line|squareline`, 'Square Line'],
  [String.raw`\bogee\b`, 'Ogee'],
];

// Kinds of product, most specific first. The kind groups a line with the item whose
// details it takes (see _family).
export const PRODUCTS = [
  ['stop end', String.raw`stop\s*-?\s*ends?`],
  ['spring clip', String.raw`spring\s*clips?`],
  // "Klip-Lok Clips  1361 Nos" are the clips the sheets are fixed with, not Klip-Lok sheets
  ['roof clip', String.raw`(?:klip|clip)\s*-?\s*lo(?:c?k)\s*clips?\b|\bclips?\s+(?:for\s+)?(?:klip|clip)\s*-?\s*lo(?:c?k)\b`],
  ['over strap', String.raw`over\s*straps?`],
  ['bracket', String.raw`brackets?`],
  ['corner', String.raw`corners?|\bangles?\b`],
  // "Battens Zips" are the batten screws, not battens
  ['screw', String.raw`screws?|\bteks?\b|\bzips?\b`],
  ['rivet', String.raw`rivets?`],
  ['sisalation', String.raw`sisalation|sisolation|sarking|anticon|\bfoil\b|insulation\s*blanket`],
  ['batten', String.raw`battens?`],
  ['rainhead', String.raw`rain\s*heads?`],
  ['sump', String.raw`\bsumps?\b`],
  ['pop', String.raw`\bpops?\b|outlets?|nozzles?`],
  ['whirlybird', String.raw`whirly\s*-?\s*birds?|roof\s*vents?|ventilators?`],
  ['downpipe', String.raw`down\s*pipes?|\bdps?\b`],
  ['gutter', String.raw`gutter(?:s|ing)?|\beaves\b`],
  ['fascia', String.raw`fascias?`],
  ['hip', String.raw`\bhips?\b`],
  ['ridge', String.raw`\bridges?\b|roll\s*top`],
  ['valley', String.raw`valleys?`],
  ['barge', String.raw`\bbarges?\b|\brakes?\b|\bverges?\b`],
  ['flashing', String.raw`flashings?|\baprons?\b|cappings?|parapet|soakers?|\bcaps?\b`],
  // "MET-LOK .42 CB" is what Metfold's roof reports call the Klip-Lok sheet in the cutting list
  ['roof sheet', String.raw`roof(?:ing)?\s*sheets?|\bsheets?\b|sheeting|corrugated|custom\s*orb|mini\s*orb|corodek`
    + String.raw`|trim\s*-?\s*dek|\b5\s*-?\s*rib\b|klip\s*-?\s*lok|clip\s*-?\s*lo(?:c?k)|met\s*-?\s*lok|spandek`
    + String.raw`|longline|metrib`],
];
export const _PRODUCT_RX = PRODUCTS.map(([name, rx]) => [name, re.compile(rx, re.I)]);
export const COUNTED = new Set(['stop end', 'spring clip', 'roof clip', 'over strap', 'bracket', 'corner', 'screw',
  'rivet', 'rainhead', 'sump', 'pop', 'whirlybird']);
// Sold by the piece in a stock length: "6 x downpipe 3.0m" is six downpipes, not 18 m.
export const PIECE_FAMILIES = new Set(['downpipe', 'batten']);

export function _product(text) {
  for (const [name, rx] of _PRODUCT_RX) {
    if (rx.search(text)) return name;
  }
  return '';
}

/** The item a line belongs to, for passing details on: a stop end belongs to the
 * gutter, a barge to the flashings, a roofing screw to the roof sheets. */
export function _family(product, text) {
  const low = _s(text).toLowerCase();
  if (['stop end', 'spring clip', 'over strap', 'bracket'].includes(product)) return 'gutter';
  if (product === 'corner') return low.includes('fascia') ? 'fascia' : 'gutter';
  if (product === 'screw') return low.includes('batten') ? 'batten' : 'roof sheet';
  if (['hip', 'ridge', 'valley', 'barge', 'flashing'].includes(product)) return 'flashing';
  if (['rainhead', 'sump', 'pop'].includes(product)) return 'downpipe';
  return product;
}

// What an accessory takes from its item. The items themselves take everything the
// document says about their kind.
export const INHERIT = {
  gutter: ['colour', 'material', 'profile'],
  fascia: ['colour', 'material'],
  flashing: ['colour', 'material', 'thickness'],
  'roof sheet': ['colour'],
};
export const MAIN_FIELDS = ['colour', 'material', 'thickness', 'profile'];
// A colour or material given for the whole document ("Colour: Monument") fills these.
// A whirlybird is Colorbond in the roof's colour (VESP30DW for a Dover White roof).
export const GLOBAL_FAMILIES = new Set(['gutter', 'fascia', 'flashing', 'roof sheet', 'downpipe', 'whirlybird']);
// A downpipe size a report gives once ("Downpipes: Considered 100x50mm Downpipes") is
// passed to these: a 100x50 downpipe takes a 100x50 pop, not a 100 round one.
export const SIZED = new Set(['downpipe', 'pop']);
// "100x50mm", "100 x 75" (not "40mm X 7.5M", a batten and its stock length)
export const SIZE = re.compile(String.raw`(?<![\d.])(\d{2,3})\s*(?:mm)?\s*[x×]\s*(\d{2,3})(?![\d.])\s*(?:mm)?`, re.I);
// a round downpipe: "90mm Round", "90 DIA", "Ø90"
export const ROUND_SIZE = re.compile(
  String.raw`(?<![\d.])(\d{2,3})\s*(?:mm)?\s*(?:dia(?:meter)?\b\.?|ø|round\b)|(?:ø|\bdia\b\.?)\s*(\d{2,3})(?![\d.])`, re.I);
// A box gutter's width and depth: "(500Wx200D)", "(300Wx100)MM", "600wide x 300deep". A
// report may give it once in its notes ("Box Gutter: Box Gutter (500Wx200D) as per Roof
// Plan") and call the item just "Box Gutter" on the cutting list; orders._improve works
// the girth out from it.
export const BOX_GUTTER = re.compile(String.raw`\bbox\s*-?\s*gutters?\b`, re.I);
export const BOX_SIZE = re.compile(String.raw`(?<![\d.])(\d{2,4})\s*(?:mm\s*)?(?:w|wide)\s*[x×]\s*(\d{2,4})(?![\d.])`, re.I);

/** Is a size all the numbers there are? "Considered 100x50mm Downpipes" yes,
 * "100x75 x 6" no (a count as well). */
export function _no_other_number(text) {
  return !re.search(String.raw`\d`, ROUND_SIZE.sub(' ', SIZE.sub(' ', text)));
}

/** Material, colour, profile, thickness, girth, folds, length and kind of product
 * written in `text`. "TBA" counts as not given. */
export function describe(text) {
  const low = ` ${_s(text).toLowerCase().replaceAll('tba', ' ')} `;
  const out = {};
  for (const [rx, name] of MATERIALS) {
    if (re.search(rx, low)) {
      out.material = name;
      break;
    }
  }
  for (const [rx, name] of _COLOUR_RX) {
    if (rx.search(low)) {
      out.colour = name;
      break;
    }
  }
  for (const [rx, name] of PROFILES) {
    if (re.search(rx, low)) {
      out.profile = name;
      break;
    }
  }
  let m = re.search(String.raw`(?<![\d.])0?\.(\d{2,3})\s*(?:mm|bmt)?(?![\d.])(?!\s*(?:m|mtrs?|metres?)\b)`, low);
  if (m) out.thickness = `0.${m.group(1)}`;
  m = (re.search(String.raw`\b(\d{2,4})\s*(?:mm)?\s*(?:girth|cut)\b(?!\s*(?:list|lengths?))`, low)
    || re.search(String.raw`\bgirth\s*(?:of\s*)?[:\-]?\s*(\d{2,4})`, low));
  if (m) out.girth_mm = _int(m.group(1));
  m = re.search(String.raw`\b(\d{1,2})\s*-?\s*(?:folds?|bends?)\b`, low) || re.search(String.raw`\s(\d{1,2})f\b`, low);
  if (m && _int(m.group(1)) > 0 && _int(m.group(1)) <= 12) out.folds = _int(m.group(1));
  const lengths = re.findall(String.raw`(?<![\d.x/])(\d{4,5})\s*mm\b`, low).map(mm => _int(mm));
  for (const v of re.findall(String.raw`(?<![\d./])(\d{1,2}(?:\.\d{1,3})?)\s*(?:m|mtrs?|metres?|meters?)(?![a-z0-9²])`, low)) {
    if (_float(v) >= 1 && _float(v) <= 20) lengths.push(pyRound(_float(v) * 1000));
  }
  m = re.search(String.raw`\b(?:l\s*=|length\s*[:=]?)\s*(\d{3,5})\b|\b(\d{3,5})\s*(?:mm\s*)?long\b`, low);
  if (m) lengths.push(_int(m.group(1) || m.group(2)));
  if (lengths.length) out.length_mm = maxBy(lengths);
  m = SIZE.search(low);
  if (m) {
    out.size = `${m.group(1)}x${m.group(2)}`;
  } else {
    m = ROUND_SIZE.search(low);
    if (m) out.size = `${m.group(1) || m.group(2)} round`;
  }
  const product = _product(low);
  if (product) out.product = product;
  return out;
}

// --------------------------------------------------------------------------
// Line shapes
// --------------------------------------------------------------------------

export const DATE = re.compile(String.raw`\b\d{1,2}\s*[/.\-]\s*\d{1,2}\s*[/.\-]\s*\d{2,4}\b`
  + String.raw`|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{2,4}\b`,
re.I);
export const MONEY = re.compile(String.raw`-?\$\s?\d[\d,]*(?:\.\d{1,2})?|\b\d[\d,]*\.\d{2}\s*(?:aud|inc|ex)\b`, re.I);
export const NOISE = re.compile(String.raw`\babn\b|\bacn\b|\S+@\S+\.\w|www\.|https?://|\bphone\b|\bph\b|\bmob(?:ile)?\b|\btel\b`
  + String.raw`|\bfax\b|\bemail\b|\bpage\s+\d+(?:\s*of\s*\d+)?|\bsub\s*-?\s*total\b|\bgst\b`
  + String.raw`|\btax\s+invoice\b|\bbsb\b|\bbank\b|\bterms\b|\bsubject\b|\bregards\b|\bthanks?\b`
  + String.raw`|\bthank you\b`, re.I);
export const PHONE = re.compile(String.raw`(?:\+?61\s?|\b0)[2-478](?:[\s-]?\d){8}\b`);
export const STREET = re.compile(String.raw`\b\d+[a-z]?\s+[A-Za-z][A-Za-z' ]*\b(?:st|street|rd|road|ave|avenue|crt|court|ct|dr|drive`
  + String.raw`|pl|place|lane|ln|way|cres|crescent|cr|blvd|boulevard|hwy|highway|pde|parade|tce`
  + String.raw`|terrace|cl|close|gr|grove|sq|square)\b`, re.I);
export const NOTE_WORDS = re.compile(String.raw`^(?:notes?\b|n\.?\s?b\.?\s|please\s+(?:note|call|ring|phone|contact)\b|comments?\b`
  + String.raw`|special\s+instructions?\b|instructions?\b|delivery\b|deliver\b|pitch\b|roof\s+pitch\b`
  + String.raw`|colou?rs?\s+(?:tba|to\s+be\s+(?:confirmed|advised))|call\s+\w+\s+(?:on|before)\b`
  + String.raw`|site\s+contact\b|gate\s+code\b|access\b)`, re.I);
// Rows under a price table that are not items
export const FOOTER = re.compile(String.raw`^\s*(?:sub\s*-?\s*total|total|gst|balance|amount\s+(?:due|payable)|less\b|discount`
  + String.raw`|deposit|freight|delivery\s+(?:fee|charge)|crane)\b`, re.I);
// Headings that don't name a cut list's item and don't start a new one
export const NOT_A_LABEL = re.compile(String.raw`cutting\s*list|cut\s*list|continued|cont'?d|summary|schedule|page\b|materials?\s*list`,
  re.I);
// Headings of roof report pages that are pictures (the roof plan, flashing and sheet cutting
// drawings). Their labels ("90 DIA POP.", "R 1/8100") repeat the summary and cutting list.
export const DRAWING_PAGE = re.compile(String.raw`^(?:roof\s*image|flashing\s*drawing|block\s*cutting\s*drawing|plan\s*report)\b`, re.I);

// "44/5500", "2@0.700", "3 @ 6.1m"
export const CUT_TOKEN = re.compile(String.raw`(?<![\d/.])(\d{1,4})\s*(?:/|@)\s*(\d{3,5}|\d{1,2}\.\d{1,3}|\d{1,2}(?=\s*m\b))`
  + String.raw`(?:\s*(?:mm|m)\b)?(?![\d/])`);
// "2 x 6.5m", "3 x 4200mm" on a line of their own, under a heading
export const X_CUT = re.compile(String.raw`(?<![\d.x])(\d{1,4})\s*[x×]\s*(\d{1,2}(?:\.\d{1,3})?\s*(?:m|mtrs?|metres?)|\d{3,5}\s*mm)`
  + String.raw`(?![a-z0-9])`, re.I);
export const X_ONLY = re.compile(String.raw`^(?:\s*\d{1,4}\s*[x×]\s*(?:\d{1,2}(?:\.\d{1,3})?\s*(?:m|mtrs?|metres?)|\d{3,5}\s*mm)\s*[,;]?)+\s*$`,
  re.I);
export const TOTAL_LINE = re.compile(String.raw`^(?:total|tot\.?)\b[^0-9]*?(` + NUM + String.raw`)\s*(?:lm|l/m|m|mtrs?|metres?)?\b`, re.I);
// "Total 110.00" with nothing after it is the price of the job, not the metres in a cut
// list; a metres total is written "265.4", "46.7 m" or with a dollar sign MONEY takes out.
export const _MONEY_END = re.compile(String.raw`\d[\d,]*\.\d{2}\s*$`);

/** The row under a cutting list's item: its cut lengths ("10/6200, 14/5870,",
 * "10/7700(600wx150d),") and the metres they add up to if printed ("324.04m").
 * [[], null] when the row says anything more. */
export function _cut_row(text) {
  const found = CUT_TOKEN.finditer(text);
  let rest = re.sub(String.raw`\([^)]*\)`, ' ', CUT_TOKEN.sub(' ', text));
  const m = re.search(String.raw`(` + NUM + String.raw`)\s*(?:lm|l/m|m|mtrs?)\.?\s*$`, rest, re.I);
  const total = m ? _number(m.group(1)) : null;
  if (m) rest = rest.slice(0, m.start());
  if (!found.length || re.sub(String.raw`[\s,.;]`, '', rest)) return [[], null];
  const cuts = found.map(c => [_int(c.group(1)), _mm(c.group(2))]);
  return [cuts.filter(([n, mm]) => n > 0 && mm >= 100), total];
}

// a tuple key of `covered`: ("all", product)
const _allKey = product => `all\u0000${product}`;

/** Is a summary figure ("Gutter  73.40 m") the metres of an item on the cutting list? */
export function _covered(line, covered) {
  const qty = _floatOrNull(line.quantity);
  if (qty === null) return false;
  const totals = [...(covered.get(line._family || line.product) || []), ...(covered.get(_allKey(line.product)) || [])];
  return totals.some(t => Math.abs(qty - t) <= Math.max(0.05, t * 0.01));
}

// sizes and fold talk, which a summary and its cutting list word differently
export const _SIZE_WORDS = new Set(['wide', 'deep', 'high', 'long', 'mm', 'x', 'girth', 'cut', 'bend', 'bends', 'fold',
  'folds', 'tba']);

export function _plain_words(text) {
  return new Set(re.findall('[a-z]+', _s(text).toLowerCase()).filter(w => !_SIZE_WORDS.has(w)));
}

/** Is a summary figure one part of an item on the cutting list? A report sums a box
 * gutter by size ("Box Gutter 600wide x 300deep  12.00 m", "300wide x 150deep  2.60 m")
 * and cuts it as one ("Box gutter 600 Cut 4 bend - 2/6000, 1/2600"). Only when the
 * summary names nothing the cut list doesn't: a "Box Gutter Board" is its own item. */
export function _part_covered(line, parts) {
  const qty = _floatOrNull(line.quantity);
  if (qty === null) return false;
  const family = line._family || line.product;
  const words = _plain_words(line.description);
  return parts.some(([fam, label, groups]) => fam === family && words.size && [...words].every(w => label.has(w))
    && groups.some(g => Math.abs(qty - g) <= Math.max(0.05, g * 0.01)));
}
export const COUNT_WORDS = re.compile(String.raw`\b(?:sheets?|pieces|pcs|lengths?|no\.?|qty|items?)\b`, re.I);
export const LABELLED = re.compile(String.raw`^([A-Za-z][A-Za-z0-9 /&().'+-]{0,48}?)\s*[:=]\s*(.+)$`);
// "1x Whirlybird as per Plans & elevations", "2 No. Rain heads" (not "100x50mm Downpipe Pops")
export const NOTED_COUNT = re.compile(String.raw`^(\d{1,3})\s*(?:x|×|no\.?'?s?|nos|off|pcs?)\.?(?:\s+(.*))?$`, re.I);
export const MEASURE = re.compile(String.raw`^(` + NUM + String.raw`)\s*(` + TRAIL_UNIT + ')' + UNIT_END + String.raw`\.?\s*(.*)$`, re.I);
export const QTY_LABEL = re.compile(String.raw`^(?P<d>.*?[A-Za-z].*?)\s*[-,]?\s*(?:qty|quantity|qnty)\.?\s*[:=]?\s*(?P<q>` + NUM + ')'
  + String.raw`\s*(?:(?P<u>` + UNIT_WORD + ')' + UNIT_END + String.raw`\.?)?\s*$`, re.I);

export const STRONG_LEADING = re.compile(
  String.raw`^(?:qty\.?\s*:?\s*)?(?P<q>` + NUM + String.raw`)\s*(?P<u>x|×|` + UNIT_WORD + ')' + UNIT_END + String.raw`\.?\s*(?:x|×|of)?\s*[-–:]?\s*`
  + String.raw`(?P<d>(?=.*[A-Za-z])[A-Za-z0-9(].*)$`, re.I);
export const TRAILING = re.compile(
  String.raw`^(?P<d>.*?[A-Za-z].*?)\s*(?:[-–:=@(]|qty\.?:?|x|×)?\s*(?P<q>` + NUM + String.raw`)\s*(?P<u>` + TRAIL_UNIT + ')' + UNIT_END + String.raw`\.?\)?\s*$`,
  re.I);
export const TRAILING_TIMES = re.compile(String.raw`^(?P<d>.*[A-Za-z%)\]])\s*(?:x|×|qty\.?:?|-|–)\s*(?P<q>\d{1,3}(?:,\d{3})+|\d{1,5})`
  + String.raw`\s*(?:off|pcs?|no\.?|nos)?\.?$`, re.I);
export const TRAILING_BARE = re.compile(String.raw`^(?P<d>[A-Za-z].*[A-Za-z)])\s+(?P<q>\d{1,3}(?:,\d{3})+|\d{1,5})$`);
export const WEAK_LEADING = re.compile(String.raw`^(?P<q>\d{1,3}(?:,\d{3})+|\d{1,5})\s+(?![x×]\s*\d)(?P<d>[A-Za-z].*)$`);

export function _clean(text) {
  text = DATE.sub(' ', text);
  text = MONEY.sub(' ', text);
  text = re.sub(String.raw`^[-–—•·*>]+\s+`, '', pyStrip(text)); // bullets
  text = re.sub(String.raw`^\(?\d{1,2}[.)]\s+(?=\S)`, '', text); // "1. ", "2) " numbering
  return pyStrip(re.sub(String.raw`\s+`, ' ', text), ' \t|•·*');
}

/** Pieces of a lined-up text line separated by 2+ spaces, with their columns
 * ([start, end, text], positions in characters as Python counts them). */
export function _layout_cells(line) {
  return re.finditer(String.raw`\S+(?:\s\S+)*`, line).map(m => [_cpIndex(line, m.start()), _cpIndex(line, m.end()), m.group()]);
}

export function _layout_words(line) {
  return re.finditer(String.raw`\S+`, line).map(m => [_cpIndex(line, m.start()), _cpIndex(line, m.end()), m.group()]);
}

// "73.40 m", "6.00 EA", "2200 Nos" at the end of a cell
export const _FIGURE_END = re.compile(String.raw`(?:` + NUM + String.raw`)\s*(?:` + TRAIL_UNIT + ')' + UNIT_END + String.raw`\.?$`, re.I);

/** The "item figure" pieces of a summary printed in two columns ("Gutter  73.40 m
 * Stop End Left  6.00 EA"), or [] when the row isn't one: every piece must start with
 * a word and end with a figure and its unit. */
export function _column_pairs(cells) {
  const pieces = [];
  let cur = [];
  for (const [, , cell] of cells) {
    cur.push(cell);
    if (_FIGURE_END.search(cell)) {
      pieces.push(cur.join(' '));
      cur = [];
    }
  }
  if (cur.length || pieces.length < 2 || !pieces.every(p => re.match('[A-Za-z]', p))) return [];
  return pieces;
}

// A figure alone in a summary table's cell: "73.40 m", "6.00 EA", "2200 Nos", "105 Qty"
export const _FIGURE = re.compile(String.raw`^(` + NUM + String.raw`)\s*(` + TRAIL_UNIT + '|qty)' + UNIT_END + String.raw`\.?$`, re.I);

/** A roof report's summary table ("Gutter | 73.40 m | Stop End Left | 6.00 EA") as
 * "item figure" pieces, or [] when the table isn't one. A cell repeated across merged
 * columns counts once; a label with no figure after it (the roof pitch) is left out.
 * A label too long for its cell can wrap onto a row of its own ("Standard Rafter" then
 * "Brackets", with "128 Nos" drawn down beside both): words alone in a row, each under
 * a label of the row above whose figure's cell reaches down into this row (null, from
 * _table_rows), are the end of that label. A label with an empty figure cell of its
 * own is another item, and is left out like the pitch. */
export function _summary_pairs(rows) {
  let pieces = [];
  let seen = 0;
  let above = new Map(); // above: label column -> [piece, figure column]
  for (const row of rows) {
    const cells = [];
    row.forEach((c, i) => {
      if (truthy(c) && (!cells.length || cells.at(-1)[1] !== c)) cells.push([i, c]);
    });
    if (cells.length && cells.every(([i, c]) => above.has(i) && !_FIGURE.match(c) && above.get(i)[1] < row.length
      && row[above.get(i)[1]] === null)) {
      for (const [i, c] of cells) pieces[above.get(i)[0]][0] += ` ${c}`;
      continue;
    }
    seen += cells.length;
    let label = '';
    let at = null;
    above = new Map();
    for (const [i, c] of cells) {
      const m = _FIGURE.match(c);
      if (!m) {
        label = c;
        at = i;
        continue;
      }
      if (re.search('[A-Za-z]{2}', label)) {
        const unit = m.group(2).toLowerCase() === 'qty' ? 'EA' : m.group(2);
        above.set(at, [pieces.length, i]);
        pieces.push([label, `${m.group(1)} ${unit}`]);
      }
      label = '';
    }
  }
  pieces = pieces.map(([label, figure]) => `${label} ${figure}`);
  return pieces.length >= 3 && 2 * pieces.length >= 0.6 * seen ? pieces : [];
}

// --------------------------------------------------------------------------
// Tables: which column is which
// --------------------------------------------------------------------------

export const COLUMN_ROLES = [
  ['code', String.raw`(?:item\s*|product\s*|stock\s*)?code|part\s*(?:no\.?|number|#)|sku|inventory\s*id`],
  ['qty', String.raw`qty|qnty|quantity|quan\.?|pcs|pieces|no\.?\s*(?:of\s*)?(?:pieces|pcs|lengths|sheets)|count`],
  ['unit', String.raw`units?|uom|u/m|unit\s*of\s*measure`],
  ['length', String.raw`(?:cut\s*)?(?:length|len|lgth)s?`],
  ['girth', String.raw`girth|cut|width`],
  ['folds', String.raw`folds?|bends?`],
  ['colour', String.raw`colou?rs?|finish`],
  ['thickness', String.raw`thickness|bmt|gauge`],
  ['profile', String.raw`profile`],
  ['cuts', String.raw`cut\s*list|cutting\s*list|cuts|lengths\s*required`],
  ['total', String.raw`total\s*(?:lm|m|length|metres|meters)?|lm|lin\.?\s*m|lineal\s*(?:m|metres)|metres|meters`],
  ['desc', String.raw`description|desc\.?|items?(?:\s*description)?|products?(?:\s*description)?|details|particulars`
    + String.raw`|component|material\s*description`],
  ['material', String.raw`material`],
];
export const _ROLE_RX = COLUMN_ROLES.map(([role, rx]) => [role, re.compile(String.raw`^(?:` + rx + String.raw`)(?:\s*\((?P<unit>[^)]*)\))?\s*:?$`, re.I)]);
export const _IGNORE_COLUMN = re.compile(String.raw`price|amount|rate|cost|\$|gst|ext\b|subtotal|^#$|^item\s*no|^line$|^no\.?$`, re.I);

/** [role, unit hint] of a header cell; [null, ""] when it has none. */
export function _role(header) {
  const h = pyStrip(re.sub(String.raw`\s+`, ' ', _s(header)));
  if (!h || _IGNORE_COLUMN.search(h)) return [null, ''];
  for (const [role, rx] of _ROLE_RX) {
    const m = rx.match(h);
    if (m) return [role, m.group('unit') || ''];
  }
  return [null, ''];
}

/** Roles for a row of header cells, or null if it isn't an item table's header. */
export function _header_roles(cells) {
  const roles = cells.map(c => _role(c));
  const names = roles.map(([r]) => r).filter(r => r);
  const has_what = ['desc', 'code', 'material'].some(r => names.includes(r));
  const has_how_many = ['qty', 'total', 'cuts'].some(r => names.includes(r));
  if (names.length >= 2 && has_what && has_how_many) return roles;
  return null;
}

export function _clean_cell(c) {
  return pyStrip(re.sub(String.raw`\s+`, ' ', _s(c)));
}

// --------------------------------------------------------------------------
// The document
// --------------------------------------------------------------------------

export const FIELD_LABELS = {
  // "Report For Company:  SKY VIEW ROOFING" on the estimation reports
  customer: [String.raw`customer\s*name`, String.raw`client\s*name`, String.raw`report\s*for\s*company`, String.raw`report\s*for`,
    String.raw`prepared\s*for`, 'customer', 'client', String.raw`company(?:\s*name)?`,
    'builder', String.raw`bill\s*to`, String.raw`account\s*name`, 'attention', 'attn', 'from'],
  site_address: [String.raw`site\s*address`, String.raw`job\s*address`, String.raw`project\s*address`, String.raw`property\s*address`,
    String.raw`delivery\s*address`, String.raw`deliver\s*to`, String.raw`job\s*site`, 'site', 'address'],
  reference: [String.raw`(?:our\s+|your\s+)?p\.?\s?o\.?(?:\s*(?:number|no\.?|#))?`,
    String.raw`(?:our\s+|your\s+)?purchase\s*order(?:\s*(?:number|no\.?|#))?`,
    String.raw`(?:our\s+|your\s+)?order\s*(?:number|no\.?|#)`, String.raw`job\s*(?:number|no\.?|#|ref)`,
    String.raw`quote\s*(?:number|no\.?|#|ref)`, String.raw`(?:our\s+|your\s+)?ref(?:erence)?(?:\s*(?:number|no\.?|#))?`,
    'job'],
};
export const _FIELD_RX = Object.fromEntries(Object.entries(FIELD_LABELS).map(([f, labs]) => [f,
  labs.map(lab => re.compile(String.raw`^(?:` + lab + String.raw`)\s*(?:[:#]|\s-\s)\s*(?P<v>.+)$`, re.I))]));
export const _FIELD_ONLY = Object.fromEntries(Object.entries(FIELD_LABELS).map(([f, labs]) => [f,
  labs.map(lab => re.compile(String.raw`^(?:` + lab + String.raw`)\s*:$`, re.I))]));
// Labels written with no colon at all ("Site Address 9 KINGSTON BOULEVARD", "Delivery Address
// 78 Verday Boulevard, Tarneit"): only these, and only with an address after them
export const _BARE_LABELS = {
  site_address: [String.raw`site\s*address`, String.raw`job\s*address`, String.raw`project\s*address`, String.raw`property\s*address`,
    String.raw`delivery\s*address`],
};
export const _FIELD_BARE = Object.fromEntries(Object.entries(_BARE_LABELS).map(([f, labs]) => [f,
  labs.map(lab => [FIELD_LABELS[f].indexOf(lab), re.compile(String.raw`^(?:` + lab + String.raw`)\s+(?P<v>.+)$`, re.I)])]));
export const _ADDRESS_START = re.compile(String.raw`^(?:lot|unit|shop|factory|level)\b|^\d`, re.I);
// the next label on the same line ends a value ("JMP Roofing & Plumbing Pty Ltd SO NUMBER",
// "21 DARRYN STREET, SUNBURY, VIC, 3429 DELIVERY TIME")
export const _NEXT_LABEL = re.compile(String.raw`\s+(?:(?:SO|PO|QT|JOB)\s*(?:NUMBER|NO\.?|#)|DELIVERY\s+(?:DATE|TIME)|DISPATCH\b`
  + String.raw`|(?:Ph|Phone|Mob|Mobile|Tel|E-?mail|Date|Contact|Account)\s*:)`, re.I);
// the suburb on the line under a site address ("HOPPERS CROSSING", "Tarneit VIC 3029")
export const _SUBURB = re.compile(String.raw`^[A-Za-z][A-Za-z' .-]{2,40}?(?:,?\s+(?:VIC|NSW|QLD|SA|WA|TAS|NT|ACT))?(?:,?\s+\d{4})?$`);

// A value that is only another label ("Customer:  Email:") is not a value.
export const _JUST_A_LABEL = re.compile(String.raw`^(?:e-?mail(?:\s*address)?|phone|ph|mobile|mob|tel|fax|date|address|abn|acn|name`
  + String.raw`|attention|attn|contact(?:\s*name)?|details|site|job|ref(?:erence)?|p\.?\s?o\.?`
  + String.raw`|order|quote|company|customer|client|n/?a|tba|none)\b\s*:?$`, re.I);

export function _field_value(field, value) {
  let v = re.sub(String.raw`<[^>]*>|\S+@\S+`, ' ', value);
  v = pyStrip(_NEXT_LABEL.split(re.sub(String.raw`\s+`, ' ', v), 1)[0], ' ,;:-');
  if (!v || _len(v) > 120 || _JUST_A_LABEL.match(v)) return '';
  if (field === 'reference') {
    const m = re.match(String.raw`[A-Za-z0-9][\w\-/.]*`, v);
    return m && re.search(String.raw`\d`, m.group()) ? m.group() : '';
  }
  if (field === 'customer') return re.search('[A-Za-z]{2}', v) && !STREET.search(v) ? _cpSlice(v, 0, 80) : '';
  return re.search('[A-Za-z]{2}', v) ? v : '';
}

export class _Doc {
  constructor(catalogue = null) {
    this.catalogue = catalogue;
    this.found = Object.fromEntries(Object.keys(FIELD_LABELS).map(f => [f, []])); // [priority, order, value]
    this.notes = [];
    this.items = [];
    this.areas = [];
    this.noted = []; // [label, count] of things only the notes may count
    this.spec = new Map();
    this.pending_label = ''; // a heading naming the cut list below it
    this.section = ''; // a heading that doesn't ("Front elevation")
    this.open_cut = null; // the cut list more cut lengths belong to
    this.carry = false; // at the top of a new page: a cut list may continue
    this.drawing = false; // the rest of this page is a drawing, not lines to quote
    this.table_line = null; // the last item read from a table, for the cut lengths under it
    this.address_read = false; // the line before was a site address: its suburb may follow
    this.address_more = null; // [priority, text so far, lines left] of an address not finished yet
    this.order = 0;
  }

  new_page() {
    this.carry = this.open_cut !== null;
    this.drawing = false;
    this.address_more = null;
  }

  // -- header fields ------------------------------------------------------
  _fields(cells) {
    const texts = cells.map(c => c[2]);
    let hit = false;
    this.address_read = false;
    for (let i = 0; i < texts.length; i++) {
      const cell = texts[i];
      for (const [field, patterns] of Object.entries(_FIELD_RX)) {
        for (let prio = 0; prio < patterns.length; prio++) {
          const m = patterns[prio].match(cell);
          let value = m ? m.group('v') : null;
          if (value === null && i + 1 < texts.length && _FIELD_ONLY[field][prio].match(cell)) value = texts[i + 1];
          if (value === null) continue;
          const v = _field_value(field, value);
          if (v) {
            this.order += 1;
            this.found[field].push([prio, this.order, v]);
            this.address_read = field === 'site_address';
            hit = true;
          }
          break;
        }
      }
      for (const [field, patterns] of Object.entries(_FIELD_BARE)) {
        for (const [prio, rx] of patterns) {
          const m = rx.match(cell);
          const v = m ? _field_value(field, m.group('v')) : '';
          if (v && (STREET.search(v) || _ADDRESS_START.match(v))) {
            this.order += 1;
            this.found[field].push([prio, this.order, v]);
            this.address_read = field === 'site_address';
            hit = true;
            break;
          }
          if (v && i === 0 && texts.length === 1 && !hit) {
            // "Site Address BACCHUS MARSH GRAMMAR": a place first, its street and
            // suburb on the lines under it (_address_more)
            this.address_more = [prio, v, 3];
            hit = true;
            break;
          }
        }
      }
    }
    return hit;
  }

  /** The lines under a site address that started with a place name: "WOODLEA CAMPUS
   * 111 FRONTIER", "AVENUE, AINTREE 3336 (North wing)". Taken until the address has
   * its street or postcode, for three lines at most; a line that looks like anything
   * else ends it and is read as usual. */
  _address_more(text) {
    if (!this.address_more) return false;
    let [prio, value, left] = this.address_more; // eslint-disable-line prefer-const
    this.address_more = null;
    if (text.includes(':') || _len(text) > 60 || _product(text) || NOISE.search(text) || PHONE.search(text)) return false;
    value = `${value} ${text}`;
    const postcode = re.search(String.raw`\b\d{4}\b`, text);
    if (postcode || STREET.search(value)) {
      this.order += 1;
      this.found.site_address.push([prio, this.order, value]);
      // a street with no suburb yet: the suburb may be on the next line (_suburb)
      this.address_read = !postcode;
      return true;
    }
    if (left > 1) {
      this.address_more = [prio, value, left - 1];
      return true;
    }
    return false;
  }

  /** The suburb on the line under a site address is part of it: "9 KINGSTON
   * BOULEVARD" then "HOPPERS CROSSING". */
  _suburb(cells, text) {
    if (!this.address_read || cells.length !== 1 || !_SUBURB.match(text) || _product(text)) return false;
    const entries = this.found.site_address;
    const last = maxBy([...entries.keys()], k => entries[k][1]);
    const [prio, order, v] = entries[last];
    entries[last] = [prio, order, `${v}, ${text}`];
    this.address_read = false;
    return true;
  }

  // -- lines --------------------------------------------------------------
  /** Does the text name something this business sells? Keeps addresses, names
   * and chatter off the quote. */
  _known(text) {
    if (_product(text)) return true;
    const cat = this.catalogue;
    if (cat === null || cat === undefined) return true;
    if (truthy(cat.codes_in(text))) return true;
    const words = tokens(text).filter(t => isAlpha(t) && _len(t) > 2);
    if (words.some(t => _in(cat.post, t) || truthy(cat._prefix_matches(t)))) return true;
    const have = new Set(words);
    return cat.synonyms.some(syn => [...(Array.isArray(syn) ? syn[0] : syn.say)].every(w => have.has(w)));
  }

  _add(description, qty = null, unit = '', {
    extra = '', length_mm = null, cuts = null, total = null, girth = null, folds = null, source = 'text',
    confidence = 'medium', label = null,
  } = {}) {
    description = pyStrip(re.sub(String.raw`\s+`, ' ', _s(description)), ' -–:,;');
    const attrs = describe(`${description} ${extra}`);
    const product = _hasOwn(attrs, 'product') ? attrs.product : '';
    const family = _family(product, description);
    const line = {
      description,
      product,
      material: _hasOwn(attrs, 'material') ? attrs.material : '',
      colour: _hasOwn(attrs, 'colour') ? attrs.colour : '',
      profile: _hasOwn(attrs, 'profile') ? attrs.profile : '',
      thickness: _hasOwn(attrs, 'thickness') ? attrs.thickness : '',
      length_mm: null,
      girth_mm: truthy(girth) ? girth : (attrs.girth_mm ?? null),
      folds: truthy(folds) ? folds : (attrs.folds ?? null),
      pieces: null,
      cut_lengths: '',
      quantity: _tidy(qty),
      unit: unit || '',
      confidence: qty !== null || truthy(cuts) ? confidence : 'low',
      inherited: [],
      _family: family,
      _source: source,
      _label: label,
      _cuts: [...(cuts || [])],
      _total: total,
    };
    const length = truthy(length_mm) ? length_mm : (attrs.length_mm ?? null);
    // pieces x length of something sold by the metre is a cutting list: 12 sheets at
    // 6500 = 12/6500, 78 LM. Downpipes and battens stay pieces with their length.
    const by_length = !COUNTED.has(product) && !PIECE_FAMILIES.has(family);
    if (!line._cuts.length && by_length && truthy(qty) && truthy(length) && length >= 100
      && ['', 'EA', 'SHT'].includes(unit) && Number.isInteger(_float(qty))) {
      line._cuts = [[Math.trunc(qty), Math.trunc(length)]];
    } else if (!line._cuts.length) {
      line.length_mm = length;
      if (!unit) line.unit = COUNTED.has(product) || qty === null || Number.isInteger(_float(qty)) ? 'EA' : 'LM';
    }
    this.items.push(line);
    return line;
  }

  /** A line that isn't part of a cut list: it ends the one above. */
  _item(...args) {
    const line = this._add(...args);
    this.open_cut = null;
    this.pending_label = '';
    this.carry = false;
    return line;
  }

  _area(label, qty, unit_text) {
    this.areas.push([label, qty, unit_text]);
  }

  _cut_line(text, x_form = false) {
    let found;
    let cuts;
    if (x_form) {
      found = X_CUT.finditer(text);
      cuts = found.map(m => [_int(m.group(1)), _x_mm(m.group(2))]);
    } else {
      found = CUT_TOKEN.finditer(text);
      cuts = found.map(m => [_int(m.group(1)), _mm(m.group(2))]);
    }
    cuts = cuts.filter(([n, mm]) => n > 0 && mm >= 100);
    if (!cuts.length) return false;
    let label = pyStrip(text.slice(0, found[0].start()), ' -–:,;=');
    const after = text.slice(found.at(-1).end());
    const m = (re.search(String.raw`(?:total|tot\.?)\s*(?:lm|m)?\s*[:=]?\s*(` + NUM + ')', after, re.I)
      || re.search(String.raw`=\s*(` + NUM + ')', after)
      || re.search('(' + NUM + String.raw`)\s*(?:lm|l/m|m|mtrs?|metres?)\s*$`, after, re.I)
      || re.match(String.raw`^\s*(` + NUM + String.raw`)\s*$`, after));
    const total = m && !_MONEY_END.search(after) ? _number(m.group(1)) : null;
    if (!label && this.open_cut !== null) {
      this.open_cut._cuts.push(...cuts);
      if (total !== null) this.open_cut._total = total;
      this.carry = false;
      return true;
    }
    if (!label) label = this.pending_label || (this.section ? `Cut list (${this.section})` : 'Cut list');
    const placeholder = label.startsWith('Cut list');
    const line = this._add(label, null, 'LM', {
      cuts, total, source: 'cutlist', confidence: placeholder ? 'low' : 'high', label,
    });
    this.open_cut = line;
    this.pending_label = '';
    this.carry = false;
    return true;
  }

  /** "Gutter: Colorbond Quad 115 Colour: NIGHTSKY" -> ["gutter", {...}], or null. */
  _spec(label, rest) {
    const low = pyStrip(label.toLowerCase());
    let family;
    if (re.match(String.raw`^(?:colou?rs?|finish|material)$`, low)) {
      family = '*';
    } else if (re.match(String.raw`^(?:roof(?:ing)?|roof\s*cladding|cladding|roof\s*sheets?)$`, low)) {
      family = 'roof sheet';
    } else {
      const product = _product(label);
      if (!product) return null;
      family = _family(product, label);
    }
    let keep = ['material', 'colour', 'profile', 'thickness', 'length_mm'];
    // "Downpipes: Considered 100x50mm Downpipes", "Pops: 90mm Round" (but not
    // "Downpipe: 100x75 x 6", a count)
    if (family === 'downpipe' && _no_other_number(rest)) keep = [...keep, 'size'];
    const attrs = {};
    for (const [k, v] of Object.entries(describe(`${label} ${rest}`))) {
      if (keep.includes(k)) attrs[k] = v;
    }
    if (!Object.keys(attrs).length) return null;
    return [family, attrs];
  }

  /** One line of text. `summary`: it is a figure from a report's summary table. */
  line(text, raw = null, summary = false) {
    raw = pyStrip(re.sub(String.raw`\s+`, ' ', raw || text));
    let m = TOTAL_LINE.match(text);
    if (m) {
      // "Total 46.7 m" ends a cut list; "Total sheets: 20" is a count, not metres
      if (this.open_cut !== null && this.open_cut._total === null
        && !COUNT_WORDS.search(text) && !_MONEY_END.search(text)) {
        this.open_cut._total = _number(m.group(1));
      }
      return;
    }
    if (NOTE_WORDS.match(text)) {
      // "Note: COLOUR: Monument" (the 9 Kingston Boulevard report's layout): the notes
      // heading and the document's colour on one line. The colour still counts;
      // without it every line would be quoted in the default colour.
      const rest = re.match(String.raw`^notes?\s*[:\-]\s*(\S.*)$`, text, re.I);
      const spec = rest ? LABELLED.match(rest.group(1)) : null;
      if (spec && this._spec(pyStrip(spec.group(1)), pyStrip(spec.group(2)))) {
        this.line(rest.group(1), raw, summary);
        return;
      }
      if (!re.fullmatch(String.raw`(?:notes?|comments?)\s*:?`, text, re.I)) this.notes.push(raw); // just the heading
      this.open_cut = null;
      return;
    }
    if (CUT_TOKEN.search(text) && this._cut_line(text)) return;
    if (X_ONLY.match(text) && (this.open_cut !== null || this.pending_label || this.section)
      && this._cut_line(text, true)) return;
    if (NOISE.search(text) || PHONE.search(text)) return;

    m = QTY_LABEL.match(text);
    if (m && this._known(m.group('d'))) {
      this._item(m.group('d'), _number(m.group('q')), _unit(m.group('u')));
      return;
    }

    m = LABELLED.match(text);
    if (m) {
      const label = pyStrip(m.group(1));
      const rest = pyStrip(m.group(2));
      const mm = MEASURE.match(rest);
      if (mm) {
        const qty = _number(mm.group(1));
        const unit = _unit(mm.group(2));
        if (re.search(String.raw`\barea\b`, label, re.I) || (unit === 'M2' && re.search(String.raw`\broof\b`, label, re.I))) {
          this._area(label, qty, mm.group(2));
          return;
        }
        if (this._known(label)) {
          this._item(label, qty, unit, { extra: mm.group(3), source: 'measured' });
        } else {
          this.notes.push(raw); // a figure the reader doesn't know, kept for the person
        }
        return;
      }
      const spec = this._spec(label, rest);
      const box = BOX_GUTTER.search(`${label} ${rest}`) ? BOX_SIZE.search(rest) : null;
      if (box) {
        // "Box Gutter: Box Gutter (500Wx200D) as per Roof Plan": the size of the box
        // gutter the cutting list names without one
        const have = _setdefault(this.spec, 'box gutter', {});
        if (!_hasOwn(have, 'box_size')) have.box_size = `${box.group(1)}x${box.group(2)}`;
      }
      // "Whirlybird: 1x Whirlybird as per elevation": a count the notes give. It is
      // quoted when nothing else in the document lists the item (result()); the
      // Croydon report gives its whirlybird only here.
      const count = NOTED_COUNT.match(rest);
      const noted = (count && COUNTED.has(_product(label))
        && ['', _product(label)].includes(_product(count.group(2) || '')));
      if (noted) this.noted.push([label, _number(count.group(1))]);
      if (spec || box || noted) {
        if (spec) {
          const [family, attrs] = spec;
          const have = _setdefault(this.spec, family, {});
          for (const [k, v] of Object.entries(attrs)) {
            if (!_hasOwn(have, k)) have[k] = v;
          }
        }
        this.notes.push(raw);
        this.open_cut = null;
        return;
      }
    }

    m = STRONG_LEADING.match(text);
    // "100 x 75 downpipe" is a size, not 100 of something
    const size = m && ['x', '×', 'X'].includes(m.group('u')) && startsDigit(m.group('d')) && (_number(m.group('q')) || 0) >= 50;
    if (m && !size && this._known(m.group('d'))) {
      this._item(m.group('d'), _number(m.group('q')), _unit(m.group('u')));
      return;
    }
    for (const [rx, confidence] of [[TRAILING, 'medium'], [TRAILING_TIMES, 'medium'], [TRAILING_BARE, 'low']]) {
      m = rx.match(text);
      if (m && this._known(m.group('d')) && !STREET.search(text)) {
        const gd = m.groupdict();
        const unit = _hasOwn(gd, 'u') ? _unit(m.group('u')) : 'EA';
        const desc = m.group('d');
        if (re.search(String.raw`\barea\b`, desc, re.I) && ['M2', ''].includes(unit)) {
          this._area(desc, _number(m.group('q')), gd.u || '');
          return;
        }
        // "Ridges      14.2 m" on its own is a summary figure, like "Ridge: 14.2 m"
        const measured = rx === TRAILING && unit === 'LM' && (summary || (
          pySplit(desc).length <= 2 && re.fullmatch(String.raw`[A-Za-z][A-Za-z/&' -]*`, desc)));
        this._item(desc, _number(m.group('q')), unit, { confidence, source: measured ? 'measured' : 'text' });
        return;
      }
    }
    m = WEAK_LEADING.match(text);
    if (m && this._known(m.group('d')) && !STREET.search(text)) {
      this._item(m.group('d'), _number(m.group('q')), '', { confidence: 'low' });
      return;
    }
    // a heading such as "Roof Sheets" or "GUTTER - QUAD 115" names the cut list below it
    if (_product(text) && pySplit(text).length <= 8 && !re.search('[.?!]$', text)) {
      this.pending_label = text;
      this.open_cut = null;
      this.carry = false;
      return;
    }
    // "Front elevation" starts a new list without naming its item; "CUTTING LIST
    // (continued)" or a page header on the next page does neither
    if (!this.carry && !NOT_A_LABEL.search(text) && pySplit(text).length <= 5
      && !re.search(String.raw`\d|[.?!,]$`, text)) {
      this.section = text;
      this.open_cut = null;
    }
  }

  // -- tables ---------------------------------------------------------------
  /** A ruled table (from pdf.js) whose header names a quantity and an item. */
  table(rows) {
    let roles = null;
    let at = 0;
    for (; at < Math.min(4, rows.length); at++) {
      roles = _header_roles(rows[at]);
      if (roles) break;
    }
    if (!roles) return false;
    const header = rows[at].map(c => _clean_cell(c));
    this.table_line = null;
    for (const row of rows.slice(at + 1)) {
      if (_header_roles(row)) continue; // the header again on the next page
      this.table_row(roles, header, row.map(c => _clean_cell(c)));
    }
    return true;
  }

  table_row(roles, header, row) {
    const cells = new Map();
    const units = new Map();
    for (let k = 0; k < Math.min(roles.length, row.length); k++) {
      const [role, unit_hint] = roles[k];
      const cell = row[k];
      if (role && cell) {
        cells.set(role, cells.has(role) ? pyStrip(`${cells.get(role)} ${cell}`) : cell);
        units.set(role, unit_hint);
      }
    }
    // A roof report's cutting list prints each item's cut lengths in the row under it,
    // sometimes with the metres they add up to in the Qty column.
    if (this.table_line !== null) {
      const [cuts, total] = _cut_row([...cells.values()].join(' '));
      if (cuts.length) {
        const ln = this.table_line;
        ln._cuts.push(...cuts);
        if (total !== null) {
          ln._total = total;
        } else if (ln._total === null && ln.unit !== 'M2') {
          ln._total = ln.quantity; // the item's Qty is its metres
        }
        return;
      }
    }
    const code = cells.get('code') ?? '';
    let desc;
    if (cells.get('desc')) {
      desc = cells.get('desc');
    } else if (cells.has('desc')) {
      desc = '';
    } else {
      desc = cells.get('material') ?? '';
      cells.delete('material');
    }
    const description = pyStrip([code, desc].filter(x => x).join(' '));
    if (!description || FOOTER.match(description) || NOISE.search(description)) return;
    const qty_text = cells.get('qty') ?? '';
    // "3 @ 6.1m" in a quantity or length cell is a cut list
    const cut_text = ['cuts', 'qty', 'length'].map(r => cells.get(r) ?? '').join(' ');
    let cuts = CUT_TOKEN.finditer(cut_text).map(m => [_int(m.group(1)), _mm(m.group(2))]);
    cuts = cuts.filter(([n, mm]) => n > 0 && mm >= 100);
    let qty = CUT_TOKEN.search(qty_text) ? null : _number(qty_text);
    let unit = (_unit(cells.get('unit') ?? null) || _unit(pyStrip(re.sub(NUM, '', qty_text)))
      || _unit(units.get('qty') ?? ''));
    let length = null;
    if (cells.get('length') && !CUT_TOKEN.search(cells.get('length'))) {
      const value = _number(cells.get('length'));
      const in_metres = pyStrip(units.get('length') ?? '').toLowerCase() === 'm' || (
        value !== null && value < 30 && !cells.get('length').toLowerCase().includes('mm'));
      length = value !== null && in_metres ? pyRound(value * 1000) : value;
    }
    let total = null;
    if (cells.get('total') && !cells.get('total').includes('$')) total = _number(cells.get('total'));
    const extra = ['colour', 'material', 'thickness', 'profile'].map(r => cells.get(r) ?? '').join(' ');
    if (total !== null && !cuts.length) {
      if (truthy(qty) && truthy(length)) cuts = [[Math.trunc(qty), Math.trunc(length)]];
      qty = total;
      unit = 'LM';
    }
    this.table_line = this._add(description, qty, unit, {
      extra,
      length_mm: length,
      cuts,
      total: cuts.length ? total : null,
      girth: _number(cells.get('girth') ?? null),
      folds: _number(cells.get('folds') ?? null),
      source: 'table',
      confidence: 'high',
      label: description,
    });
  }

  // -- text -----------------------------------------------------------------
  text(raw_lines) {
    let table = null; // [roles, header cells, rows] of a lined-up text table
    let blanks = 0;
    for (const raw of raw_lines) {
      if (!pyStrip(raw)) {
        blanks += 1;
        if (table && blanks >= 3) {
          this._flush(table);
          table = null;
        }
        continue;
      }
      blanks = 0;
      const cells = _layout_cells(raw);
      const text = _clean(cells.map(c => c[2]).join(' '));
      if (!text || this.drawing) continue;
      if (DRAWING_PAGE.match(text)) {
        this.drawing = true;
        if (table) {
          this._flush(table);
          table = null;
        }
        continue;
      }
      const roles = _header_roles(cells.map(c => c[2]));
      if (roles) {
        if (table) this._flush(table);
        table = [roles, cells, []];
        continue;
      }
      if (table) {
        if (this._table_text_row(table, raw, text)) continue;
        this._flush(table);
        table = null;
      }
      if (this._address_more(text)) continue;
      if (this._suburb(cells, text)) continue;
      if (this._fields(cells)) continue;
      this.address_read = false;
      const pieces = _column_pairs(cells);
      if (pieces.length) {
        // "Barge Capping 9.80 m" and "Stop End Right 6.00 EA" side by side are two
        // summary figures, not one line
        for (const piece of pieces) this.line(_clean(piece), piece, true);
        continue;
      }
      this.line(text, raw);
    }
    if (table) this._flush(table);
  }

  /** Put a lined-up row's words under the header's columns. False ends the table. */
  _table_text_row(table, raw, text) {
    const [roles, header, rows] = table;
    if (FOOTER.match(pyStrip(raw)) || TOTAL_LINE.match(text) || NOISE.search(text) || NOTE_WORDS.match(text)) return false;
    const row = header.map(() => '');
    for (const [start, end, word] of _layout_words(raw)) {
      let best = null;
      let overlap = 0;
      header.forEach(([hs, he], i) => {
        const o = Math.min(end, he + 2) - Math.max(start, hs - 2);
        if (o > overlap) {
          best = i;
          overlap = o;
        }
      });
      if (best === null) {
        // under no header: it belongs to the column it starts in
        const left = header.map((h, i) => i).filter(i => header[i][0] <= start + 1);
        best = left.length ? maxBy(left, i => header[i][0]) : 0;
      }
      row[best] = pyStrip(`${row[best]} ${word}`);
    }
    const filled = row.map((v, i) => i).filter(i => row[i]);
    const what = filled.filter(i => ['desc', 'code', 'material'].includes(roles[i][0]));
    if (!filled.filter(i => !what.includes(i)).some(i => re.search(String.raw`\d`, row[i]))) {
      // a wrapped description continues the row above; anything else ends the table
      if (rows.length && what.length && filled.length === what.length && _len(text) <= 50) {
        const i = what[0];
        rows.at(-1)[i] = pyStrip(`${rows.at(-1)[i]} ${row[i]}`);
        return true;
      }
      return false;
    }
    rows.push(row);
    return true;
  }

  _flush(table) {
    const [roles, header, rows] = table;
    this.table_line = null;
    for (const row of rows) this.table_row(roles, header.map(h => h[2]), row);
  }

  // -- the result -----------------------------------------------------------
  result() {
    // a count only the notes give ("Whirlybird: 1x Whirlybird as per Plans"), for an
    // item nothing else in the document lists; when the summary lists it too ("Whirly
    // Bird  1 No.s") that line is the one quoted
    const listed = new Set(this.items.map(ln => ln.product));
    for (const [label, qty] of this.noted) {
      if (!listed.has(_product(label))) {
        this._add(label, qty, 'EA', { source: 'notes' });
        listed.add(_product(label));
      }
    }
    // a copy: _add() below appends to this.items, and the area line must not be
    // finished twice (_finish takes the private keys off the line it is given)
    let lines = [...this.items];
    this._inherit(lines);
    const notes = [...this.notes];

    // A summary figure is dropped when the cutting list has the same kind of item with the
    // same metres ("Gutter 73.40 m" and "115 Quad Gutter Slotted 73.40"); one the cutting
    // list doesn't account for (a box gutter board) stays on the quote.
    const covered = new Map();
    const parts = [];
    const sums = new Map();
    for (const ln of lines) {
      if (ln._cuts.length) {
        const lm = _sum(ln._cuts.map(([n, mm]) => n * mm)) / 1000;
        _setdefault(covered, ln._family || ln.product, []).push(...[ln._total, lm].filter(t => truthy(t)));
        parts.push([ln._family || ln.product, _plain_words(ln.description), ln._cuts.map(([n, mm]) => (n * mm) / 1000)]);
        // [metres, is a float]: a total is _tidy's (an int when whole), lm a division (a float)
        if (ln.product) {
          _setdefault(sums, ln.product, []).push(truthy(ln._total) ? [ln._total, !Number.isInteger(ln._total)] : [lm, true]);
        }
      }
    }
    // "Ridge 58.2 m" in a summary can be the ridge and the hips together, cut as two
    // Roll Top Ridge items (7.20 and 51.00)
    for (const [product, metres] of sums) {
      if (metres.length > 1) covered.set(_allKey(product), [_pysum(metres)]);
    }
    const dropped = lines.filter(ln => ln._source === 'measured' && (_covered(ln, covered) || _part_covered(ln, parts)));
    if (dropped.length) {
      notes.push('From the summary, not quoted (the cutting list covers it): '
        + dropped.map(ln => `${ln.description} ${_str(ln.quantity)} ${ln.unit}`).join('; '));
      lines = lines.filter(ln => !dropped.includes(ln));
    }
    for (const [label, qty, unit_text] of this.areas) {
      if (!lines.length && qty !== null) {
        lines.push(this._add(label, qty, 'M2', { source: 'area', confidence: 'medium' }));
        this._inherit(lines);
      } else {
        notes.push(pyStrip(`${label}: ${_str(qty)} ${unit_text}`));
      }
    }

    const out = lines.map(ln => this._finish(ln));
    const fields = {};
    for (const [f, found] of Object.entries(this.found)) fields[f] = found.length ? minBy(found, x => x, undefined)[2] : '';
    return {
      customer: fields.customer,
      site_address: fields.site_address,
      reference: fields.reference,
      notes: [...new Set(notes.filter(n => n))].join('\n'),
      lines: out,
    };
  }

  _inherit(lines) {
    // the downpipe size: from the notes ("Downpipes: Considered 100x50mm Downpipes"),
    // else from the downpipe lines when they all give the same one ("Downpipe 100x50")
    let size = (this.spec.get('downpipe') || {}).size ?? null;
    if (!truthy(size)) {
      const sizes = new Set(lines.filter(ln => ln.product === 'downpipe').map(ln => describe(ln.description).size ?? null));
      sizes.delete(null);
      size = sizes.size === 1 ? [...sizes][0] : null;
    }
    const box_size = (this.spec.get('box gutter') || {}).box_size ?? null;
    const main = new Map();
    for (const ln of lines) {
      const fam = ln._family;
      if (fam && ln.product === fam) {
        for (const f of MAIN_FIELDS) {
          if (truthy(ln[f])) {
            const have = _setdefault(main, fam, {});
            if (!_hasOwn(have, f)) have[f] = ln[f];
          }
        }
      }
    }
    const everywhere = this.spec.get('*') || {};
    for (const ln of lines) {
      const fam = ln._family;
      if (!fam) continue;
      // a barge, valley or hip is a flashing: what the document says about
      // flashings is said about it
      const is_main = ln.product === fam || (fam === 'flashing' && ['barge', 'valley', 'hip', 'ridge'].includes(ln.product));
      const fields = is_main ? MAIN_FIELDS : (_hasOwn(INHERIT, fam) ? INHERIT[fam] : []);
      const sources = [this.spec.get(fam) || {}, ...(is_main ? [] : [main.get(fam) || {}])];
      if (GLOBAL_FAMILIES.has(fam)) sources.push(everywhere);
      for (const f of fields) {
        if (!truthy(ln[f])) {
          for (const s of sources) {
            if (truthy(s[f])) {
              ln[f] = s[f];
              // what the document says about this kind of item is the line's
              // own; what an accessory takes from its item, or a colour for
              // the whole document, is marked as taken from elsewhere
              if (!is_main || s === everywhere) ln.inherited.push(f);
              break;
            }
          }
        }
      }
      // the stock length a report says battens are taken in (7.5 m) picks the batten
      if (fam === 'batten' && ln.product === 'batten' && !truthy(ln.length_mm)) {
        ln.length_mm = (this.spec.get('batten') || {}).length_mm ?? null;
      }
      if (truthy(size) && SIZED.has(ln.product) && !truthy(ln.size) && !_hasOwn(describe(ln.description), 'size')) {
        ln.size = size;
        if (ln.product !== 'downpipe') ln.inherited.push('size');
      }
      // "Box Gutter, - 3/6850" takes the box gutter size the notes give (500x200)
      if (truthy(box_size) && ln.product === 'gutter' && BOX_GUTTER.search(ln.description)
        && !BOX_SIZE.search(ln.description)) {
        ln.box_size = box_size;
      }
    }
  }

  _finish(ln) {
    const cuts = ln._cuts;
    const total = ln._total;
    const label = ln._label;
    delete ln._cuts;
    delete ln._total;
    delete ln._label;
    delete ln._family;
    delete ln._source;
    if (cuts.length) {
      const lm = pyRound(_sum(cuts.map(([n, mm]) => n * mm)) / 1000, 3);
      ln.pieces = _sum(cuts.map(([n]) => n));
      ln.cut_lengths = cuts.map(([n, mm]) => `${_str(n)}/${_str(mm)}`).join(', ');
      ln.quantity = _tidy(truthy(total) ? total : lm);
      ln.unit = 'LM';
      if (truthy(total) && Math.abs(total - lm) > Math.max(0.05, lm * 0.01) && ln.confidence === 'high') {
        ln.confidence = 'medium';
      }
      ln.description = `${label || ln.description} - ${ln.cut_lengths}`;
    }
    return ln;
  }
}

/** `pages`: [{"lines": [text lines, lined up], "tables": [[[cell, ...], ...], ...],
 * "summary": ["Gutter 73.40 m", ...]}]. */
export function parse_pages(pages, catalogue = null) {
  const doc = new _Doc(catalogue);
  pages.forEach((page, n) => {
    if (n) doc.new_page();
    for (const piece of page.summary ?? []) doc.line(_clean(piece), piece, true);
    for (const rows of page.tables ?? []) doc.table(rows);
    doc.text(page.lines ?? []);
  });
  return doc.result();
}

// pdfplumber joins letters closer together than this into one word. Its default (3) is the
// very gap the estimation reports leave between words, so "Barge Capping 350 cut 3 bend"
// came out as "BargeCapping 350cut3bend" and "Colour: Monument for all" as "Monumentforall".
export const WORD_GAP = 1.5;

/** The text of the characters whose middle is inside `box`, the way pdfplumber reads
 * a drawn cell. page.crop() also takes a line that only grazes the box, and pdfplumber
 * can split one row of cut lengths into two thin rows (the 2 Victory Street, Croydon
 * report), so each cut list was read twice and its pieces doubled. */
export function _text_in(page, box) {
  const [x0, top, x1, bottom] = box;

  const inside = obj => {
    if (obj.object_type !== 'char') return false;
    const mx = (obj.x0 + obj.x1) / 2;
    const my = (obj.top + obj.bottom) / 2;
    return x0 <= mx && mx < x1 && top <= my && my < bottom;
  };

  return page.filter(inside).extract_text({ x_tolerance: WORD_GAP });
}

/** A ruled table's rows as text. A row drawn without column lines (the cut lengths under
 * each item of a roof report's cutting list) has no cells past the first, so pdfplumber
 * returns it empty; its text is read under the header's columns instead. A gap covered by
 * a cell from a row above is that cell merged down ("Corrugated Roof Area @ 22.5 / Degree
 * Pitch | 236.38 Sq.m"), so its figure is not read a second time for the row below;
 * that gap is null in the row, every other empty cell "".
 * A header cell drawn across several columns names all of them: "Item Description" over
 * the narrow gap and the wide cell each item's text is in, "Qty" over the cell its
 * figure is in (the BACCHUS MARSH GRAMMAR report's cutting list). */
export function _table_rows(page, t) {
  const extracted = t.extract({ x_tolerance: WORD_GAP });
  const rows = extracted.map(row => row.map(c => _clean_cell(c)));
  const trows = t.rows;
  const columns = trows.length ? trows[0].cells : [];
  const drawn = trows.flatMap(row => row.cells.filter(c => c !== null && c !== undefined));
  for (let r = 0; r < Math.min(rows.length, trows.length); r++) {
    const texts = rows[r];
    const row = trows[r];
    const [, top, , bottom] = row.bbox;
    for (let i = 0; i < row.cells.length; i++) {
      const cell = row.cells[i];
      if ((cell === null || cell === undefined) && i < columns.length && columns[i] !== null && columns[i] !== undefined
        && i < texts.length) {
        const [x0, , x1] = columns[i];
        const mx = (x0 + x1) / 2;
        const my = (top + bottom) / 2;
        if (drawn.some(([a, b, c, d]) => a <= mx && mx <= c && b < top - 1 && my <= d)) {
          // null, not "": _summary_pairs tells a wrapped label by it
          texts[i] = null;
          continue;
        }
        texts[i] = _clean_cell(_text_in(page, [x0, top, x1, bottom]));
      }
    }
  }
  for (let r = 0; r < Math.min(4, extracted.length, rows.length); r++) {
    const raw = extracted[r];
    const texts = rows[r];
    if (_header_roles(texts)) {
      for (let i = 1; i < texts.length; i++) {
        if ((raw[i] === null || raw[i] === undefined) && !texts[i] && texts[i - 1]) texts[i] = texts[i - 1];
      }
      break;
    }
  }
  return rows;
}

// src/pdf.js, loaded when first needed (as Python imports pdfplumber in a try): null when
// it can't be found (pdfjs-dist not installed)
let _pdfplumber;

async function _pdf_module() {
  if (_pdfplumber === undefined) {
    try {
      _pdfplumber = await import('./pdf.js');
    } catch (exc) {
      if (exc && exc.code === 'ERR_MODULE_NOT_FOUND') _pdfplumber = null;
      else throw exc;
    }
  }
  return _pdfplumber;
}

export async function _pdf_pages(raw) {
  const { open_pdf } = await _pdf_module();
  const pages = [];
  const pdf = await open_pdf(raw);
  try {
    for (const page of pdf.pages) {
      const tables = [];
      const summary = [];
      const boxes = [];
      for (const t of page.find_tables()) {
        const rows = _table_rows(page, t);
        if (rows.slice(0, 4).some(r => _header_roles(r))) {
          tables.push(rows);
          boxes.push(t.bbox);
          continue;
        }
        // read from its cells: as lined-up text a long item name runs into the
        // next column ("Parapet Capping 4.80 m 12x25 Metal Teck Screws 100 Nos")
        const pairs = _summary_pairs(rows);
        if (pairs.length) {
          summary.push(...pairs);
          boxes.push(t.bbox);
        }
      }
      let rest = page;
      // a table drawn past the page edge (Keyflash orders) is cut off at the edge,
      // not a reason to give up on the document
      for (const box of boxes) rest = rest.outside_bbox(box, false, false);
      const text = rest.extract_text({ layout: true, x_tolerance: WORD_GAP }) || '';
      pages.push({
        lines: splitlines(text),
        tables,
        summary,
        // the whole page as read, and where each word sits (orders.js reads
        // work order cards by position)
        text: page.extract_text({ x_tolerance: WORD_GAP }) || '',
        words: page.extract_words({ x_tolerance: WORD_GAP }),
        width: Number(page.width),
      });
    }
  } finally {
    if (pdf && typeof pdf.close === 'function') await pdf.close();
  }
  return pages;
}

function _is_password_error(exc) {
  const seen = new Set();
  const todo = [exc];
  while (todo.length) {
    const e = todo.pop();
    if (e === null || e === undefined || seen.has(e)) continue;
    seen.add(e);
    const name = (e && (e.name || (e.constructor && e.constructor.name))) || typeof e;
    const text = e instanceof Error ? e.message : String(e);
    if (re.search('password|encrypt', `${name} ${text}`, re.I)) return true;
    if (typeof e === 'object') todo.push(e.cause, ...(Array.isArray(e.errors) ? e.errors : []));
  }
  return false;
}

const _PHOTO_ENDS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.heic'];

/** Read an uploaded PDF on this computer. Throws UnreadableDocument with a message
 * for the person when it can't be read. */
export async function read_document(raw, filename = '', catalogue = null) {
  const name = _s(filename).toLowerCase();
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024));
  if (!head.includes('%PDF')) {
    if (_PHOTO_ENDS.some(e => name.endsWith(e))) throw new UnreadableDocument(PHOTO_MSG);
    throw new UnreadableDocument("That file isn't a PDF. Only PDFs can be read.");
  }
  if ((await _pdf_module()) === null) {
    throw new UnreadableDocument("The PDF reader isn't installed: run  npm install  in backend.");
  }
  let pages;
  try {
    pages = await _pdf_pages(raw);
  } catch (exc) {
    if (_is_password_error(exc)) throw new UnreadableDocument(PASSWORD_MSG, { cause: exc });
    // pdfobjects.js wraps its errors in a sentence of their own: take the bare reason
    const what = exc instanceof Error ? (exc.reason || exc.message || exc.name) : String(exc);
    throw new UnreadableDocument(`This PDF could not be opened (${what}). It may be damaged.`, { cause: exc });
  }
  const has_text = pages.some(p => p.lines.some(ln => re.search('[A-Za-z]{3}', ln))) || pages.some(p => p.tables.length);
  if (!has_text) throw new UnreadableDocument(SCAN_MSG);
  const data = parse_pages(pages, catalogue);
  // work orders, order labels, supplier order sheets and drawings: their lines come
  // straight from the layout, with the MYOB code the document names or decides
  // (imported here, as the Python does: orders.js imports quoting.js, which imports this)
  const { form_fields, read_orders } = await import('./orders.js');

  // an order form's customer and delivery address sit under headings, not after labels
  for (const [field, value] of Object.entries(form_fields(pages))) {
    if (!truthy(data[field])) data[field] = value;
  }
  const found = read_orders(pages, filename, catalogue, data.lines);
  if (found !== null) {
    const [lines, notes] = found;
    data.lines = lines;
    data.notes = [data.notes, ...notes].filter(n => n).join('\n');
  }
  return data;
}
