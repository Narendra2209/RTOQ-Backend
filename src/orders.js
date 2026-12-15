/**
 * Order documents with a known layout, read straight to MYOB codes.
 *
 * Work orders, order labels, supplier order sheets and shop drawings say exactly which item
 * each line is: its code, or what decides the code (a flashing's colour, girth and folds; a
 * rainhead's or sump's kind, material and size). Those lines are read here from where the
 * words sit on the page, instead of being guessed from the wording:
 *
 * - Metfold and Keyflash work orders: a card per item with its code (or its girth or size),
 *   colour and "Qty/Length  2 X3.000"
 * - MSM order labels: the item's catalogue description over
 *   "SHEET LENGTHS & QUANTITES  2 @ 3.70  1 @ 5.50"
 * - Flashit flashing orders: the "Cutting List & Order Sheet" (colour, folds, girth, Q x L)
 * - Flashit rainhead and sump orders: quantity, colour and side for each (the size is only
 *   on the drawing)
 * - Sump and rainhead drawings: "SUMP 450X285X200X200X100X50" in the title block or the file
 *   name, or "L Length = 600, W Width = 310, High side = 350", and the material or colour
 *
 * A flashing's girth is rounded up to the next girth MYOB has (FC350G2F-MO for a 320 girth).
 * Rainheads and sumps are priced by size band: "<= 500X200X400" covers anything that fits
 * inside it, so the smallest band the size fits is taken.
 *
 * Lines worked out here carry "codes" (the code to fill in first, then others to offer) and
 * "code_reason"; quoting._pick() takes them as they are.
 *
 * Ported from quote_bridge/orders.py: every name kept; the patterns are Python's, run with
 * reader.js's `pyre` so they mean what they meant there.
 */

import { code_key, normalise } from './matching.js';
import { DEFAULT_COLOUR, UNCOLOURED } from './quoting.js';
import {
  BOX_GUTTER, BOX_SIZE, _tidy, describe, pyre, splitlines, _str, _s, _int, _float, _len,
} from './reader.js';
import {
  pyRound, pyStrip, pyRstrip, pySplit, pyTitle, isDigit, bisectLeft, cmpTuple, sortByKey, maxBy, minBy, truthy,
} from './py.js';

const re = pyre;

export const COLOUR_NOTE = `colour not given, ${DEFAULT_COLOUR} taken`;

// Flashings a roof report names without a girth or folds ("Apron Std,", "Parapet Capping,"):
// the owner's standard size for each, in the report's colour (FC240G2F-IR on an Ironstone
// roof). A girth and folds on the report itself ("Apron Flashing 350 cut 3 bend") win.
export const STANDARD_FLASHINGS = [
  [re.compile(String.raw`\bparapet`, re.I), 'parapet capping', 240, 4], // FC240G4F
  [re.compile(String.raw`\baprons?\b`, re.I), 'apron', 240, 2], // FC240G2F
];

// A box gutter a roof report gives by width and depth only ("Box Gutter (500Wx200D)", the
// cutting list just "Box Gutter") is a custom flashing too: base, two sides and the two
// edges at the top, 4 folds. The edges together are 100, as on the reports that give both
// ("Box gutter 600 Cut 4 bend, (300Wx100)MM": 300 + 2 x 100 + 100 = 600 girth).
export const BOX_GUTTER_EDGES = 100;
export const BOX_GUTTER_FOLDS = 4;
// a box gutter's board, receiver or overflow is not the gutter itself
export const NOT_BOX_GUTTER = re.compile(String.raw`\b(?:boards?|receivers?|overflows?|dambusters?|hangers?|supports?|brackets?)\b`, re.I);

// --------------------------------------------------------------------------
// What the catalogue's codes are made of
// --------------------------------------------------------------------------

// FC300G3F-MO, FMC300G4F-MO, FSS300G3F; not FMC300G4FT-MO (tapered)
export const FLASH_CODE = re.compile(String.raw`^(F[A-Z]{1,2})(\d{3,4})G(\d{1,2})F(?:-([A-Z]{2,3}))?$`);
export const FLASH_DESC = re.compile(String.raw`^FLASHING (.+?) \d{3,4} GIRTH \d{1,2} ?FOLD$`);
// CBTRH500X200X400, ZSU600X600X300 ("... RAINHEAD <= 500X200X400"; MYOB's item class for
// these is JOBBING, so the description says what they are)
export const SIZED_CODE = re.compile(String.raw`^([A-Z]+?)(\d{3,4})X(\d{3,4})X(\d{3,4})$`);
export const SIZED_DESC = re.compile(String.raw`(?:RAIN\s*HEAD|SUMP)\b.*<=`);
// CBPENO700X700 "COLORBOND PENETRATION 700 X 700": square, by the opening
export const PENO_CODE = re.compile(String.raw`^([A-Z]*PENO)(\d{3,4})X(\d{3,4})$`);

// Material part of a rainhead or sump code, and the kinds each comes in
export const MATERIAL_PREFIX = { matt: 'CBM', ultra: 'CBU', colorbond: 'CB', zinc: 'Z', galvanised: 'G' };
export const MATERIAL_NAME = {
  CBM: 'Colorbond Matt', CBU: 'Colorbond Ultra', CB: 'Colorbond', Z: 'Zinc', G: 'Galvanised',
};
// a kind MYOB doesn't have in that material falls back to the next one
export const SUMP_KINDS = { HSU: ['HSU', 'SSU', 'SU'], SSU: ['SSU', 'HSU', 'SU'], SU: ['SU'] };
export const KIND_NAME = {
  HSU: 'high sided sump', SSU: 'step sump', SU: 'sump', TRH: 'tapered rainhead',
  ORH: 'overflow rainhead', RH: 'rainhead', PENO: 'penetration',
};

export const _indexes = new Map();

/** UNCOLOURED.search(text), whether quoting.js made it a RegExp or a Python-style pattern. */
function _uncoloured(text) {
  if (UNCOLOURED instanceof RegExp) return text.search(UNCOLOURED) >= 0;
  return Boolean(UNCOLOURED.search(text));
}

const _hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** dict.get(key, default): the stored value even when it is None. */
const _get = (o, k, dflt) => (o && _hasOwn(o, k) ? o[k] : dflt);

/** Python's == on the catalogue's items (plain JSON values). */
function _eq(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every(k => _hasOwn(b, k) && _eq(a[k], b[k]));
}

/** float(x) where Python catches TypeError and ValueError: null for "not a number". */
function _floatOrNull(x) {
  if (typeof x === 'number') return x;
  if (typeof x === 'boolean') return Number(x);
  if (typeof x !== 'string') return null;
  try {
    return _float(x);
  } catch {
    return null;
  }
}

