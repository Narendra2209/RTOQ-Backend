/**
 * Turning read lines into quote lines: merging cut lists, picking codes from the
 * catalogue, fitting quantities to the item's own unit, and splitting lines into MYOB rows.
 *
 * Port of quote_bridge/quoting.py. Python tuples are arrays here; the (colour, finish) key
 * of a coloured item is the string "colour\tfinish" so it can be compared and used as a
 * Map key. Every function is synchronous.
 */

import * as store from './store.js';
import {
  PREFIX_WEIGHT, code_key, screw_size_last, tokens,
  pyRx, get, text, truthy, pyStr, pySum, intOf, asciiDigits, cpSlice, cmpCp,
} from './matching.js';
import { COLOURS, COUNTED } from './reader.js';
import {
  pyRound, pyFloat, pyStrip, pyRstrip, pyTitle, fmtG, fixed, isUpper, escapeRx, maxBy, minBy, sortByKey, Counter,
} from './py.js';

// With no AI to choose, every line gets the catalogue item that fits it best, marked
// unsure (amber) for a person to check. An item fits when it has what the line says
// (rare words counting for more) and is the same kind of thing: a downpipe line takes a
// downpipe, not a downpipe clip or offset; a Colorbond Monument line doesn't take a zinc
// item; a line that doesn't say Matt, Ultra, custom or tapered doesn't get one. When
// several items fit as well, the plain one is taken if the others are the same item with
// something extra ("NON - SLOTTED"); otherwise the shortlist's first, and the reason names
// the others (a left or a right hand stop end) so the person can swap it.
// The colour is decided apart from the item (see _Colours): the line's words pick the item,
// then its colour picks that item's code in that colour, or the line is left blank saying
// the item doesn't come in it. A line is left blank only when nothing in the catalogue
// comes close.
export const PREFILL_MIN_FIT = 0.51; // below this the closest item is too far off to offer: an item of
//                                      another kind, colour or thickness (marked down by half) never gets in
export const PREFILL_SURE = 0.6; // from this, with nothing against it, it's "best match"
export const PREFILL_TIE = 0.02; // fits this close count as equal
export const PREFILL_LOOK_AT = 30; // shortlist places considered

// -- Python's float() / int() -------------------------------------------------------

/** float(v), or null where Python raises TypeError / ValueError. */
function toFloat(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return Number(v);
  if (typeof v === 'string') return pyFloat(asciiDigits(v));
  return null;
}

/** float(v) where Python lets the error through. */
function mustFloat(v) {
  const f = toFloat(v);
  if (f === null) throw new TypeError(`could not convert to float: ${pyStr(v)}`);
  return f;
}

/** int(x) of a float: OverflowError for infinity, ValueError for nan. */
function intOfFloat(x) {
  if (Number.isNaN(x)) throw new RangeError('cannot convert float NaN to integer');
  if (!Number.isFinite(x)) throw new RangeError('cannot convert float infinity to integer');
  return Math.trunc(x) || 0;
}

/** Python's float a // b (CPython float_floor_div). */
function floordiv(vx, wx) {
  if (wx === 0) throw new RangeError('float floor division by zero');
  let mod = vx % wx;
  let div = (vx - mod) / wx;
  if (mod && (wx < 0) !== (mod < 0)) {
    mod += wx;
    div -= 1.0;
  }
  if (div) {
    let floor = Math.floor(div);
    if (div - floor > 0.5) floor += 1.0;
    return floor;
  }
  return vx / wx < 0 || Object.is(vx / wx, -0) ? -0 : 0;
}

/** Python's a == b on values read from JSON (None, numbers, strings, lists, dicts). */
function pyEq(a, b) {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (typeof a === 'boolean') a = Number(a);
  if (typeof b === 'boolean') b = Number(b);
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => pyEq(x, b[i]));
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every(k => Object.hasOwn(b, k) && pyEq(a[k], b[k]));
}

const isSubset = (a, b) => {
  for (const v of a) if (!b.has(v)) return false;
  return true;
};
const intersects = (a, b) => {
  for (const v of a) if (b.has(v)) return true;
  return false;
};
const intersection = (a, b) => new Set([...a].filter(v => b.has(v)));

// --------------------------------------------------------------------------

const _SPLIT_CUTS = pyRx('\\s+-\\s+\\d+\\s*/\\s*\\d');

/** A cutting list sometimes comes back as one line per cut length. Put each item
 * back on one line: the metres added up, every cut length kept. */
export function _merge_cut_lines(lines) {
  const out = [];
  const firstOf = new Map();
  for (const ln of lines) {
    const desc = text(get(ln, 'description'));
    const m = _SPLIT_CUTS.exec(desc);
    const base = pyStrip(m ? desc.slice(0, m.index) : desc);
    // "Cut list" is the reader's name for a list whose item it couldn't tell: two of
    // them are not the same item
    if (!truthy(get(ln, 'cut_lengths')) || !base || base.toLowerCase().startsWith('cut list')) {
      out.push(ln);
      continue;
    }
    const key = `${base.toLowerCase()}\u0000${text(get(ln, 'unit')).toUpperCase()}`;
    const first = firstOf.get(key);
    if (first === undefined) {
      firstOf.set(key, ln);
      out.push(ln);
      continue;
    }
    const a = toFloat(truthy(get(first, 'quantity')) ? first.quantity : 0);
    const b = toFloat(truthy(get(ln, 'quantity')) ? ln.quantity : 0);
    if (a === null || b === null) {
      out.push(ln);
      continue;
    }
    first.quantity = pyRound(a + b, 3);
    first.cut_lengths = `${pyStr(first.cut_lengths)}, ${pyStr(ln.cut_lengths)}`;
    first.description = `${base} - ${first.cut_lengths}`;
    const isNum = v => typeof v === 'number' || typeof v === 'boolean';
    if (isNum(get(first, 'pieces')) && isNum(get(ln, 'pieces'))) first.pieces = Number(first.pieces) + Number(ln.pieces);
  }
  return out;
}

export const _CUTS_IN_TEXT = pyRx('\\b\\d+\\s*[/@]\\s*\\d+(?:\\.\\d+)?\\b', 'g');
const _COVER = pyRx('\\(\\s*\\d+(?:\\.\\d+)?\\s*(?:sq\\.?\\s*m|sqm|m2|m²)\\s*cover\\s*\\)', 'gi');
const _CUT_GIRTH = pyRx('\\b(\\d{2,4})\\s*(?:mm\\s*)?cut\\b(?!\\s*(?:list|to|lengths?))', 'gi');
const _SPACES = pyRx('\\s+', 'g');
const _TAIL = pyRx('[\\s,;-]+$', 'g');

/** The line as a catalogue query. Its cut list is kept in cut_lengths, so the cuts
 * are taken out of the description ("44/5500", "6500mm"): they are lengths the item is
 * cut to, not sizes of the item. "300 cut" on a flashing is its girth. A work order's
 * line is matched on its words without another code list's codes (match_text). */
