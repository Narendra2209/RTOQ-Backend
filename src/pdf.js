/**
 * pdfplumber 0.11.10's page API in JavaScript: the pure-Python part of pdfplumber that the
 * reader uses (tables, text, words, filter, crop), ported line by line so it gives the very
 * same strings and numbers. The PDF itself is read by src/pdfobjects.js (`load_pages`),
 * which gives each page's objects exactly as pdfplumber's `page.objects` lists them; this
 * module only computes on those objects.
 *
 * Ported from pdfplumber/page.py, container.py, table.py, utils/clustering.py,
 * utils/geometry.py, utils/text.py and utils/generic.py. Python names are kept; Python
 * keyword arguments become one options object (`page.extract_text({layout: true,
 * x_tolerance: 1.5})`), as pdfplumber's own API is keyword-based.
 *
 * pdfplumber: Copyright (c) 2015, Jeremy Singer-Vine. MIT License: the full notice is in
 * THIRD_PARTY_LICENSES.txt at the backend's root.
 *
 * A page can be built straight from a page record (`page_from_record(record)` or
 * `new Page(record)`): `{page_number, width, height, bbox, mediabox, cropbox, rotation,
 * initial_doctop, objects: {char: [...], rect: [...], line: [...], curve: [...]}}`.
 */

import { cmpTuple, pyStrip } from './py.js';

// -- Python behaviours ------------------------------------------------------

export class ValueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValueError';
  }
}

export class AssertionError extends Error {
  constructor(message = '') {
    super(message);
    this.name = 'AssertionError';
  }
}

export class IndexError extends Error {
  constructor(message = '') {
    super(message);
    this.name = 'IndexError';
  }
}

/** Python's min(a, b) / max(a, b): the first one wins a tie (matters only for -0.0). */
const pmin = (a, b) => (b < a ? b : a);
const pmax = (a, b) => (b > a ? b : a);

/** Python's round(x) for a float: an int, halves to the even side. x - floor(x) is exact
 * for every double, so the half test is exact too. */
function round0(x) {
  const f = Math.floor(x);
  const d = x - f;
  const r = d < 0.5 ? f : d > 0.5 ? f + 1 : (f % 2 === 0 ? f : f + 1);
  return r + 0; // no -0
}

/** Python 3.12's sum() of floats (start 0): Neumaier-compensated, as CPython adds them
 * (a plain running total differs in the last bit). */
function pySum(xs) {
  if (!xs.length) return 0;
  let f = 0 + xs[0];
  let c = 0;
  for (let i = 1; i < xs.length; i++) {
    const x = xs[i];
    const t = f + x;
    if (Math.abs(f) >= Math.abs(x)) c += (f - t) + x;
    else c += (x - t) + f;
    f = t;
  }
  if (c && Number.isFinite(c)) f += c;
  return f;
}

/** Ascending numbers (Python sorts floats with <; equal ones keep their order). */
const numAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Python's comparison of two tuples of numbers. */
function cmpNums(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return a.length - b.length;
}

/** sorted(xs, key=key) for numeric keys (a number or an array of numbers): stable. */
function sortedBy(xs, key) {
  const d = xs.map((x, i) => [key(x), i, x]);
  const tuple = d.length && Array.isArray(d[0][0]);
  d.sort(tuple ? (p, q) => cmpNums(p[0], q[0]) || p[1] - q[1] : (p, q) => numAsc(p[0], q[0]) || p[1] - q[1]);
  return d.map(p => p[2]);
}

/** Python ==, deep, for the values pdfplumber groups by (bools equal 0/1 as in Python). */
function pyEq(a, b) {
  if (a === b) return true;
  const ta = typeof a;
  const tb = typeof b;
  if ((ta === 'number' || ta === 'boolean') && (tb === 'number' || tb === 'boolean')) return Number(a) === Number(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!pyEq(a[i], b[i])) return false;
    return true;
  }
  if (a && b && ta === 'object' && tb === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every(k => Object.hasOwn(b, k) && pyEq(a[k], b[k]));
  }
  return false;
}

/** itertools.groupby: runs of consecutive items with equal keys -> [[key, items], ...]. */
function groupby(xs, key, eq = pyEq) {
  const out = [];
  let cur = null;
  for (const x of xs) {
    const k = key(x);
    if (cur && eq(cur[0], k)) cur[1].push(x);
    else {
      cur = [k, [x]];
      out.push(cur);
    }
  }
  return out;
}

const numEq = (a, b) => a === b;

/** Python truthiness of a value (for `x or y` on settings). */
function truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof Map || v instanceof Set) return v.size > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

const isDict = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Python's str.isspace(), compiled once (py.js's isSpace builds its pattern per call). */
const SPACE_ONLY = new RegExp(`^[\t\n\v\f\r\x1c-\x20\x85\xa0${String.fromCharCode(0x1680)}${String.fromCharCode(0x2000)}-${String.fromCharCode(0x200a)}${String.fromCharCode(0x2028, 0x2029, 0x202f, 0x205f, 0x3000)}]+$`, 'u');
const isspace = s => SPACE_ONLY.test(s);

/** Keyword arguments a Python function would not take: TypeError, as Python raises. */
function checkKwargs(kwargs, allowed, fname) {
  for (const k of Object.keys(kwargs)) {
    if (!allowed.has(k)) throw new TypeError(`${fname}() got an unexpected keyword argument '${k}'`);
  }
}

function pick(kwargs, keys) {
  const out = {};
  for (const k of keys) if (Object.hasOwn(kwargs, k)) out[k] = kwargs[k];
  return out;
}

const fmtBox = b => `(${[...b].join(', ')})`;

// -- utils/generic.py -------------------------------------------------------

export function to_list(collection) {
  if (Array.isArray(collection)) return collection;
  return [...collection];
}

// -- utils/clustering.py ----------------------------------------------------

export function cluster_list(xs, tolerance = 0) {
  if (tolerance === 0) return [...xs].sort(numAsc).map(x => [x]);
  if (xs.length < 2) return [...xs].sort(numAsc).map(x => [x]);
  const groups = [];
  xs = [...xs].sort(numAsc);
  let current_group = [xs[0]];
  let last = xs[0];
  for (let i = 1; i < xs.length; i++) {
    const x = xs[i];
    if (x <= last + tolerance) current_group.push(x);
    else {
      groups.push(current_group);
      current_group = [x];
    }
    last = x;
  }
  groups.push(current_group);
  return groups;
}

/** value -> cluster number (a Map: number keys compare as Python's == does, 0.0 == -0.0). */
export function make_cluster_dict(values, tolerance) {
  const clusters = cluster_list([...new Set(values)], tolerance);
  const out = new Map();
  clusters.forEach((value_cluster, i) => {
    for (const val of value_cluster) out.set(val, i);
  });
  return out;
}

export function cluster_objects(xs, key_fn, tolerance, preserve_order = false) {
  if (typeof key_fn !== 'function') {
    const k = key_fn;
    key_fn = x => x[k];
  }
  const values = xs.map(x => key_fn(x));
  const cluster_dict = make_cluster_dict(values, tolerance);
  let cluster_tuples = xs.map((x, i) => [x, cluster_dict.get(values[i]), i]);
  if (!preserve_order) cluster_tuples.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
  return groupby(cluster_tuples, t => t[1], numEq).map(([, v]) => v.map(t => t[0]));
}

// -- utils/geometry.py ------------------------------------------------------

/** The smallest rectangle (a dict with x0, top, x1, bottom) holding all the objects. */
export function objects_to_rect(objects) {
  return bbox_to_rect(objects_to_bbox(objects));
}

/** The smallest bounding box holding all the objects. */
export function objects_to_bbox(objects) {
  return merge_bboxes(to_list(objects).map(bbox_getter));
}

export const bbox_getter = obj => [obj.x0, obj.top, obj.x1, obj.bottom];

/** An object's bounding box. */
export function obj_to_bbox(obj) {
  return bbox_getter(obj);
}

/** The rectangle (a dict with x0, top, x1, bottom) for a bounding box. */
export function bbox_to_rect(bbox) {
  return { x0: bbox[0], top: bbox[1], x1: bbox[2], bottom: bbox[3] };
}

/** The smallest bounding box holding all the boxes. */
export function merge_bboxes(bboxes) {
  bboxes = to_list(bboxes);
  if (!bboxes.length) throw new ValueError('not enough values to unpack (expected 4, got 0)');
  let [x0, top, x1, bottom] = bboxes[0];
  for (let i = 1; i < bboxes.length; i++) {
    const b = bboxes[i];
    x0 = pmin(x0, b[0]);
    top = pmin(top, b[1]);
    x1 = pmax(x1, b[2]);
    bottom = pmax(bottom, b[3]);
  }
  return [x0, top, x1, bottom];
}

export function get_bbox_overlap(a, b) {
  const [a_left, a_top, a_right, a_bottom] = a;
  const [b_left, b_top, b_right, b_bottom] = b;
  const o_left = pmax(a_left, b_left);
  const o_right = pmin(a_right, b_right);
  const o_bottom = pmin(a_bottom, b_bottom);
  const o_top = pmax(a_top, b_top);
  const o_width = o_right - o_left;
  const o_height = o_bottom - o_top;
  if (o_height >= 0 && o_width >= 0 && o_height + o_width > 0) return [o_left, o_top, o_right, o_bottom];
  return null;
}

export function calculate_area(bbox) {
  const [left, top, right, bottom] = bbox;
  if (left > right || top > bottom) throw new ValueError(`${fmtBox(bbox)} has a negative width or height.`);
  return (right - left) * (bottom - top);
}

export function clip_obj(obj, bbox) {
  const overlap = get_bbox_overlap(obj_to_bbox(obj), bbox);
  if (overlap === null) return null;
  const dims = bbox_to_rect(overlap);
  const copy = { ...obj };
  for (const attr of ['x0', 'top', 'x1', 'bottom']) copy[attr] = dims[attr];
  const diff = dims.top - obj.top;
  if ('doctop' in copy) copy.doctop = obj.doctop + diff;
  copy.width = copy.x1 - copy.x0;
  copy.height = copy.bottom - copy.top;
  return copy;
}