/** s.rsplit(sep, 1). */
function _rsplit1(s, sep) {
  const k = s.lastIndexOf(sep);
  return k < 0 ? [s] : [s.slice(0, k), s.slice(k + sep.length)];
}

const _range = (a, b, step = 1) => {
  const out = [];
  for (let i = a; i < b; i += step) out.push(i);
  return out;
};

export function _words(text) {
  return new Set(pySplit(normalise(text)));
}

export class _Index {
  /** The catalogue's flashings and size-banded items, worked out once per catalogue. */
  constructor(cat) {
    this.cat = cat;
    this.flash_head = new Map(); // "matt colorbond monument" -> ["FMC", "MO"]
    this.girths = new Map(); // "FC" -> Set {100, 150, ...}
    this.sized = new Map(); // "CBTRH" -> [[500, 200, 400], ...]
    this.by_desc = new Map(); // "FLASHING COLORBOND MONUMENT 300 GIRTH 3FOLD" -> item
    this.suffix_colour = new Map(); // "MO" -> "MONUMENT", from the Colorbond flashings
    for (const it of cat.items) {
      const code = pyStrip(_str(it.code)).toUpperCase();
      const desc = pyStrip(re.sub(String.raw`\s+`, ' ', _s(_get(it, 'desc', null)).toUpperCase()));
      if (!this.by_desc.has(desc)) this.by_desc.set(desc, it);
      let m = FLASH_CODE.match(code);
      if (m) {
        if (!this.girths.has(m.group(1))) this.girths.set(m.group(1), new Set());
        this.girths.get(m.group(1)).add(_int(m.group(2)));
        const d = FLASH_DESC.match(desc);
        if (d) {
          const head = pySplit(normalise(d.group(1))).join(' ');
          if (!this.flash_head.has(head)) this.flash_head.set(head, [m.group(1), m.group(4) || '']);
          if (m.group(1) === 'FC' && m.group(4) && d.group(1).startsWith('COLORBOND ')) {
            if (!this.suffix_colour.has(m.group(4))) this.suffix_colour.set(m.group(4), d.group(1).slice('COLORBOND '.length));
          }
        }
        continue;
      }
      m = SIZED_CODE.match(code);
      if (m && SIZED_DESC.search(desc)) {
        if (!this.sized.has(m.group(1))) this.sized.set(m.group(1), []);
        this.sized.get(m.group(1)).push([2, 3, 4].map(k => _int(m.group(k))));
        continue;
      }
      m = PENO_CODE.match(code);
      if (m && desc.includes('PENETRATION')) {
        if (!this.sized.has(m.group(1))) this.sized.set(m.group(1), []);
        this.sized.get(m.group(1)).push([_int(m.group(2)), _int(m.group(3)), 0]);
      }
    }
  }

  // -- flashings ------------------------------------------------------------
  /** [prefix, colour suffix] for what the text says a flashing is made of: Colorbond
   * Monument, Matt Monument, Unizinc, ... A Colorbond colour on its own is Colorbond. */
  flashing_family(text) {
    const words = _words(text);
    if (describe(text).colour && !['unicote', 'unizinc', 'stainless', 'zinc'].some(w => words.has(w))) {
      words.add('colorbond');
    }
    let best = null;
    for (const [head, fam] of this.flash_head) {
      const hw = pySplit(head);
      if (hw.every(w => words.has(w)) && (best === null || hw.length > best[0].length)) best = [hw, fam];
    }
    return best ? best[1] : null;
  }

  /** Codes for a flashing of this material and colour, girth rounded up to the next
   * girth MYOB has: the one for `folds`, or every fold count when folds aren't known.
   * No colour given ("TBA") is Colorbond Monument, the owner's default.
   * Returns [codes, girth band, whether the colour was taken as Monument]. */
  flashing_codes(text, girth, folds = null) {
    let fam = this.flashing_family(text);
    let assumed = false;
    if (!fam && !describe(text).colour && !_uncoloured(text)) {
      fam = this.flashing_family(`${text} Colorbond ${DEFAULT_COLOUR}`);
      assumed = true;
    }
    if (!fam || !truthy(girth)) return [[], null, false];
    const [prefix, suffix] = fam;
    const fits = [...(this.girths.get(prefix) || [])].filter(g => g >= girth);
    const band = fits.length ? minBy(fits) : null;
    if (band === null) return [[], null, false];
    const counts = truthy(folds) ? [folds] : _range(1, 11);
    const codes = [];
    for (const f of counts) {
      const code = `${prefix}${_str(band)}G${_str(f)}F` + (suffix ? `-${suffix}` : '');
      if (this.cat.get(code)) codes.push(this.cat.get(code).code);
    }
    return [codes, band, assumed];
  }

  /** Why a flashing has no code when the item list doesn't have it in the colour
   * asked (Terrain, before MYOB's list has it): the reason to show, or "" when that
   * isn't why. Another colour is never taken in its place. */
  flashing_missing(text, girth, folds) {
    const colour = describe(text).colour;
    if (!colour) return '';
    const [codes, band] = this.flashing_codes(`Colorbond ${DEFAULT_COLOUR}`, girth, folds);
    if (!codes.length) return '';
    const code = _rsplit1(codes[0], '-')[0];
    return (`Flashing ${code} (${_str(band)} girth, ${_str(folds)} folds) isn't in the item list in ${colour}: `
      + 'pick one from the list');
  }

  // -- rainheads and sumps ----------------------------------------------------
  /** The smallest size band of a family that `size` [w, d, h] fits inside. A sump can
   * be turned round; a rainhead's width is its width. */
  band(prefix, size, turn = false) {
    let best = null;
    const [w, d, h] = size;
    for (const b of this.sized.get(prefix) || []) {
      for (const [x, y] of turn ? [[w, d], [d, w]] : [[w, d]]) {
        if (b[0] >= x && b[1] >= y && b[2] >= h) {
          const key = [b[0] * b[1] * b[2], b];
          if (best === null || cmpTuple(key, best) < 0) best = key;
        }
      }
    }
    return best ? best[1] : null;
  }
}

export function _index(cat) {
  if (!_indexes.has(cat)) {
    _indexes.clear();
    _indexes.set(cat, new _Index(cat));
  }
  return _indexes.get(cat);
}

// --------------------------------------------------------------------------
// Lines
// --------------------------------------------------------------------------

/** A line in the shape the reader gives the rest of the app. `fill` is "high" or "low"
 * to fill in codes[0], null to only offer `codes` (a person picks). */