export function _query_line(ln) {
  let desc = text(truthy(get(ln, 'match_text')) ? ln.match_text : get(ln, 'description'));
  for (const [, , mm] of text(get(ln, 'cut_lengths')).matchAll(CUT_LENGTHS_G)) {
    const metres = escapeRx(fmtG(intOf(mm) / 1000));
    desc = desc.replace(pyRx(`(?<![\\d.])${mm}\\s*mm\\b|(?<![\\d.])${metres}\\s*(?:m|mtrs?|metres?)\\b`, 'gi'), ' ');
  }
  desc = desc.replace(_CUTS_IN_TEXT, ' ');
  // "Sisalation (72Sqm cover)": how much a roll covers, not a size of the item
  desc = desc.replace(_COVER, ' ');
  desc = desc.replace(_CUT_GIRTH, '$1 girth');
  if (get(ln, 'product') === 'screw') {
    desc = screw_size_last(desc); // "12x25 Metal Teck Screws" -> "Metal Teck Screws 12x25"
  }
  desc = pyStrip(desc.replace(_SPACES, ' ').replace(_TAIL, ''));
  return { ...ln, description: desc };
}

// a size in a pop's own wording: "100x50 Pops", "90 Round Pop"
export const _SIZE_WORDS = pyRx('(?<![\\d.])\\d{2,3}(?![\\d.])');

// What the line itself says. Material, colour and profile it only took from elsewhere
// in the document (a spring clip given the gutter's colour) count for half, as they do
// when shortlisting.
export const SAID_FIELDS = ['description', 'thickness', 'girth_mm', 'folds', 'length_mm'];

// Where a flashing goes. A line with a girth and folds is a custom flashing whatever it
// is used for (FC300G3F-MO for a "barge flashing 300 girth 3 folds", FC400G5F-MO for a
// "single flashing 400 cut 5 bend"), so these words don't count against a custom flashing.
export const FLASHING_USES = new Set(['barge', 'apron', 'capping', 'cap', 'parapet', 'soaker', 'sill', 'head', 'wall',
  'hip', 'ridge', 'valley', 'transition', 'junction', 'side', 'change',
  'single', 'step', 'boundary', 'chimney', 'gable',
  'lead']); // "Step Flashing (Lead Flashing) 350cut 4bend": folded, so a custom flashing

// COLOURS comes from reader.js: the tables made from it are filled in on first use, so
// this module may load before reader.js has finished loading.
export let COLOUR_WORDS = null;
export const MATERIAL_OF = {
  colorbond: 'colorbond', zincalume: 'zinc', zinc: 'zinc', galvanised: 'galvanised',
  aluminium: 'aluminium', copper: 'copper', stainless: 'stainless',
};
const materialOf = t => (Object.hasOwn(MATERIAL_OF, t) ? MATERIAL_OF[t] : undefined);
export const FINISHES = new Set(['matt', 'ultra']);
// Versions of an item that are only right when the line asks for them
export const SPECIALS = new Set(['custom', 'tapered', 'mini', 'overflow']);
const FINISHES_SPECIALS = new Set([...FINISHES, ...SPECIALS]);
export const PROFILE_WORDS = new Set(tokens('corodek corrugated 5rib trimdek lock kliplok spandek longline metrib quad '
  + 'ogee squareline'));
// Words that make an item a different kind of thing from the line if the line doesn't
// say them (in its description or its item class): a "100 X 75 OFFSET" is not a
// downpipe, "BATTEN SCREW" is not a batten, a DAMBUSTER device is not a box gutter.
export const KIND_WORDS = new Set(tokens('clip offset bracket mitre screw rivet pop bend elbow strap corner angle cast panel '
  + 'cover cladding sealant silicone spreader saddle shoe adaptor reducer plug joiner '
  + 'mould rainhead sump outlet nozzle hanger board tool paint spray tape washer bolt '
  + 'nail filler strip foam dambuster receiver fascia'));
// Names for the same kind of thing: a corner is sold as a cast angle or a mitre.
export const SAME_KIND = { corner: new Set(tokens('corner angle mitre cast')) };
// One of these must be in the item's description or class for the line's kind of product.
export const PRODUCT_NOUNS = Object.fromEntries(Object.entries({
  downpipe: 'downpipe dp', gutter: 'gutter', batten: 'batten', rainhead: 'rainhead',
  sump: 'sump', valley: 'valley', barge: 'barge', fascia: 'fascia', rivet: 'rivet',
  bracket: 'bracket', 'stop end': 'stop', 'spring clip': 'clip', 'over strap': 'strap',
  corner: 'corner angle mitre', ridge: 'ridge roll', hip: 'hip ridge roll', flashing: 'flashing',
}).map(([k, v]) => [k, new Set(tokens(v))]));
export const NOT_COLOURS = new Set(tokens('bag bags box pack length lengths mt per colorbond colourbond matt ultra zincalume '
  + 'zinc galvanised aluminium gutter downpipe flashing quad class coil finish girth '
  + 'fold folds paint tapered vmzinc spectrum pentagon'));
export const THICKNESS = /^\.[0-9]{2,3}$/; // fullmatch on a token (tokens are ASCII)
const _colour_words = new Map();
const _CODE_COLOUR = pyRx('-[a-z]{2,3}$');

/** Colour names: the Colorbond list, plus whatever the catalogue's own coloured items
 * end in (codes like FC300G3F-MO / ...-MOM: "... MONUMENT", "... MONOLITH MATT"). */
export function _colours() {
  _tables();
  const cat = store._catalogue;
  if (!_colour_words.has(cat)) {
    const counts = new Counter();
    for (const it of cat.items) {
      if (_CODE_COLOUR.test(code_key(get(it, 'code')))) {
        const words = tokens(get(it, 'desc', '')).filter(w => /^[a-z]+$/.test(w) && !NOT_COLOURS.has(w));
        if (words.length) counts.add(words.at(-1));
      }
    }
    _colour_words.clear();
    const all = new Set(COLOUR_WORDS);
    for (const [w, n] of counts) if (n >= 3) all.add(w);
    _colour_words.set(cat, all);
  }
  return _colour_words.get(cat);
}

// --------------------------------------------------------------------------
// One item in its colours
// --------------------------------------------------------------------------
// MYOB ends a coloured item's code with its colour: SDN4M6025-MF-PMO / -PBG, FASBCB-MO,
// VESP30DW, "VALLEYCB - MO". The items whose codes differ only there are one item in its
// colours. The line's words decide which item it is; its colour (the document's, or
// Monument when none is given) then picks that item's code. So the code doesn't hang on how
// each colour's description happens to be worded (Monument's 25 mm screw is "SDS, Hex Neo,
// MULTIFIXX", Blue Gum's "SCREW, Hex Neo, MULTI-FIXX"), and a colour the item doesn't come
// in (Terrain, before MYOB has it) is said so instead of another colour being taken.