/** The objects that intersect the bbox. */
export function intersects_bbox(objs, bbox) {
  return to_list(objs).filter(obj => get_bbox_overlap(obj_to_bbox(obj), bbox) !== null);
}

/** The objects fully within the bbox. */
export function within_bbox(objs, bbox) {
  return to_list(objs).filter(obj => {
    const b = obj_to_bbox(obj);
    const o = get_bbox_overlap(b, bbox);
    return o !== null && o[0] === b[0] && o[1] === b[1] && o[2] === b[2] && o[3] === b[3];
  });
}

/** The objects fully outside the bbox. */
export function outside_bbox(objs, bbox) {
  return to_list(objs).filter(obj => get_bbox_overlap(obj_to_bbox(obj), bbox) === null);
}

/** The objects that intersect the bbox, cropped to it. */
export function crop_to_bbox(objs, bbox) {
  const out = [];
  for (const obj of objs) {
    const c = clip_obj(obj, bbox);
    if (c) out.push(c);
  }
  return out;
}

export function move_object(obj, axis, value) {
  if (axis !== 'h' && axis !== 'v') throw new AssertionError();
  const out = { ...obj };
  if (axis === 'h') {
    out.x0 = obj.x0 + value;
    out.x1 = obj.x1 + value;
  }
  if (axis === 'v') {
    out.top = obj.top + value;
    out.bottom = obj.bottom + value;
    if ('doctop' in obj) out.doctop = obj.doctop + value;
    if ('y0' in obj) {
      out.y0 = obj.y0 - value;
      out.y1 = obj.y1 - value;
    }
  }
  return out;
}

export function snap_objects(objs, attr, tolerance) {
  const axis = { x0: 'h', x1: 'h', top: 'v', bottom: 'v' }[attr];
  const list_objs = to_list(objs);
  const clusters = cluster_objects(list_objs, o => o[attr], tolerance);
  const out = [];
  for (const cluster of clusters) {
    const avg = pySum(cluster.map(o => o[attr])) / cluster.length;
    for (const obj of cluster) out.push(move_object(obj, axis, avg - obj[attr]));
  }
  return out;
}

export function resize_object(obj, key, value) {
  if (!['x0', 'x1', 'top', 'bottom'].includes(key)) throw new AssertionError();
  const old_value = obj[key];
  const diff = value - old_value;
  const out = { ...obj };
  out[key] = value;
  if (key === 'x0') {
    if (!(value <= obj.x1)) throw new AssertionError();
    out.width = obj.x1 - value;
  } else if (key === 'x1') {
    if (!(value >= obj.x0)) throw new AssertionError();
    out.width = value - obj.x0;
  } else if (key === 'top') {
    if (!(value <= obj.bottom)) throw new AssertionError();
    out.doctop = obj.doctop + diff;
    out.height = obj.height - diff;
    if ('y1' in obj) out.y1 = obj.y1 - diff;
  } else if (key === 'bottom') {
    if (!(value >= obj.top)) throw new AssertionError();
    out.height = obj.height + diff;
    if ('y0' in obj) out.y0 = obj.y0 - diff;
  }
  return out;
}

export function curve_to_edges(curve) {
  const pts = curve.pts;
  const out = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    out.push({
      object_type: 'curve_edge',
      x0: pmin(p0[0], p1[0]),
      x1: pmax(p0[0], p1[0]),
      top: pmin(p0[1], p1[1]),
      doctop: pmin(p0[1], p1[1]) + (curve.doctop - curve.top),
      bottom: pmax(p0[1], p1[1]),
      width: Math.abs(p0[0] - p1[0]),
      height: Math.abs(p0[1] - p1[1]),
      orientation: p0[0] === p1[0] ? 'v' : (p0[1] === p1[1] ? 'h' : null),
    });
  }
  return out;
}

export function rect_to_edges(rect) {
  const top = { ...rect, object_type: 'rect_edge', height: 0, y0: rect.y1, bottom: rect.top, orientation: 'h' };
  const bottom = {
    ...rect,
    object_type: 'rect_edge',
    height: 0,
    y1: rect.y0,
    top: rect.top + rect.height,
    doctop: rect.doctop + rect.height,
    orientation: 'h',
  };
  const left = { ...rect, object_type: 'rect_edge', width: 0, x1: rect.x0, orientation: 'v' };
  const right = { ...rect, object_type: 'rect_edge', width: 0, x0: rect.x1, orientation: 'v' };
  return [top, bottom, left, right];
}

export function line_to_edge(line) {
  return { ...line, orientation: line.top === line.bottom ? 'h' : 'v' };
}

export function obj_to_edges(obj) {
  const t = obj.object_type;
  if (t.includes('_edge')) return [obj];
  if (t === 'line') return [line_to_edge(obj)];
  if (t === 'rect') return rect_to_edges(obj);
  if (t === 'curve') return curve_to_edges(obj);
  throw new Error(`KeyError: '${t}'`);
}

export function filter_edges(edges, orientation = null, edge_type = null, min_length = 1) {
  if (!['v', 'h', null, undefined].includes(orientation)) throw new ValueError("Orientation must be 'v' or 'h'");
  return to_list(edges).filter(e => {
    const dim = e.orientation === 'v' ? 'height' : 'width';
    const et_correct = edge_type !== null && edge_type !== undefined ? e.object_type === edge_type : true;
    const orient_correct = orientation === null || orientation === undefined || e.orientation === orientation;
    return et_correct && orient_correct && e[dim] >= min_length;
  });
}

// -- utils/text.py ----------------------------------------------------------

export const DEFAULT_X_TOLERANCE = 3;
export const DEFAULT_Y_TOLERANCE = 3;
export const DEFAULT_X_DENSITY = 7.25;
export const DEFAULT_Y_DENSITY = 13;
export const DEFAULT_LINE_DIR = 'ttb';
export const DEFAULT_CHAR_DIR = 'ltr';

// a Map, not an object: a char's text could be "constructor"
export const LIGATURES = new Map([
  ['ﬀ', 'ff'],
  ['ﬃ', 'ffi'],
  ['ﬄ', 'ffl'],
  ['ﬁ', 'fi'],
  ['ﬂ', 'fl'],
  ['ﬆ', 'st'],
  ['ﬅ', 'st'],
]);
const NO_EXPANSIONS = new Map();

export function get_line_cluster_key(line_dir) {
  const f = {
    ttb: x => x.top,
    btt: x => -x.bottom,
    ltr: x => x.x0,
    rtl: x => -x.x1,
  }[line_dir];
  if (!f) throw new Error(`KeyError: '${line_dir}'`);
  return f;
}

export function get_char_sort_key(char_dir) {
  const f = {
    ttb: x => [x.top, x.bottom],
    btt: x => [-(x.top + x.height), -x.top],
    ltr: x => [x.x0, x.x0],
    rtl: x => [-x.x1, -x.x0],
  }[char_dir];
  if (!f) throw new Error(`KeyError: '${char_dir}'`);
  return f;
}

export const BBOX_ORIGIN_KEYS = {
  ttb: b => b[1],
  btt: b => b[3],
  ltr: b => b[0],
  rtl: b => b[2],
};

export const POSITION_KEYS = {
  ttb: o => o.top,
  btt: o => o.bottom,
  ltr: o => o.x0,
  rtl: o => o.x1,
};

const VALID_DIRS = ['ttb', 'btt', 'ltr', 'rtl'];

export function validate_directions(line_dir, char_dir, suffix = '') {
  if (!VALID_DIRS.includes(line_dir)) {
    throw new ValueError(`line_dir${suffix} must be one of {'${VALID_DIRS.join("', '")}'}, not ${line_dir}`);
  }
  if (!VALID_DIRS.includes(char_dir)) {
    throw new ValueError(`char_dir${suffix} must be one of {'${VALID_DIRS.join("', '")}'}, not ${char_dir}`);
  }
  const a = new Set(line_dir);
  const b = new Set(char_dir);
  if (a.size === b.size && [...a].every(c => b.has(c))) {
    throw new ValueError(`line_dir${suffix}=${line_dir} is incompatible with char_dir${suffix}=${char_dir}`);
  }
}

/** Python regex escaping for search(regex=false), valid under the `u` flag. */
const escapeLiteral = s => String(s).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * A TextMap maps each unicode character in the text to an individual `char` object (or,
 * in the case of layout-implied whitespace, `null`). `tuples` holds one [letter, char]
 * per code point, as in Python.
 */
export class TextMap {
  constructor(tuples, line_dir_render, char_dir_render) {
    validate_directions(line_dir_render, char_dir_render, '_render');
    this.tuples = tuples;
    this.line_dir_render = line_dir_render;
    this.char_dir_render = char_dir_render;
    this.as_string = this.to_string();
  }

  to_string() {
    const cd = this.char_dir_render;
    const ld = this.line_dir_render;
    let base = '';
    for (const t of this.tuples) base += t[0];
    if (cd === 'ltr' && ld === 'ttb') return base;
    let lines = base.split('\n');
    if (ld === 'btt' || ld === 'rtl') lines = lines.reverse();
    if (cd === 'rtl') lines = lines.map(line => [...line].reverse().join(''));
    if (ld === 'rtl' || ld === 'ltr') {
      let cps = lines.map(line => [...line]);
      let max_line_length = 0;
      for (const l of cps) if (l.length > max_line_length) max_line_length = l.length;
      if (cd === 'btt') cps = cps.map(line => [...Array(max_line_length - line.length).fill(' '), ...line]);
      else cps = cps.map(line => [...line, ...Array(max_line_length - line.length).fill(' ')]);
      const out = [];
      for (let i = 0; i < max_line_length; i++) out.push(cps.map(line => line[i]).join(''));
      return out.join('\n');
    }
    return lines.join('\n');
  }