export function _line(description, qty = null, unit = '', {
  cuts = null, codes = [], reason = '', fill = null, attrs = null,
} = {}) {
  attrs = attrs || {};
  const ln = {
    description,
    product: _get(attrs, 'product', ''),
    material: _get(attrs, 'material', ''),
    colour: _get(attrs, 'colour', ''),
    profile: _get(attrs, 'profile', ''),
    thickness: _get(attrs, 'thickness', ''),
    length_mm: null,
    girth_mm: _get(attrs, 'girth_mm', null),
    folds: _get(attrs, 'folds', null),
    pieces: null,
    cut_lengths: '',
    quantity: _tidy(qty),
    unit,
    confidence: qty !== null || truthy(cuts) ? 'high' : 'low',
    inherited: [...(_get(attrs, 'inherited', null) || [])],
  };
  const kept = (cuts || []).filter(([n, mm]) => n > 0 && mm > 0);
  if (kept.length) {
    ln.pieces = kept.reduce((s, [n]) => s + n, 0);
    ln.cut_lengths = kept.map(([n, mm]) => `${_str(n)}/${_str(mm)}`).join(', ');
    ln.quantity = _tidy(kept.reduce((s, [n, mm]) => s + n * mm, 0) / 1000);
    ln.unit = 'LM';
    ln.description = `${description} - ${ln.cut_lengths}`;
  }
  if (truthy(codes) || reason) {
    ln.codes = [...codes];
    ln.code_reason = reason;
    ln.code_fill = fill;
  }
  return ln;
}

/** A length as written on an order: "5.500" or "6.7" is metres, "6,700" is millimetres. */
export function _mm(text) {
  const t = _str(text).replaceAll(',', '');
  const value = _float(t);
  return value < 100 ? pyRound(value * 1000) : pyRound(value);
}

export const DIMS = String.raw`\d{2,4}(?:\.\d+)?(?:\s*[xX×]\s*\d{2,4}(?:\.\d+)?){2,6}`;

export function _dims(text) {
  return re.split(String.raw`\s*[xX×]\s*`, pyStrip(text)).map(x => pyRound(_float(x)));
}

/** Material part of a rainhead or sump code, and whether the document said it (a
 * Colorbond colour says Colorbond). */
export function _material(text) {
  const words = _words(text);
  for (const [word, prefix] of Object.entries(MATERIAL_PREFIX)) {
    if (words.has(word)) return [prefix, true];
  }
  if (['zincalume', 'unizinc', 'vmzinc'].some(w => words.has(w))) return ['Z', true];
  if (describe(text).colour) return ['CB', true];
  return ['CB', false];
}

/** A rainhead, sump or penetration line: its code from its kind, material and size
 * band, the other kinds of the same band offered with it. `size` is [w, d, h] (h 0 for a
 * penetration, sized by its opening), and for a sump a 4th value saying its walls aren't
 * all one height. */
export function _sized(idx, text, product, size, qty, label) {
  const [w, d, h] = size.slice(0, 3);
  let [prefix, said] = _material(text); // eslint-disable-line prefer-const
  const guessed = said ? [] : ['material not given, Colorbond taken'];
  let kind;
  let order;
  let turn;
  if (product === 'penetration') {
    if (!['CB', 'Z'].includes(prefix)) {
      guessed.push(`no ${MATERIAL_NAME[prefix]} penetration, Colorbond taken`);
      prefix = 'CB';
    }
    [kind, order, turn] = ['PENO', ['PENO'], true];
  } else if (product === 'rainhead') {
    kind = re.search(String.raw`\btaper`, text, re.I) ? 'TRH' : re.search(String.raw`\boverflow`, text, re.I) ? 'ORH' : 'RH';
    order = [kind, ...['RH', 'TRH', 'ORH'].filter(k => k !== kind)];
    turn = false;
  } else {
    if (re.search(String.raw`\bstep\b`, text, re.I)) {
      kind = 'SSU';
    } else if (re.search(String.raw`\bhigh\b`, text, re.I) || (size.length > 3 && truthy(size[3]))) {
      kind = 'HSU';
    } else {
      kind = 'SU';
    }
    order = [...SUMP_KINDS[kind], ...['SU', 'HSU', 'SSU'].filter(k => !SUMP_KINDS[kind].includes(k))];
    turn = true;
  }
  const sizes = s => (product === 'penetration' ? s.slice(0, 2) : s.slice(0, 3)).map(x => _str(x)).join('x');
  const codes = [];
  let first = null;
  for (const k of order) {
    const b = idx.band(prefix + k, [w, d, h], turn);
    if (b) {
      const it = idx.cat.get(`${prefix}${k}${sizes(b).toUpperCase()}`);
      if (it) {
        codes.push(it.code);
        first = first || [k, b];
      }
    }
  }
  const name = `${MATERIAL_NAME[prefix]} ${KIND_NAME[kind]}`;
  const description = `${label} - ${name} ${sizes(size)}`;
  if (!codes.length) {
    return _line(description, qty, 'EA', {
      attrs: { product },
      reason: `No ${name} size band in MYOB fits ${sizes(size)}: search for the item`,
    });
  }
  const [k, b] = first;
  if (k !== kind) guessed.push(`no ${KIND_NAME[kind]} in ${MATERIAL_NAME[prefix]}, ${KIND_NAME[k]} taken`);
  let reason = `Size ${sizes(size)} fits the <= ${sizes(b)} band`;
  if (guessed.length) reason += `; ${guessed.join('; ')}: check it`;
  return _line(description, qty, 'EA', {
    codes, reason, fill: guessed.length ? 'low' : 'high', attrs: { product },
  });
}

/** [length, width, height, walls differ] of a sump named L x W x walls ... x tag
 * ("600X310X520X370X150X50": walls 520 and 370, ends 150, 50 tags): the tallest wall is
 * its height, and walls of different heights make it high sided. */
export function _sump_size(dims) {
  if (dims.length < 3) return null;
  const walls = dims.length >= 4 ? dims.slice(2, -1) : dims.slice(2);
  return [dims[0], dims[1], maxBy(walls), new Set(walls).size > 1];
}

export function _size_of(product, dims) {
  if (product === 'sump') return _sump_size(dims);
  if (product === 'penetration') return dims.length >= 2 ? [dims[0], dims[1], 0] : null;
  return dims.length >= 3 ? dims.slice(0, 3) : null;
}

export function _product_of(word) {
  word = word.toLowerCase();
  return word.includes('rain') ? 'rainhead' : (word.startsWith('peno') || word.startsWith('penetration')) ? 'penetration' : 'sump';
}

// --------------------------------------------------------------------------
// Work orders (Metfold, Keyflash): a card per item, anchored by "Qty/Length"
// --------------------------------------------------------------------------

export const CARD_START = new Set(['material:', 'girth:', 'jid:', 'size:']);
export const QTY_ROW = re.compile(String.raw`^(\d+(?:\.\d+)?)(?:\s*X\s*(\d+(?:\.\d+)?))?$`, re.I);
export const CARD_NOISE = re.compile(String.raw`\b(?:Material|Revision|Girth|JID|Size|Tag):\s*|\*\d+\*|-{3,}|\bNO IMAGE\b|\bJID:\s*\d+`, re.I);

