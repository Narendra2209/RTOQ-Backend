/**
 * Item catalogue (cached locally so matching is fast).
 *
 * The live catalogue lives in this module's state (_items, _catalogue, _synonyms).
 * Other modules read them as `store._catalogue` etc. at call time
 * (`import * as store from './store.js'`), never with `import { _catalogue }` into a
 * local name kept around, because a sync or reload rebinds them.
 */

import fs from 'node:fs';
import path from 'node:path';

import { ITEMS_CACHE, ITEMS_CSV, SYNONYMS_CSV } from './config.js';
import { readCsvDicts, UnicodeDecodeError } from './csv.js';
import { SHORTLIST_SIZE, Catalogue, load_synonyms, get, text, truthy, pyStr } from './matching.js';
import { myob, myob_error } from './myob.js';
import { pyStrip, floatStr } from './py.js';

export let _items = [];
export let _catalogue = null;
export let _synonyms = [];
// mutated in place (as Python's dict.update), so a reader holding it sees the changes
export let _sync_state = { running: false, count: 0, message: '', error: '' };

export function _read_items_csv() {
  for (const encoding of ['utf-8-sig', 'cp1252']) {
    try {
      return _item_rows(readCsvDicts(ITEMS_CSV, encoding));
    } catch (exc) {
      if (exc instanceof UnicodeDecodeError) continue;
      throw exc;
    }
  }
  return [];
}

/** Rows of csv.DictReader (Maps, see csv.js) -> items. */
export function _item_rows(reader) {
  const rows = [];
  for (const row of reader) {
    // stray fields from an unquoted comma land under the key null
    const low = new Map();
    for (const [k, v] of row) {
      if (k) low.set(pyStrip(k.toLowerCase()), pyStrip(typeof v === 'string' ? v : ''));
    }
    const code = low.get('inventoryid') || low.get('inventory id') || low.get('item code') || low.get('code');
    if (!code) continue;
    rows.push({
      code,
      desc: low.get('descr')
        || low.get('description')
        || (low.get('item description') ?? ''),
      uom: low.get('uom') || low.get('salesuom') || low.get('sales unit')
        || low.get('baseuom') || (low.get('base unit') ?? ''),
      class: low.get('class') || low.get('item class') || (low.get('itemclass') ?? ''),
    });
  }
  return rows;
}

/** A string as Python's json.dumps writes it (ensure_ascii: everything outside " ".."~"
 * as \uXXXX). */
function pyJsonString(s) {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += '\\\\';
    else if (c >= 0x20 && c <= 0x7e) out += s[i];
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0d) out += '\\r';
    else if (c === 0x09) out += '\\t';
    else if (c === 0x08) out += '\\b';
    else if (c === 0x0c) out += '\\f';
    else out += `\\u${c.toString(16).padStart(4, '0')}`;
  }
  return `${out}"`;
}

/** Python's json.dumps(value) with its defaults (", " and ": " separators, ASCII only),
 * so items.json is written byte for byte as the Python backend writes it. */
export function pyJsonDumps(v) {
  if (v === null || v === undefined) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return 'NaN';
    if (!Number.isFinite(v)) return v > 0 ? 'Infinity' : '-Infinity';
    return Number.isInteger(v) ? pyStr(v) : floatStr(v);
  }
  if (typeof v === 'string') return pyJsonString(v);
  if (Array.isArray(v)) return `[${v.map(pyJsonDumps).join(', ')}]`;
  return `{${Object.entries(v).map(([k, x]) => `${pyJsonString(k)}: ${pyJsonDumps(x)}`).join(', ')}}`;
}

/** Write the catalogue cache whole or not at all: closing the backend window part way
 * through a 4 MB write would otherwise leave a half-written items.json behind. */
export function _save_items(items) {
  const p = path.parse(ITEMS_CACHE);
  const tmp = path.join(p.dir, `${p.name}.json.tmp`);
  fs.writeFileSync(tmp, pyJsonDumps(items), 'utf8');
  fs.renameSync(tmp, ITEMS_CACHE);
}

/** The saved item list, or [] if it can't be read. A half-written or hand-edited
 * items.json must not stop the backend from starting. */
