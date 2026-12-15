/**
 * Reading a document into quote lines, and creating the quote in MYOB.
 *
 * The page does this in two steps (/api/extract, then /api/quote once a person has checked
 * the lines and picked the customer); mail that comes in does both on its own (mailbox.js).
 * Both go through here, so a quote comes out the same either way.
 */

import fs from 'node:fs';
import path from 'node:path';

import * as store from './store.js';
import { MYOB_BRANCH, MYOB_WAREHOUSE, QUOTE_ORDER_TYPE, UPLOADS_DIR } from './config.js';
import { myob, myob_error, pyRepr } from './myob.js';
import { _merge_cut_lines, _quote_rows, match_lines } from './quoting.js';
import { read_document } from './reader.js';
import { pyFloat, pySplit, pyStrip } from './py.js';

export const MAX_DOCUMENT_BYTES = 30 * 1024 * 1024;

/** The quote was refused. `retry` is true when trying again later may work (MYOB busy or
 * down), false when the quote itself is wrong. */
export class QuoteError extends Error {
  constructor(message, retry = false) {
    super(message);
    this.name = 'QuoteError';
    this.retry = retry;
  }
}

// --------------------------------------------------------------------------
// werkzeug's secure_filename, as it behaves on this computer's system
// --------------------------------------------------------------------------

const _WINDOWS = process.platform === 'win32';
const _windows_device_files = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9, '¹', '²', '³'].flatMap(n => [`COM${n}`, `LPT${n}`]),
]);

/** werkzeug.utils.secure_filename: only ASCII letters, digits and "._-" are kept, others
 * are removed or replaced (accented letters by their plain ones, NFKD). "/" (and "\" on
 * Windows) and whitespace become "_". Surrounding "._" are removed. On Windows, device
 * names such as CON and NUL get a "_" in front. May give "". */
export function secure_filename(filename) {
  // decompose combined chars, replace compat chars; only keep ASCII chars
  let name = String(filename).normalize('NFKD').replace(/[^\x00-\x7f]/g, '');
  for (const sep of _WINDOWS ? ['\\', '/'] : ['/']) name = name.split(sep).join(' ');
  // replace any whitespace with _
  name = pySplit(name).join('_');
  // only allow ASCII letters, numbers, and _.-
  name = name.replace(/[^A-Za-z0-9_.-]/g, '');
  // remove surrounding ._, left behind after replacing slash in ../
  name = pyStrip(name, '._');
  // prefix special device names on Windows
  if (_WINDOWS) {
    const head = name.split('.')[0];
    if (_windows_device_files.has(pyStrip(head).toUpperCase())) name = `_${name}`;
  }
  return name;
}