// "Surfmist" and "Surf Mist", "Blue Gum" and "Bluegum" are one colour: keyed by their words
// (a Map: words joined -> [their Set, the name])
export let COLOUR_KEYS = null;

function _tables() {
  if (COLOUR_WORDS !== null) return;
  const words = new Set();
  for (const c of COLOURS) for (const t of tokens(c)) words.add(t);
  const keys = new Map();
  for (const c of COLOURS) {
    const k = tokens(c).join(' ');
    if (!keys.has(k)) keys.set(k, [new Set(tokens(c)), c]);
  }
  COLOUR_KEYS = keys;
  COLOUR_WORDS = words;
}
try {
  _tables();
} catch (exc) {
  if (!(exc instanceof ReferenceError)) throw exc; // reader.js still loading: on first use
}

// the code before its colour letters: "sdn4m6025-mf-" + "pmo", "vesp30" + "dw"
export const COLOUR_SUFFIX = pyRx('^(.*[\\d.\\-])([a-z]{2,4})$');
const _colour_index = new Map();

/** A (colour, finish) key as one string. */
const ckey = (colour, finish) => `${colour}\t${finish}`;

/** The one Colorbond colour among `words` (normalised tokens), or null. */
export function _colour_key(words) {
  _tables();
  const found = [];
  for (const [k, [ts]] of COLOUR_KEYS) if (isSubset(ts, words)) found.push(k);
  return found.length === 1 ? found[0] : null;
}

export function _colour_name(key) {
  _tables();
  const [colour, finish] = key.split('\t');
  return [COLOUR_KEYS.get(colour)[1], ...finish.split('/').filter(f => f).map(f => pyTitle(f))].join(' ');
}

/** The catalogue's coloured items grouped into one item in its colours, worked out
 * once per catalogue. */
export class _Colours {
  constructor(cat) {
    _tables();
    this.base = new Map(); // item index -> code without its colour letters
    this.colour = new Map(); // item index -> "colour\tfinish" of a coloured item
    this.members = new Map(); // code without colour -> Map("colour\tfinish" -> item index)
    cat.items.forEach((it, i) => {
      const m = COLOUR_SUFFIX.exec(code_key(it.code));
      if (m) this.base.set(i, m[1]);
      const words = cat.toks[i]; // the description's words, worked out when the catalogue loaded
      const colour = _colour_key(words);
      if (!colour) return;
      const key = ckey(colour, [...intersection(words, FINISHES)].sort(cmpCp).join('/'));
      // coloured even when its code spells the colour out (CS55STDMONUMENT): such an
      // item is in its own colour only, never taken for another
      this.colour.set(i, key);
      if (m) {
        // two codes for one colour (ROASD403-PDW and -PWH): the first is kept
        if (!this.members.has(m[1])) this.members.set(m[1], new Map());
        const mem = this.members.get(m[1]);
        if (!mem.has(key)) mem.set(key, i);
      }
    });
  }

  _members(b) {
    return this.members.get(b) ?? new Map();
  }

  /** The code an item shares with its other colours, or null for an item that
   * isn't coloured or comes in one colour only. */
  family(i) {
    const b = this.colour.has(i) ? this.base.get(i) : undefined;
    return b && this._members(b).size >= 2 ? b : null;
  }

  /** The item `i` is, in colour `want`: an item index, or null when it doesn't
   * come in that colour. */
  in_colour(i, want) {
    const b = this.family(i);
    return b ? (this._members(b).get(want) ?? null) : null;
  }

  /** The family the owner's mapping names when it names one item in its colours
   * ("roofing screw" -> SDN4M6050-MF-P..., "whirlybird" -> VESP30...), else null. */
  owned(pins) {
    const bases = new Set();
    for (const i of pins) bases.add(this.base.has(i) ? this.base.get(i) : null);
    if (bases.size !== 1 || bases.has(null)) return null;
    const b = [...bases][0];
    return this._members(b).size >= 2 ? b : null;
  }

  names(b) {
    return [...this._members(b).keys()].map(_colour_name).sort(cmpCp).join(', ');
  }

  /** The item's code without its colour, as MYOB writes it: "SDN4M6025-MF-P...",
   * "VALLEYCB - ...". */
  label(b) {
    const first = this._members(b).values().next();
    if (first.done) return `${b.toUpperCase()}...`;
    const code = pyRstrip(pyStr(store._catalogue.items[first.value].code));
    const letters = [...COLOUR_SUFFIX.exec(code_key(code))[2]].length;
    return `${cpSlice(code, 0, -letters)}...`;
  }
}

export function _colour_families() {
  const cat = store._catalogue;
  if (!_colour_index.has(cat)) {
    _colour_index.clear();
    _colour_index.set(cat, new _Colours(cat));
  }
  return _colour_index.get(cat);
}

export const NOT_COLORBOND = new Set(['zinc', 'galvanised', 'aluminium', 'copper', 'stainless']);

const inherited = ln => {
  const v = get(ln, 'inherited');
  return truthy(v) ? v : [];
};

/** The colour (and Matt / Ultra finish) the line is to be in, or null. A zinc or galv
 * line keeps its material: a colour it only took from the rest of the document (the
 * roof's) doesn't make it Colorbond. */
export function _wanted(ln, q) {
  const own = truthy(get(ln, 'colour')) && !inherited(ln).includes('colour');
  if (NOT_COLORBOND.has(q.material) && !own) return null;
  const said = truthy(get(ln, 'colour')) ? ln.colour : get(ln, '_default_colour');
  const colour = _colour_key(new Set(tokens(text(said))));
  return colour ? ckey(colour, [...intersection(q.finish, FINISHES)].sort(cmpCp).join('/')) : null;
}

export function _custom_flashing(ln, have) {
  const g = toFloat(get(ln, 'girth_mm'));
  const f = toFloat(get(ln, 'folds'));
  if (g === null || Number.isNaN(g)) return false;
  const girth = intOfFloat(g);
  if (f === null || Number.isNaN(f)) return false;
  const folds = intOfFloat(f);
  return have.has(String(girth)) && have.has(`${folds}fold`);
}

const sameWords = (words, k, p) => {
  if (k + p.length > words.length) return false;
  for (let j = 0; j < p.length; j++) if (words[k + j] !== p[j]) return false;
  return true;
};

/** `words` with every occurrence of each phrase (an array of words) taken out, the
 * longest first ("roofing screw 12x50" before "roofing screw"). */