export function _rows(words, tol = 3) {
  const rows = [];
  for (const w of sortByKey(words, x => [x.top, x.x0])) {
    if (rows.length && Math.abs(rows.at(-1)[0].top - w.top) <= tol) rows.at(-1).push(w);
    else rows.push([w]);
  }
  return rows.map(r => sortByKey(r, x => x.x0).map(x => x.text).join(' '));
}

/** [card text, quantity rows] for each "Qty/Length" on a page. Cards sit in two columns;
 * a card runs from its first label (Material:, Girth:, JID:, Size:) down to Qty/Length,
 * and its quantities are the rows under that. */
export function _cards(page) {
  const words = page.words || [];
  const mid = (page.width || 600) / 2;
  const col = w => ((w.x0 + w.x1) / 2 < mid ? 0 : 1);
  const out = [];
  for (const c of [0, 1]) {
    const mine = words.filter(w => col(w) === c);
    let prev = -1.0;
    for (const a of sortByKey(mine.filter(w => w.text.toLowerCase() === 'qty/length'), w => w.top)) {
      let above = mine.filter(w => prev < w.top && w.top < a.top - 1);
      const starts = above.filter(w => CARD_START.has(w.text.toLowerCase())).map(w => w.top);
      if (starts.length) {
        const first = minBy(starts);
        above = above.filter(w => w.top >= first - 2);
      }
      const below = mine.filter(w => a.top + 1 < w.top && w.top < a.top + 120 && w.x0 >= a.x0 - 8);
      const qty_rows = [];
      for (const row of _rows(below)) {
        if (!QTY_ROW.match(row)) break;
        qty_rows.push(row);
      }
      out.push([_rows(above).join(' '), qty_rows]);
      prev = a.top;
    }
  }
  return out;
}

/** The accessory codes listed under "Accessories" on a work order card. */
export function _accessories(page) {
  const words = page.words || [];
  const found = [];
  for (const a of words.filter(w => w.text.toLowerCase() === 'accessories')) {
    const col = words.filter(w => Math.abs(w.x0 - a.x0) < 6 && w.top > a.top + 1);
    let last = a.top;
    for (const w of sortByKey(col, x => x.top)) {
      if (w.top - last > 25 || CARD_START.has(w.text.toLowerCase()) || w.text.toLowerCase() === 'qty/length') break;
      const row = words.filter(x => Math.abs(x.top - w.top) <= 3 && x.x0 >= a.x0 - 2
        && x.x0 < a.x0 + 120).map(x => x.text).join(' ');
      if (!found.slice(-1).includes(row)) found.push(row);
      last = w.top;
    }
  }
  return [...new Set(found)];
}

/** Cut lengths ("1 X5.500"), a count ("14") or metres ("943.66") under Qty/Length. */
export function _quantity(rows) {
  const cuts = [];
  let count = 0;
  let metres = 0.0;
  for (const r of rows) {
    const m = QTY_ROW.match(r);
    const n = m.group(1);
    const length = m.group(2);
    if (length) cuts.push([Math.trunc(_float(n)), _mm(length)]);
    else if (n.includes('.')) metres += _float(n);
    else count += _int(n);
  }
  if (cuts.length) return { cuts };
  if (metres) return { qty: metres, unit: 'LM' };
  if (count) return { qty: count, unit: 'EA' };
  return { qty: null, unit: '' };
}

/** A code written without its colour ("FC300G3F", colour TBA): the word as written,
 * and every catalogue code that is it plus a colour ("FC300G3F-MO", ...). */
export function _code_family(cat, text) {
  for (const raw of re.findall(String.raw`[A-Za-z0-9][A-Za-z0-9.\-]*[A-Za-z0-9]`, text)) {
    const key = code_key(raw);
    if (_len(key) < 5 || ![...key].some(ch => isDigit(ch))) continue;
    const lo = bisectLeft(cat.code_keys, [`${key}-`]);
    const family = [];
    for (const [k, i] of cat.code_keys.slice(lo, lo + 80)) {
      if (!k.startsWith(`${key}-`)) break;
      family.push(cat.items[i]);
    }
    if (family.length) return [raw, family];
  }
  return [null, []];
}