  /** Code point index of each UTF-16 offset of as_string (Python indexes by code point). */
  _cpIndex() {
    if (this._cp) return this._cp;
    const s = this.as_string;
    if (!/[\uD800-\uDFFF]/.test(s)) {
      this._cp = null;
      return null;
    }
    const idx = new Array(s.length + 1);
    let cp = 0;
    for (let i = 0; i < s.length; i++) {
      idx[i] = cp;
      const c = s.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const d = s.charCodeAt(i + 1);
        if (d >= 0xdc00 && d <= 0xdfff) {
          idx[i + 1] = cp;
          i++;
        }
      }
      cp++;
    }
    idx[s.length] = cp;
    this._cp = idx;
    return idx;
  }

  match_to_dict(m, main_group = 0, return_groups = true, return_chars = true) {
    const span = m.indices[main_group] || [-1, -1];
    const idx = this._cpIndex();
    const start = idx && span[0] >= 0 ? idx[span[0]] : span[0];
    const end = idx && span[1] >= 0 ? idx[span[1]] : span[1];
    const subset = this.tuples.slice(start < 0 ? Math.max(0, this.tuples.length + start) : start,
      end < 0 ? Math.max(0, this.tuples.length + end) : end);
    const chars = subset.filter(([, c]) => c !== null).map(([, c]) => c);
    const [x0, top, x1, bottom] = objects_to_bbox(chars);
    const result = { text: m[main_group] ?? null, x0, top, x1, bottom };
    if (return_groups) result.groups = m.slice(1).map(g => g ?? null);
    if (return_chars) result.chars = chars;
    return result;
  }

  search(pattern, { regex = true, case: case_ = true, return_groups = true, return_chars = true, main_group = 0 } = {}) {
    let compiled;
    if (pattern instanceof RegExp) {
      if (regex === false) throw new ValueError('Cannot pass a compiled search pattern *and* regex=False together.');
      if (case_ === false) throw new ValueError('Cannot pass a compiled search pattern *and* case=False together.');
      const flags = new Set(pattern.flags);
      flags.add('g');
      flags.add('d');
      compiled = new RegExp(pattern.source, [...flags].join(''));
    } else {
      if (regex === false) pattern = escapeLiteral(pattern);
      const flags = 'gd' + (case_ === false ? 'i' : '');
      try {
        compiled = new RegExp(pattern, flags + 'u');
      } catch {
        compiled = new RegExp(pattern, flags);
      }
    }
    const out = [];
    for (const m of this.as_string.matchAll(compiled)) {
      const g = m[main_group];
      if (g === undefined) throw new TypeError("'NoneType' object has no attribute 'strip'");
      // drop zero-length and whitespace-only matches
      if (!pyStrip(g)) continue;
      out.push(this.match_to_dict(m, main_group, return_groups, return_chars));
    }
    return out;
  }

  /**
   * `strip` is analogous to Python's `str.strip()` method, and returns `text` attributes
   * without their surrounding whitespace. Only relevant when the relevant TextMap is
   * created with `layout` = true. Setting `return_chars` to false will exclude the
   * individual character objects from the returned text-line dicts.
   */
  extract_text_lines(strip = true, return_chars = true) {
    const pat = strip ? ' *([^\\n]+?) *(\\n|$)' : '([^\\n]+)';
    return this.search(pat, { main_group: 1, return_chars, return_groups: false });
  }
}

const TEXTMAP_DEFAULTS = {
  layout: false,
  layout_width: 0,
  layout_height: 0,
  layout_width_chars: 0,
  layout_height_chars: 0,
  layout_bbox: [0, 0, 0, 0],
  x_density: DEFAULT_X_DENSITY,
  y_density: DEFAULT_Y_DENSITY,
  x_shift: 0,
  y_shift: 0,
  y_tolerance: DEFAULT_Y_TOLERANCE,
  line_dir: DEFAULT_LINE_DIR,
  char_dir: DEFAULT_CHAR_DIR,
  line_dir_rotated: null,
  char_dir_rotated: null,
  char_dir_render: null,
  line_dir_render: null,
  use_text_flow: false,
  presorted: false,
  expand_ligatures: true,
};
export const TEXTMAP_KWARGS = Object.keys(TEXTMAP_DEFAULTS);
const TEXTMAP_SET = new Set(TEXTMAP_KWARGS);

/** A WordMap maps words->chars: [[word, chars], ...]. */
export class WordMap {
  constructor(tuples) {
    this.tuples = tuples;
  }

  /**
   * Given a list of (word, chars) tuples (i.e., a WordMap), return a list of (char-text,
   * char) tuples (i.e., a TextMap) that can be used to mimic the structural layout of the
   * text on the page(s), using the following approach for top-to-bottom, left-to-right
   * text:
   *
   * - Sort the words by (top, x0) if not already sorted.
   * - Cluster the words by top (taking `y_tolerance` into account), and iterate through
   *   them.
   * - For each cluster, divide (top - y_shift) by `y_density` to calculate the minimum
   *   number of newlines that should come before this cluster. Append that number of
   *   newlines *minus* the number of newlines already appended, with a minimum of one.
   * - Then for each cluster, iterate through each word in it. Divide each word's x0,
   *   minus `x_shift`, by `x_density` to calculate the minimum number of characters that
   *   should come before this cluster. Append that number of spaces *minus* the number of
   *   characters and spaces already appended, with a minimum of one. Then append the
   *   word's text.
   * - At the termination of each line, add more spaces if necessary to mimic
   *   `layout_width`.
   * - Finally, add newlines to the end if necessary to mimic to `layout_height`.
   *
   * For other line/character directions (e.g., bottom-to-top, right-to-left), these steps
   * are adjusted.
   */
  to_textmap(options = {}) {
    checkKwargs(options, TEXTMAP_SET, 'to_textmap');
    const o = { ...TEXTMAP_DEFAULTS, ...options };
    const { layout, x_density, y_density, x_shift, y_shift, y_tolerance, line_dir, char_dir,
      char_dir_render, line_dir_render, use_text_flow, presorted, expand_ligatures, layout_bbox } = o;
    let { layout_width_chars, layout_height_chars } = o;
    const { layout_width, layout_height } = o;
    let _textmap = [];

    if (!this.tuples.length) {
      return new TextMap(_textmap, line_dir_render || line_dir, char_dir_render || char_dir);
    }

    const expansions = expand_ligatures ? LIGATURES : NO_EXPANSIONS;

    let blank_line;
    if (layout) {
      if (layout_width_chars) {
        if (layout_width) throw new ValueError('`layout_width` and `layout_width_chars` cannot both be set.');
      } else {
        layout_width_chars = round0(layout_width / x_density);
      }
      if (layout_height_chars) {
        if (layout_height) throw new ValueError('`layout_height` and `layout_height_chars` cannot both be set.');
      } else {
        layout_height_chars = round0(layout_height / y_density);
      }
      blank_line = [];
      for (let k = 0; k < layout_width_chars; k++) blank_line.push([' ', null]);
    } else {
      blank_line = [];
    }

    let num_newlines = 0;

    const line_cluster_key = get_line_cluster_key(line_dir);
    const char_sort_key = get_char_sort_key(char_dir);

    const line_position_key = POSITION_KEYS[line_dir];
    const char_position_key = POSITION_KEYS[char_dir];

    const y_origin = BBOX_ORIGIN_KEYS[line_dir](layout_bbox);
    const x_origin = BBOX_ORIGIN_KEYS[char_dir](layout_bbox);

    const keep = presorted || use_text_flow;
    const words_sorted_line_dir = keep ? this.tuples : sortedBy(this.tuples, x => line_cluster_key(x[0]));

    const tuples_by_line = cluster_objects(words_sorted_line_dir, x => line_cluster_key(x[0]), y_tolerance, keep);

    const pushSpaces = n => {
      for (let k = 0; k < n; k++) _textmap.push([' ', null]);
    };

    tuples_by_line.forEach((line_tuples, i) => {
      let y_dist;
      if (layout) {
        const line_position = line_position_key(line_tuples[0][0]);
        const y_dist_raw = line_position - (y_origin + y_shift);
        const adj = line_dir === 'btt' || line_dir === 'rtl' ? -1 : 1;
        y_dist = (y_dist_raw * adj) / y_density;
      } else {
        y_dist = 0;
      }
      const num_newlines_prepend = Math.max(
        // At least one newline, unless this iis the first line
        i > 0 ? 1 : 0,
        // ... or as many as needed to get the imputed "distance" from the top
        round0(y_dist) - num_newlines,
      );

      for (let k = 0; k < num_newlines_prepend; k++) {
        if (!_textmap.length || _textmap[_textmap.length - 1][0] === '\n') {
          for (const b of blank_line) _textmap.push(b);
        }
        _textmap.push(['\n', null]);
      }

      num_newlines += num_newlines_prepend;

      let line_len = 0;

      const line_tuples_sorted = keep ? line_tuples : sortedBy(line_tuples, x => char_sort_key(x[0]));

      for (const [word, chars] of line_tuples_sorted) {
        let x_dist;
        if (layout) {
          const char_position = char_position_key(word);
          const x_dist_raw = char_position - (x_origin + x_shift);
          const adj = char_dir === 'btt' || char_dir === 'rtl' ? -1 : 1;
          x_dist = (x_dist_raw * adj) / x_density;
        } else {
          x_dist = 0;
        }

        const num_spaces_prepend = Math.max(Math.min(1, line_len), round0(x_dist) - line_len);
        pushSpaces(num_spaces_prepend);
        if (num_spaces_prepend > 0) line_len += num_spaces_prepend;

        for (const c of chars) {
          const letters = expansions.has(c.text) ? expansions.get(c.text) : c.text;
          for (const letter of letters) {
            _textmap.push([letter, c]);
            line_len += 1;
          }
        }
      }

      // Append spaces at end of line
      if (layout) pushSpaces(layout_width_chars - line_len);
    });

    // Append blank lines at end of text
    if (layout) {
      const num_newlines_append = layout_height_chars - (num_newlines + 1);
      for (let k = 0; k < num_newlines_append; k++) {
        if (k > 0) for (const b of blank_line) _textmap.push(b);
        _textmap.push(['\n', null]);
      }

      // Remove terminal newline
      if (!_textmap.length) throw new IndexError('list index out of range');
      const last = _textmap[_textmap.length - 1];
      if (last[0] === '\n' && last[1] === null) _textmap = _textmap.slice(0, -1);
    }

    return new TextMap(_textmap, line_dir_render || line_dir, char_dir_render || char_dir);
  }
}

