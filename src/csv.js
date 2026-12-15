/**
 * Reading the CSVs people drop into data/ (items.csv, synonyms.csv) exactly as Python's
 * csv module reads them: open(path, newline="", encoding=...) and csv.DictReader with the
 * default "excel" dialect.
 *
 * Saved from Excel they are UTF-8 with a byte-order mark, or Windows-1252 when a name has
 * an accent in it, so callers try "utf-8-sig" first and then "cp1252", as the Python does.
 * A byte the encoding can't decode throws UnicodeDecodeError (Python's cp1252 has no
 * character for 0x81, 0x8D, 0x8F, 0x90 and 0x9D, where the browsers' windows-1252 makes one
 * up, so those bytes are refused here too). Files are read whole and then parsed; Python
 * decodes as it reads, which only matters for which error a file with two faults reports.
 */

import fs from 'node:fs';

/** Python's UnicodeDecodeError: the file isn't in the encoding tried. */
export class UnicodeDecodeError extends Error {}

/** Python's csv.Error ("field larger than field limit (131072)"). */
export class CsvError extends Error {}

// csv.field_size_limit()'s default
export const FIELD_SIZE_LIMIT = 131072;

// Python's cp1252 for bytes 0x80-0x9F (null: no character, a UnicodeDecodeError); every other
// byte is the code point of the same number. Written out because Node's
// TextDecoder('windows-1252') reads 0x80-0x9F as Latin-1 control characters.
const CP1252_HIGH = [
  0x20ac, null, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, null, 0x017d, null,
  null, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, null, 0x017e, 0x0178,
];