export function _card_line(idx, text, rows) {
  const q = _quantity(rows);
  const cuts = _get(q, 'cuts', null);
  const qty = _get(q, 'qty', null);
  const unit = _get(q, 'unit', '');
  const named = idx.cat.codes_in(text);
  if (named.length) {
    const it = named[0];
    return _line(_get(it, 'desc', null) || it.code, qty, unit, {
      cuts, codes: [it.code], reason: 'Code written on the work order', fill: 'high',
    });
  }
  const girth = re.search(String.raw`Girth:\s*(\d{2,4})`, text, re.I);
  const size = re.search(String.raw`Size:\s*(` + DIMS + ')', text, re.I);
  const clean = pyStrip(re.sub(String.raw`\s+`, ' ', CARD_NOISE.sub(' ', text)));
  let attrs = describe(clean);
  const [word, family] = _code_family(idx.cat, clean);
  if (family.length) {
    const colour = attrs.colour || '';
    const assumed = !colour && !_uncoloured(clean);
    const want = new Set(pySplit(normalise(colour || (assumed ? DEFAULT_COLOUR : ''))));
    const hit = family.filter(it => want.size && [...want].every(w => new Set(pySplit(normalise(_get(it, 'desc', '')))).has(w)));
    const first = hit.slice(0, 1);
    const codes = [...first.map(it => it.code), ...family.filter(it => !first.some(h => _eq(h, it))).map(it => it.code)];
    if (hit.length && assumed) {
      return _line(clean, qty, unit, {
        cuts, codes, attrs, fill: 'low', reason: `${word} on the work order; ${COLOUR_NOTE}: check it`,
      });
    }
    if (hit.length) {
      return _line(clean, qty, unit, {
        cuts, codes, attrs, fill: 'high', reason: `${word} on the work order, in ${colour}`,
      });
    }
    return _line(clean, qty, unit, {
      cuts, codes, attrs, reason: `${word} on the work order without its colour: pick the colour`,
    });
  }
  const product = re.search(String.raw`rain\s*head`, text, re.I) ? 'rainhead' : re.search(String.raw`\bsumps?\b`, text, re.I) ? 'sump' : '';
  if (size && product) {
    const s = _size_of(product, _dims(size.group(1)));
    if (s) return _sized(idx, clean, product, s, truthy(qty) ? qty : 1, pyTitle(product));
  }
  if (girth) {
    const g = _int(girth.group(1));
    const folds = _get(attrs, 'folds', null);
    const [codes, band, assumed] = idx.flashing_codes(clean, g, folds);
    const colour = attrs.colour || (assumed ? DEFAULT_COLOUR : '');
    const desc = `Flashing ${colour} ${g} girth`.replaceAll('  ', ' ');
    attrs = { ...attrs, girth_mm: g, product: 'flashing' };
    const note = assumed ? `; ${COLOUR_NOTE}` : '';
    if (codes.length && truthy(folds)) {
      return _line(desc, qty, unit, {
        cuts,
        codes,
        attrs,
        fill: assumed ? 'low' : 'high',
        reason: `Girth ${g} in the ${_str(band)} girth band, ${_str(folds)} folds${note}` + (assumed ? ': check it' : ''),
      });
    }
    if (codes.length) {
      return _line(desc, qty, unit, {
        cuts,
        codes,
        attrs,
        reason: (`Girth ${g} is in the ${_str(band)} girth band${note}, but the order doesn't say how `
          + 'many folds: count them on the drawing and pick that code'),
      });
    }
    return _line(desc, qty, unit, { cuts, attrs });
  }
  // a code from another code list still says its colour or material at the end:
  // LEFTSQ-MO is Monument, BARMLH-ZIN zinc, 90RDP1.8-GAL galvanised. Read from a code,
  // not said in words, so it picks between items like an inherited colour does.
  for (const suffix of re.findall(String.raw`\b[A-Z0-9.]{3,}-([A-Z]{2,4})\b`, clean)) {
    if (['ZIN', 'ZINC', 'ZA'].includes(suffix)) {
      attrs = { ...attrs, material: 'Zincalume', inherited: ['material'] };
    } else if (['GAL', 'GALV'].includes(suffix)) {
      attrs = { ...attrs, material: 'Galvanised', inherited: ['material'] };
    } else if (idx.suffix_colour.has(suffix) && !attrs.colour) {
      attrs = {
        ...attrs,
        colour: pyTitle(idx.suffix_colour.get(suffix)),
        material: attrs.material || 'Colorbond',
        inherited: ['colour', ...(attrs.material ? [] : ['material'])],
      };
    } else {
      continue;
    }
    break;
  }
  const ln = _line(clean || 'Item on the work order', qty, unit, { cuts, attrs });
  // matched without those other codes ("Battens Zips S40T-ZIN" is batten screws, and
  // S40T only gets in the way); they stay in the description for the person
  const foreign = re.findall(String.raw`\b[A-Z0-9][A-Z0-9.]*-[A-Z]{2,4}\b|\b(?=[A-Z.]*\d)(?=[0-9.]*[A-Z])[A-Z0-9.]{4,}\b`,
    clean).filter(w => !idx.cat.get(w));
  if (foreign.length) {
    ln.match_text = pyStrip(re.sub(String.raw`\s+`, ' ', re.sub(foreign.map(re.escape).join('|'), ' ', clean)), ' ,-');
  }
  return ln;
}

export function _work_order(pages, idx) {
  const lines = [];
  const accessories = [];
  for (const page of pages) {
    for (const [text, rows] of _cards(page)) {
      if (pyStrip(text) || rows.length) lines.push(_card_line(idx, text, rows));
    }
    accessories.push(..._accessories(page));
  }
  const notes = [];
  if (accessories.length) {
    notes.push('Accessories listed on the work order (not on the quote; add them if they are charged): '
      + [...new Set(accessories)].join(', '));
  }
  return [lines, notes];
}

// --------------------------------------------------------------------------
// MSM order labels: one item per page
// --------------------------------------------------------------------------

export const LABEL_HEAD = re.compile(String.raw`SHEET\s+LENGTHS\s*&\s*QUANTIT\w*`, re.I);
export const AT_CUT = re.compile(String.raw`(\d+)\s*@\s*(\d+(?:\.\d+)?)`);

export function _label_line(idx, title) {
  const attrs = describe(title);
  const it = idx.by_desc.get(pyStrip(re.sub(String.raw`\s+`, ' ', title.toUpperCase())));
  if (it) return [[it.code], 'Item named on the order label', 'high', attrs];
  const girth = re.search(String.raw`(\d{2,4})\s*(?:mm\s*)?girth`, title, re.I);
  const folds = re.search(String.raw`(\d{1,2})\s*-?\s*(?:folds?|bends?)\b`, title, re.I);
  if (girth && folds) {
    const [codes, band, assumed] = idx.flashing_codes(title, _int(girth.group(1)), _int(folds.group(1)));
    if (codes.length) {
      const reason = `Girth ${girth.group(1)} in the ${_str(band)} girth band, ${folds.group(1)} folds`;
      if (assumed) return [codes, `${reason}; ${COLOUR_NOTE}: check it`, 'low', attrs];
      return [codes, reason, 'high', attrs];
    }
  }
  return [[], '', null, attrs];
}

export function _labels(pages, idx) {
  const lines = [];
  for (const page of pages) {
    const text = page.text || '';
    const m = LABEL_HEAD.search(text);
    if (!m) continue;
    const before = splitlines(pyRstrip(text.slice(0, m.start())));
    // the item's name sits between the handling warning ("...on this product.") and the heading
    const marks = before.map((ln, i) => i).filter(i => re.search(String.raw`product\.\s*$`, before[i]));
    const k = marks.length ? maxBy(marks) : before.length - 2;
    const title = before.slice(k + 1).filter(ln => pyStrip(ln)).map(ln => pyStrip(ln)).join(' ');
    const after = re.split(String.raw`Del\.\s*Dt`, text.slice(m.end()), 1)[0];
    const cuts = AT_CUT.findall(after).map(([n, length]) => [_int(n), _mm(length)]);
    const [codes, reason, fill, attrs] = _label_line(idx, title);
    lines.push(_line(title || 'Item on the order label', null, '', {
      cuts, codes, reason, fill, attrs,
    }));
  }
  return lines;
}

// --------------------------------------------------------------------------
// Flashit orders
// --------------------------------------------------------------------------

export const FLASHIT_ROW = re.compile(String.raw`^(\d+)\s+(.+?)\s+(\d{1,2})\s+(\d{1,3}(?:,\d{3})+|\d{2,4})\s+(\d+)\s*x\s*`
  + String.raw`(\d{1,3}(?:,\d{3})+|\d+)\s+\d+(?:\.\d+)?\s*LM\s*$`, re.I);
export const FLASHIT_ITEM = re.compile(String.raw`(\d+)\s+([A-Za-z][A-Za-z ]*?)\s+(Inside|Outside)\b(?:\s+([A-Z])\b)?`);