const WORD_EXTRACTOR_DEFAULTS = {
  x_tolerance: DEFAULT_X_TOLERANCE,
  y_tolerance: DEFAULT_Y_TOLERANCE,
  x_tolerance_ratio: null,
  y_tolerance_ratio: null,
  keep_blank_chars: false,
  use_text_flow: false,
  vertical_ttb: true, // Should vertical words be read top-to-bottom?
  horizontal_ltr: true, // Should words be read left-to-right?
  line_dir: DEFAULT_LINE_DIR,
  char_dir: DEFAULT_CHAR_DIR,
  line_dir_rotated: null,
  char_dir_rotated: null,
  extra_attrs: null,
  split_at_punctuation: false,
  expand_ligatures: true,
};
export const WORD_EXTRACTOR_KWARGS = Object.keys(WORD_EXTRACTOR_DEFAULTS);
const WORD_EXTRACTOR_SET = new Set(WORD_EXTRACTOR_KWARGS);

// string.punctuation
const PUNCTUATION = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~';

export class WordExtractor {
  constructor(options = {}) {
    checkKwargs(options, WORD_EXTRACTOR_SET, 'WordExtractor');
    const o = { ...WORD_EXTRACTOR_DEFAULTS, ...options };
    this.x_tolerance = o.x_tolerance;
    this.y_tolerance = o.y_tolerance;
    this.x_tolerance_ratio = o.x_tolerance_ratio;
    this.y_tolerance_ratio = o.y_tolerance_ratio;
    this.keep_blank_chars = o.keep_blank_chars;
    this.use_text_flow = o.use_text_flow;
    this.horizontal_ltr = o.horizontal_ltr;
    this.vertical_ttb = o.vertical_ttb;
    if (o.vertical_ttb === false) {
      console.warn('vertical_ttb is deprecated and will be removed; use line_dir/char_dir instead.');
    }
    if (o.horizontal_ltr === false) {
      console.warn('horizontal_ltr is deprecated and will be removed; use line_dir/char_dir instead.');
    }
    this.line_dir = o.line_dir;
    this.char_dir = o.char_dir;
    // Default is to "flip" the directions for rotated text
    this.line_dir_rotated = o.line_dir_rotated || o.char_dir;
    this.char_dir_rotated = o.char_dir_rotated || o.line_dir;
    validate_directions(this.line_dir, this.char_dir);
    validate_directions(this.line_dir_rotated, this.char_dir_rotated, '_rotated');
    this.extra_attrs = o.extra_attrs === null || o.extra_attrs === undefined ? [] : [...o.extra_attrs];

    // Note: string.punctuation = '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'
    this.split_at_punctuation = o.split_at_punctuation === true
      ? PUNCTUATION
      : (truthy(o.split_at_punctuation) ? o.split_at_punctuation : '');

    this.expansions = o.expand_ligatures ? LIGATURES : NO_EXPANSIONS;
  }

  get_char_dir(upright) {
    // Note: This can be simplified and reincorporated into .merge_chars and
    // .iter_chars_to_lines once .vertical_ttb and .horizontal_ltr deprecation is complete.
    if (!upright && !this.vertical_ttb) return 'btt';
    if (upright && !this.horizontal_ltr) return 'rtl';
    return upright ? this.char_dir : this.char_dir_rotated;
  }

  merge_chars(ordered_chars) {
    const [x0, top, x1, bottom] = objects_to_bbox(ordered_chars);
    const doctop_adj = ordered_chars[0].doctop - ordered_chars[0].top;
    const upright = ordered_chars[0].upright;
    const char_dir = this.get_char_dir(upright);

    let text = '';
    for (const c of ordered_chars) {
      text += this.expansions.has(c.text) ? this.expansions.get(c.text) : (c.text || '');
    }
    const word = {
      text,
      x0,
      x1,
      top,
      doctop: top + doctop_adj,
      bottom,
      upright,
      height: bottom - top,
      width: x1 - x0,
      direction: char_dir,
    };

    for (const key of this.extra_attrs) word[key] = ordered_chars[0][key];

    return word;
  }

  /**
   * This method takes several factors into account to determine if `curr_char` represents
   * the beginning of a new word:
   *
   * - Whether the text is "upright" (i.e., non-rotated)
   * - Whether the user has specified that horizontal text runs left-to-right (default) or
   *   right-to-left, as represented by this.horizontal_ltr
   * - Whether the user has specified that vertical text the text runs top-to-bottom
   *   (default) or bottom-to-top, as represented by this.vertical_ttb
   * - The x0, top, x1, and bottom attributes of prev_char and curr_char
   * - The this.x_tolerance and this.y_tolerance settings. Note: In this case, x/y refer to
   *   those directions for non-rotated text. For vertical text, they are flipped. A more
   *   accurate terminology might be "*intra*line character distance tolerance" and
   *   "*inter*line character distance tolerance"
   *
   * An important note: The *intra*line distance is measured from the *end* of the previous
   * character to the *beginning* of the current character, while the *inter*line distance
   * is measured from the *top* of the previous character to the *top* of the next
   * character. The reasons for this are partly repository-historical, and partly logical,
   * as successive text lines' bounding boxes often overlap slightly (and we don't want
   * that overlap to be interpreted as the two lines being the same line).
   *
   * The upright-ness of the character determines the attributes to compare, while
   * horizontal_ltr/vertical_ttb determine the direction of the comparison.
   */
  char_begins_new_word(prev_char, curr_char, direction, x_tolerance, y_tolerance) {
    // Note: Due to the grouping step earlier in the process, curr_char.upright will always
    // equal prev_char.upright.
    let x;
    let y;
    let ay;
    let cy;
    let ax;
    let bx;
    let cx;
    if (direction === 'ltr' || direction === 'rtl') {
      x = x_tolerance;
      y = y_tolerance;
      ay = prev_char.top;
      cy = curr_char.top;
      if (direction === 'ltr') {
        ax = prev_char.x0;
        bx = prev_char.x1;
        cx = curr_char.x0;
      } else {
        ax = -prev_char.x1;
        bx = -prev_char.x0;
        cx = -curr_char.x1;
      }
    } else {
      x = y_tolerance;
      y = x_tolerance;
      ay = prev_char.x0;
      cy = curr_char.x0;
      if (direction === 'ttb') {
        ax = prev_char.top;
        bx = prev_char.bottom;
        cx = curr_char.top;
      } else {
        ax = -prev_char.bottom;
        bx = -prev_char.top;
        cx = -curr_char.bottom;
      }
    }

    return (
      // Intraline test
      cx < ax
      || cx > bx + x
      // Interline test
      || Math.abs(cy - ay) > y
    );
  }

  iter_chars_to_words(ordered_chars, direction) {
    const words = [];
    let current_word = [];

    const start_next_word = new_char => {
      if (current_word.length) words.push(current_word);
      current_word = new_char === null ? [] : [new_char];
    };

    const xt = this.x_tolerance;
    const xtr = this.x_tolerance_ratio;
    const yt = this.y_tolerance;
    const ytr = this.y_tolerance_ratio;

    for (const char of ordered_chars) {
      const text = char.text;

      if (!this.keep_blank_chars && isspace(text)) {
        start_next_word(null);
      } else if (this.split_at_punctuation.includes(text)) {
        start_next_word(char);
        start_next_word(null);
      } else if (current_word.length && this.char_begins_new_word(
        current_word[current_word.length - 1],
        char,
        direction,
        xtr === null || xtr === undefined ? xt : xtr * current_word[current_word.length - 1].size,
        ytr === null || ytr === undefined ? yt : ytr * current_word[current_word.length - 1].size,
      )) {
        start_next_word(char);
      } else {
        current_word.push(char);
      }
    }

    // Finally, after all chars processed
    if (current_word.length) words.push(current_word);
    return words;
  }

  iter_chars_to_lines(chars) {
    chars = to_list(chars);
    const upright = chars[0].upright;
    const line_dir = upright ? this.line_dir : this.line_dir_rotated;
    const char_dir = this.get_char_dir(upright);

    const line_cluster_key = get_line_cluster_key(line_dir);
    const char_sort_key = get_char_sort_key(char_dir);

    // Cluster by line
    const subclusters = cluster_objects(
      chars,
      line_cluster_key,
      line_dir === 'ttb' || line_dir === 'btt' ? this.y_tolerance : this.x_tolerance,
    );

    // Sort within line
    return subclusters.map(sc => [sortedBy(sc, char_sort_key), char_dir]);
  }

  iter_extract_tuples(chars) {
    const attrs = this.extra_attrs;
    const grouping_key = attrs.length ? c => [c.upright, ...attrs.map(a => c[a])] : c => c.upright;
    const out = [];
    for (const [, char_group] of groupby(to_list(chars), grouping_key)) {
      const line_groups = this.use_text_flow ? [[char_group, this.char_dir]] : this.iter_chars_to_lines(char_group);
      for (const [line_chars, direction] of line_groups) {
        for (const word_chars of this.iter_chars_to_words(line_chars, direction)) {
          out.push([this.merge_chars(word_chars), word_chars]);
        }
      }
    }
    return out;
  }

  extract_wordmap(chars) {
    return new WordMap(this.iter_extract_tuples(chars));
  }

  extract_words(chars, return_chars = false) {
    const tuples = this.iter_extract_tuples(chars);
    if (return_chars) return tuples.map(([word, word_chars]) => ({ ...word, chars: word_chars }));
    return tuples.map(([word]) => word);
  }
}

export function extract_words(chars, options = {}) {
  const { return_chars = false, ...kwargs } = options;
  return new WordExtractor(kwargs).extract_words(chars, return_chars);
}

export function chars_to_textmap(chars, kwargs = {}) {
  const lb = kwargs.layout_bbox;
  kwargs = {
    ...kwargs,
    presorted: true,
    layout_bbox: truthy(lb) ? lb : objects_to_bbox(chars),
  };
  const extractor = new WordExtractor(pick(kwargs, WORD_EXTRACTOR_KWARGS));
  const wordmap = extractor.extract_wordmap(chars);
  return wordmap.to_textmap(pick(kwargs, TEXTMAP_KWARGS));
}