function decodeCp1252(buffer) {
  const parts = [];
  const CHUNK = 8192;
  for (let start = 0; start < buffer.length; start += CHUNK) {
    const codes = [];
    const end = Math.min(buffer.length, start + CHUNK);
    for (let i = start; i < end; i++) {
      const b = buffer[i];
      if (b >= 0x80 && b <= 0x9f) {
        const c = CP1252_HIGH[b - 0x80];
        if (c === null) {
          throw new UnicodeDecodeError(
            `'charmap' codec can't decode byte 0x${b.toString(16)} in position ${i}: character maps to <undefined>`);
        }
        codes.push(c);
      } else {
        codes.push(b);
      }
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join('');
}

/** Bytes -> text as Python's codecs decode them: "utf-8-sig" (one leading BOM dropped),
 * "utf-8" or "cp1252". Throws UnicodeDecodeError where Python would. */
export function decodeBytes(buffer, encoding) {
  const enc = String(encoding).toLowerCase().replace(/_/g, '-');
  if (enc === 'utf-8-sig' || enc === 'utf-8' || enc === 'utf8') {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch (exc) {
      throw new UnicodeDecodeError(`'utf-8' codec can't decode the file: ${exc.message}`);
    }
    return enc === 'utf-8-sig' && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }
  if (enc === 'cp1252' || enc === 'windows-1252') return decodeCp1252(buffer);
  throw new Error(`unknown encoding: ${encoding}`);
}

/** The file read whole and decoded (fs errors such as ENOENT are thrown as they are). */
export function readText(path, encoding) {
  return decodeBytes(fs.readFileSync(path), encoding);
}

// the states of CPython's _csv.c reader
const START_RECORD = 0;
const START_FIELD = 1;
const IN_FIELD = 2;
const IN_QUOTED_FIELD = 3;
const QUOTE_IN_QUOTED_FIELD = 4;
const EAT_CRNL = 5;
const EOL = null;

/**
 * csv.reader(text) with the excel dialect (delimiter ",", quotechar '"', doublequote,
 * strict off), on a file opened with newline="": the file is split into lines at "\r\n",
 * "\r" or "\n" (kept), and each line runs through _csv.c's state machine followed by its
 * end-of-line. A record ends when a line leaves the machine at the start of a record, so a
 * quoted field can hold line breaks. A blank line is the record [] (DictReader skips it).
 * Returns the records as arrays of strings.
 */
export function csvRows(text, fieldSizeLimit = FIELD_SIZE_LIMIT) {
  const rows = [];
  let fields = [];
  let field = [];
  let fieldLen = 0;
  let state = START_RECORD;

  const save = () => {
    fields.push(field.join(''));
    field = [];
    fieldLen = 0;
  };
  const add = c => {
    if (fieldLen >= fieldSizeLimit) throw new CsvError(`field larger than field limit (${fieldSizeLimit})`);
    field.push(c);
    fieldLen++;
  };
  const step = c => {
    switch (state) {
      case START_RECORD:
        if (c === EOL) return; // empty line: the record []
        if (c === '\n' || c === '\r') {
          state = EAT_CRNL;
          return;
        }
        state = START_FIELD;
      // falls through: a normal character starts a field
      case START_FIELD:
        if (c === '\n' || c === '\r' || c === EOL) {
          save();
          state = c === EOL ? START_RECORD : EAT_CRNL;
        } else if (c === '"') {
          state = IN_QUOTED_FIELD;
        } else if (c === ',') {
          save();
        } else {
          add(c);
          state = IN_FIELD;
        }
        return;
      case IN_FIELD:
        if (c === '\n' || c === '\r' || c === EOL) {
          save();
          state = c === EOL ? START_RECORD : EAT_CRNL;
        } else if (c === ',') {
          save();
          state = START_FIELD;
        } else {
          add(c);
        }
        return;
      case IN_QUOTED_FIELD:
        if (c === EOL) return;
        if (c === '"') state = QUOTE_IN_QUOTED_FIELD;
        else add(c);
        return;
      case QUOTE_IN_QUOTED_FIELD:
        if (c === '"') {
          add(c);
          state = IN_QUOTED_FIELD;
        } else if (c === ',') {
          save();
          state = START_FIELD;
        } else if (c === '\n' || c === '\r' || c === EOL) {
          save();
          state = c === EOL ? START_RECORD : EAT_CRNL;
        } else {
          // not strict: '"ab"c' reads as 'abc'
          add(c);
          state = IN_FIELD;
        }
        return;
      case EAT_CRNL:
        if (c === '\n' || c === '\r') return;
        if (c === EOL) {
          state = START_RECORD;
          return;
        }
        // cannot happen: a line ends at its first \r or \n
        throw new CsvError("new-line character seen in unquoted field - do you need to open the file with newline=''?");
      default:
        throw new Error('csv: bad state');
    }
  };

  const n = text.length;
  let pos = 0;
  while (pos < n) {
    let end = pos;
    while (end < n && text.charCodeAt(end) !== 10 && text.charCodeAt(end) !== 13) end++;
    if (end < n) end += text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10 ? 2 : 1;
    // Python counts characters by code point: a surrogate pair is one character
    for (let k = pos; k < end; k++) {
      const u = text.charCodeAt(k);
      if (u >= 0xd800 && u <= 0xdbff && k + 1 < end) {
        const v = text.charCodeAt(k + 1);
        if (v >= 0xdc00 && v <= 0xdfff) {
          step(text.slice(k, k + 2));
          k++;
          continue;
        }
      }
      step(text[k]);
    }
    step(EOL);
    pos = end;
    if (state === START_RECORD) {
      rows.push(fields);
      fields = [];
    }
  }
  // end of input inside a quoted field: that field and its record still count
  if (state !== START_RECORD && (fieldLen !== 0 || state === IN_QUOTED_FIELD)) {
    save();
    rows.push(fields);
  }
  return rows;
}

/**
 * csv.DictReader over the records: the first record is the header (even a blank one), blank
 * records are skipped, and each row is a Map in the header's order. Cells past the header's
 * last column go, as an array, under the key null (DictReader's restkey None); columns the
 * row doesn't reach are null (restval None). A repeated column name keeps its first place and
 * its last value, as a dict does.
 */
export function dictRows(records) {
  if (!records.length) return [];
  const names = records[0];
  const out = [];
  for (const row of records.slice(1)) {
    if (!row.length) continue;
    const d = new Map();
    const n = Math.min(names.length, row.length);
    for (let i = 0; i < n; i++) d.set(names[i], row[i]);
    if (names.length < row.length) d.set(null, row.slice(names.length));
    else if (names.length > row.length) for (const key of names.slice(row.length)) d.set(key, null);
    out.push(d);
  }
  return out;
}

/** The rows of a CSV file as csv.DictReader(open(path, newline="", encoding=encoding))
 * gives them. Throws as Python would: ENOENT for a missing file, UnicodeDecodeError, CsvError. */
export function readCsvDicts(path, encoding) {
  return dictRows(csvRows(readText(path, encoding)));
}