export function _flashit_flashings(pages, idx) {
  const lines = [];
  for (const page of pages) {
    const text = page.text || '';
    if (!re.search(String.raw`cutting\s+list\s*&\s*order\s+sheet`, text, re.I)) continue;
    for (const row of splitlines(text)) {
      const m = FLASHIT_ROW.match(pyStrip(row));
      if (!m) continue;
      const [num, what, foldsText, girthText, n, length] = m.groups();
      const girth = _int(girthText.replaceAll(',', ''));
      const folds = _int(foldsText);
      let attrs = describe(what);
      const colour = attrs.colour || '';
      const tag = colour ? pyStrip(re.sub(re.escape(colour), '', what, 0, re.I)) : what;
      const desc = `Flashing ${num}` + (tag ? ` (${tag})` : '') + ` ${colour} ${girth} girth ${folds} folds`;
      const [codes, band, assumed] = idx.flashing_codes(what, girth, folds);
      attrs = { ...attrs, product: 'flashing', girth_mm: girth, folds };
      let reason = codes.length ? `Girth ${girth} in the ${_str(band)} girth band, ${folds} folds` : '';
      if (codes.length && assumed) reason += `; ${COLOUR_NOTE}: check it`;
      lines.push(_line(re.sub(String.raw`\s+`, ' ', desc), null, '', {
        cuts: [[_int(n), _mm(length)]],
        codes,
        reason,
        fill: codes.length ? (assumed ? 'low' : 'high') : null,
        attrs,
      }));
    }
  }
  return lines;
}

/** Rainheads and sumps on a Flashit order: the size is drawn, not written. */
export function _flashit_items(pages) {
  const lines = [];
  for (const page of pages) {
    const text = page.text || '';
    const kind = re.search(String.raw`\d+\s+(sumps?|rain\s*heads?)\s+(?:were|was)\s+added`, text, re.I);
    if (!kind) continue;
    const name = kind.group(1).toLowerCase().includes('rain') ? 'Rainhead' : 'Sump';
    for (const row of splitlines(text)) {
      for (const m of FLASHIT_ITEM.finditer(row)) {
        const [qty, colour, , letter] = m.groups();
        const desc = `${name}${letter ? ` ${letter}` : ''} - ${pyStrip(colour)}`;
        lines.push(_line(desc, _int(qty), 'EA', {
          attrs: { ...describe(colour), product: name.toLowerCase() },
          reason: `The ${name.toLowerCase()}'s size is only on the order's drawing: `
            + 'pick the size band that fits it',
        }));
      }
    }
  }
  return lines;
}

// --------------------------------------------------------------------------
// Sump and rainhead drawings
// --------------------------------------------------------------------------

// a shop drawing's title block
export const TITLE_BLOCK = re.compile(String.raw`do\s+not\s+scale|\bdwg\b|drawing\s*no|sheet\s*:?\s*\d+\s*(?:of|/)\s*\d+|flat\s+blank|\.dxf\b`,
  re.I);
// "SUMP 450X285X200X200X100X50", "RAINHEAD 450X175X400X200", "PENO 660X660" (a sump or
// rainhead needs three sizes, a penetration two)
export const SIZE_TITLE = re.compile(String.raw`\b(sump|rain\s*head|peno|penetration)\s*[:\-–]?\s*`
  + String.raw`(\d{2,4}(?:\.\d+)?(?:\s*[xX×]\s*\d{2,4}(?:\.\d+)?){1,6})`, re.I);
export const LABELLED = re.compile(String.raw`\bL(?:\s*length)?\s*=\s*(\d{2,4})(?:\.\d+)?.*?\bW(?:\s*width)?\s*=\s*(\d{2,4})(?:\.\d+)?`, re.I | re.S);
export const SIDE = re.compile(String.raw`(?:\bside(?:\s*\d)?|\bH)\s*=\s*(\d{2,4})(?:\.\d+)?`, re.I);

export function _drawing_qty(text) {
  for (const rx of [String.raw`(\d+)\s*x\s*sumps?\b`, String.raw`x\s*(\d+)\s*sumps\b`, String.raw`total\s+for\s+(\d+)`,
    String.raw`\bqty\b\s*[:\-]?\s*(\d+)\b`]) {
    const m = re.search(rx, text, re.I);
    if (m && _int(m.group(1)) > 0) return _int(m.group(1));
  }
  return 1;
}

/** text[start:start + n] with `start` a JavaScript index and `n` code points, as Python
 * slices from its own index. */
function _take(text, start, n) {
  return Array.from(text.slice(start)).slice(0, n).join('');
}

export function _drawings(pages, filename, idx) {
  const text = pages.map(p => p.text || '').join('\n');
  const name = re.sub(String.raw`\.pdf$`, '', _s(filename), 0, re.I);
  // only a shop drawing of the one item: a roof report has "Flashing Drawing" pages and
  // may list a sump among everything else, and those lines are the general reader's
  if (!(TITLE_BLOCK.search(text) || SIZE_TITLE.search(name))) return [];
  const qty = _drawing_qty(text);
  const found = new Map(); // key -> [product, size]
  // "L Length = 600, W Width = 310, 1 Low side = 150, 2 High side 1 = 350" says which is which
  const m = LABELLED.search(text);
  if (m && re.search('sump', text + name, re.I)) {
    const walls = SIDE.findall(_take(text, m.end(), 300)).map(x => _int(x));
    if (walls.length) {
      const l = _int(m.group(1));
      const w = _int(m.group(2));
      found.set(JSON.stringify(['sump', l, w, maxBy(walls)]), ['sump', [l, w, maxBy(walls), new Set(walls).size > 1]]);
    }
  }
  if (!found.size) {
    for (const src of [text, name]) {
      for (const mm of SIZE_TITLE.finditer(src)) {
        const product = _product_of(mm.group(1));
        const size = _size_of(product, _dims(mm.group(2)));
        if (size) {
          const key = JSON.stringify([product, ...size.slice(0, 3)]);
          if (!found.has(key)) found.set(key, [product, size]);
        }
      }
      if (found.size) break;
    }
  }
  const lines = [];
  for (const [product, size] of found.values()) {
    lines.push(_sized(idx, `${text} ${name}`, product, size, qty, `${pyTitle(product)} drawing`));
  }
  if (!lines.length && TITLE_BLOCK.search(text)) {
    // a shop drawing of a sump or rainhead with no overall size written on it: one
    // line to pick the size band for, not the drawing's notes read as items
    const k = re.search(String.raw`(?<![a-z])(sump|rain\s*head)`, `${name} ${text}`, re.I); // "MONUMENT_SUMP2"
    if (k) {
      const product = k.group(1).toLowerCase().includes('rain') ? 'rainhead' : 'sump';
      const [prefix] = _material(text);
      lines.push(_line(`${pyTitle(product)} drawing - ${MATERIAL_NAME[prefix]} ${product}`, qty, 'EA', {
        attrs: { product, material: MATERIAL_NAME[prefix] },
        reason: `The ${product}'s overall size isn't written on the drawing: `
          + 'work it out from the drawing and pick the size band',
      }));
    }
  }
  return lines;
}

