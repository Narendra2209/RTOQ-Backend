/**
 * Customer lookup in MYOB, tolerant of how documents write names.
 */

import { myob, myob_error } from './myob.js';
import { sortByKey } from './py.js';

const _value = v => (v && typeof v === 'object' ? v.value ?? null : null);

export async function _customer_rows(q) {
  const params = { $select: 'CustomerID,CustomerName,PriceClassID', $top: '20' };
  if (q) {
    const safe = q.replace(/'/g, "''");
    params.$filter = `substringof('${safe}', CustomerName) or substringof('${safe}', CustomerID)`;
  }
  const r = await myob.call('GET', 'Customer', true, { params });
  if (r.status_code !== 200) throw new Error(myob_error(r));
  return r.json().map(c => ({
    id: _value(c.CustomerID),
    name: _value(c.CustomerName),
    price_class: _value(c.PriceClassID),
  }));
}

// "Pvt.Ltd" and "Limited" too: roof reports write "Skyview Roofing Pvt.Ltd" for MYOB's
// "Skyview Roofing Pty Ltd".
export const NAME_FILLER = new Set(['pty', 'pvt', 'ltd', 'limited', 'the']);

/** 'Skyview Roofing Pty Ltd', 'Skyview Roofing Pvt.Ltd' and 'SKY VIEW ROOFING' all become
 * 'skyviewroofing'. */
export function _squash(name) {
  const words = String(name || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  return words.filter(w => !NAME_FILLER.has(w)).join('');
}

/** MYOB customers for what was typed (or read off the document), each marked `exact` when
 * its name is the same name written differently. */
export async function find_customers(q) {
  let found = await _customer_rows(q);
  if (!found.length && q) {
    // Documents write names differently from MYOB ("SKY VIEW ROOFING" vs "Skyview
    // Roofing Pty Ltd"): try words run together, then single words, and stop once
    // a customer has every word.
    const words = (q.match(/[A-Za-z0-9]+/g) || [])
      .filter(w => w.length >= 3 && !NAME_FILLER.has(w.toLowerCase())).slice(0, 4);
    const tries = [
      ...words.slice(0, -1).map((a, i) => a + words[i + 1]),
      ...sortByKey(words, w => w.length, true),
    ];
    const seen = new Map();
    for (const t of tries) {
      for (const c of await _customer_rows(t)) {
        if (!seen.has(c.id)) seen.set(c.id, c);
      }
      if ([...seen.values()].some(c => words.every(w => _squash(c.name).includes(w.toLowerCase())))) break;
    }
    const has = c => words.filter(w => _squash(c.name).includes(w.toLowerCase())).length;
    found = sortByKey([...seen.values()], c => -has(c)).slice(0, 20);
  }
  const key = _squash(q);
  for (const c of found) c.exact = Boolean(key) && _squash(c.name) === key;
  return found;
}