export function _without(words, phrases) {
  phrases = sortByKey(phrases, p => p.length, true);
  const out = [];
  let k = 0;
  while (k < words.length) {
    let matched = false;
    for (const p of phrases) {
      if (p.length && sameWords(words, k, p)) {
        k += p.length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      out.push(words[k]);
      k += 1;
    }
  }
  return out;
}

const pick = (ln, keys) => Object.fromEntries(keys.map(k => [k, get(ln, k)]));
const _CUSTOM_ORB = pyRx('custom\\s*orb', 'i');

/** What a line asks for, worked out once and then scored against each candidate. */
export class _Query {
  constructor(ln) {
    _tables();
    const cat = store._catalogue;
    this.ln = ln;
    const own = ['material', 'colour', 'profile', 'size'].filter(f => !inherited(ln).includes(f));
    this.pins = cat._groups(cat.query_text(pick(ln, SAID_FIELDS)))[1];
    // "product" is the reader's own label for the line, already in its description
    const noProduct = {};
    for (const [k, v] of Object.entries(ln)) if (k !== 'product') noProduct[k] = v;
    this.full = tokens(cat.query_text(noProduct));
    this.said = tokens(cat.query_text(pick(ln, [...SAID_FIELDS, ...own])));
    this.groups = cat._groups(this.full.join(' '))[0];
    this.said_groups = new Set(cat._groups(this.said.join(' '))[0].map(g => g.key));
    this.product = truthy(get(ln, 'product')) ? ln.product : '';
    this.nouns = Object.hasOwn(PRODUCT_NOUNS, this.product) ? PRODUCT_NOUNS[this.product] : new Set();
    // every word the line says, with the catalogue words synonyms.csv maps them to
    this.asked = new Set(this.full);
    for (const g of this.groups) for (const t of g) this.asked.add(t);
    for (const t of tokens(this.product)) this.asked.add(t);
    if (Object.hasOwn(SAME_KIND, this.product)) for (const t of SAME_KIND[this.product]) this.asked.add(t);
    this.colour_words = _colours();
    // the default colour only chooses between colours: it isn't a word the line says
    this.default_colour = !truthy(get(ln, 'colour')) && truthy(get(ln, '_default_colour'));
    const colour = truthy(get(ln, 'colour')) ? ln.colour : (truthy(get(ln, '_default_colour')) ? ln._default_colour : '');
    this.colours = intersection(new Set(tokens(pyStr(colour))), this.colour_words);
    const materials = tokens(text(get(ln, 'material'))).map(materialOf).filter(m => m !== undefined);
    this.material = materials.length ? materials[0] : null;
    this.finish = intersection(this.asked, FINISHES_SPECIALS);
    if (_CUSTOM_ORB.test(text(get(ln, 'description')))) {
      this.finish.delete('custom'); // Custom Orb is a profile name, not a custom item
    }
    this.thickness = new Set(tokens(text(get(ln, 'thickness'))).filter(t => THICKNESS.test(t)));
  }
}

const groupKeys = gs => new Set(gs.map(g => g.key));

/** How well one catalogue item fits a line: [share of the line the item has, words of
 * the item's description the line doesn't mention, owner-mapped?, penalty from 0 to 1,
 * what is wrong with it]. `blind`: the colour is left out, for choosing the item before
 * its colour picks the code (_Colours). */
export function _fit(q, item, blind = false) {
  _tables();
  const cat = store._catalogue;
  const i = cat._pos.get(item);
  if (i === undefined) return [0.0, new Set(), false, 0.0, []];
  const pinned = q.pins.has(i);
  let groups = q.groups;
  let saidGroups = q.said_groups;
  const mapped = pinned ? cat.synonyms.filter(([, , pin]) => pin.has(i)).map(([say]) => say) : [];
  if (mapped.length) {
    // words the owner mapped to this item (synonyms.csv) are matched by that mapping
    groups = cat._groups(_without(q.full, mapped).join(' '))[0];
    saidGroups = groupKeys(cat._groups(_without(q.said, mapped).join(' '))[0]);
  }
  if (blind) {
    groups = groups.filter(g => !isSubset(g, COLOUR_WORDS));
    // said_groups is only asked "is this group in it?", and every group asked about has
    // just passed the same test, so it needn't be filtered
  }
  const have = cat.toks[i];
  const custom = _custom_flashing(q.ln, have);
  if (custom) groups = groups.filter(g => !isSubset(g, FLASHING_USES));

  let total = 0.0;
  let got = 0.0;
  let saidTotal = 0.0;
  for (const alts of groups) {
    let weight = 0.0;
    let hit = false;
    for (const t of alts) {
      if (cat.idf.has(t)) {
        weight = Math.max(weight, cat.idf.get(t));
        hit = hit || have.has(t);
      } else {
        for (const v of cat._prefix_matches(t)) {
          weight = Math.max(weight, cat.idf.get(v) * PREFIX_WEIGHT);
          hit = hit || have.has(v);
        }
      }
    }
    // "corner" is met by a CAST ANGLE, "downpipe" by DP
    hit = hit || Boolean(q.nouns.size && intersects(alts, q.nouns) && intersects(have, q.nouns));
    if (weight) {
      if (!saidGroups.has(alts.key)) weight *= 0.5;
      else saidTotal += weight;
      total += weight;
      got += hit ? weight : 0.0;
    }
  }
  let share = total ? got / total : (pinned ? 1.0 : 0.0);
  if (mapped.length && !saidTotal) {
    // the owner's mapping accounts for all the line itself says; what it only took
    // from elsewhere in the document (the gutter's Quad on a cast corner) can't count
    // against the item it maps to
    share = 1.0;
  }

  const asked = new Set(q.asked);
  for (const p of mapped) for (const w of p) asked.add(w);
  const desc = new Set(tokens(get(item, 'desc', '')).filter(w => truthy(cat.idf.get(w))));
  const askedLong = [...asked].filter(a => a.length >= 4);
  const extras = new Set([...desc].filter(w => !asked.has(w) && !askedLong.some(a => w.startsWith(a))
    && !(blind && COLOUR_WORDS.has(w))));
  const [penalty, wrong] = _penalty(q, item, desc, asked, pinned, custom, blind);
  return [share, extras, pinned, penalty, wrong];
}

/** How much to mark an item down for being a different product, colour, material,
 * finish or profile from the line, and what to tell the person about it. */
export function _penalty(q, item, desc, asked, pinned, custom, blind = false) {
  _tables();
  let p = 1.0;
  const wrong = [];
  const cls = new Set(tokens(text(get(item, 'class'))));
  // against the default colour only a real Colorbond colour counts: the words learnt from
  // the catalogue take in some that aren't ("CLASS 3" on screws coded -MF)
  const colours = intersection(desc, q.default_colour ? COLOUR_WORDS : q.colour_words);
  if (!blind && q.colours.size && colours.size && !intersects(q.colours, colours)) {
    p *= 0.5;
    wrong.push('its colour is different');
  }
  const materials = new Set([...desc].map(materialOf).filter(m => m !== undefined));
  if (q.material && materials.size && !materials.has(q.material) && !pinned) {
    p *= 0.6;
    wrong.push('its material is different');
  }
  const missing = [...q.finish].filter(f => !desc.has(f));
  if (missing.length) {
    p *= 0.65;
    wrong.push(`it isn't ${pyTitle(missing.sort(cmpCp).join(' / '))}`);
  }
  const thickness = new Set([...desc].filter(t => THICKNESS.test(t)));
  if (q.thickness.size && thickness.size && !intersects(q.thickness, thickness)) {
    p *= 0.5;
    wrong.push('its thickness is different');
  }
  const special = [...desc].filter(w => FINISHES_SPECIALS.has(w) && !asked.has(w) && !(custom && w === 'custom'));
  if (special.length) {
    p *= 0.6;
    wrong.push(`it is ${pyTitle(special.sort(cmpCp).join(' / '))}`);
  }
  const profiles = intersection(desc, PROFILE_WORDS);
  if (truthy(get(q.ln, 'profile')) && profiles.size && !intersects(profiles, asked)) {
    p *= 0.5;
    wrong.push('its profile is different');
  }
  if (!pinned) {
    const descCls = new Set([...desc, ...cls]);
    if ([...descCls].some(w => KIND_WORDS.has(w) && !asked.has(w))) {
      p *= 0.5;
      wrong.push('it is a different kind of item');
    }
    if (truthy(get(q.ln, 'girth_mm')) && truthy(get(q.ln, 'folds'))) {
      if (!custom) {
        p *= 0.3;
        wrong.push('its girth or folds are different');
      }
    } else if (q.nouns.size && !intersects(descCls, q.nouns)) {
      p *= 0.6;
      wrong.push(`it isn't described as a ${q.product}`);
    }
  }
  if (COUNTED.has(q.product) && text(get(item, 'uom')).toUpperCase() === 'LM') p *= 0.8;
  return [p, wrong];
}

export const DEFAULT_COLOUR = 'Monument';
// no colour on these: a zinc valley or a galv barge mitre stays zinc or galv
export const UNCOLOURED = pyRx(
  'zinc|galv|\\bzin\\b|\\bgal\\b|alumin|stainless|copper|pvc|unicote|\\bali\\b|\\balu\\b|\\bmill\\b', 'i');

/** A line with no colour ("TBA", or none given) is quoted in Monument, the owner's
 * default, instead of whichever colour comes first. Kept apart from the line's own
 * colour: it picks between colours of an item and nothing else. */
export function _default_colour(ln) {
  if (truthy(get(ln, 'colour')) || get(ln, 'codes') !== null) return;
  const t = ['description', 'material'].map(k => text(get(ln, k))).join(' ');
  if (!UNCOLOURED.test(t)) ln._default_colour = DEFAULT_COLOUR;
}

/** Shortlist each line in the catalogue and pre-fill the item that fits it best
 * (marked unsure, so a person checks it), quoted in the item's own unit. A code written
 * on the document itself is taken as it is.
 * Returns [lines, warning]. */
export function match_lines(lines) {
  lines.forEach((ln, i) => {
    _default_colour(ln);
    ln.index = i;
    ln.candidates = store.candidates(_query_line(ln));
    ln.code = null;
    ln.match_confidence = null;
    // the document's own count, for fitting again if a person picks another item
    ln.doc_quantity = get(ln, 'quantity');
    ln.doc_unit = get(ln, 'unit');
  });
  if (!lines.length || !store._items.length) return [lines, null];
  const cat = store._catalogue;
  for (const ln of lines) {
    _pick(ln, cat);
    const dflt = get(ln, '_default_colour');
    delete ln._default_colour;
    const item = truthy(get(ln, 'code')) && truthy(dflt) ? cat.get(ln.code) : null;
    if (item && text(get(item, 'desc')).toLowerCase().includes(dflt.toLowerCase()) && truthy(get(ln, 'match_reason'))) {
      const reason = ln.match_reason;
      const note = `colour not given, ${dflt} taken`;
      const tail = ': check it';
      ln.match_reason = reason.endsWith(tail) ? `${cpSlice(reason, 0, -[...tail].length)}; ${note}: check it`
        : `${reason}; ${note}`;
    }
    ln.fit_quantity = get(ln, 'quantity');
  }
  return [lines, null];
}

const pop = (obj, key, dflt) => {
  const v = get(obj, key, dflt);
  delete obj[key];
  return v;
};

/** Codes orders.js worked out from the document's layout (a code on a work order, a
 * flashing's colour, girth and folds, a sump's size band): codes[0] filled in when
 * code_fill says so, every one of them offered first. False if there are none. */
export function _worked_out(ln, cat) {
  const codes = pop(ln, 'codes', null);
  const reason = pop(ln, 'code_reason', '');
  const fill = pop(ln, 'code_fill', null);
  if (codes === null) return false;
  const items = codes.map(c => cat.get(c)).filter(it => it);
  if (items.length) {
    const have = new Set(items.map(it => it.code));
    ln.candidates = [...items.map(it => cat._cand(it)), ...ln.candidates.filter(c => !have.has(c.code))];
  }
  if (!items.length && !truthy(reason)) return false;
  ln.match_reason = reason;
  if (items.length && truthy(fill)) {
    ln.code = items[0].code;
    ln.match_confidence = fill;
    _fit_unit(ln, items[0]);
  }
  return true;
}

export const LINE_UNITS = new Set(['EA', 'EACH', 'LM', 'M', 'QTY', 'NO', 'NOS', 'PCS']);

/** A line that is a code and nothing else ("BSQUASH", "CLOKCLIP — EA"). Codes made of
 * letters alone are left to scoring elsewhere, since many are words as well, but written
 * in capitals on a line of their own they are the code. */
export function _only_code(ln, cat) {
  const words = (text(get(ln, 'description')).match(/[A-Za-z0-9.\-/]+/g) || [])
    .filter(w => !LINE_UNITS.has(w.toUpperCase()));
  if (words.length === 1 && isUpper(words[0]) && cat.get(words[0])) return [cat.get(words[0])];
  return [];
}

export function _pick(ln, cat) {
  _tables();
  if (_worked_out(ln, cat)) return;
  let named = cat.codes_in(get(ln, 'description'));
  if (!named.length) named = _only_code(ln, cat);
  if (named.length) {
    ln.code = named[0].code;
    ln.match_confidence = 'high';
    ln.match_reason = 'Code written on the document';
    _fit_unit(ln, named[0]);
    return;
  }
  if (!ln.candidates.length) {
    ln.match_reason = 'Nothing in the catalogue looks like this line: search for the item';
    return;
  }
  if (text(get(ln, 'description')).startsWith('Cut list')) {
    ln.match_reason = "This cut list doesn't say what item it is: pick one from the list";
    return;
  }
  if (get(ln, 'product') === 'pop' && !truthy(get(ln, 'size')) && !_SIZE_WORDS.test(text(get(ln, 'description')))) {
    // a pop is the downpipe's size (100X50RECPOP, 90ROUPOP...): with no size anywhere
    // in the document any one of them would be a guess
    ln.match_reason = "The document doesn't give the downpipe size, so the pop can't be told: "
      + 'pick the one that suits the downpipes';
    return;
  }

  const q = new _Query(_query_line(ln));
  const want = _wanted(ln, q);
  const colours = _colour_families();
  const pos = cat._pos;

  // The owner's mapping names one item in its colours ("roofing screw" -> the 50 mm
  // Multi-Fixx screws SDN4M6050-MF-P..., "whirlybird" -> VESP30...): that is the item,
  // and the colour picks its code.
  const owned = want ? colours.owned(q.pins) : null;
  if (owned) {
    const j = colours._members(owned).get(want);
    if (j === undefined) {
      ln.match_reason = `The owner's mapping (synonyms.csv) names ${colours.label(owned)}, which isn't in `
        + `the item list in ${_colour_name(want)} (it comes in ${colours.names(owned)}): `
        + 'pick one from the list';
      return;
    }
    const item = cat.items[j];
    ln.match_reason = `Named by the owner's mapping (synonyms.csv), in ${_colour_name(want)}: check it`;
    ln.code = item.code;
    ln.match_confidence = 'low';
    _offer(ln, item, cat);
    _fit_unit(ln, item);
    return;
  }

  let pool = ln.candidates.slice(0, PREFILL_LOOK_AT);
  let fits = _fits(q, pool, want);
  if (want && !_usable(fits, want, colours, pos)) {
    // Nothing on the shortlist fits in the line's colour. The item is chosen without
    // its colour, so it is looked for without it as well: a colour few items come in
    // yet (Terrain) fills the shortlist with those few. One of each item in its colours.
    pool = [...pool];
    const have = new Set(pool.map(c => c.code));
    const families = new Set();
    for (const c of pool) {
      const it = cat.get(c.code);
      if (it) families.add(colours.family(pos.get(it)));
    }
    families.delete(null);
    const blindLine = { ..._query_line(ln), colour: '', _default_colour: null };
    for (const c of store.candidates(blindLine, PREFILL_LOOK_AT * 4)) {
      const it = cat.get(c.code);
      const b = it ? colours.family(pos.get(it)) : null;
      if (have.has(c.code) || (b && families.has(b))) continue;
      pool.push(c);
      have.add(c.code);
      families.add(b);
      if (pool.length >= PREFILL_LOOK_AT * 2) break;
    }
    fits = _fits(q, pool, want);
  }
  let best = 0.0;
  if (fits.length) best = fits.reduce((m, f) => (f[0] > m ? f[0] : m), fits[0][0]);
  if (best < PREFILL_MIN_FIT) {
    const closest = maxBy(fits, f => [f[0], -f[3]], null);
    if (closest && closest[5] >= 0.5) {
      const but = closest[6].length ? `, but ${closest[6].join(' and ')}` : '';
      ln.match_reason = `No item fits well enough to fill in (closest: ${pyStr(closest[4].code)}${but}): `
        + 'pick one from the list';
    } else {
      ln.match_reason = 'Nothing in the catalogue is close to this line: pick one from the list';
    }
    return;
  }
  let tied = fits.filter(f => f[0] >= best - PREFILL_TIE);
  if ((q.material === 'zinc' || q.material === 'galvanised') && !q.colours.size) {
    // a zinc or galv line ("S50T-ZIN") never gets a coloured item picked at random
    const bare = tied.filter(f => !tokens(get(f[4], 'desc', '')).some(t => COLOUR_WORDS.has(t)));
    if (!bare.length) {
      ln.match_reason = `It says ${q.material}, but the items that fit are coloured: pick one from the list`;
      return;
    }
    tied = bare;
  }
  let plainOnly = false;
  if (want) {
    // of the items that fit as well, one that comes in the line's colour (BARMLHCOL-MO,
    // not BARMLHGAL, for a Monument line); when none does, a plain Colorbond one with no
    // colour in its code before one in another colour. A zinc or galv item is never
    // taken for a colour (BARMLHGAL is not a Terrain barge mitre) unless the item comes
    // in nothing else.
    const notMetal = tied.filter(f => !_metal(f[4]).size);
    if (notMetal.length) tied = notMetal;
    const incolour = tied.filter(f => {
      const i = pos.get(f[4]);
      return colours.colour.has(i) && (colours.colour.get(i) === want || colours.in_colour(i, want) !== null);
    });
    const uncoloured = tied.filter(f => !colours.colour.has(pos.get(f[4])));
    plainOnly = !incolour.length && uncoloured.length > 0 && uncoloured.length < tied.length;
    tied = incolour.length ? incolour : uncoloured.length ? uncoloured : tied;
    // an item in several colours is one choice, however each colour's description reads
    const one = [];
    const seen = new Set();
    for (const f of sortByKey(tied, x => x[3])) {
      const b = colours.family(pos.get(f[4]));
      if (b === null || !seen.has(b)) {
        one.push(f);
        seen.add(b);
      }
    }
    tied = one;
  } else if (q.default_colour) {
    // nothing said about colour or material: of the items that fit as well, the one in
    // the default colour (BARMLHCOL-MO, not BARMLHGAL)
    const coloured = tied.filter(f => tokens(get(f[4], 'desc', '')).some(t => q.colours.has(t)));
    if (coloured.length) tied = coloured;
  }
  // the plain one: whatever it has that the line doesn't mention, every other equally
  // good item has too
  const plain = tied.filter(f => tied.every(g => isSubset(f[1], g[1])));
  const chosen = minBy(plain.length ? plain : tied, f => f[3]);
  const [score, , , , , share, wrong] = chosen;
  let item = chosen[4];
  const rivals = plain.length ? [] : sortByKey(tied, f => f[3]).filter(f => f[4] !== item).map(f => f[4].code);

  const i = pos.get(item);
  if (want && colours.colour.has(i) && colours.colour.get(i) !== want) {
    // the item is decided; its colour picks the code
    const j = colours.in_colour(i, want);
    if (j === null) {
      const b = colours.family(i);
      const [what, comes] = b ? [colours.label(b), colours.names(b)]
        : [pyStr(item.code), _colour_name(colours.colour.get(i))];
      ln.match_reason = `The closest item is ${what}, which isn't in the item list in `
        + `${_colour_name(want)} (it comes in ${comes}): pick one from the list`;
      return;
    }
    item = cat.items[j];
  }

  const pct = `${pyRound(share * 100)}% of the line's words`;
  const parts = [score >= PREFILL_SURE && !wrong.length && !rivals.length && !plainOnly
    ? `Best match in the catalogue (${pct})` : `Closest match (${pct})`];
  if (plainOnly) {
    parts.push(`nothing like it is in the item list in ${_colour_name(want)}, so this one has no colour `
      + 'in its code');
  }
  if (wrong.length) parts.push(`but ${wrong.join(' and ')}`);
  if (rivals.length) {
    const more = rivals.length > 3 ? ` and ${rivals.length - 3} more` : '';
    parts.push(`${rivals.slice(0, 3).join(', ')}${more} could fit too`);
  }
  ln.match_reason = `${parts.join('; ')}: check it`;
  ln.code = item.code;
  ln.match_confidence = 'low';
  _offer(ln, item, cat);
  _fit_unit(ln, item);
}

/** [score, extras, pinned, rank, item, share, wrong] for each shortlisted item; only the
 * owner-mapped ones when there are any. Scored without the colour when the line has one
 * (`want`): the colour then picks the code. */
export function _fits(q, pool, want) {
  const cat = store._catalogue;
  let fits = [];
  pool.forEach((c, rank) => {
    const it = cat.get(c.code);
    if (it) {
      const [share, extras, pinned, penalty, wrong] = _fit(q, it, want !== null);
      fits.push([share * penalty, extras, pinned, rank, it, share, wrong]);
    }
  });
  if (fits.some(f => f[2])) fits = fits.filter(f => f[2]); // the owner's mapping decides the family
  return fits;
}

/** Zinc, galv, aluminium... an item no Colorbond colour is. */
export function _metal(item) {
  return new Set(tokens(get(item, 'desc', '')).map(materialOf).filter(m => m !== undefined && NOT_COLORBOND.has(m)));
}

/** Does an item that fits well enough come in colour `want`, or need no colour (a plain
 * Colorbond item)? */
export function _usable(fits, want, colours, pos) {
  let best = 0.0;
  if (fits.length) best = fits.reduce((m, f) => (f[0] > m ? f[0] : m), fits[0][0]);
  if (best < PREFILL_MIN_FIT) return false;
  for (const f of fits) {
    if (f[0] < best - PREFILL_TIE) continue;
    const i = pos.get(f[4]);
    if (colours.colour.has(i)) {
      if (colours.colour.get(i) === want || colours.in_colour(i, want) !== null) return true;
    } else if (!_metal(f[4]).size) {
      return true;
    }
  }
  return false;
}

/** The code filled in is first on the line's list of items to pick from, as it may be
 * the colour of an item the shortlist only had in other colours. */
export function _offer(ln, item, cat) {
  if (ln.candidates.every(c => c.code !== item.code)) ln.candidates.unshift(cat._cand(item));
}

export function _same(a, b) {
  const x = toFloat(a);
  const y = toFloat(b);
  if (x === null || y === null) return pyEq(a, b);
  return Math.abs(x - y) < 1e-9;
}

/** Quantity and unit for a line once a person picks `item` for it: the document's own
 * count fitted to the item (packs, stock lengths, metres), unless the person has changed
 * the quantity since, which is kept. */
export function refit(line, item) {
  const ln = pick(line, ['description', 'quantity', 'unit', 'length_mm', 'cut_lengths']);
  const fitted = get(line, 'fit_quantity');
  const docQty = get(line, 'doc_quantity');
  if ((fitted === null || _same(get(line, 'quantity'), fitted)) && docQty !== null && docQty !== '') {
    ln.quantity = docQty;
    ln.unit = get(line, 'doc_unit');
  }
  _fit_unit(ln, item);
  return {
    quantity: get(ln, 'quantity'),
    unit: truthy(get(ln, 'unit')) ? ln.unit : '',
    uom: truthy(get(ln, 'uom')) ? ln.uom : text(get(item, 'uom')),
    qty_note: truthy(get(ln, 'qty_note')) ? ln.qty_note : '',
    unit_warning: truthy(get(ln, 'unit_warning')) ? ln.unit_warning : '',
    fit_quantity: get(ln, 'quantity'),
  };
}

export const UNIT_ALIASES = {
  M: 'LM', MT: 'LM', MTR: 'LM', METRE: 'LM', METRES: 'LM', 'L/M': 'LM',
  NO: 'EA', NOS: 'EA', EACH: 'EA', PC: 'EA', PCS: 'EA',
  ROLL: 'EA', ROLLS: 'EA', BOXES: 'BOX', SQM: 'M2', LENGTHS: 'LENGTH',
};

// "1000 bag", "500 BOX", "1000Box", "100BAGS" in a description (not "300 box gutter")
export const PACK_SIZE = pyRx('(\\d{2,5})\\s*(?:box|boxes|bag|bags|pack|packs|pk|tub|carton|ctn)\\b(?!\\s*gutter)', 'i');

export function _fmt(x) {
  return fmtG(mustFloat(x));
}

export function _unit_key(u) {
  u = pyStrip(text(u)).toUpperCase();
  return Object.hasOwn(UNIT_ALIASES, u) ? UNIT_ALIASES[u] : u;
}

/** The pack an item is sold in: from its description, or, when that leaves it out
 * (SDN4M6050-MF-PWI "...Class 4, Wilderness"), from the items coded like it. */
export function _pack_size(item) {
  const m = PACK_SIZE.exec(text(get(item, 'desc')));
  if (m) return intOf(m[1]);
  const cat = store._catalogue;
  const key = code_key(get(item, 'code'));
  const prefix = cpSlice(key, 0, -2);
  if (cat === null || [...prefix].length < 6) return 0;
  const sizes = new Counter();
  let lo = 0;
  let hi = cat.code_keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cmpCp(cat.code_keys[mid][0], prefix) < 0) lo = mid + 1;
    else hi = mid;
  }
  for (const [k, i] of cat.code_keys.slice(lo, lo + 200)) {
    if (!k.startsWith(prefix)) break;
    const s = k !== key ? PACK_SIZE.exec(text(get(cat.items[i], 'desc'))) : null;
    if (s) sizes.add(intOf(s[1]));
  }
  if (sizes.size) {
    const [size, n] = sizes.most_common(1)[0];
    if (n >= 2 && n >= 0.6 * pySum(sizes.values())) return size;
  }
  return 0;
}