// --------------------------------------------------------------------------
// Customer and site address on order forms: the value under its heading
// --------------------------------------------------------------------------

// Keyflash and MSM print a row of headings with the values on the row under them
// ("ACCOUNT  ORDER DATE ..." over "C0210 Metroll Victoria Pty Ltd  12/10/2026"), so the
// general reader, which looks for "Customer: ..." on one line, misses them.
export const FORM_HEADINGS = {
  customer: ['ACCOUNT', 'ACCOUNT NAME', 'CUSTOMER', 'CUSTOMER NAME', 'CLIENT'],
  site_address: ['DELIVERY ADDRESS', 'SITE ADDRESS', 'JOB ADDRESS'],
};
export const HEADING_ROW = re.compile(String.raw`^[A-Z&#./()-]+$`);
export const GROUP_GAP = 14; // points between words of different columns
export const ACCOUNT_CODE = re.compile(String.raw`^[A-Z]{0,4}\d{2,}[A-Z0-9]*\s+`);
export const ICONS = re.compile(String.raw`[\ue000-\uf8ff]`); // symbol-font icons before a heading (Keyflash)
// The estimation reports put a label on the left and its value beside it, wrapped onto
// the lines above and below when it is long:
//     JMP ROOFING &                          Site Address
//     Report For Company:          Ph:       UNIT 10 LOT 19 NO 41 McHARRY
//     PLUMBING                               CIRCUIT CORIO
export const LABEL_BLOCKS = { customer: ['report for company'], site_address: ['site address', 'delivery address', 'job address'] };
export const ADDRESS = re.compile(String.raw`^(?:lot|unit|shop|factory|level)\b|^\d|\b(?:st|street|rd|road|ave|avenue|ct|court|dr|drive|`
  + String.raw`pl|place|lane|way|cres|crescent|blvd|boulevard|hwy|highway|pde|parade|cct|circuit|close|grove)\b`,
re.I);

export function _word_rows(words, tol = 3) {
  const rows = [];
  words = words.map(w => ({ ...w, text: pyStrip(ICONS.sub('', w.text)) }));
  for (const w of sortByKey(words.filter(x => x.text), x => [x.top, x.x0])) {
    if (rows.length && Math.abs(rows.at(-1)[0].top - w.top) <= tol) rows.at(-1).push(w);
    else rows.push([w]);
  }
  return rows.map(r => sortByKey(r, x => x.x0));
}

/** A row's words in column groups, split where the gap between words is wide. */
export function _groups(row) {
  const groups = [[row[0]]];
  for (const w of row.slice(1)) {
    if (w.x0 - groups.at(-1).at(-1).x1 > GROUP_GAP) groups.push([w]);
    else groups.at(-1).push(w);
  }
  return groups.map(g => [g.map(w => w.text).join(' '), (g[0].x0 + g.at(-1).x1) / 2]);
}

/** Values beside a label, on its line and the lines just above and below it: the words
 * between the label and the next "Xxx:" label to its right, up to a line that starts
 * back in the label's column. */
export function _label_blocks(page, rows) {
  const found = {};
  const width = page.width || 600;
  rows.forEach((row, r) => {
    const low = row.map(w => pyRstrip(w.text.toLowerCase(), ':'));
    for (const [field, labels] of Object.entries(LABEL_BLOCKS)) {
      for (const label of labels) {
        const want = pySplit(label);
        const n = want.length;
        for (let k = 0; k < row.length - n + 1; k++) {
          if (_hasOwn(found, field) || !want.every((x, j) => low[k + j] === x)) continue;
          const x1 = row[k + n - 1].x1;
          const top = row[k].top;
          const next = row.slice(k + n).find(w => w.text.endsWith(':'));
          const right = next ? next.x0 : width;
          const lines = [];
          for (const other of rows.slice(Math.max(0, r - 2), r + 4)) {
            const dy = other[0].top - top;
            if (dy < -12 || dy > 22) continue;
            const starts_left = other.some(w => w.x0 < x1 - 5);
            if (other !== row && starts_left) {
              if (dy > 0) break; // the next label's line
              continue;
            }
            const words = other.filter(w => x1 + 2 < w.x0 && w.x0 < right - 2).map(w => w.text);
            if (words.length) lines.push(words.join(' '));
          }
          const value = pyStrip(re.sub(String.raw`\s+`, ' ', lines.join(' ')), ' ,;:-');
          if (re.search('[A-Za-z]{2}', value) && (field !== 'site_address' || ADDRESS.search(value))) found[field] = value;
        }
      }
    }
  });
  return found;
}

/** {"customer": ..., "site_address": ...} read from an order form's heading rows, and
 * the company a Flashit order is from (its first line). */
export function form_fields(pages) {
  const found = {};
  for (const page of pages) {
    const rows = _word_rows(page.words || []);
    rows.forEach((row, r) => {
      const headings = _groups(row);
      for (const [field, names] of Object.entries(FORM_HEADINGS)) {
        headings.forEach(([head, centre], k) => {
          if (_hasOwn(found, field) || !names.includes(head)) return;
          // the first row under the heading that isn't more headings
          for (const nxt of rows.slice(r + 1, r + 4)) {
            if (nxt[0].top - row[0].top > 40) break;
            if (nxt.every(w => HEADING_ROW.match(w.text))) continue;
            const values = _groups(nxt);
            // the value nearest this heading, and nearer it than any other heading
            let [text, at] = minBy(values, v => Math.abs(v[1] - centre)); // eslint-disable-line prefer-const
            if (minBy(_range(0, headings.length), j => Math.abs(headings[j][1] - at)) === k) {
              text = field === 'customer' ? ACCOUNT_CODE.sub('', text) : text;
              text = pyStrip(text, ' ,;-');
              if (re.search('[A-Za-z]{2}', text)) found[field] = text;
            }
            break;
          }
        });
      }
    });
    for (const [field, value] of Object.entries(_label_blocks(page, rows))) {
      if (!_hasOwn(found, field)) found[field] = value;
    }
  }
  const text = pages.map(p => p.text || '').join('\n');
  if (!_hasOwn(found, 'customer') && re.search(String.raw`flashit\.app`, text, re.I)) {
    const first = splitlines(text).map(ln => pyStrip(ln)).find(ln => ln) ?? '';
    if (first && !first.toLowerCase().includes('no company') && !re.search(String.raw`@|\d{6,}`, first)) found.customer = first;
  }
  return found;
}

// --------------------------------------------------------------------------
// Lines the general reader found
// --------------------------------------------------------------------------