export function extract_text(chars, options = {}) {
  const { line_dir_render = null, char_dir_render = null, ...kwargs } = options;
  chars = to_list(chars);
  if (chars.length === 0) return '';

  if (truthy(kwargs.layout)) {
    return chars_to_textmap(chars, { ...kwargs, line_dir_render, char_dir_render }).as_string;
  }
  const extractor = new WordExtractor(pick(kwargs, WORD_EXTRACTOR_KWARGS));
  const words = extractor.extract_words(chars);

  const ld_render = line_dir_render || extractor.line_dir;
  const cd_render = char_dir_render || extractor.char_dir;

  const line_cluster_key = get_line_cluster_key(extractor.line_dir);

  const x_tolerance = Object.hasOwn(kwargs, 'x_tolerance') ? kwargs.x_tolerance : DEFAULT_X_TOLERANCE;
  const y_tolerance = Object.hasOwn(kwargs, 'y_tolerance') ? kwargs.y_tolerance : DEFAULT_Y_TOLERANCE;

  const lines = cluster_objects(
    words,
    line_cluster_key,
    ld_render === 'ttb' || ld_render === 'btt' ? y_tolerance : x_tolerance,
  );

  const text = lines.map(line => line.map(word => word.text).join(' ')).join('\n');
  return new TextMap([...text].map(ch => [ch, null]), ld_render, cd_render).as_string;
}

export function collate_line(line_chars, tolerance = DEFAULT_X_TOLERANCE) {
  let coll = '';
  let last_x1 = null;
  for (const char of sortedBy(line_chars, c => c.x0)) {
    if (last_x1 !== null && char.x0 > last_x1 + tolerance) coll += ' ';
    last_x1 = char.x1;
    coll += char.text;
  }
  return coll;
}

export function extract_text_simple(chars, options = {}) {
  checkKwargs(options, new Set(['x_tolerance', 'y_tolerance']), 'extract_text_simple');
  const { x_tolerance = DEFAULT_X_TOLERANCE, y_tolerance = DEFAULT_Y_TOLERANCE } = options;
  const clustered = cluster_objects(chars, c => c.doctop, y_tolerance);
  return clustered.map(c => collate_line(c, x_tolerance)).join('\n');
}

/**
 * Removes duplicate chars — those sharing the same text and positioning (within
 * `tolerance`) as other characters in the set. Use extra_attrs to be more restrictive
 * with the properties shared by the matching chars.
 */
export function dedupe_chars(chars, options = {}) {
  checkKwargs(options, new Set(['tolerance', 'extra_attrs']), 'dedupe_chars');
  const { tolerance = 1 } = options;
  const extra_attrs = Object.hasOwn(options, 'extra_attrs') ? options.extra_attrs : ['fontname', 'size'];
  const attrs = ['upright', 'text', ...(truthy(extra_attrs) ? extra_attrs : [])];
  const key = c => attrs.map(a => c[a]);
  const pos_key = c => [c.doctop, c.x0];

  const deduped = [];
  const keyed = chars.map((c, i) => [key(c), i, c]);
  keyed.sort((a, b) => cmpTuple(a[0], b[0]) || a[1] - b[1]);
  const sorted_chars = keyed.map(k => k[2]);
  for (const [, grp_chars] of groupby(sorted_chars, key)) {
    for (const y_cluster of cluster_objects(grp_chars, c => c.doctop, tolerance)) {
      for (const x_cluster of cluster_objects(y_cluster, c => c.x0, tolerance)) {
        deduped.push(sortedBy(x_cluster, pos_key)[0]);
      }
    }
  }
  // sorted(deduped, key=chars.index): the first equal char's position
  // (equal dicts share x0, top and text, so only those are compared in full)
  const index = new Map();
  const buckets = new Map();
  chars.forEach((c, i) => {
    if (!index.has(c)) index.set(c, i);
    const b = `${c.x0}|${c.top}|${c.text}`;
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(i);
  });
  const firstEqual = c => {
    const i = index.get(c);
    for (const j of buckets.get(`${c.x0}|${c.top}|${c.text}`)) {
      if (j >= i) break;
      if (pyEq(chars[j], c)) return j;
    }
    return i;
  };
  return sortedBy(deduped, firstEqual);
}

// -- table.py ---------------------------------------------------------------

export const DEFAULT_SNAP_TOLERANCE = 3;
export const DEFAULT_JOIN_TOLERANCE = 3;
export const DEFAULT_MIN_WORDS_VERTICAL = 3;
export const DEFAULT_MIN_WORDS_HORIZONTAL = 1;

/** Given a list of edges, snap any within `tolerance` pixels of one another to their
 * positional average. */
export function snap_edges(edges, x_tolerance = DEFAULT_SNAP_TOLERANCE, y_tolerance = DEFAULT_SNAP_TOLERANCE) {
  const by_orientation = { v: [], h: [] };
  for (const e of edges) {
    if (e.orientation !== 'v' && e.orientation !== 'h') throw new Error(`KeyError: ${e.orientation}`);
    by_orientation[e.orientation].push(e);
  }
  const snapped_v = snap_objects(by_orientation.v, 'x0', x_tolerance);
  const snapped_h = snap_objects(by_orientation.h, 'top', y_tolerance);
  return [...snapped_v, ...snapped_h];
}

/** Given a list of edges along the same infinite line, join those that are within
 * `tolerance` pixels of one another. */
export function join_edge_group(edges, orientation, tolerance = DEFAULT_JOIN_TOLERANCE) {
  let min_prop;
  let max_prop;
  if (orientation === 'h') {
    min_prop = 'x0';
    max_prop = 'x1';
  } else if (orientation === 'v') {
    min_prop = 'top';
    max_prop = 'bottom';
  } else {
    throw new ValueError("Orientation must be 'v' or 'h'");
  }
  const sorted_edges = sortedBy(to_list(edges), e => e[min_prop]);
  const joined = [sorted_edges[0]];
  for (const e of sorted_edges.slice(1)) {
    const last = joined[joined.length - 1];
    if (e[min_prop] <= last[max_prop] + tolerance) {
      if (e[max_prop] > last[max_prop]) {
        // Extend current edge to new extremity
        joined[joined.length - 1] = resize_object(last, max_prop, e[max_prop]);
      }
    } else {
      // Edge is separate from previous edges
      joined.push(e);
    }
  }
  return joined;
}

/** Using the `snap_edges` and `join_edge_group` methods above, merge a list of edges into
 * a more "seamless" list. */
export function merge_edges(edges, snap_x_tolerance, snap_y_tolerance, join_x_tolerance, join_y_tolerance) {
  const get_group = edge => (edge.orientation === 'h' ? ['h', edge.top] : ['v', edge.x0]);

  if (snap_x_tolerance > 0 || snap_y_tolerance > 0) {
    edges = snap_edges(edges, snap_x_tolerance, snap_y_tolerance);
  }

  // sorted by ("h", top) / ("v", x0): every "h" first, by top; then every "v", by x0
  const keyed = edges.map((e, i) => [get_group(e), i, e]);
  keyed.sort((a, b) => {
    if (a[0][0] !== b[0][0]) return a[0][0] < b[0][0] ? -1 : 1;
    return numAsc(a[0][1], b[0][1]) || a[1] - b[1];
  });
  const _sorted = keyed.map(k => k[2]);
  const edge_groups = groupby(_sorted, get_group, (a, b) => a[0] === b[0] && a[1] === b[1]);
  const out = [];
  for (const [k, items] of edge_groups) {
    for (const e of join_edge_group(items, k[0], k[0] === 'h' ? join_x_tolerance : join_y_tolerance)) out.push(e);
  }
  return out;
}

/** Find (imaginary) horizontal lines that connect the tops of at least `word_threshold`
 * words. */
export function words_to_edges_h(words, word_threshold = DEFAULT_MIN_WORDS_HORIZONTAL) {
  const by_top = cluster_objects(words, w => w.top, 1);
  const large_clusters = by_top.filter(x => x.length >= word_threshold);
  const rects = large_clusters.map(objects_to_rect);
  if (rects.length === 0) return [];
  let min_x0 = rects[0].x0;
  let max_x1 = rects[0].x1;
  for (const r of rects) {
    min_x0 = pmin(min_x0, r.x0);
    max_x1 = pmax(max_x1, r.x1);
  }

  const edges = [];
  for (const r of rects) {
    edges.push(
      // Top of text
      { x0: min_x0, x1: max_x1, top: r.top, bottom: r.top, width: max_x1 - min_x0, orientation: 'h' },
      // For each detected row, we also add the 'bottom' line. This will generate extra
      // edges, (some will be redundant with the next row 'top' line), but this catches
      // the last row of every table.
      { x0: min_x0, x1: max_x1, top: r.bottom, bottom: r.bottom, width: max_x1 - min_x0, orientation: 'h' },
    );
  }
  return edges;
}

/** Find (imaginary) vertical lines that connect the left, right, or center of at least
 * `word_threshold` words. */
export function words_to_edges_v(words, word_threshold = DEFAULT_MIN_WORDS_VERTICAL) {
  // Find words that share the same left, right, or centerpoints
  const by_x0 = cluster_objects(words, w => w.x0, 1);
  const by_x1 = cluster_objects(words, w => w.x1, 1);
  const get_center = word => (word.x0 + word.x1) / 2;
  const by_center = cluster_objects(words, get_center, 1);
  const clusters = [...by_x0, ...by_x1, ...by_center];

  // Find the points that align with the most words
  const sorted_clusters = sortedBy(clusters, x => -x.length);
  const large_clusters = sorted_clusters.filter(x => x.length >= word_threshold);

  // For each of those points, find the bboxes fitting all matching words
  const bboxes = large_clusters.map(objects_to_bbox);

  // Iterate through those bboxes, condensing overlapping bboxes
  const condensed_bboxes = [];
  for (const bbox of bboxes) {
    const overlap = condensed_bboxes.some(c => get_bbox_overlap(bbox, c) !== null);
    if (!overlap) condensed_bboxes.push(bbox);
  }

  if (condensed_bboxes.length === 0) return [];

  const condensed_rects = condensed_bboxes.map(bbox_to_rect);
  const sorted_rects = sortedBy(condensed_rects, r => r.x0);

  let max_x1 = sorted_rects[0].x1;
  let min_top = sorted_rects[0].top;
  let max_bottom = sorted_rects[0].bottom;
  for (const r of sorted_rects) {
    max_x1 = pmax(max_x1, r.x1);
    min_top = pmin(min_top, r.top);
    max_bottom = pmax(max_bottom, r.bottom);
  }

  return [
    ...sorted_rects.map(b => ({
      x0: b.x0, x1: b.x0, top: min_top, bottom: max_bottom, height: max_bottom - min_top, orientation: 'v',
    })),
    { x0: max_x1, x1: max_x1, top: min_top, bottom: max_bottom, height: max_bottom - min_top, orientation: 'v' },
  ];
}