/** Quote in the item's own unit. Pieces x length becomes lineal metres, a count of
 * screws becomes packs; any other mismatch is flagged so a person fixes the quantity. */
export function _fit_unit(ln, item) {
  const uom = pyStrip(text(get(item, 'uom')));
  if (!uom) return;
  ln.uom = uom;
  delete ln.qty_note;
  delete ln.unit_warning;
  const unit = pyStrip(text(get(ln, 'unit'))).toUpperCase();
  const size = _pack_size(item);
  const qtyOr0 = () => {
    const f = toFloat(truthy(get(ln, 'quantity')) ? ln.quantity : 0);
    return f === null ? 0 : f;
  };
  if (size && _unit_key(uom) === 'EA' && _unit_key(unit || 'EA') === 'EA') {
    const qty = qtyOr0();
    // a count of screws (1500, or 800 of a 1000 bag) becomes packs; a small number
    // may already be the number of packs, so it is only flagged
    if (qty >= size || (qty >= 50 && qty * 20 >= size)) {
      const packs = intOfFloat(-floordiv(-qty, size));
      ln.qty_note = `${_fmt(qty)} pieces = ${packs} packs of ${size} (rounded up)`;
      ln.quantity = packs;
      return;
    }
    if (qty > 0) {
      ln.unit_warning = `Sold in packs of ${size}: is ${_fmt(qty)} the number of packs? Check the quantity`;
      return;
    }
  }
  if (size && _unit_key(uom) === 'EA' && ['BOX', 'PACK'].includes(_unit_key(unit))) {
    // "Roofing Screws  10 Box": already the number of packs, and one of the item is a pack
    const qty = qtyOr0();
    if (qty > 0 && qty < size) {
      ln.qty_note = `${_fmt(qty)} ${_unit_key(unit) === 'BOX' ? 'boxes' : 'packs'} of ${size}`;
      ln.unit = uom;
      return;
    }
  }
  if (_unit_key(uom) === 'LENGTH') {
    // MYOB sells some items "per LENGTH", which is one piece: a stock length ("100 X 50
    // 1800mm" downpipe, a 1.8 m barge roll, 6 m DWV pipe) or a thing on its own (CLOKCLIP,
    // one Cliplok clip, "each" on Metfold's website). A count is that many of them;
    // metres are whole stock lengths when the description gives the length.
    if (['EA', 'SHT'].includes(_unit_key(unit || 'EA'))) {
      const q = get(ln, 'quantity');
      const counted = q !== null && q !== '' ? _fmt(q) : '';
      ln.qty_note = (counted ? `${counted} ${unit || 'EA'} = ${counted} ${uom}: ` : '')
        + `MYOB sells ${pyStr(item.code)} per ${uom}, one piece each`;
      ln.unit = uom;
      return;
    }
    if (_unit_key(unit) === 'LM') {
      const [pieces, how] = _pieces_for(ln, item);
      if (pieces) {
        ln.qty_note = `${how} = ${pieces} ${uom}`;
        ln.quantity = pieces;
        ln.unit = uom;
        return;
      }
    }
  }
  if (!unit || _unit_key(unit) === _unit_key(uom)) return;
  const qty = get(ln, 'quantity');
  const length = get(ln, 'length_mm');
  if (uom.toUpperCase() === 'LM' && ['SHT', 'SHEET', 'SHEETS', 'LENGTH', 'LENGTHS', 'EA', 'NO', 'NOS', 'PC', 'PCS'].includes(unit)) {
    // a length under 100 mm is a misread (6.5 for 6500), not a real sheet
    let lm = 0;
    const len = toFloat(length);
    if (len !== null) {
      if (len >= 100) {
        const qf = toFloat(qty);
        lm = qf === null ? 0 : pyRound(qf * len / 1000, 3);
      }
    }
    if (lm > 0) {
      ln.qty_note = `${_fmt(qty)} x ${_fmt(len / 1000)} m = ${_fmt(lm)} LM`;
      ln.quantity = lm;
      ln.unit = uom;
      return;
    }
  }
  if (_unit_key(uom) === 'EA' && _unit_key(unit) === 'LM') {
    const [pieces, how] = _pieces_for(ln, item);
    if (pieces) {
      ln.qty_note = `${how} = ${pieces} EA`;
      ln.quantity = pieces;
      ln.unit = uom;
      return;
    }
    if (CUT_PIECES.test(text(get(ln, 'cut_lengths')))) {
      // Staff quote cut-list items sold EA (roll top ridge, flashings) in metres,
      // one line per cut length: 2 x 7.80 = 15.60 EA.
      ln.unit = uom;
      ln.qty_note = 'metres; one quote line per cut length';
      return;
    }
  }
  ln.unit_warning = `Document says ${pyStr(get(ln, 'unit'))}, item is sold per ${uom}: check the quantity`;
}