/** Codes for the general reader's own lines when the line says what decides them: a
 * flashing's girth, folds and colour, or a rainhead's or sump's size. */
export function _improve(lines, idx) {
  let changed = false;
  for (const ln of lines) {
    const text = ['description', 'material', 'colour'].map(k => _s(_get(ln, k, null))).join(' ');
    if (idx.cat.codes_in(_get(ln, 'description', null)).length) continue; // a code written on the line is taken as it is
    if (truthy(_get(ln, 'girth_mm', null)) && truthy(_get(ln, 'folds', null))) {
      const g0 = _floatOrNull(ln.girth_mm);
      const f0 = _floatOrNull(ln.folds);
      if (g0 === null || f0 === null || !Number.isFinite(g0) || !Number.isFinite(f0)) continue;
      const g = Math.trunc(g0);
      const f = Math.trunc(f0);
      // a girth and folds make it a custom flashing whatever it's for: a box gutter
      // "600 Cut 4 bend" is FC600G4F, not a box gutter rainhead receiver
      const [codes, band, assumed] = idx.flashing_codes(text, g, f);
      if (codes.length) {
        const note = assumed ? `; ${COLOUR_NOTE}` : '';
        Object.assign(ln, {
          codes, code_fill: 'low', code_reason: `Girth ${g} in the ${_str(band)} girth band, ${f} folds${note}: check it`,
        });
        changed = true;
      } else if (idx.flashing_missing(text, g, f)) {
        Object.assign(ln, { codes: [], code_fill: null, code_reason: idx.flashing_missing(text, g, f) });
        changed = true;
      }
      continue;
    }
    const desc = _s(_get(ln, 'description', null));
    if (_get(ln, 'product', null) === 'gutter' && !truthy(_get(ln, 'girth_mm', null)) && BOX_GUTTER.search(desc)
      && !NOT_BOX_GUTTER.search(desc)) {
      // "Box Gutter (500Wx200D)", or "Box Gutter" with the size from the notes ("500x200")
      const m = BOX_SIZE.search(desc);
      const size = m ? m.groups() : _s(_get(ln, 'box_size', null)).split('x');
      if (size.length === 2 && size.every(s => isDigit(s))) {
        const w = _int(size[0]);
        const d = _int(size[1]);
        const g = w + 2 * d + BOX_GUTTER_EDGES;
        let f;
        if (truthy(_get(ln, 'folds', null))) {
          const v = _floatOrNull(ln.folds);
          f = v === null || !Number.isFinite(v) ? BOX_GUTTER_FOLDS : Math.trunc(v);
        } else {
          f = BOX_GUTTER_FOLDS;
        }
        const [codes, band, assumed] = idx.flashing_codes(text, g, f);
        if (codes.length) {
          const where = m ? '' : "the report's notes give the box gutter as ";
          const in_band = band !== g ? `, in the ${_str(band)} girth band` : '';
          const note = assumed ? `; ${COLOUR_NOTE}` : '';
          Object.assign(ln, {
            girth_mm: g,
            folds: f,
            codes,
            code_fill: 'low',
            code_reason: (`No girth on the report: ${where}${w}W x ${d}D, so ${w} + 2 x ${d} + `
              + `${BOX_GUTTER_EDGES} for the edges = ${g} girth${in_band}, ${f} folds`
              + `${note}: check it`),
          });
          changed = true;
          continue;
        }
        if (idx.flashing_missing(text, g, f)) {
          Object.assign(ln, {
            girth_mm: g, folds: f, codes: [], code_fill: null, code_reason: idx.flashing_missing(text, g, f),
          });
          changed = true;
          continue;
        }
      }
    }
    if (_get(ln, 'product', null) === 'flashing' && !truthy(_get(ln, 'girth_mm', null)) && !truthy(_get(ln, 'folds', null))) {
      const standard = STANDARD_FLASHINGS.find(s => s[0].search(_s(_get(ln, 'description', null)))) ?? null;
      if (standard) {
        const [, name, g, f] = standard;
        const [codes, band, assumed] = idx.flashing_codes(text, g, f);
        if (codes.length) {
          const note = assumed ? `; ${COLOUR_NOTE}` : '';
          Object.assign(ln, {
            girth_mm: g,
            folds: f,
            codes,
            code_fill: 'low',
            code_reason: (`No girth or folds on the report: the standard ${name}, ${g} girth `
              + `${f} folds${note}: check it`),
          });
          changed = true;
        } else if (idx.flashing_missing(text, g, f)) {
          Object.assign(ln, {
            girth_mm: g, folds: f, codes: [], code_fill: null, code_reason: `The standard ${name}: ${idx.flashing_missing(text, g, f)}`,
          });
          changed = true;
        }
        continue;
      }
    }
    const m = SIZE_TITLE.search(_s(_get(ln, 'description', null)));
    if (m && _product_of(m.group(1)) === 'sump' && _dims(m.group(2)).length === 2) {
      // "Sump 300x300": no depth, so every height of the size band is offered
      const [prefix] = _material(text);
      const b = idx.band(`${prefix}SU`, [..._dims(m.group(2)), 0], true);
      if (b) {
        const codes = sortByKey(_range(100, 1300, 100).map(h => `${prefix}SU${_str(b[0])}X${_str(b[1])}X${h}`)
          .filter(c => idx.cat.get(c)), c => _int(_rsplit1(c, 'X')[1]));
        if (codes.length) {
          Object.assign(ln, {
            codes,
            code_fill: null,
            code_reason: `The sump's depth isn't given: pick the height of the <= ${_str(b[0])}x${_str(b[1])} band`,
          });
          changed = true;
        }
      }
      continue;
    }
    if (m) {
      const product = _product_of(m.group(1));
      const size = _size_of(product, _dims(m.group(2)));
      if (size) {
        const sized = _sized(idx, text, product, size, _get(ln, 'quantity', null), pyTitle(product));
        if (truthy(sized.codes)) {
          Object.assign(ln, { codes: sized.codes, code_fill: sized.code_fill, code_reason: sized.code_reason });
          changed = true;
        }
      }
    }
  }
  return changed;
}

/** [lines, notes] for a document with one of the layouts above, or null to keep the
 * general reader's lines. `lines` are those lines: given codes here where their wording
 * decides one. */
export function read_orders(pages, filename, catalogue, lines) {
  if (catalogue === null || catalogue === undefined || !truthy(catalogue.items)) return null;
  const idx = _index(catalogue);
  for (const read of [() => _work_order(pages, idx), () => [_labels(pages, idx), []],
    () => [_flashit_flashings(pages, idx), []], () => [_flashit_items(pages), []],
    () => [_drawings(pages, filename, idx), []]]) {
    const [found, notes] = read();
    if (found.length) return [found, notes];
  }
  if (_improve(lines, idx)) return [lines, []];
  return null;
}