export function _load_cache() {
  let items;
  try {
    // as Python's read_text(encoding="utf-8") + json.loads: bad UTF-8 or a BOM is an error
    items = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(ITEMS_CACHE)));
  } catch (exc) {
    console.log(`  items.json could not be read (${exc.message}); starting with no items. `
      + 'Pull them again from Setup, or drop an items.csv into backend\\data.');
    return [];
  }
  if (!Array.isArray(items)) {
    console.log('  items.json is not a list of items; starting with no items.');
    return [];
  }
  return items.filter(it => it !== null && typeof it === 'object' && !Array.isArray(it) && truthy(get(it, 'code')));
}

/** Make `items` the live catalogue and rebuild the matching index. */
export function _use_items(items) {
  _synonyms = load_synonyms(SYNONYMS_CSV);
  _catalogue = new Catalogue(items, _synonyms);
  _items = items;
}

const exists = p => fs.existsSync(p);
const mtime = p => fs.statSync(p).mtimeMs;

export function load_items() {
  // A newer items.csv wins over the cache, so replacing the CSV is enough. If it
  // can't be read, the saved list is kept rather than wiped.
  let items = [];
  if (exists(ITEMS_CSV) && (
    !exists(ITEMS_CACHE)
    || mtime(ITEMS_CSV) > mtime(ITEMS_CACHE)
  )) {
    try {
      items = _read_items_csv();
    } catch (exc) {
      console.log(`  items.csv could not be read (${exc.message}); keeping the saved item list`);
    }
    if (items.length) _save_items(items);
    else console.log('  items.csv has no usable rows (it needs an InventoryID column); keeping the saved item list');
  }
  if (!items.length && exists(ITEMS_CACHE)) items = _load_cache();
  _use_items(items);
  return _items;
}

// A quote is written in the item's sales unit (falling back to its base unit). MYOB
// names these fields differently on stock and non-stock items.
export const UNIT_FIELDS = { StockItem: ['SalesUOM', 'BaseUOM'], NonStockItem: ['SalesUnit', 'BaseUnit'] };

export function _field(row, name) {
  const o = truthy(get(row, name)) ? row[name] : {};
  return pyStrip(text(get(o, 'value')));
}

export async function _pull_items(entity, active_only, limit, collected, seen) {
  const [sales, base] = UNIT_FIELDS[entity];
  let skip = 0;
  const page = 1000;
  for (;;) {
    const params = {
      $select: `InventoryID,Description,${sales},${base},ItemClass,ItemStatus`,
      $top: String(page),
      $skip: String(skip),
    };
    if (truthy(active_only)) params.$filter = "ItemStatus eq 'Active'";
    const r = await myob.call('GET', entity, true, { params });
    if (r.status_code !== 200) throw new Error(`${entity}: ${myob_error(r)}`);
    const batch = r.json();
    for (const row of batch) {
      const code = _field(row, 'InventoryID');
      if (!code || seen.has(code.toUpperCase())) continue;
      seen.add(code.toUpperCase());
      collected.push({
        code,
        desc: _field(row, 'Description'),
        uom: _field(row, sales) || _field(row, base),
        class: _field(row, 'ItemClass'),
      });
    }
    skip += page;
    Object.assign(_sync_state, { count: collected.length, message: `Pulled ${collected.length} items` });
    if (batch.length < page || (truthy(limit) && collected.length >= limit)) return;
  }
}

/** Pull the item list from MYOB (stock and non-stock items), save it and make it live.
 * Never throws: how it went is in _sync_state. */
export async function sync_items_from_myob(limit = 0, active_only = true) {
  Object.assign(_sync_state, { running: true, count: 0, message: 'Starting', error: '' });
  try {
    const collected = [];
    const seen = new Set();
    // Stock items and non-stock items (flashings, rainheads, sumps) are separate in MYOB.
    for (const entity of ['StockItem', 'NonStockItem']) {
      await _pull_items(entity, active_only, limit, collected, seen);
    }
    if (!collected.length) throw new Error('MYOB returned no items; the current list was kept.');
    _save_items(collected);
    _use_items(collected);
    Object.assign(_sync_state, {
      running: false, count: collected.length, message: `${collected.length} items ready`,
    });
  } catch (exc) {
    Object.assign(_sync_state, { running: false, error: String(exc?.message ?? exc), message: 'Sync failed' });
  }
}

/** Local shortlist of catalogue items for one quote line, best first. */
export function candidates(line, top = SHORTLIST_SIZE) {
  if (!_catalogue) return [];
  return _catalogue.shortlist(line, top);
}