// A stock length in a description: "40MM X 6000MM", "1800MM DOWNPIPE", "BARGE ROLL - 1.8M"
export const STOCK_LENGTH = pyRx('(\\d{4,5})\\s*mm\\b|(\\d+(?:\\.\\d+)?)\\s*m\\b', 'gi');
export const CUT_PIECES = pyRx('(\\d+)\\s*/\\s*\\d{3,5}');

/** Whole stock lengths for an item sold by the piece in a set length (roof battens
 * 6000 / 7500 mm, downpipes) on a line measured in metres. */
export function _pieces_for(ln, item) {
  let metres = toFloat(truthy(get(ln, 'quantity')) ? ln.quantity : 0);
  if (metres === null) metres = 0;
  let stock = 0;
  let first = true;
  for (const m of text(get(item, 'desc')).matchAll(STOCK_LENGTH)) {
    const v = m[1] ? Number(asciiDigits(m[1])) : Number(asciiDigits(m[2])) * 1000;
    if (first || v > stock) stock = v;
    first = false;
  }
  if (stock >= 1000 && metres > 0) {
    stock /= 1000;
    return [intOfFloat(-floordiv(-metres, stock)), `${_fmt(metres)} m in ${_fmt(stock)} m lengths, rounded up`];
  }
  return [0, ''];
}

