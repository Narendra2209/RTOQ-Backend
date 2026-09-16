/**
 * Reading the CSVs people drop into backend/data (items.csv, synonyms.csv).
 *
 * Saved from Excel they are UTF-8 with a byte-order mark, or Windows-1252 when a name
 * has an accent in it, so both are tried. Fields past the header's last column are kept
 * together as `extra`, the way an unquoted comma in a note spills over.
 */

const NO_FILE = Symbol('no csv file');
export { NO_FILE };

function decode(buffer, encoding) {
  const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** The file as text, trying UTF-8 first and then Windows-1252, as the Excel export may be either. */
export function decodeCsv(buffer) {
  try {
    return decode(buffer, 'utf-8');
  } catch {
    return decode(buffer, 'windows-1252');
  }
}

/** Rows of fields, quotes and embedded newlines handled the way Excel writes them. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      started = true;
    } else if (c === ',') {
      row.push(field);
      field = '';
      started = true;
    } else if (c === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      started = false;
    } else if (c === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      started = false;
    } else {
      field += c;
      started = true;
    }
  }
  if (started || field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Rows as `{ fields, extra }`: `fields` keyed by the header's column names, `extra` the
 * cells past the last column. A row with fewer cells than columns leaves the rest empty,
 * and a trailing blank line is not a row.
 */
export function readCsvRows(buffer) {
  const rows = parseCsv(decodeCsv(buffer));
  if (!rows.length) return [];
  const header = rows[0].map(h => String(h ?? ''));
  const out = [];
  for (const cells of rows.slice(1)) {
    if (cells.length === 1 && !cells[0].trim()) continue;
    const fields = {};
    header.forEach((name, i) => {
      fields[name] = cells[i] === undefined ? '' : cells[i];
    });
    out.push({ fields, extra: cells.slice(header.length) });
  }
  return out;
}
