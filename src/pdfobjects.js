/**
 * PDF -> pdfplumber's page objects (chars, rects, lines, curves), in JavaScript.
 *
 * Replaces pdfminer.six 20260107 as pdfplumber 0.11.10 uses it: `load_pages(raw)` gives, for
 * every page, the objects pdfplumber's `page.objects` has (same keys, same values, same order),
 * so that src/pdf.js can run pdfplumber's own algorithms (tables, text, words) on them.
 *
 * How: pdfjs-dist reads the file (cross-reference table, object streams, decryption, stream
 * filters, repair of damaged files). Everything after that is a port of pdfminer.six's code,
 * because the numbers must be pdfminer's, not pdf.js's: the content-stream tokenizer
 * (psparser.py), the interpreter (pdfinterp.py: graphics and text state, form XObjects, the
 * operators), the fonts (pdffont.py: widths, descent, ToUnicode / encodings / glyph names, the
 * AFM metrics of the standard 14 fonts), the layout analyzer (converter.py: render_char and
 * paint_path, layout.py: LTChar / LTRect / LTLine / LTCurve) and pdfplumber's page.py
 * (marked-content ids, coordinates flipped to top/bottom/doctop). pdfminer's quirks are kept on
 * purpose (they decide where pdfplumber cuts words and cells): see the comments marked "as
 * pdfminer".
 *
 * pdfjs-dist 4.10.38 (pinned in package.json) is loaded once from its legacy worker bundle with
 * a few of its internal classes exported (XRef, Dict, Name, Ref, ...; glyph list and standard
 * font widths). A different pdfjs-dist build fails loudly at load time.
 *
 * pdfminer.six: Copyright (c) 2004-2016 Yusuke Shinyama; pdfplumber: Copyright (c) 2015,
 * Jeremy Singer-Vine. Both MIT License: the full notices are in THIRD_PARTY_LICENSES.txt at
 * the backend's root.
 *
 * Not produced: pdfplumber's "image" objects and annotations (nothing in the backend reads them).
 * Known gaps (pdfminer reads these from its own data files, which are not in JavaScript): CID
 * fonts whose Encoding is a named CJK CMap other than Identity-H/V, and CJK CID fonts without a
 * ToUnicode map. Their characters come out empty / as "(cid:N)" where pdfminer would decode them.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pyStrip } from './py.js';

// ---------------------------------------------------------------------------------------------
// pdfjs-dist internals
// ---------------------------------------------------------------------------------------------

const PDFJS_EXPORTS = [
  'LocalPdfManager', 'Dict', 'Name', 'Ref', 'Cmd', 'BaseStream', 'PasswordException',
  'XRefParseException', 'XRefEntryException', 'InvalidPDFException', 'setVerbosityLevel',
  'getGlyphsUnicode', 'getMetrics',
];
let _pdfjs = null;

/** The pdfjs-dist worker bundle with its internal classes exported (loaded once). */
async function pdfjs() {
  if (_pdfjs) return _pdfjs;
  const require = createRequire(import.meta.url);
  const file = require.resolve('pdfjs-dist/legacy/build/pdf.worker.mjs');
  let src = readFileSync(file, 'utf8');
  const tail = 'export { __webpack_exports__WorkerMessageHandler as WorkerMessageHandler };';
  if (!src.includes(tail)) {
    throw new Error(`pdfobjects: unexpected pdfjs-dist build in ${file} (4.10.38 is required)`);
  }
  src = src.replace(tail, `export { ${PDFJS_EXPORTS.join(', ')} };`);
  // the bundle sets globalThis.pdfjsWorker when it loads: leave it as it was
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'pdfjsWorker');
  const saved = globalThis.pdfjsWorker;
  let mod;
  try {
    mod = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
  } finally {
    if (had) globalThis.pdfjsWorker = saved;
    else delete globalThis.pdfjsWorker;
  }
  mod.setVerbosityLevel(0); // errors only
  _pdfjs = mod;
  return mod;
}

// ---------------------------------------------------------------------------------------------
// Python helpers (min/max keep the first of equal values, as Python's)
// ---------------------------------------------------------------------------------------------

const pmin = (a, b) => (b < a ? b : a);
const pmax = (a, b) => (b > a ? b : a);
const INF = 2147483647; // pdfminer.utils.INF

const MATRIX_IDENTITY = [1, 0, 0, 1, 0, 0];

/** Returns the multiplication of two matrices (pdfminer.utils.mult_matrix). */
function mult_matrix(m1, m0) {
  const [a1, b1, c1, d1, e1, f1] = m1;
  const [a0, b0, c0, d0, e0, f0] = m0;
  return [
    a0 * a1 + c0 * b1,
    b0 * a1 + d0 * b1,
    a0 * c1 + c0 * d1,
    b0 * c1 + d0 * d1,
    a0 * e1 + c0 * f1 + e0,
    b0 * e1 + d0 * f1 + f0,
  ];
}

/** Translates a matrix by (x, y) inside the projection. */
function translate_matrix(m, v) {
  const [a, b, c, d, e, f] = m;
  const [x, y] = v;
  return [a, b, c, d, x * a + y * c + e, x * b + y * d + f];
}

function apply_matrix_pt(m, v) {
  const [a, b, c, d, e, f] = m;
  const [x, y] = v;
  return [a * x + c * y + e, b * x + d * y + f];
}

/** The rectangle (same orientation) that tightly fits the transformed rectangle. */
function apply_matrix_rect(m, rect) {
  const [x0, y0, x1, y1] = rect;
  const [left1, bottom1] = apply_matrix_pt(m, [x0, y0]);
  const [right1, bottom2] = apply_matrix_pt(m, [x1, y0]);
  const [right2, top1] = apply_matrix_pt(m, [x1, y1]);
  const [left2, top2] = apply_matrix_pt(m, [x0, y1]);
  return [
    pmin(pmin(pmin(left1, left2), right1), right2),
    pmin(pmin(pmin(bottom1, bottom2), top1), top2),
    pmax(pmax(pmax(left1, left2), right1), right2),
    pmax(pmax(pmax(bottom1, bottom2), top1), top2),
  ];
}

/** Equivalent to apply_matrix_pt(M, (p,q)) - apply_matrix_pt(M, (0,0)) */
function apply_matrix_norm(m, v) {
  const [a, b, c, d] = m;
  const [p, q] = v;
  return [a * p + c * q, b * p + d * q];
}

/** Compute a minimal rectangle that covers all the points. */
function get_bound(pts) {
  let x0 = INF, y0 = INF, x1 = -INF, y1 = -INF;
  for (const [x, y] of pts) {
    x0 = pmin(x0, x);
    y0 = pmin(y0, y);
    x1 = pmax(x1, x);
    y1 = pmax(y1, y);
  }
  return [x0, y0, x1, y1];
}

/** Groups every n elements of the list (the incomplete last group is dropped). */
function choplist(n, seq) {
  const out = [];
  for (let i = 0; i + n <= seq.length; i += n) out.push(seq.slice(i, i + n));
  return out;
}

/** Unpacks variable-length unsigned integers (big endian). */
function nunpack(s, dflt = 0) {
  if (!s.length) return dflt;
  let v = 0;
  for (const b of s) v = v * 256 + b;
  return v;
}

const latin1 = bytes => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return s;
};
const fromLatin1 = s => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const UTF8_LOOSE = new TextDecoder('utf-8', { fatal: false });

/** Python's repr() of a bytes object, e.g. b'ab\x80'. */
function pyBytesRepr(bytes) {
  const hasSq = bytes.includes(0x27), hasDq = bytes.includes(0x22);
  const q = hasSq && !hasDq ? '"' : "'";
  let s = 'b' + q;
  for (const b of bytes) {
    if (b === 0x5c) s += '\\\\';
    else if (b === 0x09) s += '\\t';
    else if (b === 0x0a) s += '\\n';
    else if (b === 0x0d) s += '\\r';
    else if (b === q.charCodeAt(0)) s += '\\' + q;
    else if (b >= 0x20 && b < 0x7f) s += String.fromCharCode(b);
    else s += '\\x' + b.toString(16).padStart(2, '0');
  }
  return s + q;
}

/** bytes.decode('utf-16-be', 'ignore') */
function utf16beIgnore(bytes) {
  let out = '';
  const n = bytes.length - (bytes.length % 2);
  for (let i = 0; i < n; i += 2) {
    const u = (bytes[i] << 8) | bytes[i + 1];
    if (u >= 0xd800 && u <= 0xdbff) {
      if (i + 3 < n) {
        const lo = (bytes[i + 2] << 8) | bytes[i + 3];
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          out += String.fromCharCode(u, lo);
          i += 2;
          continue;
        }
      }
      continue; // lone high surrogate: dropped
    }
    if (u >= 0xdc00 && u <= 0xdfff) continue; // lone low surrogate: dropped
    out += String.fromCharCode(u);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// PostScript / PDF objects (pdfminer.psparser, pdfminer.pdftypes)
// ---------------------------------------------------------------------------------------------

class PSException extends Error {}
class PSEOF extends PSException {}
class PSSyntaxError extends PSException {}
class PSTypeError extends PSException {}

/** /Name. `name` is a string, or the raw bytes (Uint8Array) when they are not UTF-8. */
class PSLiteral {
  constructor(name) { this.name = name; }
}
/** An operator / keyword. `name` is the raw bytes as a latin-1 string. */
class PSKeyword {
  constructor(name) { this.name = name; }
}
const _lits = new Map();
const _kwds = new Map();
function LIT(name) {
  const key = typeof name === 'string' ? name : '\u0000b:' + latin1(name);
  let lit = _lits.get(key);
  if (!lit) _lits.set(key, (lit = new PSLiteral(name)));
  return lit;
}
function KWD(name) {
  let k = _kwds.get(name);
  if (!k) _kwds.set(name, (k = new PSKeyword(name)));
  return k;
}
const KEYWORD_PROC_BEGIN = KWD('{');
const KEYWORD_PROC_END = KWD('}');
const KEYWORD_ARRAY_BEGIN = KWD('[');
const KEYWORD_ARRAY_END = KWD(']');
const KEYWORD_DICT_BEGIN = KWD('<<');
const KEYWORD_DICT_END = KWD('>>');

/** A name read as bytes (latin-1 string) -> str when they are UTF-8, else the bytes. */
function nameFromLatin1(s) {
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(s)) return s;
  const bytes = fromLatin1(s);
  try {
    return UTF8.decode(bytes);
  } catch {
    return bytes;
  }
}

/** pdfminer.psparser.literal_name (non-strict). */
function literal_name(x) {
  if (x instanceof PSLiteral) {
    if (typeof x.name === 'string') return x.name;
    return pyBytesRepr(x.name); // str(bytes)
  }
  if (typeof x === 'number') return String(x);
  if (x === null || x === undefined) return 'None';
  if (typeof x === 'boolean') return x ? 'True' : 'False';
  if (x instanceof Uint8Array) return pyBytesRepr(x);
  return '\u0000<object>'; // str() of some other object: matches nothing
}

/** pdfminer.psparser.keyword_name: str(name, "utf-8", "ignore") */
function keyword_name(x) {
  if (!(x instanceof PSKeyword)) return x;
  const s = x.name;
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(s)) return s;
  return UTF8_LOOSE.decode(fromLatin1(s)).replace(/�/g, '');
}

/** A reference to an indirect object, resolved through the document (cached). */
class PDFObjRef {
  constructor(doc, ref) {
    this.doc = doc;
    this.ref = ref;
    this.objid = ref.num;
  }
  resolve() { return this.doc.getobj(this.ref); }
}

/** A stream: its dictionary (Map) and decoded data. objid is set when it is an indirect object. */
class PDFStream {
  constructor(attrs, rawdata = null, objid = null, source = null) {
    this.attrs = attrs;
    this.objid = objid;
    this._data = rawdata;
    this._source = source; // pdfjs stream, decoded on first use
  }
  has(name) { return this.attrs.has(name); }
  get(name, dflt = null) { return this.attrs.has(name) ? this.attrs.get(name) : dflt; }
  getitem(name) {
    if (!this.attrs.has(name)) throw new PDFKeyError(`PDF stream object ${this.objid} does not have attribute '${name}'`);
    return this.attrs.get(name);
  }
  get_any(names, dflt = null) {
    for (const n of names) if (this.attrs.has(n)) return this.attrs.get(n);
    return dflt;
  }
  get_data() {
    if (this._data === null) {
      const s = this._source;
      this._source = null;
      if (!s) {
        this._data = new Uint8Array(0);
      } else {
        s.reset();
        this._data = s.getBytes();
      }
    }
    return this._data;
  }
}

class PDFKeyError extends Error {}
class PDFUnicodeNotDefined extends Error {}

function resolve1(x) {
  while (x instanceof PDFObjRef) x = x.resolve();
  return x;
}
function resolve_all(x) {
  while (x instanceof PDFObjRef) x = x.resolve();
  if (Array.isArray(x)) return x.map(v => resolve_all(v));
  if (x instanceof Map) {
    for (const [k, v] of x) x.set(k, resolve_all(v));
  }
  return x;
}
const isInt = x => (typeof x === 'number' && Number.isInteger(x)) || typeof x === 'boolean';
const isNum = x => typeof x === 'number' || typeof x === 'boolean';
const num = x => (typeof x === 'boolean' ? Number(x) : x);
function int_value(x) {
  x = resolve1(x);
  return isInt(x) ? num(x) : 0;
}
function num_value(x) {
  x = resolve1(x);
  return isNum(x) ? num(x) : 0;
}
function list_value(x) {
  x = resolve1(x);
  return Array.isArray(x) ? x : [];
}
function dict_value(x) {
  x = resolve1(x);
  return x instanceof Map ? x : new Map();
}
function stream_value(x) {
  x = resolve1(x);
  return x instanceof PDFStream ? x : new PDFStream(new Map(), new Uint8Array(0));
}
const dget = (d, k, dflt = null) => (d.has(k) ? d.get(k) : dflt);

/** Python's bool(x) for the values above. */
function pyTruthy(x) {
  if (x === null || x === undefined || x === false || x === 0) return false;
  if (Array.isArray(x) || x instanceof Uint8Array) return x.length > 0;
  if (x instanceof Map) return x.size > 0;
  return true;
}

/** Python's float(x) for the values pdfminer passes it; null where it raises. */
function safe_float(o) {
  if (typeof o === 'number') return o;
  if (typeof o === 'boolean') return Number(o);
  if (o instanceof Uint8Array) {
    const s = latin1(o).trim().replace(/_/g, '');
    if (/^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?)$/.test(s)) return Number(s);
    if (/^[+-]?(inf|infinity)$/i.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
    if (/^[+-]?nan$/i.test(s)) return NaN;
    return null;
  }
  return null;
}
function safe_int(o) {
  if (typeof o === 'number') return Number.isFinite(o) ? Math.trunc(o) : null;
  if (typeof o === 'boolean') return Number(o);
  if (o instanceof Uint8Array) {
    const s = latin1(o).trim().replace(/_/g, '');
    return /^[+-]?\d+$/.test(s) ? Number(s) : null;
  }
  return null;
}
function safe_matrix(a, b, c, d, e, f) {
  const m = [a, b, c, d, e, f].map(safe_float);
  return m.some(v => v === null) ? null : m;
}
function safe_rect_list(value) {
  if (!Array.isArray(value)) return null;
  const values = value.slice(0, 4);
  if (values.length !== 4) return null;
  const r = values.map(safe_float);
  return r.some(v => v === null) ? null : r;
}

// ---------------------------------------------------------------------------------------------
// Tokenizer (pdfminer.psparser.PSBaseParser / PSStackParser)
// ---------------------------------------------------------------------------------------------

const BUFSIZ = 4096;
const CH_SPACE = new Uint8Array(256); // bytes regex \s
for (const c of [0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c]) CH_SPACE[c] = 1;
const CH_END_LITERAL = new Uint8Array(256); // [#/%\[\]()<>{}\s]
for (const c of '#/%[]()<>{}') CH_END_LITERAL[c.charCodeAt(0)] = 1;
for (let c = 0; c < 256; c++) if (CH_SPACE[c]) CH_END_LITERAL[c] = 1;
const CH_HEX = new Uint8Array(256);
for (const c of '0123456789abcdefABCDEF') CH_HEX[c.charCodeAt(0)] = 1;
const isDigitB = c => c >= 0x30 && c <= 0x39;
const isAlphaB = c => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const ESC_STRING = { 0x62: 8, 0x74: 9, 0x6e: 10, 0x66: 12, 0x72: 13, 0x28: 40, 0x29: 41, 0x5c: 92 };
const NL = new Uint8Array([0x0a]);