export const CUT_LENGTHS = pyRx('(\\d+)\\s*/\\s*(\\d{3,5})');
const CUT_LENGTHS_G = pyRx('(\\d+)\\s*/\\s*(\\d{3,5})', 'g');

/** How one screen line goes onto the MYOB quote, the way staff enter it: a cut-list
 * item becomes one row per cut length (pieces x length; a cut under 1 m is charged as
 * 1 m with the real cut in the note, "2@0.700"); a counted item is pieces x 1.00.
 * Returns [qty, pieces, length, note] rows. */
export function _quote_rows(ln) {
  let qty = toFloat(truthy(get(ln, 'quantity')) ? ln.quantity : 0);
  if (qty === null) qty = 0;
  const cuts = [...text(get(ln, 'cut_lengths')).matchAll(CUT_LENGTHS_G)].map(m => [intOf(m[1]), intOf(m[2]) / 1000]);
  // Only when the cut list still adds up to the quantity; an edited quantity wins.
  if (cuts.length && Math.abs(pySum(cuts.map(([n, m]) => n * m)) - qty) <= Math.max(0.05, qty * 0.01)) {
    return cuts.map(([n, m]) => {
      const len = m >= 1.0 ? m : 1.0;
      return [pyRound(n * len, 3), n, len, m < 1 ? `${n}@${fixed(m, 3)}` : ''];
    });
  }
  if (_unit_key(get(ln, 'uom')) === 'EA' && qty === intOfFloat(qty)) return [[qty, qty, 1.0, '']];
  return [[qty, null, null, '']];
}