const ptKey = (x, y) => `${x},${y}`;
const bboxKey = e => `${e.x0},${e.top},${e.x1},${e.bottom}`;

/**
 * Given a list of edges, return the points at which they intersect within `tolerance`
 * pixels. A Map from "x,top" to {pt: [x, top], v: [edges], h: [edges]} (Python: a dict
 * keyed by the (x, top) tuple, in the same insertion order).
 */
export function edges_to_intersections(edges, x_tolerance = 1, y_tolerance = 1) {
  const intersections = new Map();
  const v_edges = sortedBy(edges.filter(x => x.orientation === 'v'), e => [e.x0, e.top]);
  const h_edges = sortedBy(edges.filter(x => x.orientation === 'h'), e => [e.top, e.x0]);
  for (const v of v_edges) {
    for (const h of h_edges) {
      if (
        v.top <= h.top + y_tolerance
        && v.bottom >= h.top - y_tolerance
        && v.x0 >= h.x0 - x_tolerance
        && v.x0 <= h.x1 + x_tolerance
      ) {
        const k = ptKey(v.x0, h.top);
        let vertex = intersections.get(k);
        if (!vertex) {
          vertex = { pt: [v.x0, h.top], v: [], h: [] };
          intersections.set(k, vertex);
        }
        vertex.v.push(v);
        vertex.h.push(h);
      }
    }
  }
  return intersections;
}

/**
 * Given a list of points (`intersections`), return all rectangular "cells" that those
 * points describe.
 *
 * `intersections` should be a dictionary with (x0, top) tuples as keys, and a list of
 * edge objects as values. The edge objects should correspond to the edges that touch the
 * intersection. (Here: the Map edges_to_intersections returns.)
 */
export function intersections_to_cells(intersections) {
  const sets = new Map();
  for (const [k, vx] of intersections) {
    sets.set(k, { v: new Set(vx.v.map(bboxKey)), h: new Set(vx.h.map(bboxKey)) });
  }
  const shares = (a, b) => {
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    for (const x of small) if (big.has(x)) return true;
    return false;
  };
  const edge_connects = (p1, p2) => {
    const s1 = sets.get(ptKey(p1[0], p1[1]));
    const s2 = sets.get(ptKey(p2[0], p2[1]));
    if (p1[0] === p2[0] && shares(s1.v, s2.v)) return true;
    if (p1[1] === p2[1] && shares(s1.h, s2.h)) return true;
    return false;
  };

  const points = sortedBy([...intersections.values()].map(v => v.pt), p => p);
  const n_points = points.length;

  // the points with the same y, in order (Python scans the rest of the list for them)
  const by_y = new Map();
  points.forEach((p, i) => {
    if (!by_y.has(p[1])) by_y.set(p[1], []);
    by_y.get(p[1]).push(i);
  });

  const find_smallest_cell = i => {
    if (i === n_points - 1) return null;
    const pt = points[i];
    // Get all the points directly below and directly right
    const below = [];
    for (let j = i + 1; j < n_points && points[j][0] === pt[0]; j++) below.push(points[j]);
    const right = by_y.get(pt[1]).filter(j => j > i).map(j => points[j]);
    for (const below_pt of below) {
      if (!edge_connects(pt, below_pt)) continue;
      for (const right_pt of right) {
        if (!edge_connects(pt, right_pt)) continue;
        const bottom_right = [right_pt[0], below_pt[1]];
        if (
          intersections.has(ptKey(bottom_right[0], bottom_right[1]))
          && edge_connects(bottom_right, right_pt)
          && edge_connects(bottom_right, below_pt)
        ) {
          return [pt[0], pt[1], bottom_right[0], bottom_right[1]];
        }
      }
    }
    return null;
  };

  const out = [];
  for (let i = 0; i < n_points; i++) {
    const c = find_smallest_cell(i);
    if (c) out.push(c);
  }
  return out;
}

/** Given a list of bounding boxes (`cells`), return a list of tables that hold those
 * cells most simply (and contiguously). */
export function cells_to_tables(cells) {
  const bbox_to_corners = ([x0, top, x1, bottom]) => [ptKey(x0, top), ptKey(x0, bottom), ptKey(x1, top), ptKey(x1, bottom)];

  let remaining_cells = [...cells];

  // Iterate through the cells found above, and assign them to contiguous tables
  const current_corners = new Set();
  let current_cells = [];

  const tables = [];
  while (remaining_cells.length) {
    const initial_cell_count = current_cells.length;
    const removed = new Set();
    for (const cell of remaining_cells) {
      const cell_corners = bbox_to_corners(cell);
      // If we're just starting a table ...
      if (current_cells.length === 0) {
        // ... immediately assign it to the empty group
        for (const c of cell_corners) current_corners.add(c);
        current_cells.push(cell);
        removed.add(cell);
      } else {
        // How many corners does this table share with the current group?
        let corner_count = 0;
        for (const c of cell_corners) if (current_corners.has(c)) corner_count++;
        // If touching on at least one corner...
        if (corner_count > 0) {
          // ... assign it to the current group
          for (const c of cell_corners) current_corners.add(c);
          current_cells.push(cell);
          removed.add(cell);
        }
      }
    }
    if (removed.size) remaining_cells = remaining_cells.filter(c => !removed.has(c));

    // If this iteration did not find any more cells to append...
    if (current_cells.length === initial_cell_count) {
      // ... start a new cell group
      tables.push([...current_cells]);
      current_corners.clear();
      current_cells = [];
    }
  }

  // Once we have exhausting the list of cells ...
  // ... and we have a cell group that has not been stored
  if (current_cells.length) tables.push([...current_cells]);

  // Sort the tables top-to-bottom-left-to-right based on the value of the
  // topmost-and-then-leftmost coordinate of a table.
  const minCorner = t => {
    let best = [t[0][1], t[0][0]];
    for (const c of t) {
      const k = [c[1], c[0]];
      if (cmpNums(k, best) < 0) best = k;
    }
    return best;
  };
  const _sorted = sortedBy(tables, minCorner);
  return _sorted.filter(t => t.length > 1);
}

export class CellGroup {
  constructor(cells) {
    this.cells = cells;
    const nn = cells.filter(c => c !== null && c !== undefined);
    if (!nn.length) throw new ValueError('min() arg is an empty sequence');
    let [x0, top, x1, bottom] = nn[0];
    for (const c of nn) {
      x0 = pmin(x0, c[0]);
      top = pmin(top, c[1]);
      x1 = pmax(x1, c[2]);
      bottom = pmax(bottom, c[3]);
    }
    this.bbox = [x0, top, x1, bottom];
  }
}

export class Row extends CellGroup {}

export class Column extends CellGroup {}

export class Table {
  constructor(page, cells) {
    this.page = page;
    this.cells = cells;
  }

  get bbox() {
    const c = this.cells;
    let [x0, top, x1, bottom] = c[0];
    for (const b of c) {
      x0 = pmin(x0, b[0]);
      top = pmin(top, b[1]);
      x1 = pmax(x1, b[2]);
      bottom = pmax(bottom, b[3]);
    }
    return [x0, top, x1, bottom];
  }

  _get_rows_or_cols(kind) {
    const axis = kind === Row ? 0 : 1;
    const antiaxis = axis ? 0 : 1;

    // Sort first by top/x0, then by x0/top
    const _sorted = sortedBy(this.cells, c => [c[antiaxis], c[axis]]);

    // Sort get all x0s/tops
    const xs = [...new Set(this.cells.map(c => c[axis]))].sort(numAsc);

    // Group by top/x0
    const grouped = groupby(_sorted, c => c[antiaxis], numEq);

    const rows = [];
    // for y/x, row/column-cells ...
    for (const [, row_cells] of grouped) {
      const xdict = new Map();
      for (const cell of row_cells) xdict.set(cell[axis], cell);
      rows.push(new kind(xs.map(x => (xdict.has(x) ? xdict.get(x) : null))));
    }
    return rows;
  }

  get rows() {
    return this._get_rows_or_cols(Row);
  }

  get columns() {
    return this._get_rows_or_cols(Column);
  }

  extract(kwargs = {}) {
    kwargs = { ...kwargs };
    const chars = this.page.chars;
    const table_arr = [];

    const char_in_bbox = (char, bbox) => {
      const v_mid = (char.top + char.bottom) / 2;
      const h_mid = (char.x0 + char.x1) / 2;
      const [x0, top, x1, bottom] = bbox;
      return h_mid >= x0 && h_mid < x1 && v_mid >= top && v_mid < bottom;
    };

    for (const row of this.rows) {
      const arr = [];
      const row_chars = chars.filter(char => char_in_bbox(char, row.bbox));

      for (const cell of row.cells) {
        let cell_text;
        if (cell === null) {
          cell_text = null;
        } else {
          const cell_chars = row_chars.filter(char => char_in_bbox(char, cell));
          if (cell_chars.length) {
            if ('layout' in kwargs) {
              kwargs.layout_width = cell[2] - cell[0];
              kwargs.layout_height = cell[3] - cell[1];
              kwargs.layout_bbox = cell;
            }
            cell_text = extract_text(cell_chars, kwargs);
          } else {
            cell_text = '';
          }
        }
        arr.push(cell_text);
      }
      table_arr.push(arr);
    }
    return table_arr;
  }
}