function hexValue(c) {
  return c <= 0x39 ? c - 0x30 : (c | 0x20) - 0x57;
}

/** Most basic PostScript parser that performs only tokenization (a byte state machine). */
class PSBaseParser {
  constructor() {
    this.buf = new Uint8Array(0);
    this.charpos = 0;
    this.bufpos = 0;
    this.eof = false;
    this._resetTokenizer();
  }
  _resetTokenizer() {
    this._parse1 = this._parse_main;
    this._curtoken = '';
    this._curtokenpos = 0;
    this._tokens = [];
    this.eof = false;
  }
  _add_token(obj) {
    this._tokens.push([this._curtokenpos, obj]);
  }

  _parse_main(s, i) {
    let j = i;
    const n = s.length;
    while (j < n && CH_SPACE[s[j]]) j++;
    if (j >= n) return n;
    const c = s[j];
    this._curtokenpos = this.bufpos + j;
    if (c === 0x25) { // %
      this._curtoken = '%';
      this._parse1 = this._parse_comment;
      return j + 1;
    } else if (c === 0x2f) { // /
      this._curtoken = '';
      this._parse1 = this._parse_literal;
      return j + 1;
    } else if (c === 0x2d || c === 0x2b || isDigitB(c)) {
      this._curtoken = String.fromCharCode(c);
      this._parse1 = this._parse_number;
      return j + 1;
    } else if (c === 0x2e) {
      this._curtoken = '.';
      this._parse1 = this._parse_float;
      return j + 1;
    } else if (isAlphaB(c)) {
      this._curtoken = String.fromCharCode(c);
      this._parse1 = this._parse_keyword;
      return j + 1;
    } else if (c === 0x28) {
      this._curtoken = '';
      this.paren = 1;
      this._parse1 = this._parse_string;
      return j + 1;
    } else if (c === 0x3c) {
      this._curtoken = '';
      this._parse1 = this._parse_wopen;
      return j + 1;
    } else if (c === 0x3e) {
      this._curtoken = '';
      this._parse1 = this._parse_wclose;
      return j + 1;
    } else if (c === 0x00) {
      return j + 1;
    }
    this._add_token(KWD(String.fromCharCode(c)));
    return j + 1;
  }