/** datetime.now().strftime("%Y-%m-%d_%H%M%S") */
function _stamp(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Save a copy of a document in data/uploads, named by when it came in
 * ("2026-10-14_103512_9_KINGSTON_BOULEVARD_ESTIMATION_REPORT.pdf"), and return that name
 * ("" when it couldn't be saved). A copy that can't be saved is reported in the backend
 * window, never a reason to refuse the document. */
export function keep_upload(raw, filename) {
  try {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    const name = secure_filename(filename || '') || 'document.pdf';
    const stamp = _stamp();
    let file = path.join(UPLOADS_DIR, `${stamp}_${name}`);
    let n = 1;
    while (fs.existsSync(file)) {
      n += 1;
      file = path.join(UPLOADS_DIR, `${stamp}_${n}_${name}`);
    }
    fs.writeFileSync(file, raw);
    return path.basename(file);
  } catch (exc) {
    if (!exc || !exc.code) throw exc; // only the file system's errors (Python's OSError)
    console.log(`  The upload ${pyRepr(filename ?? null)} could not be saved: ${exc.message}`);
    return '';
  }
}

/** The document read on this computer and its lines matched to item codes:
 * {customer, site_address, reference, notes, lines, match_warning?}. Throws
 * reader.UnreadableDocument when it can't be read. */
export async function read_lines(raw, filename) {
  // Read on this computer: no AI service, nothing sent anywhere.
  const data = await read_document(raw, filename || '', store._catalogue);

  let lines = data.lines || [];
  if (store._catalogue) {
    // Things the owner never quotes (synonyms.csv rows marked IGNORE) are listed, not quoted.
    const dropped = lines.filter(ln => store._catalogue.ignored(ln)).map(ln => String(ln.description || ''));
    if (dropped.length) {
      lines = lines.filter(ln => !store._catalogue.ignored(ln));
      const note = 'Left out, not quoted: ' + dropped.join('; ');
      data.notes = data.notes ? `${data.notes}\n${note}` : note;
    }
  }
  let warning;
  [lines, warning] = match_lines(_merge_cut_lines(lines));
  if (!lines.length) {
    warning = warning || "No lines to quote were found in this document. Add them with 'Add a line'.";
  }
  if (warning) data.match_warning = warning;
  data.lines = lines;
  return data;
}

// --------------------------------------------------------------------------
// Python's dict and str methods on a JSON body, failing where Python failed
// --------------------------------------------------------------------------

function _type(v) {
  if (v === null || v === undefined) return 'NoneType';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (typeof v === 'string') return 'str';
  if (Array.isArray(v)) return 'list';
  return 'dict';
}

/** d.get(key, default) on a JSON value: an error, as Python's, when it isn't a dict. */
function _get(d, key, dflt = null) {
  if (_type(d) !== 'dict') throw new Error(`'${_type(d)}' object has no attribute 'get'`);
  return Object.hasOwn(d, key) ? d[key] : dflt;
}

/** (x or "").strip() */
function _stripOr(x) {
  if (!_truthy(x)) return '';
  if (typeof x !== 'string') throw new Error(`'${_type(x)}' object has no attribute 'strip'`);
  return pyStrip(x);
}

/** for x in v: what Python iterates (a list, a str's characters, a dict's keys). */
function _iter(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return [...v];
  if (_type(v) === 'dict') return Object.keys(v);
  throw new Error(`'${_type(v)}' object is not iterable`);
}

/** s[:n] for a str (counted in characters); an error for anything else. */
function _head(s, n) {
  if (typeof s === 'string') return [...s].slice(0, n).join('');
  if (Array.isArray(s)) return s.slice(0, n);
  throw new Error(`'${_type(s)}' object is not subscriptable`);
}

function _truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** float(x), or null where Python raises (TypeError / ValueError). */
function _float(x) {
  if (typeof x === 'number') return x;
  if (typeof x === 'boolean') return Number(x);
  if (typeof x === 'string') return pyFloat(x);
  return null;
}

/** Create the quote in MYOB from the page's request body: customer_id, branch, warehouse,
 * reference, description, an optional note, and lines of code, quantity, cut_lengths and
 * unit_price. Returns what MYOB made; throws QuoteError if refused. */
export async function create_quote(body) {
  const customer = _stripOr(_get(body, 'customer_id'));
  if (!customer) throw new QuoteError('Pick a customer before creating the quote.');

  // Stock items can't go on a quote without a warehouse (Sunbury, Melton, Pakenham);
  // staff set it on every line, so the app does too.
  const warehouse = _stripOr(_truthy(_get(body, 'warehouse')) ? body.warehouse : MYOB_WAREHOUSE).toUpperCase();

  const details = [];
  for (const ln of _iter(_get(body, 'lines', []))) {
    const code = _stripOr(_get(ln, 'code'));
    if (!code) throw new QuoteError('Every line needs an item code, or remove it.');
    let ordered = _float(_get(ln, 'quantity'));
    if (ordered === null) ordered = 0;
    if (ordered <= 0) throw new QuoteError(`${code} has no quantity: enter one, or remove the line.`);
    const price = _get(ln, 'unit_price');
    for (const [qty, pieces, length, note] of _quote_rows(ln)) {
      // No UOM and no description are sent: MYOB uses the item's own sales unit (LM for
      // sheets, EA for flashings with the metres as the quantity) and its catalogue
      // description, the way staff enter quotes.
      const detail = { InventoryID: { value: code }, OrderQty: { value: qty } };
      if (warehouse) detail.WarehouseID = { value: warehouse };
      if (pieces !== null && pieces !== undefined) {
        // Metfold's own PIECES and LENGTH columns on the quote
        detail.custom = {
          Transactions: {
            UsrACSNoOfPeices: { type: 'CustomDecimalField', value: pieces },
            UsrACSLength: { type: 'CustomDecimalField', value: length },
          },
        };
      }
      if (_truthy(note)) detail.note = { value: note };
      // `price not in (None, "", False)`: 0 == False in Python, so 0 is "no price" too
      if (!(price === null || price === undefined || price === '' || price === false || price === 0)) {
        const value = _float(price);
        if (value === null) throw new QuoteError(`${code} has a price that isn't a number: ${pyRepr(price)}.`);
        detail.UnitPrice = { value };
      }
      details.push(detail);
    }
  }

  if (!details.length) throw new QuoteError('There are no lines to quote.');

  const payload = {
    OrderType: { value: QUOTE_ORDER_TYPE },
    CustomerID: { value: customer },
    Details: details,
  };
  if (_truthy(_get(body, 'description'))) payload.Description = { value: _head(body.description, 250) };
  if (_truthy(_get(body, 'reference'))) payload.CustomerOrder = { value: _head(body.reference, 50) };
  if (_truthy(_get(body, 'note'))) payload.note = { value: body.note };
  const branch = _stripOr(_truthy(_get(body, 'branch')) ? body.branch : MYOB_BRANCH);
  if (branch) payload.Branch = { value: branch };

  const r = await myob.call('PUT', 'SalesOrder?$expand=Details', true, {
    json: payload,
    headers: { 'Content-Type': 'application/json' },
  });
  if (r.status_code !== 200 && r.status_code !== 201) {
    const err = myob_error(r);
    console.log(`  MYOB rejected the quote for ${customer} (HTTP ${r.status_code}): ${err}`);
    // 429: too many API logins or calls at once; 5xx: MYOB itself is having trouble
    throw new QuoteError(err, r.status_code === 429 || r.status_code >= 500);
  }
  const created = r.json();
  const v = x => (x && typeof x === 'object' ? x.value ?? null : null);
  return {
    ok: true,
    order_nbr: v(created.OrderNbr),
    order_type: v(created.OrderType),
    total: v(created.OrderTotal),
    status: v(created.Status),
    lines: (created.Details || []).map(d => ({
      code: v(d.InventoryID),
      qty: v(d.OrderQty),
      price: v(d.UnitPrice),
      amount: v(d.Amount),
    })),
  };
}