export const TABLE_STRATEGIES = ['lines', 'lines_strict', 'text', 'explicit'];
export const NON_NEGATIVE_SETTINGS = [
  'snap_tolerance',
  'snap_x_tolerance',
  'snap_y_tolerance',
  'join_tolerance',
  'join_x_tolerance',
  'join_y_tolerance',
  'edge_min_length',
  'edge_min_length_prefilter',
  'min_words_vertical',
  'min_words_horizontal',
  'intersection_tolerance',
  'intersection_x_tolerance',
  'intersection_y_tolerance',
];

/** Python's UNSET (a float 0 told apart by identity): these settings fall back to the
 * general one when left unset. */
export const UNSET = Symbol('UNSET');

const TABLE_SETTINGS_DEFAULTS = {
  vertical_strategy: 'lines',
  horizontal_strategy: 'lines',
  explicit_vertical_lines: null,
  explicit_horizontal_lines: null,
  snap_tolerance: DEFAULT_SNAP_TOLERANCE,
  snap_x_tolerance: UNSET,
  snap_y_tolerance: UNSET,
  join_tolerance: DEFAULT_JOIN_TOLERANCE,
  join_x_tolerance: UNSET,
  join_y_tolerance: UNSET,
  edge_min_length: 3,
  edge_min_length_prefilter: 1,
  min_words_vertical: DEFAULT_MIN_WORDS_VERTICAL,
  min_words_horizontal: DEFAULT_MIN_WORDS_HORIZONTAL,
  intersection_tolerance: 3,
  intersection_x_tolerance: UNSET,
  intersection_y_tolerance: UNSET,
  text_settings: null,
};
const TABLE_SETTINGS_SET = new Set(Object.keys(TABLE_SETTINGS_DEFAULTS));

export class TableSettings {
  constructor(options = {}) {
    checkKwargs(options, TABLE_SETTINGS_SET, 'TableSettings.__init__');
    Object.assign(this, TABLE_SETTINGS_DEFAULTS, options);
    this.__post_init__();
  }

  /**
   * Clean up user-provided table settings.
   *
   * Validates that the table settings provided consists of acceptable values and returns a
   * cleaned up version. The cleaned up version fills out the missing values with the
   * default values in the provided settings.
   */
  __post_init__() {
    for (const setting of NON_NEGATIVE_SETTINGS) {
      const v = this[setting] === UNSET ? 0 : this[setting];
      if ((truthy(v) ? v : 0) < 0) throw new ValueError(`Table setting '${setting}' cannot be negative`);
    }

    for (const orientation of ['horizontal', 'vertical']) {
      const strategy = this[`${orientation}_strategy`];
      if (!TABLE_STRATEGIES.includes(strategy)) {
        throw new ValueError(`${orientation}_strategy must be one of{${TABLE_STRATEGIES.join(',')}}`);
      }
    }

    if (this.text_settings === null || this.text_settings === undefined) this.text_settings = {};

    // This next section is for backwards compatibility
    for (const attr of ['x_tolerance', 'y_tolerance']) {
      if (!Object.hasOwn(this.text_settings, attr)) {
        this.text_settings[attr] = Object.hasOwn(this.text_settings, 'tolerance') ? this.text_settings.tolerance : 3;
      }
    }
    if (Object.hasOwn(this.text_settings, 'tolerance')) delete this.text_settings.tolerance;
    // End of that section

    for (const [attr, fallback] of [
      ['snap_x_tolerance', 'snap_tolerance'],
      ['snap_y_tolerance', 'snap_tolerance'],
      ['join_x_tolerance', 'join_tolerance'],
      ['join_y_tolerance', 'join_tolerance'],
      ['intersection_x_tolerance', 'intersection_tolerance'],
      ['intersection_y_tolerance', 'intersection_tolerance'],
    ]) {
      if (this[attr] === UNSET) this[attr] = this[fallback];
    }
  }

  static resolve(settings) {
    if (settings === null || settings === undefined) return new TableSettings();
    if (settings instanceof TableSettings) return settings;
    if (isDict(settings)) {
      const core_settings = {};
      const text_settings = {};
      for (const [k, v] of Object.entries(settings)) {
        if (k.slice(0, 5) === 'text_') text_settings[k.slice(5)] = v;
        else core_settings[k] = v;
      }
      core_settings.text_settings = text_settings;
      return new TableSettings(core_settings);
    }
    throw new ValueError(`Cannot resolve settings: ${settings}`);
  }
}

/**
 * Given a PDF page, find plausible table structures.
 *
 * Largely borrowed from Anssi Nurminen's master's thesis:
 * http://dspace.cc.tut.fi/dpub/bitstream/handle/123456789/21520/Nurminen.pdf?sequence=3
 *
 * ... and inspired by Tabula: https://github.com/tabulapdf/tabula-extractor/issues/16
 */
export class TableFinder {
  constructor(page, settings = null) {
    this.page = page;
    this.settings = TableSettings.resolve(settings);
    this.edges = this.get_edges();
    this.intersections = edges_to_intersections(
      this.edges,
      this.settings.intersection_x_tolerance,
      this.settings.intersection_y_tolerance,
    );
    this.cells = intersections_to_cells(this.intersections);
    this.tables = cells_to_tables(this.cells).map(cell_group => new Table(this.page, cell_group));
  }

  get_edges() {
    const settings = this.settings;

    for (const orientation of ['vertical', 'horizontal']) {
      const strategy = settings[`${orientation}_strategy`];
      if (strategy === 'explicit') {
        const lines = settings[`explicit_${orientation}_lines`];
        if (lines === null || lines === undefined) throw new TypeError("object of type 'NoneType' has no len()");
        if (lines.length < 2) {
          throw new ValueError(
            `If ${orientation}_strategy == 'explicit', explicit_${orientation}_lines `
            + 'must be specified as a list/tuple of two or more floats/ints.',
          );
        }
      }
    }

    const v_strat = settings.vertical_strategy;
    const h_strat = settings.horizontal_strategy;

    let words;
    if (v_strat === 'text' || h_strat === 'text') {
      words = this.page.extract_words(truthy(settings.text_settings) ? settings.text_settings : {});
    }

    const v_explicit = [];
    for (const desc of settings.explicit_vertical_lines || []) {
      if (isDict(desc)) {
        for (const e of obj_to_edges(desc)) if (e.orientation === 'v') v_explicit.push(e);
      } else {
        v_explicit.push({
          x0: desc,
          x1: desc,
          top: this.page.bbox[1],
          bottom: this.page.bbox[3],
          height: this.page.bbox[3] - this.page.bbox[1],
          orientation: 'v',
        });
      }
    }

    let v_base;
    if (v_strat === 'lines') {
      v_base = filter_edges(this.page.edges, 'v', null, settings.edge_min_length_prefilter);
    } else if (v_strat === 'lines_strict') {
      v_base = filter_edges(this.page.edges, 'v', 'line', settings.edge_min_length_prefilter);
    } else if (v_strat === 'text') {
      v_base = words_to_edges_v(words, settings.min_words_vertical);
    } else if (v_strat === 'explicit') {
      v_base = [];
    }

    const v = [...v_base, ...v_explicit];

    const h_explicit = [];
    for (const desc of settings.explicit_horizontal_lines || []) {
      if (isDict(desc)) {
        for (const e of obj_to_edges(desc)) if (e.orientation === 'h') h_explicit.push(e);
      } else {
        h_explicit.push({
          x0: this.page.bbox[0],
          x1: this.page.bbox[2],
          width: this.page.bbox[2] - this.page.bbox[0],
          top: desc,
          bottom: desc,
          orientation: 'h',
        });
      }
    }

    let h_base;
    if (h_strat === 'lines') {
      h_base = filter_edges(this.page.edges, 'h', null, settings.edge_min_length_prefilter);
    } else if (h_strat === 'lines_strict') {
      h_base = filter_edges(this.page.edges, 'h', 'line', settings.edge_min_length_prefilter);
    } else if (h_strat === 'text') {
      h_base = words_to_edges_h(words, settings.min_words_horizontal);
    } else if (h_strat === 'explicit') {
      h_base = [];
    }

    const h = [...h_base, ...h_explicit];

    let edges = [...v, ...h];

    edges = merge_edges(
      edges,
      settings.snap_x_tolerance,
      settings.snap_y_tolerance,
      settings.join_x_tolerance,
      settings.join_y_tolerance,
    );

    return filter_edges(edges, null, null, settings.edge_min_length);
  }
}

// -- container.py + page.py -------------------------------------------------

const TEXTMAP_CACHE_MAX = 32;

/**
 * One page: pdfplumber's Page, built from a page record (see the top of this file).
 * `objects` is the record's objects, as pdfplumber's page.objects lists them.
 */
export class Page {
  constructor(record, pdf = null) {
    this.pdf = pdf;
    this.root_page = this;
    this.page_obj = null;
    this.page_number = record.page_number;
    this.initial_doctop = record.initial_doctop ?? 0;
    this.rotation = record.rotation ?? 0;
    this.mediabox = record.mediabox ?? record.bbox;
    for (const box of ['trimbox', 'bleedbox', 'artbox']) if (record[box]) this[box] = record[box];
    this.cropbox = record.cropbox ?? this.mediabox;
    // Page.bbox defaults to the mediabox, but can be altered by Page.crop(...)
    this.bbox = record.bbox ?? this.mediabox;
    this._objects = record.objects || {};
    this._textmaps = new Map();
  }

  get is_original() {
    return true;
  }

  close() {
    this.flush_cache();
    this._textmaps.clear();
  }

  flush_cache(properties = null) {
    const props = properties || ['_rect_edges', '_curve_edges', '_edges'];
    for (const p of props) delete this[p];
  }

  get width() {
    return this.bbox[2] - this.bbox[0];
  }

  get height() {
    return this.bbox[3] - this.bbox[1];
  }

  get objects() {
    return this._objects;
  }

  _kind(k) {
    const o = this.objects;
    return Object.hasOwn(o, k) ? o[k] : [];
  }

  get rects() { return this._kind('rect'); }