  _parse_comment(s, i) {
    let j = i;
    while (j < s.length && s[j] !== 0x0d && s[j] !== 0x0a) j++;
    if (j >= s.length) {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    this._curtoken += latin1(s.subarray(i, j));
    this._parse1 = this._parse_main;
    return j; // comments are ignored
  }

  _parse_literal(s, i) {
    let j = i;
    while (j < s.length && !CH_END_LITERAL[s[j]]) j++;
    if (j >= s.length) {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    this._curtoken += latin1(s.subarray(i, j));
    if (s[j] === 0x23) { // #
      this.hex = '';
      this._parse1 = this._parse_literal_hex;
      return j + 1;
    }
    this._add_token(LIT(nameFromLatin1(this._curtoken)));
    this._parse1 = this._parse_main;
    return j;
  }

  _parse_literal_hex(s, i) {
    const c = s[i];
    if (c !== undefined && CH_HEX[c] && this.hex.length < 2) {
      this.hex += String.fromCharCode(c);
      return i + 1;
    }
    if (this.hex) this._curtoken += String.fromCharCode(parseInt(this.hex, 16));
    this._parse1 = this._parse_literal;
    return i;
  }

  _parse_number(s, i) {
    let j = i;
    while (j < s.length && isDigitB(s[j])) j++;
    if (j >= s.length) {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    this._curtoken += latin1(s.subarray(i, j));
    if (s[j] === 0x2e) {
      this._curtoken += '.';
      this._parse1 = this._parse_float;
      return j + 1;
    }
    const v = Number(this._curtoken); // int(): "-" / "+" alone are not numbers
    if (!Number.isNaN(v)) this._add_token(v === 0 ? 0 : v);
    this._parse1 = this._parse_main;
    return j;
  }

  _parse_float(s, i) {
    let j = i;
    while (j < s.length && isDigitB(s[j])) j++;
    if (j >= s.length) {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    this._curtoken += latin1(s.subarray(i, j));
    const t = this._curtoken;
    // float(): "." "-." "+." are not numbers (Number() would say NaN too, except "")
    if (/\d/.test(t)) this._add_token(Number(t));
    this._parse1 = this._parse_main;
    return j;
  }

  _parse_keyword(s, i) {
    let j = i;
    while (j < s.length && !CH_END_LITERAL[s[j]]) j++;
    if (j < s.length) {
      this._curtoken += latin1(s.subarray(i, j));
    } else {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    let token;
    if (this._curtoken === 'true') token = true;
    else if (this._curtoken === 'false') token = false;
    else token = KWD(this._curtoken);
    this._add_token(token);
    this._parse1 = this._parse_main;
    return j;
  }

  _parse_string(s, i) {
    let j = i;
    while (j < s.length && s[j] !== 0x28 && s[j] !== 0x29 && s[j] !== 0x5c) j++;
    if (j >= s.length) {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    this._curtoken += latin1(s.subarray(i, j));
    const c = s[j];
    if (c === 0x5c) {
      this.oct = '';
      this._parse1 = this._parse_string_1;
      return j + 1;
    }
    if (c === 0x28) {
      this.paren += 1;
      this._curtoken += '(';
      return j + 1;
    }
    // ')'
    this.paren -= 1;
    if (this.paren) {
      this._curtoken += ')';
      return j + 1;
    }
    this._add_token(fromLatin1(this._curtoken));
    this._parse1 = this._parse_main;
    return j + 1;
  }

  /** Parse literal strings (PDF Reference 3.2.3) */
  _parse_string_1(s, i) {
    const c = s[i];
    if (c >= 0x30 && c <= 0x37 && this.oct.length < 3) {
      this.oct += String.fromCharCode(c);
      return i + 1;
    } else if (this.oct) {
      const chrcode = parseInt(this.oct, 8);
      if (chrcode >= 256) throw new Error(`Invalid octal '${this.oct}' (${chrcode})`);
      this._curtoken += String.fromCharCode(chrcode);
      this._parse1 = this._parse_string;
      return i;
    } else if (c in ESC_STRING) {
      this._curtoken += String.fromCharCode(ESC_STRING[c]);
    } else if (c === 0x0d && s.length > i + 1 && s[i + 1] === 0x0a) {
      // \r\n after a backslash is skipped (both)
      i += 1;
    }
    // default action (as pdfminer: an unknown escaped character is dropped)
    this._parse1 = this._parse_string;
    return i + 1;
  }

  _parse_wopen(s, i) {
    if (s[i] === 0x3c) {
      this._add_token(KEYWORD_DICT_BEGIN);
      this._parse1 = this._parse_main;
      i += 1;
    } else {
      this._parse1 = this._parse_hexstring;
    }
    return i;
  }

  _parse_wclose(s, i) {
    if (s[i] === 0x3e) {
      this._add_token(KEYWORD_DICT_END);
      i += 1;
    }
    this._parse1 = this._parse_main;
    return i;
  }

  _parse_hexstring(s, i) {
    let j = i;
    while (j < s.length && (CH_SPACE[s[j]] || CH_HEX[s[j]])) j++;
    if (j >= s.length) {
      this._curtoken += latin1(s.subarray(i));
      return s.length;
    }
    this._curtoken += latin1(s.subarray(i, j));
    // pairs of hex digits; a single last digit counts as its own value (as pdfminer)
    let t = '';
    for (let k = 0; k < this._curtoken.length; k++) {
      const c = this._curtoken.charCodeAt(k);
      if (!CH_SPACE[c]) t += this._curtoken[k];
    }
    const out = new Uint8Array(Math.ceil(t.length / 2));
    let o = 0;
    for (let k = 0; k < t.length; k += 2) {
      if (k + 1 < t.length) out[o++] = hexValue(t.charCodeAt(k)) * 16 + hexValue(t.charCodeAt(k + 1));
      else out[o++] = hexValue(t.charCodeAt(k));
    }
    this._add_token(out);
    this._parse1 = this._parse_main;
    return j;
  }

  /** fillbuf() loads the next chunk (returns true when a new stream was started) or throws PSEOF. */
  nexttoken() {
    if (this.eof) throw new PSEOF('Unexpected EOF');
    while (!this._tokens.length) {
      try {
        const changed = this.fillbuf();
        if (changed && this._curtoken) {
          // a token cut by the end of a content stream is ended there
          this._parse1(NL, 0);
        } else {
          this.charpos = this._parse1(this.buf, this.charpos);
        }
      } catch (e) {
        if (!(e instanceof PSEOF)) throw e;
        this.charpos = this._parse1(NL, 0);
        this.eof = true;
        if (!this._tokens.length) throw e;
      }
    }
    return this._tokens.shift();
  }
}

/** Builds arrays, dictionaries and procedures from the tokens. */
class PSStackParser extends PSBaseParser {
  constructor() {
    super();
    this.reset();
  }
  reset() {
    this.context = [];
    this.curtype = null;
    this.curstack = [];
    this.results = [];
  }
  push(...objs) { this.curstack.push(...objs); }
  pop(n) {
    if (n <= 0) return [];
    const objs = this.curstack.slice(-n);
    this.curstack.length = Math.max(0, this.curstack.length - n);
    return objs;
  }
  popall() {
    const objs = this.curstack;
    this.curstack = [];
    return objs;
  }
  add_results(...objs) { this.results.push(...objs); }
  start_type(pos, type) {
    this.context.push([pos, this.curtype, this.curstack]);
    this.curtype = type;
    this.curstack = [];
  }
  end_type(type) {
    if (this.curtype !== type) throw new PSTypeError(`Type mismatch: ${this.curtype} != ${type}`);
    const objs = this.curstack.map(e => e[1]);
    const [pos, curtype, curstack] = this.context.pop();
    this.curtype = curtype;
    this.curstack = curstack;
    return [pos, objs];
  }
  do_keyword(_pos, _token) {}
  flush() {}

  nextobject() {
    while (!this.results.length) {
      const [pos, token] = this.nexttoken();
      if (typeof token === 'number' || typeof token === 'boolean' || token instanceof Uint8Array || token instanceof PSLiteral) {
        this.push([pos, token]);
      } else if (token === KEYWORD_ARRAY_BEGIN) {
        this.start_type(pos, 'a');
      } else if (token === KEYWORD_ARRAY_END) {
        try {
          this.push(this.end_type('a'));
        } catch (e) {
          if (!(e instanceof PSTypeError)) throw e;
        }
      } else if (token === KEYWORD_DICT_BEGIN) {
        this.start_type(pos, 'd');
      } else if (token === KEYWORD_DICT_END) {
        try {
          const [p, objs] = this.end_type('d');
          if (objs.length % 2 !== 0) throw new PSSyntaxError('Invalid dictionary construct');
          const d = new Map();
          for (const [k, v] of choplist(2, objs)) if (v !== null) d.set(literal_name(k), v);
          this.push([p, d]);
        } catch (e) {
          if (!(e instanceof PSTypeError)) throw e;
        }
      } else if (token === KEYWORD_PROC_BEGIN) {
        this.start_type(pos, 'p');
      } else if (token === KEYWORD_PROC_END) {
        try {
          this.push(this.end_type('p'));
        } catch (e) {
          if (!(e instanceof PSTypeError)) throw e;
        }
      } else {
        this.do_keyword(pos, token);
      }
      if (this.context.length) continue;
      this.flush();
    }
    return this.results.shift();
  }
}

/** A parser over one byte string (CMaps, Type 1 font headers). */
class BytesParserMixin extends PSStackParser {
  constructor(data) {
    super();
    this._data = data;
    this._fpos = 0;
  }
  fillbuf() {
    if (this.charpos < this.buf.length) return false;
    this.bufpos = this._fpos;
    this.buf = this._data.subarray(this._fpos, this._fpos + BUFSIZ);
    this._fpos += this.buf.length;
    if (!this.buf.length) throw new PSEOF('Unexpected EOF');
    this.charpos = 0;
    return false;
  }
}

const KEYWORD_BI = KWD('BI');
const KEYWORD_ID = KWD('ID');
const KEYWORD_EI = KWD('EI');
const LITERALS_ASCII85_DECODE = new Set([LIT('ASCII85Decode'), LIT('A85')]);

/** The content streams of a page or form, read one after the other (pdfinterp.PDFContentParser). */
class PDFContentParser extends PSStackParser {
  constructor(streams) {
    super();
    this.streams = streams;
    this.istream = 0;
    this.fp = null; // {data, pos}
    this.seek(0);
  }
  fillfp() {
    if (!this.fp) {
      if (this.istream < this.streams.length) {
        const strm = stream_value(this.streams[this.istream]);
        this.istream += 1;
        this.fp = { data: strm.get_data(), pos: 0 };
        return true;
      }
      throw new PSEOF('Unexpected EOF, file truncated?');
    }
    return false;
  }
  seek(pos) {
    this.fillfp();
    this.fp.pos = Math.min(pos, this.fp.data.length);
    this.bufpos = pos;
    this.buf = new Uint8Array(0);
    this.charpos = 0;
    this._resetTokenizer();
    this.reset();
  }
  fillbuf() {
    if (this.charpos < this.buf.length) return false;
    let newStream = false;
    for (;;) {
      newStream = this.fillfp();
      this.bufpos = this.fp.pos;
      this.buf = this.fp.data.subarray(this.fp.pos, this.fp.pos + BUFSIZ);
      this.fp.pos += this.buf.length;
      if (this.buf.length) break;
      this.fp = null;
    }
    this.charpos = 0;
    return newStream;
  }
  get_inline_data(pos, target) {
    this.seek(pos);
    let i = 0;
    const parts = [];
    while (i <= target.length) {
      this.fillbuf();
      if (i) {
        const ci = this.buf[this.charpos];
        parts.push(ci);
        this.charpos += 1;
        if ((target.length <= i && CH_SPACE[ci]) || (i < target.length && ci === target.charCodeAt(i))) i += 1;
        else i = 0;
      } else {
        const j = this.buf.indexOf(target.charCodeAt(0), this.charpos);
        if (j >= 0) {
          for (let k = this.charpos; k <= j; k++) parts.push(this.buf[k]);
          this.charpos = j + 1;
          i = 1;
        } else {
          for (let k = this.charpos; k < this.buf.length; k++) parts.push(this.buf[k]);
          this.charpos = this.buf.length;
        }
      }
    }
    let data = parts.slice(0, Math.max(0, parts.length - (target.length + 1)));
    if (data.length >= 2 && data[data.length - 2] === 0x0d && data[data.length - 1] === 0x0a) data = data.slice(0, -2);
    else if (data.length && (data[data.length - 1] === 0x0d || data[data.length - 1] === 0x0a)) data = data.slice(0, -1);
    return [pos, Uint8Array.from(data)];
  }
  flush() {
    this.add_results(...this.popall());
  }
  do_keyword(pos, token) {
    if (token === KEYWORD_BI) {
      // inline image within a content stream
      this.start_type(pos, 'inline');
    } else if (token === KEYWORD_ID) {
      try {
        const [, objs] = this.end_type('inline');
        if (objs.length % 2 !== 0) throw new PSTypeError('Invalid dictionary construct');
        const d = new Map();
        for (const [k, v] of choplist(2, objs)) d.set(literal_name(k), resolve1(v));
        let eos = 'EI';
        let filter = d.get('F');
        if (filter !== undefined && filter !== null) {
          if (filter instanceof PSLiteral) filter = [filter];
          if (LITERALS_ASCII85_DECODE.has(filter[0])) eos = '~>';
        }
        const [p, data0] = this.get_inline_data(pos + 3, eos);
        let data = data0;
        if (eos !== 'EI') data = Uint8Array.from([...data, 0x7e, 0x3e]);
        const obj = new PDFStream(d, data);
        this.push([p, obj]);
        if (eos === 'EI') this.push([p, KEYWORD_EI]);
      } catch (e) {
        if (!(e instanceof PSTypeError)) throw e;
      }
    } else {
      this.push([pos, token]);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Glyph names and encodings (pdfminer.encodingdb, glyphlist, latin_enc, fontmetrics)
// ---------------------------------------------------------------------------------------------

// pdfminer's glyph list = pdf.js's glyph list, less the names below, plus GLYPH_EXTRA
// (checked equal, name by name).
const GLYPH_EXTRA = {"dalethatafpatah":"\u05d3\u05b2","dalethatafpatahhebrew":"\u05d3\u05b2","dalethatafsegol":"\u05d3\u05b1","dalethatafsegolhebrew":"\u05d3\u05b1","dalethiriq":"\u05d3\u05b4","dalethiriqhebrew":"\u05d3\u05b4","daletholam":"\u05d3\u05b9","daletholamhebrew":"\u05d3\u05b9","daletpatah":"\u05d3\u05b7","daletpatahhebrew":"\u05d3\u05b7","daletqamats":"\u05d3\u05b8","daletqamatshebrew":"\u05d3\u05b8","daletqubuts":"\u05d3\u05bb","daletqubutshebrew":"\u05d3\u05bb","daletsegol":"\u05d3\u05b6","daletsegolhebrew":"\u05d3\u05b6","daletsheva":"\u05d3\u05b0","daletshevahebrew":"\u05d3\u05b0","dalettsere":"\u05d3\u05b5","dalettserehebrew":"\u05d3\u05b5","finalkafqamats":"\u05da\u05b8","finalkafqamatshebrew":"\u05da\u05b8","finalkafsheva":"\u05da\u05b0","finalkafshevahebrew":"\u05da\u05b0","hamzadammaarabic":"\u0621\u064f","hamzadammatanarabic":"\u0621\u064c","hamzafathaarabic":"\u0621\u064e","hamzafathatanarabic":"\u0621\u064b","hamzalowkasraarabic":"\u0621\u0650","hamzalowkasratanarabic":"\u0621\u064d","hamzasukunarabic":"\u0621\u0652","lamedholam":"\u05dc\u05b9","lamedholamdagesh":"\u05dc\u05b9\u05bc","lamedholamdageshhebrew":"\u05dc\u05b9\u05bc","lamedholamhebrew":"\u05dc\u05b9","lammeemjeeminitialarabic":"\ufedf\ufee4\ufea0","lammeemkhahinitialarabic":"\ufedf\ufee4\ufea8","noonhehinitialarabic":"\ufee7\ufeec","qofhatafpatah":"\u05e7\u05b2","qofhatafpatahhebrew":"\u05e7\u05b2","qofhatafsegol":"\u05e7\u05b1","qofhatafsegolhebrew":"\u05e7\u05b1","qofhiriq":"\u05e7\u05b4","qofhiriqhebrew":"\u05e7\u05b4","qofholam":"\u05e7\u05b9","qofholamhebrew":"\u05e7\u05b9","qofpatah":"\u05e7\u05b7","qofpatahhebrew":"\u05e7\u05b7","qofqamats":"\u05e7\u05b8","qofqamatshebrew":"\u05e7\u05b8","qofqubuts":"\u05e7\u05bb","qofqubutshebrew":"\u05e7\u05bb","qofsegol":"\u05e7\u05b6","qofsegolhebrew":"\u05e7\u05b6","qofsheva":"\u05e7\u05b0","qofshevahebrew":"\u05e7\u05b0","qoftsere":"\u05e7\u05b5","qoftserehebrew":"\u05e7\u05b5","rehyehaleflamarabic":"\u0631\ufef3\ufe8e\u0644","reshhatafpatah":"\u05e8\u05b2","reshhatafpatahhebrew":"\u05e8\u05b2","reshhatafsegol":"\u05e8\u05b1","reshhatafsegolhebrew":"\u05e8\u05b1","reshhiriq":"\u05e8\u05b4","reshhiriqhebrew":"\u05e8\u05b4","reshholam":"\u05e8\u05b9","reshholamhebrew":"\u05e8\u05b9","reshpatah":"\u05e8\u05b7","reshpatahhebrew":"\u05e8\u05b7","reshqamats":"\u05e8\u05b8","reshqamatshebrew":"\u05e8\u05b8","reshqubuts":"\u05e8\u05bb","reshqubutshebrew":"\u05e8\u05bb","reshsegol":"\u05e8\u05b6","reshsegolhebrew":"\u05e8\u05b6","reshsheva":"\u05e8\u05b0","reshshevahebrew":"\u05e8\u05b0","reshtsere":"\u05e8\u05b5","reshtserehebrew":"\u05e8\u05b5","shaddafathatanarabic":"\u0651\u064b","tchehmeeminitialarabic":"\ufb7c\ufee4"};
// GLYPH_NOT_IN_PDFMINER: filled in below
const GLYPH_NOT_IN_PDFMINER_LIST = "angbracketleft angbracketright circlecopyrt controlNULL f_f f_f_i f_f_l f_i f_l planckover2pi planckover2pi1 .notdef angbracketleftbig angbracketleftBig angbracketleftbigg angbracketleftBigg angbracketrightBig angbracketrightbig angbracketrightBigg angbracketrightbigg arrowhookleft arrowhookright arrowlefttophalf arrowleftbothalf arrownortheast arrownorthwest arrowrighttophalf arrowrightbothalf arrowsoutheast arrowsouthwest backslashbig backslashBig backslashBigg backslashbigg bardbl bracehtipdownleft bracehtipdownright bracehtipupleft bracehtipupright braceleftBig braceleftbig braceleftbigg braceleftBigg bracerightBig bracerightbig bracerightbigg bracerightBigg bracketleftbig bracketleftBig bracketleftbigg bracketleftBigg bracketrightBig bracketrightbig bracketrightbigg bracketrightBigg ceilingleftbig ceilingleftBig ceilingleftBigg ceilingleftbigg ceilingrightbig ceilingrightBig ceilingrightbigg ceilingrightBigg circledotdisplay circledottext circlemultiplydisplay circlemultiplytext circleplusdisplay circleplustext contintegraldisplay contintegraltext coproductdisplay coproducttext floorleftBig floorleftbig floorleftbigg floorleftBigg floorrightbig floorrightBig floorrightBigg floorrightbigg hatwide hatwider hatwidest intercal integraldisplay integraltext intersectiondisplay intersectiontext logicalanddisplay logicalandtext logicalordisplay logicalortext parenleftBig parenleftbig parenleftBigg parenleftbigg parenrightBig parenrightbig parenrightBigg parenrightbigg prime productdisplay producttext radicalbig radicalBig radicalBigg radicalbigg radicalbt radicaltp radicalvertex slashbig slashBig slashBigg slashbigg summationdisplay summationtext tildewide tildewider tildewidest uniondisplay unionmultidisplay unionmultitext unionsqdisplay unionsqtext uniontext vextenddouble vextendsingle";
const GLYPH_NOT_IN_PDFMINER = new Set(GLYPH_NOT_IN_PDFMINER_LIST.split(' '));

// (name, std, mac, win, pdf) from the PDF Reference, Appendix D (pdfminer.latin_enc)
const LATIN_ENCODING = "A,65,65,65,65;AE,225,174,198,198;Aacute,,231,193,193;Acircumflex,,229,194,194;Adieresis,,128,196,196;Agrave,,203,192,192;Aring,,129,197,197;Atilde,,204,195,195;B,66,66,66,66;C,67,67,67,67;Ccedilla,,130,199,199;D,68,68,68,68;E,69,69,69,69;Eacute,,131,201,201;Ecircumflex,,230,202,202;Edieresis,,232,203,203;Egrave,,233,200,200;Eth,,,208,208;Euro,,,128,160;F,70,70,70,70;G,71,71,71,71;H,72,72,72,72;I,73,73,73,73;Iacute,,234,205,205;Icircumflex,,235,206,206;Idieresis,,236,207,207;Igrave,,237,204,204;J,74,74,74,74;K,75,75,75,75;L,76,76,76,76;Lslash,232,,,149;M,77,77,77,77;N,78,78,78,78;Ntilde,,132,209,209;O,79,79,79,79;OE,234,206,140,150;Oacute,,238,211,211;Ocircumflex,,239,212,212;Odieresis,,133,214,214;Ograve,,241,210,210;Oslash,233,175,216,216;Otilde,,205,213,213;P,80,80,80,80;Q,81,81,81,81;R,82,82,82,82;S,83,83,83,83;Scaron,,,138,151;T,84,84,84,84;Thorn,,,222,222;U,85,85,85,85;Uacute,,242,218,218;Ucircumflex,,243,219,219;Udieresis,,134,220,220;Ugrave,,244,217,217;V,86,86,86,86;W,87,87,87,87;X,88,88,88,88;Y,89,89,89,89;Yacute,,,221,221;Ydieresis,,217,159,152;Z,90,90,90,90;Zcaron,,,142,153;a,97,97,97,97;aacute,,135,225,225;acircumflex,,137,226,226;acute,194,171,180,180;adieresis,,138,228,228;ae,241,190,230,230;agrave,,136,224,224;ampersand,38,38,38,38;aring,,140,229,229;asciicircum,94,94,94,94;asciitilde,126,126,126,126;asterisk,42,42,42,42;at,64,64,64,64;atilde,,139,227,227;b,98,98,98,98;backslash,92,92,92,92;bar,124,124,124,124;braceleft,123,123,123,123;braceright,125,125,125,125;bracketleft,91,91,91,91;bracketright,93,93,93,93;breve,198,249,,24;brokenbar,,,166,166;bullet,183,165,149,128;c,99,99,99,99;caron,207,255,,25;ccedilla,,141,231,231;cedilla,203,252,184,184;cent,162,162,162,162;circumflex,195,246,136,26;colon,58,58,58,58;comma,44,44,44,44;copyright,,169,169,169;currency,168,219,164,164;d,100,100,100,100;dagger,178,160,134,129;daggerdbl,179,224,135,130;degree,,161,176,176;dieresis,200,172,168,168;divide,,214,247,247;dollar,36,36,36,36;dotaccent,199,250,,27;dotlessi,245,245,,154;e,101,101,101,101;eacute,,142,233,233;ecircumflex,,144,234,234;edieresis,,145,235,235;egrave,,143,232,232;eight,56,56,56,56;ellipsis,188,201,133,131;emdash,208,209,151,132;endash,177,208,150,133;equal,61,61,61,61;eth,,,240,240;exclam,33,33,33,33;exclamdown,161,193,161,161;f,102,102,102,102;fi,174,222,,147;five,53,53,53,53;fl,175,223,,148;florin,166,196,131,134;four,52,52,52,52;fraction,164,218,,135;g,103,103,103,103;germandbls,251,167,223,223;grave,193,96,96,96;greater,62,62,62,62;guillemotleft,171,199,171,171;guillemotright,187,200,187,187;guilsinglleft,172,220,139,136;guilsinglright,173,221,155,137;h,104,104,104,104;hungarumlaut,205,253,,28;hyphen,45,45,45,45;i,105,105,105,105;iacute,,146,237,237;icircumflex,,148,238,238;idieresis,,149,239,239;igrave,,147,236,236;j,106,106,106,106;k,107,107,107,107;l,108,108,108,108;less,60,60,60,60;logicalnot,,194,172,172;lslash,248,,,155;m,109,109,109,109;macron,197,248,175,175;minus,,,,138;mu,,181,181,181;multiply,,,215,215;n,110,110,110,110;nbspace,,202,160,;nine,57,57,57,57;ntilde,,150,241,241;numbersign,35,35,35,35;o,111,111,111,111;oacute,,151,243,243;ocircumflex,,153,244,244;odieresis,,154,246,246;oe,250,207,156,156;ogonek,206,254,,29;ograve,,152,242,242;one,49,49,49,49;onehalf,,,189,189;onequarter,,,188,188;onesuperior,,,185,185;ordfeminine,227,187,170,170;ordmasculine,235,188,186,186;oslash,249,191,248,248;otilde,,155,245,245;p,112,112,112,112;paragraph,182,166,182,182;parenleft,40,40,40,40;parenright,41,41,41,41;percent,37,37,37,37;period,46,46,46,46;periodcentered,180,225,183,183;perthousand,189,228,137,139;plus,43,43,43,43;plusminus,,177,177,177;q,113,113,113,113;question,63,63,63,63;questiondown,191,192,191,191;quotedbl,34,34,34,34;quotedblbase,185,227,132,140;quotedblleft,170,210,147,141;quotedblright,186,211,148,142;quoteleft,96,212,145,143;quoteright,39,213,146,144;quotesinglbase,184,226,130,145;quotesingle,169,39,39,39;r,114,114,114,114;registered,,168,174,174;ring,202,251,,30;s,115,115,115,115;scaron,,,154,157;section,167,164,167,167;semicolon,59,59,59,59;seven,55,55,55,55;six,54,54,54,54;slash,47,47,47,47;space,32,32,32,32;space,,202,160,;space,,202,173,;sterling,163,163,163,163;t,116,116,116,116;thorn,,,254,254;three,51,51,51,51;threequarters,,,190,190;threesuperior,,,179,179;tilde,196,247,152,31;trademark,,170,153,146;two,50,50,50,50;twosuperior,,,178,178;u,117,117,117,117;uacute,,156,250,250;ucircumflex,,158,251,251;udieresis,,159,252,252;ugrave,,157,249,249;underscore,95,95,95,95;v,118,118,118,118;w,119,119,119,119;x,120,120,120,120;y,121,121,121,121;yacute,,,253,253;ydieresis,,216,255,255;yen,165,180,165,165;z,122,122,122,122;zcaron,,,158,158;zero,48,48,48,48";

// AFM metrics of the standard 14 fonts (pdfminer.fontmetrics.FONT_METRICS): descriptors here,
// widths from pdf.js's tables (the same AFM files; checked equal) except ZapfDingbats, whose
// keys in pdfminer are not glyph names.
const FONT_DESCRIPTORS = {"Courier":{"FontName":"Courier","Descent":-194,"FontBBox":[-6,-249,639,803],"FontWeight":"Medium","CapHeight":572,"FontFamily":"Courier","Flags":64,"XHeight":434,"ItalicAngle":0,"Ascent":627},"Courier-Bold":{"FontName":"Courier-Bold","Descent":-194,"FontBBox":[-88,-249,697,811],"FontWeight":"Bold","CapHeight":572,"FontFamily":"Courier","Flags":64,"XHeight":434,"ItalicAngle":0,"Ascent":627},"Courier-BoldOblique":{"FontName":"Courier-BoldOblique","Descent":-194,"FontBBox":[-49,-249,758,811],"FontWeight":"Bold","CapHeight":572,"FontFamily":"Courier","Flags":64,"XHeight":434,"ItalicAngle":-11,"Ascent":627},"Courier-Oblique":{"FontName":"Courier-Oblique","Descent":-194,"FontBBox":[-49,-249,749,803],"FontWeight":"Medium","CapHeight":572,"FontFamily":"Courier","Flags":64,"XHeight":434,"ItalicAngle":-11,"Ascent":627},"Helvetica":{"FontName":"Helvetica","Descent":-207,"FontBBox":[-166,-225,1000,931],"FontWeight":"Medium","CapHeight":718,"FontFamily":"Helvetica","Flags":0,"XHeight":523,"ItalicAngle":0,"Ascent":718},"Helvetica-Bold":{"FontName":"Helvetica-Bold","Descent":-207,"FontBBox":[-170,-228,1003,962],"FontWeight":"Bold","CapHeight":718,"FontFamily":"Helvetica","Flags":0,"XHeight":532,"ItalicAngle":0,"Ascent":718},"Helvetica-BoldOblique":{"FontName":"Helvetica-BoldOblique","Descent":-207,"FontBBox":[-175,-228,1114,962],"FontWeight":"Bold","CapHeight":718,"FontFamily":"Helvetica","Flags":0,"XHeight":532,"ItalicAngle":-12,"Ascent":718},"Helvetica-Oblique":{"FontName":"Helvetica-Oblique","Descent":-207,"FontBBox":[-171,-225,1116,931],"FontWeight":"Medium","CapHeight":718,"FontFamily":"Helvetica","Flags":0,"XHeight":523,"ItalicAngle":-12,"Ascent":718},"Symbol":{"FontName":"Symbol","FontBBox":[-180,-293,1090,1010],"FontWeight":"Medium","FontFamily":"Symbol","Flags":0,"ItalicAngle":0},"Times-Bold":{"FontName":"Times-Bold","Descent":-217,"FontBBox":[-168,-218,1000,935],"FontWeight":"Bold","CapHeight":676,"FontFamily":"Times","Flags":0,"XHeight":461,"ItalicAngle":0,"Ascent":683},"Times-BoldItalic":{"FontName":"Times-BoldItalic","Descent":-217,"FontBBox":[-200,-218,996,921],"FontWeight":"Bold","CapHeight":669,"FontFamily":"Times","Flags":0,"XHeight":462,"ItalicAngle":-15,"Ascent":683},"Times-Italic":{"FontName":"Times-Italic","Descent":-217,"FontBBox":[-169,-217,1010,883],"FontWeight":"Medium","CapHeight":653,"FontFamily":"Times","Flags":0,"XHeight":441,"ItalicAngle":-15.5,"Ascent":683},"Times-Roman":{"FontName":"Times-Roman","Descent":-217,"FontBBox":[-168,-218,1000,898],"FontWeight":"Roman","CapHeight":662,"FontFamily":"Times","Flags":0,"XHeight":450,"ItalicAngle":0,"Ascent":683},"ZapfDingbats":{"FontName":"ZapfDingbats","FontBBox":[-1,-143,981,820],"FontWeight":"Medium","FontFamily":"ITC","Flags":0,"ItalicAngle":0}};
// pdfminer also knows these names, with the metrics of the font named after them
const FONT_ALIASES = {
  'Arial': 'Helvetica', 'Arial,Italic': 'Helvetica-Oblique', 'Arial,Bold': 'Helvetica-Bold',
  'Arial,BoldItalic': 'Helvetica-BoldOblique', 'CourierNew': 'Courier',
  'CourierNew,Italic': 'Courier-Oblique', 'CourierNew,Bold': 'Courier-Bold',
  'CourierNew,BoldItalic': 'Courier-BoldOblique', 'TimesNewRoman': 'Times-Roman',
  'TimesNewRoman,Italic': 'Times-Italic', 'TimesNewRoman,Bold': 'Times-Bold',
  'TimesNewRoman,BoldItalic': 'Times-BoldItalic',
};
// [code point, width, ...] of pdfminer's ZapfDingbats table
const ZAPF_WIDTHS = [48,792,49,695,50,776,51,768,52,792,53,759,54,707,55,708,56,682,57,701,1,974,2,961,3,980,4,719,5,789,6,494,7,552,8,537,9,577,10,692,11,960,12,939,13,549,14,855,15,911,16,933,17,945,18,974,19,755,20,846,21,762,22,761,23,571,24,677,25,763,26,760,27,759,28,754,29,786,30,788,31,788,32,790,33,793,34,794,35,816,36,823,37,789,38,841,39,823,40,833,41,816,42,831,43,923,44,744,45,723,46,749,47,790,58,826,59,815,60,789,61,789,62,707,63,687,64,696,65,689,66,786,67,787,68,713,69,791,70,785,71,791,72,873,73,761,74,762,75,759,76,892,77,892,78,788,79,784,81,438,82,138,83,277,84,415,85,509,86,410,87,234,88,234,89,390,90,390,91,276,92,276,93,317,94,317,95,334,96,334,97,392,98,392,99,668,100,668,101,732,102,544,103,544,104,910,105,911,106,667,107,760,108,760,109,626,110,694,111,595,112,776,117,690,118,791,119,790,120,788,121,788,122,788,123,788,124,788,125,788,126,788,127,788,128,788,129,788,130,788,131,788,132,788,133,788,134,788,135,788,136,788,137,788,138,788,139,788,140,788,141,788,142,788,143,788,144,788,145,788,146,788,147,788,148,788,149,788,150,788,151,788,152,788,153,788,154,788,155,788,156,788,157,788,158,788,159,788,160,894,161,838,162,924,163,1016,164,458,165,924,166,918,167,927,168,928,169,928,170,834,171,873,172,828,173,924,174,917,175,930,176,931,177,463,178,883,179,836,180,867,181,696,182,874,183,760,184,946,185,865,186,967,187,831,188,873,189,927,190,970,191,918,192,748,193,836,194,771,195,888,196,748,197,771,198,888,199,867,200,696,201,874,202,974,203,762,204,759,205,509,206,410];

let _glyphs = null; // pdfminer.glyphlist.glyphname2unicode
let _encodings = null; // EncodingDB.encodings
let _fontMetrics = null; // FONT_METRICS: name -> [descriptor Map, widths Map]

function glyphname2unicode(name) {
  if (Object.prototype.hasOwnProperty.call(GLYPH_EXTRA, name)) return GLYPH_EXTRA[name];
  if (GLYPH_NOT_IN_PDFMINER.has(name)) return undefined;
  const v = _glyphs[name];
  return typeof v === 'number' ? String.fromCodePoint(v) : undefined;
}

/** Unicode values should not be in the range D800 through DFFF (surrogates). */
function raise_key_error_for_invalid_unicode(digit) {
  if (digit > 55295 && digit < 57344) throw new PDFKeyError(`Unicode digit ${digit} is invalid`);
}

/** Converts Adobe glyph names to Unicode (pdfminer.encodingdb.name2unicode): throws
 *  PDFKeyError (pdfminer: KeyError) when the name means nothing, Error (ValueError) on junk. */
function name2unicode(name) {
  if (typeof name !== 'string') throw new PDFKeyError(`Could not convert unicode name "${name}"`);
  name = name.split('.')[0];
  const components = name.split('_');
  if (components.length > 1) return components.map(name2unicode).join('');
  const g = glyphname2unicode(name);
  if (g !== undefined) return g;
  if (name.startsWith('uni')) {
    const rest = name.replace(/^[uni]+|[uni]+$/g, '');
    if (/^[0-9a-fA-F]/.test(rest) && rest.length % 4 === 0) {
      const digits = [];
      for (let i = 0; i < rest.length; i += 4) {
        const part = rest.slice(i, i + 4);
        if (!/^[0-9a-fA-F]+$/.test(part)) throw new Error(`invalid literal for int() with base 16: '${part}'`);
        digits.push(parseInt(part, 16));
      }
      for (const d of digits) raise_key_error_for_invalid_unicode(d);
      return String.fromCodePoint(...digits);
    }
  } else if (name.startsWith('u')) {
    const rest = name.replace(/^u+|u+$/g, '');
    if (/^[0-9a-fA-F]/.test(rest) && rest.length >= 4 && rest.length <= 6) {
      if (!/^[0-9a-fA-F]+$/.test(rest)) throw new Error(`invalid literal for int() with base 16: '${rest}'`);
      const d = parseInt(rest, 16);
      raise_key_error_for_invalid_unicode(d);
      if (d > 0x10ffff) throw new Error('chr() arg not in range(0x110000)');
      return String.fromCodePoint(d);
    }
  }
  throw new PDFKeyError(`Could not convert unicode name "${name}" to character`);
}

function initTables(P) {
  if (_glyphs) return;
  _glyphs = P.getGlyphsUnicode();
  const std = new Map(), mac = new Map(), win = new Map(), pdf = new Map();
  for (const row of LATIN_ENCODING.split(';')) {
    const [name, s, m, w, p] = row.split(',');
    const c = name2unicode(name);
    if (s) std.set(Number(s), c);
    if (m) mac.set(Number(m), c);
    if (w) win.set(Number(w), c);
    if (p) pdf.set(Number(p), c);
  }
  _encodings = { StandardEncoding: std, MacRomanEncoding: mac, WinAnsiEncoding: win, PDFDocEncoding: pdf };
  const metrics = P.getMetrics();
  const toMap = obj => new Map(Object.entries(obj));
  const helvetica = typeof metrics.Helvetica === 'function' ? metrics.Helvetica() : metrics.Helvetica;
  _fontMetrics = new Map();
  for (const [name, desc] of Object.entries(FONT_DESCRIPTORS)) {
    const widths = new Map();
    if (name === 'ZapfDingbats') {
      for (let i = 0; i < ZAPF_WIDTHS.length; i += 2) widths.set(String.fromCodePoint(ZAPF_WIDTHS[i]), ZAPF_WIDTHS[i + 1]);
    } else {
      let table = metrics[name];
      if (typeof table === 'function') table = table();
      const fixed = typeof table === 'number' ? table : null;
      // Courier is fixed-pitch in pdf.js; pdfminer lists the same 314 characters as Helvetica
      for (const [glyph, w] of Object.entries(fixed === null ? table : helvetica)) {
        if (glyph === 'Euro') continue; // newer than the AFM files pdfminer was made from
        const u = glyphname2unicode(glyph);
        if (u !== undefined) widths.set(u, fixed === null ? w : fixed);
      }
    }
    const d = toMap(desc);
    _fontMetrics.set(name, [d, widths]);
  }
  for (const [alias, name] of Object.entries(FONT_ALIASES)) _fontMetrics.set(alias, _fontMetrics.get(name));
}

/** EncodingDB.get_encoding: a code -> text map, with the Differences applied. */
function get_encoding(name, diff = null) {
  let cid2unicode = _encodings[name] || _encodings.StandardEncoding;
  if (diff && diff.length) {
    cid2unicode = new Map(cid2unicode);
    let cid = 0;
    for (const x of diff) {
      if (isInt(x)) {
        cid = num(x);
      } else if (x instanceof PSLiteral) {
        try {
          cid2unicode.set(cid, name2unicode(x.name));
        } catch {
          // unknown glyph name: no text for this code
        }
        cid += 1;
      }
    }
  }
  return cid2unicode;
}

// ---------------------------------------------------------------------------------------------
// CMaps (pdfminer.cmapdb)
// ---------------------------------------------------------------------------------------------

class CMapBase {
  constructor(attrs = {}) { this.attrs = new Map(Object.entries(attrs)); }
  is_vertical() {
    const w = this.attrs.has('WMode') ? this.attrs.get('WMode') : 0;
    return w !== 0 && w !== false;
  }
  set_attr(k, v) { this.attrs.set(k, v); }
  add_code2cid() {}
  add_cid2unichr() {}
  use_cmap() {}
}

/** A (possibly empty) code -> cid trie. */
class CMap extends CMapBase {
  constructor(attrs = {}) {
    super(attrs);
    this.code2cid = new Map();
  }
  decode(code) {
    const out = [];
    let d = this.code2cid;
    for (const i of code) {
      if (d.has(i)) {
        const x = d.get(i);
        if (typeof x === 'number') {
          out.push(x);
          d = this.code2cid;
        } else {
          d = x;
        }
      } else {
        d = this.code2cid;
      }
    }
    return out;
  }
}

class IdentityCMap extends CMapBase {
  decode(code) {
    const n = Math.floor(code.length / 2);
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = (code[2 * i] << 8) | code[2 * i + 1];
    return out;
  }
}

class IdentityCMapByte extends IdentityCMap {
  decode(code) {
    return Array.from(code);
  }
}

class UnicodeMap extends CMapBase {
  constructor(attrs = {}) {
    super(attrs);
    this.cid2unichr = new Map();
  }
  get_unichr(cid) {
    if (!this.cid2unichr.has(cid)) throw new PDFKeyError(String(cid));
    return this.cid2unichr.get(cid);
  }
}

class IdentityUnicodeMap extends UnicodeMap {
  /** Interpret character id as unicode codepoint */
  get_unichr(cid) {
    if (cid > 0x10ffff || cid < 0) throw new Error('chr() arg not in range(0x110000)');
    return String.fromCodePoint(cid);
  }
}

class FileUnicodeMap extends UnicodeMap {
  add_cid2unichr(cid, code) {
    let unichr;
    if (code instanceof PSLiteral) {
      // Interpret as an Adobe glyph name.
      unichr = name2unicode(code.name);
    } else if (code instanceof Uint8Array) {
      // Interpret as UTF-16BE.
      unichr = utf16beIgnore(code);
    } else if (isInt(code)) {
      unichr = String.fromCodePoint(num(code));
    } else {
      throw new Error(`PDFTypeError: ${code}`);
    }
    // A0 = non-breaking space, some weird fonts can have a collision on a cid here.
    if (unichr === ' ' && this.cid2unichr.get(cid) === ' ') return;
    this.cid2unichr.set(cid, unichr);
  }
}

function packL(v, vlen) {
  // struct.pack(">L", v)[-vlen:]
  if (v < 0 || v > 0xffffffff) throw new Error("struct.error: 'L' format requires 0 <= number <= 4294967295");
  const b = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
  return vlen >= 4 ? b : b.slice(4 - vlen);
}
const concatBytes = (a, b) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

const CMAP_KEYWORDS = {
  begincmap: KWD('begincmap'), endcmap: KWD('endcmap'), usecmap: KWD('usecmap'), def: KWD('def'),
  begincodespacerange: KWD('begincodespacerange'), endcodespacerange: KWD('endcodespacerange'),
  begincidrange: KWD('begincidrange'), endcidrange: KWD('endcidrange'),
  begincidchar: KWD('begincidchar'), endcidchar: KWD('endcidchar'),
  beginbfrange: KWD('beginbfrange'), endbfrange: KWD('endbfrange'),
  beginbfchar: KWD('beginbfchar'), endbfchar: KWD('endbfchar'),
  beginnotdefrange: KWD('beginnotdefrange'), endnotdefrange: KWD('endnotdefrange'),
};

/** Reads a ToUnicode CMap (PDF Reference 5.9.2). */
class CMapParser extends BytesParserMixin {
  constructor(cmap, data) {
    super(data);
    this.cmap = cmap;
    // some ToUnicode maps don't have "begincmap" keyword.
    this._in_cmap = true;
  }
  run() {
    try {
      this.nextobject();
    } catch (e) {
      if (!(e instanceof PSEOF)) throw e;
    }
  }
  do_keyword(pos, token) {
    const K = CMAP_KEYWORDS;
    if (token === K.begincmap) {
      this._in_cmap = true;
      this.popall();
      return;
    } else if (token === K.endcmap) {
      this._in_cmap = false;
      return;
    }
    if (!this._in_cmap) return;
    if (token === K.def) {
      const objs = this.pop(2);
      if (objs.length === 2) this.cmap.set_attr(literal_name(objs[0][1]), objs[1][1]);
      else throw new Error('not enough values to unpack');
      return;
    }
    if (token === K.usecmap) {
      // only predefined CMaps could be used here; a ToUnicode map ignores them (as pdfminer)
      this.pop(1);
      return;
    }
    if (token === K.begincodespacerange || token === K.endcodespacerange ||
        token === K.begincidrange || token === K.begincidchar || token === K.beginbfrange ||
        token === K.beginbfchar || token === K.beginnotdefrange || token === K.endnotdefrange) {
      this.popall();
      return;
    }
    if (token === K.endcidrange) {
      const objs = this.popall().map(e => e[1]);
      for (const [start_byte, end_byte, cid] of choplist(3, objs)) {
        if (!(start_byte instanceof Uint8Array) || !(end_byte instanceof Uint8Array) || !isInt(cid)) continue;
        if (start_byte.length !== end_byte.length) continue;
        const start_prefix = start_byte.subarray(0, Math.max(0, start_byte.length - 4));
        const end_prefix = end_byte.subarray(0, Math.max(0, end_byte.length - 4));
        if (latin1(start_prefix) !== latin1(end_prefix)) continue;
        const svar = start_byte.subarray(-4), evar = end_byte.subarray(-4);
        const start = nunpack(svar), end = nunpack(evar);
        const vlen = svar.length;
        for (let i = 0; i < end - start + 1; i++) {
          const x = concatBytes(start_prefix, Uint8Array.from(packL(start + i, vlen)));
          this.cmap.add_cid2unichr(num(cid) + i, x);
        }
      }
      return;
    }
    if (token === K.endcidchar) {
      const objs = this.popall().map(e => e[1]);
      for (const [cid, code] of choplist(2, objs)) {
        if (code instanceof Uint8Array && isInt(cid)) this.cmap.add_cid2unichr(num(cid), code);
      }
      return;
    }
    if (token === K.endbfrange) {
      const objs = this.popall().map(e => e[1]);
      for (const [start_byte, end_byte, code] of choplist(3, objs)) {
        if (!(start_byte instanceof Uint8Array) || !(end_byte instanceof Uint8Array)) continue;
        if (start_byte.length !== end_byte.length) continue;
        const start = nunpack(start_byte), end = nunpack(end_byte);
        if (Array.isArray(code)) {
          for (let k = 0; k < Math.min(end - start + 1, code.length); k++) {
            this.cmap.add_cid2unichr(start + k, code[k]);
          }
        } else {
          if (!(code instanceof Uint8Array)) throw new Error('AssertionError: a ToUnicode bfrange destination is not a string (pdfminer fails here too)');
          const v = code.subarray(-4);
          const base = nunpack(v);
          const prefix = code.subarray(0, Math.max(0, code.length - 4));
          const vlen = v.length;
          for (let i = 0; i < end - start + 1; i++) {
            const x = concatBytes(prefix, Uint8Array.from(packL(base + i, vlen)));
            this.cmap.add_cid2unichr(start + i, x);
          }
        }
      }
      return;
    }
    if (token === K.endbfchar) {
      const objs = this.popall().map(e => e[1]);
      for (const [cid, code] of choplist(2, objs)) {
        if (cid instanceof Uint8Array && code instanceof Uint8Array) this.cmap.add_cid2unichr(nunpack(cid), code);
      }
      return;
    }
    this.push([pos, token]);
  }
}

function get_cmap(name) {
  if (name === 'Identity-H') return new IdentityCMap({ WMode: 0 });
  if (name === 'Identity-V') return new IdentityCMap({ WMode: 1 });
  if (name === 'OneByteIdentityH') return new IdentityCMapByte({ WMode: 0 });
  if (name === 'OneByteIdentityV') return new IdentityCMapByte({ WMode: 1 });
  return null; // CMapDB.CMapNotFound: the predefined CJK CMaps are not available here
}

// ---------------------------------------------------------------------------------------------
// Fonts (pdfminer.pdffont)
// ---------------------------------------------------------------------------------------------

/** Build a mapping of character widths for horizontal writing. */
function get_widths(seq) {
  const widths = new Map();
  let r = [];
  for (let v of seq) {
    v = resolve1(v);
    if (Array.isArray(v)) {
      if (r.length) {
        const char1 = r[r.length - 1];
        v.forEach((w, i) => widths.set(char1 + i, w));
        r = [];
      }
    } else if (isNum(v)) {
      r.push(num(v));
      if (r.length === 3) {
        const [char1, char2, w] = r;
        if (Number.isInteger(char1) && Number.isInteger(char2)) {
          for (let i = char1; i <= char2; i++) widths.set(i, w);
        }
        r = [];
      }
    }
  }
  return widths;
}

/** Build a mapping of character widths for vertical writing. */
function get_widths2(seq) {
  const widths = new Map();
  let r = [];
  for (const v of seq) {
    if (Array.isArray(v)) {
      if (r.length) {
        const char1 = r[r.length - 1];
        choplist(3, v).forEach(([w, vx, vy], i) => widths.set(char1 + i, [w, [vx, vy]]));
        r = [];
      }
    } else if (isNum(v)) {
      r.push(num(v));
      if (r.length === 5) {
        const [char1, char2, w, vx, vy] = r;
        for (let i = char1; i <= char2; i++) widths.set(i, [w, [vx, vy]]);
        r = [];
      }
    }
  }
  return widths;
}

class PDFFont {
  constructor(descriptor, widths, default_width = null) {
    this.descriptor = descriptor;
    this.widths = resolve_all(widths);
    let fontname = resolve1(dget(descriptor, 'FontName', 'unknown'));
    if (fontname instanceof PSLiteral) fontname = literal_name(fontname);
    this.fontname = fontname;
    this.flags = int_value(dget(descriptor, 'Flags', 0));
    this.ascent = num_value(dget(descriptor, 'Ascent', 0));
    this.descent = num_value(dget(descriptor, 'Descent', 0));
    this.italic_angle = num_value(dget(descriptor, 'ItalicAngle', 0));
    this.default_width = default_width === null ? num_value(dget(descriptor, 'MissingWidth', 0)) : default_width;
    this.default_width = resolve1(this.default_width);
    this.leading = num_value(dget(descriptor, 'Leading', 0));
    this.bbox = PDFFont._parse_bbox(descriptor);
    this.hscale = this.vscale = 0.001;
    // PDF RM 9.8.1 specifies /Descent should always be a negative number. PScript5.dll seems
    // to produce Descent with a positive number, but text analysis will be wrong if this is
    // taken as correct. So force descent to negative.
    if (this.descent > 0) this.descent = -this.descent;
  }
  is_vertical() { return false; }
  is_multibyte() { return false; }
  decode(bytes) { return bytes; }
  /** Descent below the baseline, in text space units; always negative */
  get_descent() { return this.descent * this.vscale; }
  char_width(cid) {
    // Because character widths may be mapping either IDs or strings, we try to lookup the
    // character ID first, then its str equivalent.
    let w = safe_float(this.widths.has(cid) ? this.widths.get(cid) : null);
    if (w !== null) return w * this.hscale;
    try {
      const s = this.to_unichr(cid);
      w = safe_float(this.widths.has(s) ? this.widths.get(s) : null);
      if (w !== null) return w * this.hscale;
    } catch (e) {
      if (!(e instanceof PDFUnicodeNotDefined)) throw e;
    }
    return this.default_width * this.hscale;
  }
  /** Returns an integer for horizontal fonts, a tuple for vertical fonts. */
  char_disp(_cid) { return 0; }
  to_unichr(_cid) { throw new Error('NotImplementedError'); }
  /** Parse FontBBox from the fonts descriptor */
  static _parse_bbox(descriptor) {
    const bbox = safe_rect_list(resolve_all(dget(descriptor, 'FontBBox')));
    return bbox === null ? [0, 0, 0, 0] : bbox;
  }
}

class PDFSimpleFont extends PDFFont {
  constructor(descriptor, widths, spec) {
    // Font encoding is specified either by a name of built-in encoding or a dictionary that
    // describes the differences.
    let default_encoding = LIT('StandardEncoding');
    if (literal_name(dget(spec, 'Subtype')) === 'TrueType') {
      // PDF spec: TrueType fonts without Encoding default to WinAnsiEncoding
      default_encoding = LIT('WinAnsiEncoding');
    }
    let encoding = default_encoding;
    if (spec.has('Encoding')) encoding = resolve1(spec.get('Encoding'));
    let cid2unicode;
    if (encoding instanceof Map) {
      const name = literal_name(dget(encoding, 'BaseEncoding', default_encoding));
      const diff = list_value(dget(encoding, 'Differences', []));
      cid2unicode = get_encoding(name, diff);
    } else {
      cid2unicode = get_encoding(literal_name(encoding));
    }
    let unicode_map = null;
    if (spec.has('ToUnicode')) {
      const strm = stream_value(spec.get('ToUnicode'));
      unicode_map = new FileUnicodeMap();
      new CMapParser(unicode_map, strm.get_data()).run();
    }
    super(descriptor, widths);
    this.cid2unicode = cid2unicode;
    this.unicode_map = unicode_map;
  }
  to_unichr(cid) {
    if (this.unicode_map) {
      try {
        return this.unicode_map.get_unichr(cid);
      } catch (e) {
        if (!(e instanceof PDFKeyError)) throw e;
      }
    }
    if (this.cid2unicode.has(cid)) return this.cid2unicode.get(cid);
    throw new PDFUnicodeNotDefined(String(cid));
  }
}

const TYPE1_PUT = KWD('put');

/** The encoding written in a Type 1 font program's clear-text part. */
class Type1FontHeaderParser extends BytesParserMixin {
  constructor(data) {
    super(data);
    this._cid2unicode = new Map();
  }
  get_encoding() {
    for (;;) {
      let cid, name;
      try {
        [cid, name] = this.nextobject();
      } catch (e) {
        if (e instanceof PSEOF) break;
        throw e;
      }
      try {
        this._cid2unicode.set(cid, name2unicode(name));
      } catch (e) {
        if (!(e instanceof PDFKeyError)) throw e;
      }
    }
    return this._cid2unicode;
  }
  do_keyword(_pos, token) {
    if (token === TYPE1_PUT) {
      const objs = this.pop(2);
      if (objs.length !== 2) throw new Error('not enough values to unpack');
      const key = objs[0][1], value = objs[1][1];
      if (isInt(key) && value instanceof PSLiteral) this.add_results([num(key), literal_name(value)]);
    }
  }
}

class PDFType1Font extends PDFSimpleFont {
  constructor(spec) {
    let basefont;
    if (spec.has('BaseFont')) basefont = literal_name(spec.get('BaseFont'));
    else basefont = 'unknown';
    let descriptor, widths;
    if (_fontMetrics.has(basefont)) {
      [descriptor, widths] = _fontMetrics.get(basefont);
      widths = new Map(widths);
    } else {
      descriptor = dict_value(dget(spec, 'FontDescriptor', new Map()));
      const firstchar = int_value(dget(spec, 'FirstChar', 0));
      const width_list = spec.has('Widths') ? list_value(spec.get('Widths')) : new Array(256).fill(0);
      widths = new Map();
      width_list.forEach((w, i) => widths.set(i + firstchar, resolve1(w)));
    }
    super(descriptor, widths, spec);
    this.basefont = basefont;
    if (!spec.has('Encoding') && descriptor.has('FontFile')) {
      // try to recover the missing encoding info from the font file.
      const fontfile = stream_value(descriptor.get('FontFile'));
      const length1 = int_value(fontfile.getitem('Length1'));
      const data = fontfile.get_data().subarray(0, Math.max(0, length1));
      this.cid2unicode = new Type1FontHeaderParser(data).get_encoding();
    }
  }
}

class PDFTrueTypeFont extends PDFType1Font {}

class PDFType3Font extends PDFSimpleFont {
  constructor(spec) {
    const firstchar = int_value(dget(spec, 'FirstChar', 0));
    const width_list = spec.has('Widths') ? list_value(spec.get('Widths')) : new Array(256).fill(0);
    const widths = new Map();
    width_list.forEach((w, i) => widths.set(i + firstchar, w));
    let descriptor;
    if (spec.has('FontDescriptor')) {
      descriptor = dict_value(spec.get('FontDescriptor'));
    } else {
      if (!spec.has('FontBBox')) throw new PDFKeyError('FontBBox');
      descriptor = new Map([['Ascent', 0], ['Descent', 0], ['FontBBox', spec.get('FontBBox')]]);
    }
    super(descriptor, widths, spec);
    this.matrix = list_value(dget(spec, 'FontMatrix')).slice();
    [, this.descent, , this.ascent] = this.bbox;
    [this.hscale, this.vscale] = apply_matrix_norm(this.matrix, [1, 1]);
  }
}

/** TrueType font program: only its 'cmap' table is read. */
class TrueTypeFont {
  constructor(name, data) {
    this.name = name;
    this.data = data;
    this.tables = new Map();
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    try {
      if (data.length < 12) throw new RangeError();
      const ntables = dv.getUint16(4);
      for (let i = 0; i < ntables; i++) {
        const p = 12 + 16 * i;
        if (p + 16 > data.length) throw new RangeError();
        const tag = latin1(data.subarray(p, p + 4));
        this.tables.set(tag, [dv.getUint32(p + 8), dv.getUint32(p + 12)]);
      }
    } catch (e) {
      // Do not fail if there are not enough bytes to read.
      if (!(e instanceof RangeError)) throw e;
    }
    this.dv = dv;
  }
  create_unicode_map() {
    if (!this.tables.has('cmap')) return null;
    const [base] = this.tables.get('cmap');
    const dv = this.dv;
    const nsub = dv.getUint16(base + 2);
    const subtables = [];
    for (let i = 0; i < nsub; i++) {
      const p = base + 4 + 8 * i;
      subtables.push([dv.getUint16(p), dv.getUint16(p + 2), dv.getUint32(p + 4)]);
    }
    const char2gid = new Map();
    // Supports subtable type 0, 2, 4, 6, 10 and 12.
    for (const [platform_id, encoding_id, st_offset] of subtables) {
      // Skip non-Unicode cmaps.
      if (!(platform_id === 0 || (platform_id === 3 && (encoding_id === 1 || encoding_id === 10)))) continue;
      let p = base + st_offset;
      const fmt = dv.getUint16(p);
      p += 2;
      if (fmt === 0) {
        p += 4;
        for (let c = 0; c < 256; c++) char2gid.set(c, dv.getUint8(p + c));
      } else if (fmt === 2) {
        p += 4;
        const keys = [];
        for (let i = 0; i < 256; i++) keys.push(dv.getUint16(p + 2 * i));
        p += 512;
        const firstbytes = new Array(8192).fill(0);
        keys.forEach((k, i) => { firstbytes[Math.floor(k / 8)] = i; });
        const nhdrs = Math.floor(Math.max(...keys) / 8) + 1;
        const hdrs = [];
        for (let i = 0; i < nhdrs; i++) {
          const firstcode = dv.getUint16(p), entcount = dv.getUint16(p + 2);
          const delta = dv.getInt16(p + 4), offset = dv.getUint16(p + 6);
          p += 8;
          hdrs.push([i, firstcode, entcount, delta, p - 2 + offset]);
        }
        for (const [i, firstcode, entcount, delta, pos] of hdrs) {
          if (!entcount) continue;
          const first = firstcode + (firstbytes[i] << 8);
          for (let c = 0; c < entcount; c++) {
            let gid = dv.getUint16(pos + 2 * c);
            if (gid) gid += delta;
            char2gid.set(first + c, gid);
          }
        }
      } else if (fmt === 4) {
        p += 4;
        const segcount = Math.floor(dv.getUint16(p) / 2);
        p += 8;
        const ecs = [], scs = [], idds = [], idrs = [];
        for (let i = 0; i < segcount; i++) ecs.push(dv.getUint16(p + 2 * i));
        p += 2 * segcount + 2;
        for (let i = 0; i < segcount; i++) scs.push(dv.getUint16(p + 2 * i));
        p += 2 * segcount;
        for (let i = 0; i < segcount; i++) idds.push(dv.getInt16(p + 2 * i));
        p += 2 * segcount;
        const pos = p;
        for (let i = 0; i < segcount; i++) idrs.push(dv.getUint16(p + 2 * i));
        for (let s = 0; s < segcount; s++) {
          const ec = ecs[s], sc = scs[s], idd = idds[s], idr = idrs[s];
          if (idr) {
            let q = pos + idr;
            for (let c = sc; c <= ec; c++) {
              const b = dv.getUint16(q);
              q += 2;
              char2gid.set(c, (b + idd) & 0xffff);
            }
          } else {
            for (let c = sc; c <= ec; c++) char2gid.set(c, (c + idd) & 0xffff);
          }
        }
      } else if (fmt === 6) {
        p += 4;
        const firstcode = dv.getUint16(p), entcount = dv.getUint16(p + 2);
        p += 4;
        for (let i = 0; i < entcount; i++) char2gid.set(firstcode + i, dv.getUint16(p + 2 * i));
      } else if (fmt === 10) {
        p += 10;
        const startcode = dv.getUint32(p), numchars = dv.getUint32(p + 4);
        p += 8;
        for (let i = 0; i < numchars; i++) char2gid.set(startcode + i, dv.getUint16(p + 2 * i));
      } else if (fmt === 12) {
        p += 10;
        const numgroups = dv.getUint32(p);
        p += 4;
        for (let i = 0; i < numgroups; i++) {
          const sc = dv.getUint32(p), ec = dv.getUint32(p + 4);
          let sgid = dv.getUint32(p + 8);
          p += 12;
          for (let code = sc; code <= ec; code++) char2gid.set(code, sgid++);
        }
      } else {
        throw new Error(`AssertionError: Unhandled cmap format ${fmt}`);
      }
    }
    if (!char2gid.size) return null;
    const unicode_map = new FileUnicodeMap();
    for (const [char, gid] of char2gid) unicode_map.add_cid2unichr(gid, char);
    return unicode_map;
  }
}

// Mapping of cmap names. Original cmap name is kept if not in the mapping.
const IDENTITY_ENCODER = { 'DLIdent-H': 'Identity-H', 'DLIdent-V': 'Identity-V' };

class PDFCIDFont extends PDFFont {
  constructor(spec) {
    const basefont = spec.has('BaseFont') ? literal_name(spec.get('BaseFont')) : 'unknown';
    const cidsysteminfo = dict_value(dget(spec, 'CIDSystemInfo', new Map()));
    const decodeLatin1 = v => {
      v = resolve1(v);
      if (!(v instanceof Uint8Array)) throw new Error(`'${typeof v}' object has no attribute 'decode'`);
      return latin1(v);
    };
    const cid_registry = decodeLatin1(dget(cidsysteminfo, 'Registry', fromLatin1('unknown')));
    const cid_ordering = decodeLatin1(dget(cidsysteminfo, 'Ordering', fromLatin1('unknown')));
    const cidcoding = `${pyStrip(cid_registry)}-${pyStrip(cid_ordering)}`;
    const cmap = PDFCIDFont.get_cmap_from_spec(spec);
    const descriptor = spec.has('FontDescriptor') ? dict_value(spec.get('FontDescriptor')) : new Map();
    let ttf = null;
    if (descriptor.has('FontFile2')) {
      const fontfile = stream_value(descriptor.get('FontFile2'));
      ttf = new TrueTypeFont(basefont, fontfile.get_data());
    }
    let unicode_map = null;
    if (spec.has('ToUnicode')) {
      const tu = spec.get('ToUnicode');
      if (tu instanceof PDFStream) {
        unicode_map = new FileUnicodeMap();
        new CMapParser(unicode_map, tu.get_data()).run();
      } else {
        const cmap_name = literal_name(tu);
        const encoding = literal_name(spec.get('Encoding'));
        if (cid_ordering.includes('Identity') || cmap_name.includes('Identity') || encoding.includes('Identity')) {
          unicode_map = new IdentityUnicodeMap();
        }
      }
    } else if (cidcoding === 'Adobe-Identity' || cidcoding === 'Adobe-UCS') {
      if (ttf) unicode_map = ttf.create_unicode_map();
    }
    // else: CMapDB.get_unicode_map(cidcoding) (CJK collections) is not available here
    const vertical = cmap.is_vertical();
    let widths, default_width, disps, default_disp;
    if (vertical) {
      // writing mode: vertical
      const widths2 = get_widths2(list_value(dget(spec, 'W2', [])));
      disps = new Map();
      widths = new Map();
      for (const [cid, [w, [vx, vy]]] of widths2) {
        disps.set(cid, [vx, vy]);
        widths.set(cid, w);
      }
      const [vy, w] = resolve1(dget(spec, 'DW2', [880, -1000]));
      default_disp = [null, vy];
      default_width = w;
    } else {
      // writing mode: horizontal
      disps = new Map();
      default_disp = 0;
      widths = get_widths(list_value(dget(spec, 'W', [])));
      default_width = dget(spec, 'DW', 1000);
    }
    super(descriptor, widths, default_width);
    this.basefont = basefont;
    this.cidsysteminfo = cidsysteminfo;
    this.cidcoding = cidcoding;
    this.cmap = cmap;
    this.unicode_map = unicode_map;
    this.vertical = vertical;
    this.disps = disps;
    this.default_disp = default_disp;
  }
  /** Get cmap from font specification ('DLIdent-H/V', 'OneByteIdentityH/V', 'Identity-H/V', ...). */
  static get_cmap_from_spec(spec) {
    let cmap_name = 'unknown';
    if (spec.has('Encoding')) {
      const enc = spec.get('Encoding');
      if (enc instanceof PSLiteral) {
        cmap_name = literal_name(enc);
      } else if (enc instanceof PDFStream || enc instanceof Map) {
        const d = enc instanceof PDFStream ? enc.attrs : enc;
        if (d.has('CMapName')) cmap_name = literal_name(d.get('CMapName'));
      } else if (enc instanceof PDFObjRef) {
        const r = resolve1(enc);
        const d = r instanceof PDFStream ? r.attrs : r instanceof Map ? r : null;
        if (d && d.has('CMapName')) cmap_name = literal_name(d.get('CMapName'));
      }
    }
    cmap_name = IDENTITY_ENCODER[cmap_name] || cmap_name;
    return get_cmap(cmap_name) || new CMap();
  }
  is_vertical() { return this.vertical; }
  is_multibyte() { return true; }
  decode(bytes) { return this.cmap.decode(bytes); }
  char_disp(cid) { return this.disps.has(cid) ? this.disps.get(cid) : this.default_disp; }
  to_unichr(cid) {
    try {
      if (!this.unicode_map) throw new PDFKeyError(String(cid));
      return this.unicode_map.get_unichr(cid);
    } catch (e) {
      if (e instanceof PDFKeyError) throw new PDFUnicodeNotDefined(String(cid));
      throw e;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The document (pdfjs objects seen as pdfminer's) and its resource manager
// ---------------------------------------------------------------------------------------------

class Document {
  constructor(P, xref) {
    this.P = P;
    this.xref = xref;
    this._cache = new Map(); // objid -> resolved object
    this._fonts = new Map(); // objid -> PDFFont (PDFResourceManager._cached_fonts)
  }
  conv(v) {
    const P = this.P;
    if (v === null || v === undefined) return null;
    const t = typeof v;
    if (t === 'number' || t === 'boolean') return v;
    if (t === 'string') return fromLatin1(v);
    if (v instanceof P.Name) return LIT(nameFromLatin1(v.name));
    if (v instanceof P.Ref) return new PDFObjRef(this, v);
    if (Array.isArray(v)) return v.map(x => this.conv(x));
    if (v instanceof P.Dict) return this.convDict(v);
    if (v instanceof P.BaseStream) return new PDFStream(this.convDict(v.dict), null, null, v);
    if (v instanceof P.Cmd) return KWD(v.cmd);
    return null;
  }
  convDict(d) {
    const m = new Map();
    if (!d) return m;
    for (const k of d.getKeys()) {
      const v = this.conv(d.getRaw(k));
      if (v !== null) m.set(nameFromLatin1(k), v);
    }
    return m;
  }
  getobj(ref) {
    const key = `${ref.num}R${ref.gen}`;
    if (this._cache.has(key)) return this._cache.get(key);
    let raw;
    try {
      raw = this.xref.fetch(ref);
    } catch (e) {
      if (e instanceof this.P.XRefEntryException || e instanceof this.P.XRefParseException) throw e;
      raw = null;
    }
    let obj;
    if (raw instanceof this.P.BaseStream) {
      obj = new PDFStream(this.convDict(raw.dict), null, ref.num, raw);
    } else {
      obj = this.conv(raw);
    }
    this._cache.set(key, obj);
    return obj;
  }

  /** PDFResourceManager.get_font */
  get_font(objid, spec) {
    if (objid !== null && this._fonts.has(objid)) return this._fonts.get(objid);
    let subtype;
    if (spec.has('Subtype')) subtype = literal_name(spec.get('Subtype'));
    else subtype = 'Type1';
    let font;
    if (subtype === 'Type1' || subtype === 'MMType1') {
      font = new PDFType1Font(spec);
    } else if (subtype === 'TrueType') {
      font = new PDFTrueTypeFont(spec);
    } else if (subtype === 'Type3') {
      font = new PDFType3Font(spec);
    } else if (subtype === 'CIDFontType0' || subtype === 'CIDFontType2') {
      font = new PDFCIDFont(spec);
    } else if (subtype === 'Type0') {
      const dfonts = list_value(spec.get('DescendantFonts'));
      if (!dfonts.length) throw new Error('AssertionError: no DescendantFonts');
      const subspec = new Map(dict_value(dfonts[0]));
      for (const k of ['Encoding', 'ToUnicode']) if (spec.has(k)) subspec.set(k, resolve1(spec.get(k)));
      font = this.get_font(null, subspec);
    } else {
      font = new PDFType1Font(spec); // this is so wrong! (as pdfminer)
    }
    if (objid !== null) this._fonts.set(objid, font);
    return font;
  }
}

// ---------------------------------------------------------------------------------------------
// Colour spaces (pdfminer.pdfcolor)
// ---------------------------------------------------------------------------------------------

class PDFColorSpace {
  constructor(name, ncomponents) {
    this.name = name;
    this.ncomponents = ncomponents;
  }
}
const PREDEFINED_COLORSPACE = new Map();
for (const [name, n] of [['DeviceGray', 1], ['CalRGB', 3], ['CalGray', 1], ['Lab', 3], ['DeviceRGB', 3],
  ['DeviceCMYK', 4], ['Separation', 1], ['Indexed', 1], ['Pattern', 1]]) {
  PREDEFINED_COLORSPACE.set(name, new PDFColorSpace(name, n));
}

// ---------------------------------------------------------------------------------------------
// Interpreter (pdfminer.pdfinterp.PDFPageInterpreter)
// ---------------------------------------------------------------------------------------------

class PDFTextState {
  constructor() {
    this.font = null;
    this.fontsize = 0;
    this.charspace = 0;
    this.wordspace = 0;
    this.scaling = 100;
    this.leading = 0;
    this.render = 0;
    this.rise = 0;
    this.reset();
  }
  copy() {
    const obj = new PDFTextState();
    Object.assign(obj, this);
    return obj;
  }
  reset() {
    this.matrix = MATRIX_IDENTITY;
    this.linematrix = [0, 0];
  }
}

class PDFGraphicState {
  constructor() {
    this.linewidth = 0;
    this.linecap = null;
    this.linejoin = null;
    this.miterlimit = null;
    this.dash = null;
    this.intent = null;
    this.flatness = null;
    // stroking color
    this.scolor = 0;
    this.scs = PREDEFINED_COLORSPACE.get('DeviceGray');
    // non stroking color
    this.ncolor = 0;
    this.ncs = PREDEFINED_COLORSPACE.get('DeviceGray');
  }
  copy() {
    const obj = new PDFGraphicState();
    Object.assign(obj, this);
    return obj;
  }
}

const LITERAL_FORM = LIT('Form');
const LITERAL_IMAGE = LIT('Image');

class PDFPageInterpreter {
  constructor(doc, device) {
    this.doc = doc;
    this.device = device;
    // stream ids being executed, to stop circular references
    this.stream_ids = new Set();
    this.parent_stream_ids = new Set();
  }
  /** A sub-interpreter for a form XObject (keeps track of the streams above it). */
  subinterp() {
    const interp = new PDFPageInterpreter(this.doc, this.device);
    for (const s of this.parent_stream_ids) interp.parent_stream_ids.add(s);
    for (const s of this.stream_ids) interp.parent_stream_ids.add(s);
    return interp;
  }
  /** Prepare the fonts and XObjects listed in the Resource attribute. */
  init_resources(resources) {
    this.resources = resources;
    this.fontmap = new Map();
    this.xobjmap = new Map();
    this.csmap = new Map(PREDEFINED_COLORSPACE);
    if (!resources || (resources instanceof Map && !resources.size)) return;
    const get_colorspace = spec => {
      const name = Array.isArray(spec) ? literal_name(spec[0]) : literal_name(spec);
      if (name === 'ICCBased' && Array.isArray(spec) && spec.length >= 2) {
        return new PDFColorSpace(name, stream_value(spec[1]).get('N'));
      } else if (name === 'DeviceN' && Array.isArray(spec) && spec.length >= 2) {
        return new PDFColorSpace(name, list_value(spec[1]).length);
      }
      return PREDEFINED_COLORSPACE.get(name) || null;
    };
    for (const [k, v] of dict_value(resources)) {
      if (k === 'Font') {
        for (const [fontid, spec0] of dict_value(v)) {
          // fonts are made when first used (pdfminer makes them all here; same fonts)
          this.fontmap.set(fontid, spec0);
        }
      } else if (k === 'ColorSpace') {
        for (const [csid, spec] of dict_value(v)) {
          const colorspace = get_colorspace(resolve1(spec));
          if (colorspace !== null) this.csmap.set(csid, colorspace);
        }
      } else if (k === 'XObject') {
        for (const [xobjid, xobjstrm] of dict_value(v)) this.xobjmap.set(xobjid, xobjstrm);
      }
    }
  }
  _font(fontid) {
    let f = this.fontmap.get(fontid);
    if (f instanceof PDFFont) return f;
    const objid = f instanceof PDFObjRef ? f.objid : null;
    f = this.doc.get_font(objid, dict_value(f));
    this.fontmap.set(fontid, f);
    return f;
  }
  /** Initialize the text and graphic states for rendering a page. */
  init_state(ctm) {
    this.gstack = [];
    this.ctm = ctm;
    this.device.set_ctm(this.ctm);
    this.textstate = new PDFTextState();
    this.graphicstate = new PDFGraphicState();
    this.curpath = [];
    this.argstack = [];
  }
  push(obj) { this.argstack.push(obj); }
  pop(n) {
    if (n === 0) return [];
    const x = this.argstack.slice(-n);
    this.argstack = this.argstack.slice(0, Math.max(0, this.argstack.length - n));
    return x;
  }
  get_current_state() { return [this.ctm, this.textstate.copy(), this.graphicstate.copy()]; }
  set_current_state(state) {
    [this.ctm, this.textstate, this.graphicstate] = state;
    this.device.set_ctm(this.ctm);
  }

  // --- graphics state
  do_q() { this.gstack.push(this.get_current_state()); }
  do_Q() { if (this.gstack.length) this.set_current_state(this.gstack.pop()); }
  do_cm(a1, b1, c1, d1, e1, f1) {
    const matrix = safe_matrix(a1, b1, c1, d1, e1, f1);
    if (matrix !== null) {
      this.ctm = mult_matrix(matrix, this.ctm);
      this.device.set_ctm(this.ctm);
    }
  }
  do_w(linewidth) {
    const lw = safe_float(linewidth);
    if (lw !== null) {
      const scale = (this.ctm[0] ** 2 + this.ctm[1] ** 2) ** 0.5;
      this.graphicstate.linewidth = lw * scale;
    }
  }
  do_J(linecap) { this.graphicstate.linecap = linecap; }
  do_j(linejoin) { this.graphicstate.linejoin = linejoin; }
  do_M(miterlimit) { this.graphicstate.miterlimit = miterlimit; }
  do_d(dash, phase) { this.graphicstate.dash = [dash, phase]; }
  do_ri(intent) { this.graphicstate.intent = intent; }
  do_i(flatness) { this.graphicstate.flatness = flatness; }
  do_gs(_name) {} // TODO in pdfminer too: ExtGState is not applied

  // --- path construction
  do_m(x, y) {
    const xf = safe_float(x), yf = safe_float(y);
    if (xf !== null && yf !== null) this.curpath.push(['m', xf, yf]);
  }
  do_l(x, y) {
    const xf = safe_float(x), yf = safe_float(y);
    if (xf !== null && yf !== null) this.curpath.push(['l', xf, yf]);
  }
  do_c(x1, y1, x2, y2, x3, y3) {
    const v = [x1, y1, x2, y2, x3, y3].map(safe_float);
    if (!v.some(e => e === null)) this.curpath.push(['c', ...v]);
  }
  do_v(x2, y2, x3, y3) {
    const v = [x2, y2, x3, y3].map(safe_float);
    if (!v.some(e => e === null)) this.curpath.push(['v', ...v]);
  }
  do_y(x1, y1, x3, y3) {
    const v = [x1, y1, x3, y3].map(safe_float);
    if (!v.some(e => e === null)) this.curpath.push(['y', ...v]);
  }
  do_h() { this.curpath.push(['h']); }
  do_re(x, y, w, h) {
    const [xf, yf, wf, hf] = [x, y, w, h].map(safe_float);
    if (xf === null || yf === null || wf === null || hf === null) return;
    this.curpath.push(['m', xf, yf]);
    this.curpath.push(['l', xf + wf, yf]);
    this.curpath.push(['l', xf + wf, yf + hf]);
    this.curpath.push(['l', xf, yf + hf]);
    this.curpath.push(['h']);
  }

  // --- path painting
  _paint(stroke, fill, evenodd) {
    this.device.paint_path(this.graphicstate, stroke, fill, evenodd, this.curpath);
    this.curpath = [];
  }
  do_S() { this._paint(true, false, false); }
  do_s() { this.do_h(); this.do_S(); }
  do_f() { this._paint(false, true, false); }
  do_F() {} // obsolete: as pdfminer, neither paints nor ends the path
  do_f_a() { this._paint(false, true, true); }
  do_B() { this._paint(true, true, false); }
  do_B_a() { this._paint(true, true, true); }
  do_b() { this.do_h(); this.do_B(); }
  do_b_a() { this.do_h(); this.do_B_a(); }
  do_n() { this.curpath = []; }
  do_W() {}
  do_W_a() {}

  // --- colour
  do_CS(name) {
    const cs = this.csmap.get(literal_name(name));
    if (cs !== undefined) this.graphicstate.scs = cs;
  }
  do_cs(name) {
    const cs = this.csmap.get(literal_name(name));
    if (cs !== undefined) this.graphicstate.ncs = cs;
  }
  do_G(gray) {
    const g = safe_float(gray);
    if (g !== null) {
      this.graphicstate.scolor = g;
      this.graphicstate.scs = this.csmap.get('DeviceGray');
    }
  }
  do_g(gray) {
    const g = safe_float(gray);
    if (g !== null) {
      this.graphicstate.ncolor = g;
      this.graphicstate.ncs = this.csmap.get('DeviceGray');
    }
  }
  do_RG(r, g, b) {
    const rgb = [r, g, b].map(safe_float);
    if (!rgb.some(v => v === null)) {
      this.graphicstate.scolor = rgb;
      this.graphicstate.scs = this.csmap.get('DeviceRGB');
    }
  }
  do_rg(r, g, b) {
    const rgb = [r, g, b].map(safe_float);
    if (!rgb.some(v => v === null)) {
      this.graphicstate.ncolor = rgb;
      this.graphicstate.ncs = this.csmap.get('DeviceRGB');
    }
  }
  do_K(c, m, y, k) {
    const cmyk = [c, m, y, k].map(safe_float);
    if (!cmyk.some(v => v === null)) {
      this.graphicstate.scolor = cmyk;
      this.graphicstate.scs = this.csmap.get('DeviceCMYK');
    }
  }
  do_k(c, m, y, k) {
    const cmyk = [c, m, y, k].map(safe_float);
    if (!cmyk.some(v => v === null)) {
      this.graphicstate.ncolor = cmyk;
      this.graphicstate.ncs = this.csmap.get('DeviceCMYK');
    }
  }
  /** Gray, RGB or CMYK from 1, 3 or 4 components (null when it cannot be read). */
  _parse_color_components(components) {
    const v = components.map(safe_float);
    if (v.some(e => e === null)) return null;
    if (components.length === 1) return v[0];
    if (components.length === 3 || components.length === 4) return v;
    return null;
  }
  _set_color(stroking) {
    const gs = this.graphicstate;
    const cs = stroking ? gs.scs : gs.ncs;
    const n = cs.ncomponents;
    const components = this.pop(n);
    if (components.length !== n) return;
    let color;
    if (cs.name !== 'Pattern') {
      color = this._parse_color_components(components);
      if (color === null) return;
    } else if (components.length >= 1) {
      // Pattern colour space: the last component is the pattern name
      const pattern_component = components[components.length - 1];
      if (!(pattern_component instanceof PSLiteral)) return;
      const pattern_name = literal_name(pattern_component);
      if (components.length === 1) {
        color = pattern_name; // colored tiling pattern
      } else {
        const base = this._parse_color_components(components.slice(0, -1));
        if (base === null) return;
        color = [base, pattern_name]; // uncolored tiling pattern
      }
    } else {
      return;
    }
    if (stroking) gs.scolor = color;
    else gs.ncolor = color;
  }
  do_SCN() { this._set_color(true); }
  do_scn() { this._set_color(false); }
  do_SC() { this.do_SCN(); }
  do_sc() { this.do_scn(); }
  do_sh(_name) {}

  // --- text objects
  do_BT() { this.textstate.reset(); }
  do_ET() {}
  do_BX() {}
  do_EX() {}
  do_MP(tag) { if (tag instanceof PSLiteral) this.device.do_tag(tag); }
  do_DP(tag, props) { if (tag instanceof PSLiteral) this.device.do_tag(tag, props); }
  do_BMC(tag) { if (tag instanceof PSLiteral) this.device.begin_tag(tag); }
  do_BDC(tag, props) { if (tag instanceof PSLiteral) this.device.begin_tag(tag, props); }
  do_EMC() { this.device.end_tag(); }

  // --- text state
  do_Tc(space) {
    const v = safe_float(space);
    if (v !== null) this.textstate.charspace = v;
  }
  do_Tw(space) {
    const v = safe_float(space);
    if (v !== null) this.textstate.wordspace = v;
  }
  do_Tz(scale) {
    const v = safe_float(scale);
    if (v !== null) this.textstate.scaling = v;
  }
  do_TL(leading) {
    const v = safe_float(leading);
    if (v !== null) this.textstate.leading = -v;
  }
  do_Tf(fontid, fontsize) {
    const id = literal_name(fontid);
    if (this.fontmap.has(id)) {
      this.textstate.font = this._font(id);
    } else {
      this.textstate.font = this.doc.get_font(null, new Map());
    }
    const v = safe_float(fontsize);
    if (v !== null) this.textstate.fontsize = v;
  }
  do_Tr(render) {
    const v = safe_int(render);
    if (v !== null) this.textstate.render = v;
  }
  do_Ts(rise) {
    const v = safe_float(rise);
    if (v !== null) this.textstate.rise = v;
  }
  do_Td(tx, ty) {
    const x = safe_float(tx), y = safe_float(ty);
    if (x !== null && y !== null) {
      const [a, b, c, d, e, f] = this.textstate.matrix;
      this.textstate.matrix = [a, b, c, d, x * a + y * c + e, x * b + y * d + f];
    }
    this.textstate.linematrix = [0, 0];
  }
  do_TD(tx, ty) {
    const x = safe_float(tx), y = safe_float(ty);
    if (x !== null && y !== null) {
      const [a, b, c, d, e, f] = this.textstate.matrix;
      this.textstate.matrix = [a, b, c, d, x * a + y * c + e, x * b + y * d + f];
    }
    if (y !== null) this.textstate.leading = y;
    this.textstate.linematrix = [0, 0];
  }
  do_Tm(a, b, c, d, e, f) {
    const matrix = safe_matrix(a, b, c, d, e, f);
    if (matrix !== null) {
      this.textstate.matrix = matrix;
      this.textstate.linematrix = [0, 0];
    }
  }
  do_T_a() {
    const [a, b, c, d, e, f] = this.textstate.matrix;
    const ts = this.textstate;
    ts.matrix = [a, b, c, d, ts.leading * c + e, ts.leading * d + f];
    ts.linematrix = [0, 0];
  }
  do_TJ(seq) {
    if (this.textstate.font === null) return;
    this.device.render_string(this.textstate, seq, this.graphicstate.ncs, this.graphicstate.copy());
  }
  do_Tj(s) { this.do_TJ([s]); }
  do__q(s) { this.do_T_a(); this.do_TJ([s]); }
  /** The " operator. As pdfminer: sets the spacing and shows the text, without the T*. */
  do__w(aw, ac, s) { this.do_Tw(aw); this.do_Tc(ac); this.do_TJ([s]); }

  // --- images and XObjects
  do_BI() {}
  do_ID() {}
  do_EI(obj) {
    if (obj instanceof PDFStream && obj.has('W') && obj.has('H')) {
      const iobjid = 'inline';
      this.device.begin_figure(iobjid, [0, 0, 1, 1], MATRIX_IDENTITY);
      this.device.render_image(iobjid, obj);
      this.device.end_figure(iobjid);
    }
  }
  do_Do(xobjid_arg) {
    const xobjid = literal_name(xobjid_arg);
    if (!this.xobjmap.has(xobjid)) return;
    const xobj = stream_value(this.xobjmap.get(xobjid));
    const subtype = xobj.get('Subtype');
    if (subtype === LITERAL_FORM && xobj.has('BBox')) {
      const interpreter = this.subinterp();
      const bbox = list_value(xobj.get('BBox'));
      const matrix = xobj.has('Matrix') ? list_value(xobj.get('Matrix')) : MATRIX_IDENTITY;
      // According to PDF reference 1.7 section 4.9.1, XObjects in earlier PDFs (prior to
      // v1.2) use the page's Resources entry instead of having their own Resources entry.
      const xobjres = xobj.get('Resources');
      const resources = pyTruthy(xobjres) ? dict_value(xobjres) : (this.resources instanceof Map ? new Map(this.resources) : this.resources);
      this.device.begin_figure(xobjid, bbox, matrix);
      interpreter.render_contents(resources, [xobj], mult_matrix(matrix, this.ctm));
      this.device.end_figure(xobjid);
    } else if (subtype === LITERAL_IMAGE && xobj.has('Width') && xobj.has('Height')) {
      this.device.begin_figure(xobjid, [0, 0, 1, 1], MATRIX_IDENTITY);
      this.device.render_image(xobjid, xobj);
      this.device.end_figure(xobjid);
    }
    // else: unsupported xobject type.
  }

  process_page(page) {
    const [x0, y0, x1, y1] = page.mediabox;
    let ctm;
    if (page.rotate === 90) ctm = [0, -1, 1, 0, -y0, x1];
    else if (page.rotate === 180) ctm = [-1, 0, 0, -1, x1, y1];
    else if (page.rotate === 270) ctm = [0, 1, -1, 0, y1, -x0];
    else ctm = [1, 0, 0, 1, -x0, -y0];
    this.device.begin_page(page, ctm);
    this.render_contents(page.resources, page.contents, ctm);
    this.device.end_page(page);
  }

  /** Render the content streams. This method may be called recursively. */
  render_contents(resources, streams, ctm = MATRIX_IDENTITY) {
    this.init_resources(resources);
    this.init_state(ctm);
    this.execute(list_value(streams));
  }

  execute(streams) {
    const valid_streams = [];
    this.stream_ids.clear();
    for (const obj of streams) {
      const stream = stream_value(obj);
      if (stream.objid === null) continue; // not an indirect object
      if (this.parent_stream_ids.has(stream.objid)) continue; // circular reference
      valid_streams.push(stream);
      this.stream_ids.add(stream.objid);
    }
    let parser;
    try {
      parser = new PDFContentParser(valid_streams);
    } catch (e) {
      if (e instanceof PSEOF) return; // empty page
      throw e;
    }
    for (;;) {
      let obj;
      try {
        [, obj] = parser.nextobject();
      } catch (e) {
        if (e instanceof PSEOF) break;
        throw e;
      }
      if (obj instanceof PSKeyword) {
        const name = keyword_name(obj);
        const method = `do_${name.replace(/\*/g, '_a').replace(/"/g, '_w').replace(/'/g, '_q')}`;
        const nargs = OPERATORS.get(method);
        if (nargs !== undefined) {
          if (nargs) {
            const args = this.pop(nargs);
            if (args.length === nargs) this[method](...args);
          } else {
            this[method]();
          }
        }
      } else {
        this.push(obj);
      }
    }
  }
}

// operator -> [method, number of operands] (pdfminer finds them by name: do_<op>, with
// * -> _a, " -> _w, ' -> _q)
const OPERATORS = new Map(); // method name -> number of operands
for (const name of Object.getOwnPropertyNames(PDFPageInterpreter.prototype)) {
  if (name.startsWith('do_')) OPERATORS.set(name, PDFPageInterpreter.prototype[name].length);
}

// ---------------------------------------------------------------------------------------------
// Layout analyzer (pdfminer.converter.PDFLayoutAnalyzer, layout.py) with pdfplumber's
// marked-content tagging (pdfplumber.page.PDFPageAggregatorWithMarkedContent)
// ---------------------------------------------------------------------------------------------

/** pdfplumber.utils.decode_text for a name (str): kept as it is. */
const decode_text = s => (typeof s === 'string' ? s : pyBytesRepr(s));

class Container {
  constructor() {
    this.last = null; // the last object added (pdfminer: cur_item._objs[-1])
  }
  add(obj) { this.last = obj; }
}

class LayoutDevice {
  constructor(pageno) {
    this.pageno = pageno;
    this.ctm = null;
    this._stack = [];
    this.cur_item = null;
    this.cur_mcid = null;
    this.cur_tag = null;
    this.objects = []; // chars, curves, lines, rects, in the order pdfplumber lists them
  }
  set_ctm(ctm) { this.ctm = ctm; }

  // pdfplumber: marked-content ids
  begin_tag(tag, props = null) {
    this.cur_tag = decode_text(tag.name);
    if (props instanceof Map && props.has('MCID')) this.cur_mcid = props.get('MCID');
    else this.cur_mcid = null;
  }
  end_tag() {
    this.cur_tag = null;
    this.cur_mcid = null;
  }
  do_tag() {}
  /** Add current MCID to the most recent object created (pdfplumber's tag_cur_item). */
  tag_cur_item() {
    const obj = this.cur_item.last;
    if (obj) {
      obj.mcid = this.cur_mcid;
      obj.tag = this.cur_tag;
    }
  }

  begin_page(_page, _ctm) {
    this.cur_item = new Container();
  }
  end_page() {
    if (this._stack.length) throw new Error(`AssertionError: ${this._stack.length}`);
    this.pageno += 1;
  }
  begin_figure(_name, bbox, matrix) {
    this._stack.push(this.cur_item);
    const fig = new Container();
    // LTFigure: (x, y, w, h) = bbox (only images use it)
    if (bbox.length !== 4) throw new Error(`ValueError: the figure's BBox has ${bbox.length} values, not 4`);
    const [x, y, w, h] = bbox.map(b => num(resolve1(b)));
    fig.bbox = apply_matrix_rect(mult_matrix(matrix, this.ctm), [x, y, x + w, y + h]);
    this.cur_item = fig;
  }
  end_figure(_name) {
    const fig = this.cur_item;
    this.cur_item = this._stack.pop();
    this.cur_item.add({ kind: 'figure', fig });
  }
  render_image(_name, _stream) {
    // pdfplumber's "image" objects are not produced; the image still counts as the last object
    this.cur_item.add({ kind: 'image' });
    this.tag_cur_item();
  }

  /** Paint paths described in section 4.4 of the PDF reference manual */
  paint_path(gstate, stroke, fill, evenodd, path) {
    this._paint_path(gstate, stroke, fill, evenodd, path);
    this.tag_cur_item();
  }
  _paint_path(gstate, stroke, fill, evenodd, path) {
    let shape = path.map(x => x[0]).join('');
    if (shape.slice(0, 1) !== 'm') {
      // a path must begin with m (re is already m l l l h): nothing to draw
      return;
    }
    if ((shape.match(/m/g) || []).length > 1) {
      // recurse if there are multiple m's in this shape
      for (const m of shape.matchAll(/m[^m]+/g)) {
        this.paint_path(gstate, stroke, fill, evenodd, path.slice(m.index, m.index + m[0].length));
      }
      return;
    }
    // Although the 'h' command does not literally provide a point-position, its position is
    // (by definition) equal to the subpath's starting point. All other path commands place
    // their point-position in their final two arguments.
    const raw_pts = path.map(p => (p[0] !== 'h' ? p.slice(-2) : path[0].slice(-2)));
    const pts = raw_pts.map(pt => apply_matrix_pt(this.ctm, pt));
    const transformed_path = path.map(op => {
      const seg = [op[0]];
      for (let i = 1; i + 1 < op.length; i += 2) seg.push(apply_matrix_pt(this.ctm, [op[i], op[i + 1]]));
      return seg;
    });
    // Drop a redundant "l" on a path closed with "h"
    const eq = (p, q) => p[0] === q[0] && p[1] === q[1];
    if (shape.length > 3 && shape.slice(-2) === 'lh' && eq(pts[pts.length - 2], pts[0])) {
      shape = shape.slice(0, -2) + 'h';
      pts.pop();
    }
    const base = {
      linewidth: gstate.linewidth, stroke, fill, evenodd,
      stroking_color: gstate.scolor, non_stroking_color: gstate.ncolor,
      original_path: transformed_path, dashing_style: gstate.dash,
    };
    if (shape === 'mlh' || shape === 'ml') {
      // single line segment ('ml' is a frequent anomaly that we want to support)
      this._add_curve('line', [pts[0], pts[1]], base);
    } else if (shape === 'mlllh' || shape === 'mllll') {
      const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = pts;
      const is_closed_loop = eq(pts[0], pts[4]);
      const has_square_coordinates = (x0 === x1 && y1 === y2 && x2 === x3 && y3 === y0) ||
        (y0 === y1 && x1 === x2 && y2 === y3 && x3 === x0);
      if (is_closed_loop && has_square_coordinates) {
        const [rx0, ry0] = pts[0], [rx1, ry1] = pts[2];
        this._add_curve('rect', [[rx0, ry0], [rx1, ry0], [rx1, ry1], [rx0, ry1]], base);
      } else {
        this._add_curve('curve', pts, base);
      }
    } else {
      this._add_curve('curve', pts, base);
    }
  }
  _add_curve(kind, pts, base) {
    const [x0, y0, x1, y1] = get_bound(pts);
    const obj = { object_type: kind, x0, y0, x1, y1, pts, ...base, mcid: undefined, tag: undefined };
    this.objects.push(obj);
    this.cur_item.add(obj);
  }

  render_char(matrix, font, fontsize, scaling, rise, cid, ncs, graphicstate) {
    let text;
    try {
      text = font.to_unichr(cid);
    } catch (e) {
      if (!(e instanceof PDFUnicodeNotDefined)) throw e;
      text = `(cid:${cid})`;
    }
    const textwidth = font.char_width(cid);
    const textdisp = font.char_disp(cid);
    // LTChar
    const adv = textwidth * fontsize * scaling;
    let bbox;
    if (font.is_vertical()) {
      let [vx, vy] = textdisp;
      vx = vx === null ? fontsize * 0.5 : vx * fontsize * 0.001;
      vy = (1000 - vy) * fontsize * 0.001;
      bbox = [-vx, vy + rise + adv, -vx + fontsize, vy + rise];
    } else {
      const descent = font.get_descent() * fontsize;
      bbox = [0, descent + rise, adv, descent + rise + fontsize];
    }
    const [a, b, c, d] = matrix;
    const upright = a * d * scaling > 0 && b * c <= 0;
    let [x0, y0, x1, y1] = apply_matrix_rect(matrix, bbox);
    if (x1 < x0) [x0, x1] = [x1, x0];
    if (y1 < y0) [y0, y1] = [y1, y0];
    const width = x1 - x0, height = y1 - y0;
    const obj = {
      object_type: 'char', matrix, fontname: font.fontname, adv, upright, x0, y0, x1, y1, width, height,
      size: font.is_vertical() ? width : height, mcid: undefined, tag: undefined,
      ncs, text, graphicstate,
    };
    this.objects.push(obj);
    this.cur_item.add(obj);
    this.tag_cur_item();
    return adv;
  }

  render_string(textstate, seq, ncs, graphicstate) {
    const matrix = mult_matrix(textstate.matrix, this.ctm);
    const font = textstate.font;
    const fontsize = textstate.fontsize;
    const scaling = textstate.scaling * 0.01;
    const charspace = textstate.charspace * scaling;
    let wordspace = textstate.wordspace * scaling;
    const rise = textstate.rise;
    if (font.is_multibyte()) wordspace = 0;
    const dxscale = 0.001 * fontsize * scaling;
    const vertical = font.is_vertical();
    let [x, y] = textstate.linematrix;
    let needcharspace = false;
    for (const obj of seq) {
      if (typeof obj === 'number' || typeof obj === 'boolean') {
        if (vertical) y -= num(obj) * dxscale;
        else x -= num(obj) * dxscale;
        needcharspace = true;
      } else if (obj instanceof Uint8Array) {
        for (const cid of font.decode(obj)) {
          if (vertical) {
            if (needcharspace) y += charspace;
            y += this.render_char(translate_matrix(matrix, [x, y]), font, fontsize, scaling, rise, cid, ncs, graphicstate);
            if (cid === 32 && wordspace) y += wordspace;
          } else {
            if (needcharspace) x += charspace;
            x += this.render_char(translate_matrix(matrix, [x, y]), font, fontsize, scaling, rise, cid, ncs, graphicstate);
            if (cid === 32 && wordspace) x += wordspace;
          }
          needcharspace = true;
        }
      }
    }
    textstate.linematrix = [x, y];
  }
}

// ---------------------------------------------------------------------------------------------
// Pages (pdfminer.pdfpage.PDFPage, pdfplumber.page.Page)
// ---------------------------------------------------------------------------------------------

const LITERAL_PAGE = LIT('Page');
const LITERAL_PAGES = LIT('Pages');
const INHERITABLE_ATTRS = new Set(['Resources', 'MediaBox', 'CropBox', 'Rotate']);

class PDFPage {
  constructor(doc, pageid, attrs) {
    this.doc = doc;
    this.pageid = pageid;
    this.attrs = dict_value(attrs);
    this.resources = resolve1(dget(this.attrs, 'Resources', new Map()));
    this.mediabox = PDFPage._parse_rect(dget(this.attrs, 'MediaBox'), [0.0, 0.0, 612.0, 792.0]);
    this.cropbox = PDFPage._parse_rect(dget(this.attrs, 'CropBox'), this.mediabox);
    const contents = this.attrs.has('Contents') ? resolve1(this.attrs.get('Contents')) : null;
    this.contents = contents === null ? [] : Array.isArray(contents) ? contents : [contents];
    this.rotate = (((int_value(dget(this.attrs, 'Rotate', 0)) + 360) % 360) + 360) % 360;
  }
  static _parse_rect(value, dflt) {
    if (value === null) return dflt;
    const v = resolve1(value);
    if (!Array.isArray(v) || v.length !== 4) return dflt;
    const r = v.map(x => {
      x = resolve1(x);
      return typeof x === 'number' ? x : typeof x === 'boolean' ? Number(x) : NaN;
    });
    return r.some(Number.isNaN) ? dflt : r;
  }

  static create_pages(doc, catalog) {
    const pages = [];
    const visited = new Set();
    const depth_first_search = (obj, parent) => {
      const object_id = obj instanceof PDFObjRef ? obj.objid : null;
      const object_properties = new Map(dict_value(obj));
      // Avoid recursion errors by keeping track of visited nodes
      if (visited.has(object_id)) return;
      visited.add(object_id);
      for (const [k, v] of parent) {
        if (INHERITABLE_ATTRS.has(k) && !object_properties.has(k)) object_properties.set(k, v);
      }
      let object_type = dget(object_properties, 'Type');
      if (object_type === null) object_type = dget(object_properties, 'type');
      if (object_type === LITERAL_PAGES && object_properties.has('Kids')) {
        for (const child of list_value(object_properties.get('Kids'))) depth_first_search(child, object_properties);
      } else if (object_type === LITERAL_PAGE) {
        pages.push(new PDFPage(doc, object_id, object_properties));
      }
    };
    if (catalog.has('Pages')) depth_first_search(catalog.get('Pages'), catalog);
    if (!pages.length) {
      // fallback when /Pages is missing: every object whose Type is Page
      const xref = doc.xref;
      const n = xref.entries ? xref.entries.length : 0;
      for (let num = 0; num < n; num++) {
        const entry = xref.getEntry ? (() => { try { return xref.getEntry(num); } catch { return null; } })() : null;
        if (!entry) continue;
        let obj;
        try {
          obj = doc.getobj(doc.P.Ref.get(num, entry.gen));
        } catch {
          continue;
        }
        if (obj instanceof Map && obj.get('Type') === LITERAL_PAGE) pages.push(new PDFPage(doc, num, obj));
      }
    }
    return pages;
  }
}

/** pdfplumber: Per PDF Reference 3.8.4, any two diagonally opposite corners. */
function _normalize_box(box_raw, rotation = 0) {
  if (!Array.isArray(box_raw) || box_raw.length < 4 || !box_raw.slice(0, 4).every(x => typeof x === 'number')) {
    throw new Error(`Bounding box contains non-number coordinate(s): ${JSON.stringify(box_raw)}`);
  }
  const [x0, x1] = box_raw[0] <= box_raw[2] ? [box_raw[0], box_raw[2]] : [box_raw[2], box_raw[0]];
  const [y0, y1] = box_raw[1] <= box_raw[3] ? [box_raw[1], box_raw[3]] : [box_raw[3], box_raw[1]];
  if (rotation === 90 || rotation === 270) return [y0, x0, y1, x1];
  return [x0, y0, x1, y1];
}

/** PDF coordinates have their origin at the bottom left; pdfplumber flips them to the top. */
function _invert_box(box_raw, mb_height) {
  const [x0, y0, x1, y1] = box_raw;
  return [x0, mb_height - y1, x1, mb_height - y0];
}

/** Python's color value as pdfplumber gives it (tuples as arrays). */
const colorValue = c => (Array.isArray(c) ? c.map(colorValue) : c);

/** pdfplumber's dict for one object, keys in pdfplumber's order. */
function plumberObject(o, page) {
  const { height, mb_x0, mb_top, initial_doctop, page_number } = page;
  const point2coord = pt => [page.mediabox[0] + pt[0], page.mediabox[1] + height - pt[1]];
  let attr;
  if (o.object_type === 'char') {
    const gs = o.graphicstate;
    let fontname = o.fontname;
    if (fontname instanceof Uint8Array) fontname = fix_fontname_bytes(fontname);
    attr = {
      matrix: o.matrix.slice(), fontname, adv: o.adv, upright: o.upright,
      x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1, width: o.width, height: o.height, size: o.size,
      mcid: o.mcid ?? null, tag: o.tag ?? null,
      object_type: 'char', page_number,
      ncs: decode_text(o.ncs.name),
      text: o.text,
      stroking_color: Array.isArray(gs.scolor) ? colorValue(gs.scolor) : [colorValue(gs.scolor)],
      non_stroking_color: Array.isArray(gs.ncolor) ? colorValue(gs.ncolor) : [colorValue(gs.ncolor)],
    };
  } else {
    attr = {
      x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1, width: o.x1 - o.x0, height: o.y1 - o.y0,
      pts: null, linewidth: o.linewidth, stroke: o.stroke, fill: o.fill, evenodd: o.evenodd,
      stroking_color: colorValue(o.stroking_color), non_stroking_color: colorValue(o.non_stroking_color),
      mcid: o.mcid ?? null, tag: o.tag ?? null,
      object_type: o.object_type, page_number,
    };
    attr.pts = o.pts.map(point2coord);
    attr.path = o.original_path.map(([cmd, ...pts]) => [cmd, ...pts.map(point2coord)]);
    attr.dash = o.dashing_style === null ? null : dashValue(o.dashing_style);
  }
  // pdfminer.six places objects relative to the MediaBox (pdfplumber #1181)
  attr.top = (height - attr.y1) + mb_top;
  attr.bottom = (height - attr.y0) + mb_top;
  attr.doctop = initial_doctop + attr.top;
  if (mb_x0 !== 0) {
    attr.x0 = attr.x0 + mb_x0;
    attr.x1 = attr.x1 + mb_x0;
  }
  return attr;
}

/** The dash pattern as pdfplumber gives it: [array, phase] with literals as their names. */
function dashValue(v) {
  if (Array.isArray(v)) return v.map(dashValue);
  if (v instanceof PSLiteral) return literal_name(v);
  if (v instanceof Uint8Array) return latin1(v);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [k, dashValue(x)]));
  return v;
}

const CP936_FONTNAMES = new Map([
  ['\xcb\xce\xcc\xe5', 'SimSun,Regular'], ['\xba\xda\xcc\xe5', 'SimHei,Regular'],
  ['\xbf\xac\xcc\xe5_GB2312', 'SimKai,Regular'], ['\xb7\xc2\xcb\xce_GB2312', 'SimFang,Regular'],
  ['\xc1\xa5\xca\xe9', 'SimLi,Regular'],
]);
function fix_fontname_bytes(fontname) {
  const s = latin1(fontname);
  const at = s.indexOf('+');
  const [prefix, suffix] = at >= 0 ? [s.slice(0, at + 1), s.slice(at + 1)] : ['', s];
  const inner = b => pyBytesRepr(fromLatin1(b)).slice(2, -1);
  return inner(prefix) + (CP936_FONTNAMES.get(suffix) ?? inner(suffix));
}

// ---------------------------------------------------------------------------------------------
// load_pages
// ---------------------------------------------------------------------------------------------

/** Opens the document with pdf.js (repairing a damaged cross-reference table if need be). */
async function openDocument(P, data, recoveryMode) {
  const mgr = new P.LocalPdfManager({
    source: data, docId: 'pdfobjects', password: '', evaluatorOptions: {}, enableXfa: false, docBaseUrl: null,
  });
  await mgr.ensureDoc('checkHeader');
  await mgr.ensureDoc('parseStartXRef');
  await mgr.ensureDoc('parse', [recoveryMode]);
  return mgr.pdfDocument;
}

function readPages(P, pdfDocument) {
  const xref = pdfDocument.xref;
  const doc = new Document(P, xref);
  const trailerRoot = xref.trailer ? xref.trailer.getRaw('Root') : null;
  const catalog = dict_value(trailerRoot ? doc.conv(trailerRoot) : doc.convDict(xref.getCatalogObj()));
  const out = [];
  let doctop = 0;
  const pdfpages = PDFPage.create_pages(doc, catalog);
  pdfpages.forEach((page_obj, i) => {
    const page_number = i + 1;
    const get_attr = (key, dflt = null) => {
      const v = resolve_all(dget(page_obj.attrs, key));
      return v === null ? dflt : v;
    };
    const _rotation = get_attr('Rotate', 0);
    const rotation = typeof _rotation === 'number' ? ((_rotation % 360) + 360) % 360 : 0;
    const mb_raw = _normalize_box(get_attr('MediaBox'), rotation);
    const mb_height = mb_raw[3] - mb_raw[1];
    const mediabox = _invert_box(mb_raw, mb_height);
    const cropbox = page_obj.attrs.has('CropBox')
      ? _invert_box(_normalize_box(get_attr('CropBox'), rotation), mb_height)
      : mediabox;
    const bbox = mediabox;
    const width = bbox[2] - bbox[0];
    const height = bbox[3] - bbox[1];

    // pdfminer: interpret the page
    const device = new LayoutDevice(page_number);
    const interpreter = new PDFPageInterpreter(doc, device);
    interpreter.process_page(page_obj);

    const page = { page_number, height, mediabox, mb_x0: mediabox[0], mb_top: mediabox[1], initial_doctop: doctop };
    const objects = { char: [], rect: [], line: [], curve: [] };
    for (const o of device.objects) objects[o.object_type].push(plumberObject(o, page));
    out.push({
      page_number, width, height, bbox: bbox.slice(), mediabox: mediabox.slice(), cropbox: cropbox.slice(),
      rotation, initial_doctop: doctop, objects,
    });
    doctop += height;
  });
  return out;
}

/** True when an error (or one it wraps) says the PDF needs a password. */
function isPasswordError(P, e) {
  return e instanceof P.PasswordException || /password/i.test(String(e && e.message));
}

/**
 * Reads every page of a PDF the way pdfplumber 0.11.10 does.
 *
 * @param {Buffer|Uint8Array} raw  the PDF bytes
 * @returns {Promise<Array<{page_number, width, height, bbox, mediabox, cropbox, rotation,
 *   initial_doctop, objects: {char, rect, line, curve}}>>}  one entry per page; bbox, mediabox
 *   and cropbox as [x0, top, x1, bottom]; each object with the keys and values of pdfplumber's
 *   `page.objects` (always all four lists, empty when there are none).
 * Throws an Error whose message contains "password" for an encrypted PDF that needs one, and
 * an Error with a readable message for a damaged file.
 */
export async function load_pages(raw) {
  const P = await pdfjs();
  initTables(P);
  const data = raw instanceof Uint8Array ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice() : new Uint8Array(raw);
  let lastError = null;
  for (const recoveryMode of [false, true]) {
    try {
      const pdfDocument = await openDocument(P, data.slice(), recoveryMode);
      return readPages(P, pdfDocument);
    } catch (e) {
      if (isPasswordError(P, e)) {
        const err = new Error(`This PDF is encrypted and needs a password (${e.message || e.name}).`);
        err.cause = e;
        throw err;
      }
      lastError = e;
      if (!recoveryMode && (e instanceof P.XRefParseException || e instanceof P.XRefEntryException)) continue;
      break;
    }
  }
  const e = lastError;
  let msg = (e && e.message) || String(e);
  if (e instanceof P.InvalidPDFException || /^Invalid PDF/i.test(msg)) {
    msg = `the file is damaged or is not a PDF (${msg.replace(/\.$/, '')})`;
  }
  const err = new Error(`The PDF could not be read: ${msg}`);
  err.cause = e;
  // the bare reason ("Invalid PDF structure"), for a message that adds its own wording
  err.reason = ((e && e.message) || String(e)).replace(/\.$/, '');
  throw err;
}

export {
  // for tests
  PSBaseParser, PSStackParser, PDFContentParser, CMapParser, FileUnicodeMap, name2unicode,
  get_encoding, mult_matrix, apply_matrix_rect,
};