  get lines() { return this._kind('line'); }

  get curves() { return this._kind('curve'); }

  get images() { return this._kind('image'); }

  get chars() { return this._kind('char'); }

  get annots() { return this._kind('annot'); }

  get hyperlinks() { return this.annots.filter(a => a.uri !== null && a.uri !== undefined); }

  get textboxverticals() { return this._kind('textboxvertical'); }

  get textboxhorizontals() { return this._kind('textboxhorizontal'); }

  get textlineverticals() { return this._kind('textlinevertical'); }

  get textlinehorizontals() { return this._kind('textlinehorizontal'); }

  get rect_edges() {
    if (!this._rect_edges) this._rect_edges = this.rects.flatMap(r => rect_to_edges(r));
    return this._rect_edges;
  }

  get curve_edges() {
    if (!this._curve_edges) this._curve_edges = this.curves.flatMap(c => curve_to_edges(c));
    return this._curve_edges;
  }

  get edges() {
    if (!this._edges) {
      const line_edges = this.lines.map(line_to_edge);
      this._edges = [...line_edges, ...this.rect_edges, ...this.curve_edges];
    }
    return this._edges;
  }

  get horizontal_edges() {
    return this.edges.filter(x => x.orientation === 'h');
  }

  get vertical_edges() {
    return this.edges.filter(x => x.orientation === 'v');
  }

  debug_tablefinder(table_settings = null) {
    const tset = TableSettings.resolve(table_settings);
    return new TableFinder(this, tset);
  }

  find_tables(table_settings = null) {
    const tset = TableSettings.resolve(table_settings);
    return new TableFinder(this, tset).tables;
  }

  find_table(table_settings = null) {
    const tset = TableSettings.resolve(table_settings);
    const tables = this.find_tables(tset);
    if (tables.length === 0) return null;
    // Return the largest table, as measured by number of cells.
    const sorter = x => [-x.cells.length, x.bbox[1], x.bbox[0]];
    return sortedBy(tables, sorter)[0];
  }

  extract_tables(table_settings = null) {
    const tset = TableSettings.resolve(table_settings);
    const tables = this.find_tables(tset);
    return tables.map(table => table.extract(tset.text_settings || {}));
  }

  extract_table(table_settings = null) {
    const tset = TableSettings.resolve(table_settings);
    const table = this.find_table(tset);
    if (table === null) return null;
    return table.extract(tset.text_settings || {});
  }

  _get_textmap(kwargs = {}) {
    const defaults = { layout_bbox: this.bbox };
    if (!Object.hasOwn(kwargs, 'layout_width_chars')) defaults.layout_width = this.width;
    if (!Object.hasOwn(kwargs, 'layout_height_chars')) defaults.layout_height = this.height;
    const full_kwargs = { ...defaults, ...kwargs };
    return chars_to_textmap(this.chars, full_kwargs);
  }

  /** _get_textmap, cached per set of options (Python: lru_cache). */
  get_textmap(kwargs = {}) {
    let key = null;
    try {
      key = JSON.stringify(Object.entries(kwargs).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
    } catch {
      key = null;
    }
    if (key !== null && this._textmaps.has(key)) return this._textmaps.get(key);
    const tm = this._get_textmap(kwargs);
    if (key !== null) {
      if (this._textmaps.size >= TEXTMAP_CACHE_MAX) this._textmaps.delete(this._textmaps.keys().next().value);
      this._textmaps.set(key, tm);
    }
    return tm;
  }

  search(pattern, options = {}) {
    const { regex = true, case: case_ = true, main_group = 0, return_chars = true, return_groups = true, ...kwargs } = options;
    const textmap = this.get_textmap(kwargs);
    return textmap.search(pattern, { regex, case: case_, main_group, return_chars, return_groups });
  }

  extract_text(options = {}) {
    return this.get_textmap(options).as_string;
  }

  extract_text_simple(options = {}) {
    return extract_text_simple(this.chars, options);
  }

  extract_words(options = {}) {
    return extract_words(this.chars, options);
  }

  extract_text_lines(options = {}) {
    const { strip = true, return_chars = true, ...kwargs } = options;
    return this.get_textmap(kwargs).extract_text_lines(strip, return_chars);
  }

  /** The page cut to `bbox`: objects that touch it, clipped to it. `relative` and `strict`
   * may also come as an options object: crop(bbox, {strict: false}). */
  crop(bbox, relative = false, strict = true) {
    [relative, strict] = boxArgs(relative, strict);
    return new CroppedPage(this, bbox, crop_to_bbox, relative, strict);
  }

  /** Same as .crop, except only includes objects fully within the bbox. */
  within_bbox(bbox, relative = false, strict = true) {
    [relative, strict] = boxArgs(relative, strict);
    return new CroppedPage(this, bbox, within_bbox, relative, strict);
  }

  /** Same as .crop, except only includes objects fully outside the bbox (the page keeps
   * its own bbox). */
  outside_bbox(bbox, relative = false, strict = true) {
    [relative, strict] = boxArgs(relative, strict);
    return new CroppedPage(this, bbox, outside_bbox, relative, strict);
  }

  filter(test_function) {
    return new FilteredPage(this, test_function);
  }

  /**
   * Removes duplicate chars — those sharing the same text and positioning (within
   * `tolerance`) as other characters in the set. Adjust extra_args to be more/less
   * restrictive with the properties checked.
   */
  dedupe_chars(options = {}) {
    const p = new FilteredPage(this, () => true);
    p._objects = { ...this.objects };
    p._objects.char = dedupe_chars(this.chars, options);
    return p;
  }

  to_dict(object_types = null) {
    const types = object_types === null ? [...Object.keys(this.objects), 'annot'] : object_types;
    const d = {
      page_number: this.page_number,
      initial_doctop: this.initial_doctop,
      rotation: this.rotation,
      cropbox: this.cropbox,
      mediabox: this.mediabox,
      bbox: this.bbox,
      width: this.width,
      height: this.height,
    };
    for (const t of types) d[`${t}s`] = this._kind(t);
    return d;
  }

  toString() {
    return `<Page:${this.page_number}>`;
  }
}

function boxArgs(relative, strict) {
  if (isDict(relative)) {
    const o = relative;
    return [o.relative ?? false, o.strict ?? true];
  }
  return [relative, strict];
}

export class DerivedPage extends Page {
  constructor(parent_page) {
    super({ objects: {}, page_number: parent_page.page_number, bbox: parent_page.bbox, mediabox: parent_page.mediabox });
    this.parent_page = parent_page;
    this.root_page = parent_page.root_page;
    this.pdf = parent_page.pdf;
    this.page_obj = parent_page.page_obj;
    this.page_number = parent_page.page_number;
    this.initial_doctop = parent_page.initial_doctop;
    this.rotation = parent_page.rotation;
    this.mediabox = parent_page.mediabox;
    this.cropbox = parent_page.cropbox;
    this._objects = undefined;
  }

  get is_original() {
    return false;
  }

  flush_cache(properties = null) {
    super.flush_cache(properties);
    if (properties === null) this._objects = undefined;
  }
}

export function test_proposed_bbox(bbox, parent_bbox) {
  const bbox_area = calculate_area(bbox);
  if (bbox_area === 0) throw new ValueError(`Bounding box ${fmtBox(bbox)} has an area of zero.`);

  const overlap = get_bbox_overlap(bbox, parent_bbox);
  if (overlap === null) {
    throw new ValueError(`Bounding box ${fmtBox(bbox)} is entirely outside parent page bounding box ${fmtBox(parent_bbox)}`);
  }

  const overlap_area = calculate_area(overlap);
  if (overlap_area < bbox_area) {
    throw new ValueError(`Bounding box ${fmtBox(bbox)} is not fully within parent page bounding box ${fmtBox(parent_bbox)}`);
  }
}

export class CroppedPage extends DerivedPage {
  constructor(parent_page, crop_bbox, crop_fn = crop_to_bbox, relative = false, strict = true) {
    if (relative) {
      const [o_x0, o_top] = parent_page.bbox;
      const [x0, top, x1, bottom] = crop_bbox;
      crop_bbox = [x0 + o_x0, top + o_top, x1 + o_x0, bottom + o_top];
    }

    if (strict) test_proposed_bbox(crop_bbox, parent_page.bbox);

    super(parent_page);

    this.crop_bbox = crop_bbox;
    this._crop_fn = objs => crop_fn(objs, crop_bbox);

    // Note: testing for original function passed, not _crop_fn
    this.bbox = crop_fn === outside_bbox ? parent_page.bbox : crop_bbox;
  }

  get annots() {
    return this._crop_fn(this.parent_page.annots);
  }

  get objects() {
    if (this._objects) return this._objects;
    const out = {};
    for (const [k, v] of Object.entries(this.parent_page.objects)) out[k] = this._crop_fn(v);
    this._objects = out;
    return out;
  }
}

export class FilteredPage extends DerivedPage {
  constructor(parent_page, filter_fn) {
    super(parent_page);
    this.bbox = parent_page.bbox;
    this.filter_fn = filter_fn;
  }

  get objects() {
    if (this._objects) return this._objects;
    const out = {};
    for (const [k, v] of Object.entries(this.parent_page.objects)) out[k] = v.filter(o => truthy(this.filter_fn(o))); // Python truthiness
    this._objects = out;
    return out;
  }
}

/** A Page from one page record of pdfobjects.load_pages (or of a test fixture). */
export function page_from_record(record, pdf = null) {
  return new Page(record, pdf);
}

// -- pdf.py -----------------------------------------------------------------

/** An open PDF: its pages, each a Page. */
export class PDF {
  constructor(records) {
    this.pages = records.map(r => new Page(r, this));
  }

  close() {
    for (const page of this.pages) page.close();
  }
}

/** Read a PDF (bytes: a Buffer / Uint8Array) into pages. All the reading of the file
 * happens here (pdfobjects.load_pages); the pages' methods are plain computation. A
 * password-protected PDF throws an Error whose message contains "password". */
export async function open_pdf(raw) {
  const { load_pages } = await import('./pdfobjects.js');
  return new PDF(await load_pages(raw));
}
