/**
 * MYOB connection: one logged-in session to MYOB Advanced, and readable errors.
 *
 * Also here, because more than one module needs them and the Python had them from its
 * libraries: an HTTP client that answers like `requests` does (MyobResponse, request,
 * RequestException), and urllib's / json's text formats (urlencode, quote, pyRepr,
 * pyJsonDumps), so what is sent and saved reads the same as before.
 */

import {
  ENTITY,
  MYOB_AUTH_MODE,
  MYOB_BASE_URL,
  MYOB_BRANCH,
  MYOB_CLIENT_ID,
  MYOB_CLIENT_SECRET,
  MYOB_COMPANY,
  MYOB_PASSWORD,
  MYOB_USERNAME,
} from './config.js';
import { pyInt, pyLstrip } from './py.js';

// --------------------------------------------------------------------------
// urllib.parse and json, as Python writes them
// --------------------------------------------------------------------------

/** urllib.parse.quote(s, safe): UTF-8 percent-encoding of everything but letters, digits,
 * "_.-~" and the `safe` characters. */
export function quote(s, safe = '/') {
  const keep = new Set(safe);
  let out = '';
  for (const ch of String(s)) {
    if (/^[A-Za-z0-9_.\-~]$/.test(ch) || keep.has(ch)) {
      out += ch;
    } else {
      for (const b of Buffer.from(ch, 'utf8')) out += '%' + b.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return out;
}

/** urllib.parse.quote_plus: as quote, with spaces as "+". */
export function quote_plus(s, safe = '') {
  return quote(String(s), safe + ' ').replace(/ /g, '+');
}

/** urllib.parse.urlencode({...}): key=value pairs joined by "&", quote_plus'd. An array
 * value gives the key once per item (doseq=True, as requests sends params). */
export function urlencode(params, doseq = false) {
  const parts = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (doseq && Array.isArray(v)) {
      for (const one of v) parts.push(`${quote_plus(k)}=${quote_plus(_str(one))}`);
    } else {
      parts.push(`${quote_plus(k)}=${quote_plus(_str(v))}`);
    }
  }
  return parts.join('&');
}

/** str(x) for the values sent: Python writes True/False/None. */
function _str(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  return String(v);
}

/** repr() of a str (or of None, a bool, a number, a list), as an f-string's {x!r} writes it. */
export function pyRepr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  if (typeof v === 'object') {
    return `{${Object.entries(v).map(([k, x]) => `${pyRepr(k)}: ${pyRepr(x)}`).join(', ')}}`;
  }
  const s = String(v);
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === q) out += '\\' + q;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || (c >= 0x7f && c <= 0xa0) || c === 0xad) out += '\\x' + c.toString(16).padStart(2, '0');
    else if (/^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]$/u.test(ch) && ch !== ' ') {
      out += c <= 0xffff ? '\\u' + c.toString(16).padStart(4, '0') : '\\U' + c.toString(16).padStart(8, '0');
    } else out += ch;
  }
  return out + q;
}

/** json.dumps(obj, indent=..., sort_keys=..., separators=...) with ensure_ascii, as Python
 * writes the data/*.json files and Flask its answers: everything past "~" as \uXXXX. */
export function pyJsonDumps(obj, { indent = null, sort_keys = false } = {}) {
  const sorted = sort_keys ? _sortKeys(obj) : obj;
  const text = indent === null ? JSON.stringify(sorted) : JSON.stringify(sorted, null, indent);
  return (text ?? 'null').replace(/[\u007f-￿]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

function _sortKeys(v) {
  if (Array.isArray(v)) return v.map(_sortKeys);
  if (v && typeof v === 'object' && !(v instanceof Date) && typeof v.toJSON !== 'function') {
    const out = {};
    for (const k of Object.keys(v).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) out[k] = _sortKeys(v[k]);
    return out;
  }
  return v;
}

// --------------------------------------------------------------------------
// HTTP, answering as `requests` did
// --------------------------------------------------------------------------

/** requests.RequestException: the request could not be made or answered (no connection,
 * a timeout, or raise_for_status() on an error answer). Python's was an OSError. */
export class RequestException extends Error {
  constructor(message, response = null) {
    super(message);
    this.name = 'RequestException';
    this.response = response;
  }
}
export class ConnectionError extends RequestException {}
export class Timeout extends RequestException {}
export class HTTPError extends RequestException {}

/** What a call answered, read whole: requests.Response's names. */
export class MyobResponse {
  constructor(status_code, text, headers, url = '', reason = '') {
    this.status_code = status_code;
    this.text = text;
    this.headers = headers; // a Headers: .get(name) is case-insensitive, null when missing
    this.url = url;
    this.reason = reason;
  }

  get ok() {
    return this.status_code < 400;
  }

  /** The answer as JSON; throws (SyntaxError) when it isn't. */
  json() {
    return JSON.parse(this.text);
  }

  raise_for_status() {
    let msg = '';
    if (this.status_code >= 400 && this.status_code < 500) {
      msg = `${this.status_code} Client Error: ${this.reason} for url: ${this.url}`;
    } else if (this.status_code >= 500 && this.status_code < 600) {
      msg = `${this.status_code} Server Error: ${this.reason} for url: ${this.url}`;
    }
    if (msg) throw new HTTPError(msg, this);
  }
}

/** One HTTP request, as requests.request(method, url, params=, data=, json=, headers=,
 * timeout=, allow_redirects=) made it. `timeout` (seconds) is how long the server may stay
 * silent (connecting, or between parts of the answer), as requests' timeout is, not a limit
 * on the whole download. `cookies`: a Map kept between calls (requests.Session's jar). */
export async function request(method, url, opts = {}) {
  const { params, data, json, timeout = null, allow_redirects = true, cookies = null } = opts;
  const headers = { ...(opts.headers || {}) };
  if (params && Object.keys(params).length) {
    const qs = urlencode(params, true);
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  }
  let body;
  const has = name => Object.keys(headers).some(k => k.toLowerCase() === name);
  if (data !== undefined && data !== null) {
    body = typeof data === 'string' || data instanceof Uint8Array ? data : urlencode(data, true);
    if (typeof data === 'object' && !(data instanceof Uint8Array) && !has('content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
  } else if (json !== undefined) {
    body = JSON.stringify(json);
    if (!has('content-type')) headers['Content-Type'] = 'application/json';
  }
  if (cookies && cookies.size && !has('cookie')) {
    headers.Cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  const controller = new AbortController();
  let timer = null;
  let timedOut = false;
  const arm = () => {
    if (!timeout) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout * 1000);
  };
  const host = (() => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  })();
  arm();
  try {
    const r = await fetch(url, {
      method: method.toUpperCase(),
      headers,
      body,
      redirect: allow_redirects ? 'follow' : 'manual',
      signal: controller.signal,
    });
    arm();
    if (cookies) _keepCookies(cookies, r.headers);
    const chunks = [];
    if (r.body) {
      for await (const chunk of r.body) {
        chunks.push(chunk);
        arm();
      }
    }
    const text = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
    return new MyobResponse(r.status, text, r.headers, r.url || url, r.statusText || '');
  } catch (exc) {
    if (exc instanceof RequestException) throw exc;
    if (timedOut) throw new Timeout(`${host}: Read timed out. (read timeout=${timeout})`);
    const cause = exc && exc.cause;
    const why = (cause && (cause.message || cause.code)) || (exc && exc.message) || String(exc);
    throw new ConnectionError(`${host}: ${why}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Keep the cookies an answer sets (and drop the ones it ends), as requests.Session does. */
function _keepCookies(jar, headers) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  for (const line of list) {
    const [pair, ...attrs] = line.split(';');
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    let gone = false;
    for (const a of attrs) {
      const [k, v = ''] = a.split('=');
      const key = k.trim().toLowerCase();
      if (key === 'max-age' && Number(v.trim()) <= 0) gone = true;
      if (key === 'expires') {
        const when = Date.parse(v.trim());
        if (!Number.isNaN(when) && when <= Date.now()) gone = true;
      }
    }
    if (gone) jar.delete(name);
    else jar.set(name, value);
  }
}

// --------------------------------------------------------------------------
// MYOB
// --------------------------------------------------------------------------

/** Holds one logged-in session to MYOB Advanced. */
export class Myob {
  constructor() {
    this.cookies = new Map(); // requests.Session's cookie jar (cookie login)
    this.token = null;
    this.token_expires = 0;
    this._lock = Promise.resolve(); // one login or logout at a time
  }

  /** Run `fn` holding the lock (threading.Lock: one at a time, in turn). */
  async _locked(fn) {
    const before = this._lock;
    let release;
    this._lock = new Promise(resolve => (release = resolve));
    try {
      await before;
      return await fn();
    } finally {
      release();
    }
  }

  // -- oauth (client + user credentials) ---------------------------------
  async _get_token() {
    // MYOB shows the client ID as "<id>@<company>"; accept it with or without the suffix.
    let client_id = MYOB_CLIENT_ID;
    if (MYOB_COMPANY && !client_id.includes('@')) client_id = `${client_id}@${MYOB_COMPANY}`;
    const r = await request('POST', `${MYOB_BASE_URL}/identity/connect/token`, {
      data: {
        grant_type: 'password',
        client_id,
        client_secret: MYOB_CLIENT_SECRET,
        username: MYOB_USERNAME,
        password: MYOB_PASSWORD,
        scope: 'api',
      },
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 60,
      cookies: this.cookies,
    });
    r.raise_for_status();
    const data = r.json();
    if (!data || typeof data !== 'object' || !('access_token' in data)) throw new Error("'access_token'");
    this.token = data.access_token;
    const expires = 'expires_in' in data ? pyInt(data.expires_in) : 3600;
    if (expires === null) throw new Error(`invalid literal for int() with base 10: ${pyRepr(data.expires_in)}`);
    this.token_expires = Date.now() / 1000 + expires - 60;
  }

  // -- cookie login (username / password / company) -----------------------
  async _cookie_login() {
    const body = { name: MYOB_USERNAME, password: MYOB_PASSWORD };
    if (MYOB_COMPANY) body.company = MYOB_COMPANY;
    if (MYOB_BRANCH) body.branch = MYOB_BRANCH;
    const r = await request('POST', `${MYOB_BASE_URL}/entity/auth/login`, {
      json: body,
      timeout: 60,
      cookies: this.cookies,
    });
    r.raise_for_status();
    this.token_expires = Date.now() / 1000 + 20 * 60;
  }

  async connect(force = false) {
    return this._locked(async () => {
      if (!force && Date.now() / 1000 < this.token_expires) return;
      // MYOB allows each user only a few API logins at once, so the old session is
      // ended before a new one starts.
      await this._end_session();
      if (MYOB_AUTH_MODE === 'oauth') await this._get_token();
      else await this._cookie_login();
    });
  }

  async _end_session() {
    if (!this.token_expires) return;
    try {
      const headers = MYOB_AUTH_MODE === 'oauth' && this.token ? { Authorization: `Bearer ${this.token}` } : {};
      await request('POST', `${MYOB_BASE_URL}/entity/auth/logout`, { headers, timeout: 15, cookies: this.cookies });
    } catch {
      // nothing to do: the login runs out by itself
    }
    this.token = null;
    this.token_expires = 0;
  }

  /** Give the API login back to MYOB (called when the app closes). */
  async logout() {
    return this._locked(() => this._end_session());
  }

  /** A call to MYOB's API: `path` under the entity endpoint (or a whole address). `opts`
   * are requests' keyword arguments: {params, json, data, headers, timeout}. */
  async call(method, path, retry = true, opts = {}) {
    await this.connect();
    const headers = opts.headers || {};
    headers.Accept = 'application/json';
    if (MYOB_AUTH_MODE === 'oauth') headers.Authorization = `Bearer ${this.token}`;
    const url = path.startsWith('http') ? path : `${ENTITY}/${pyLstrip(path, '/')}`;
    const r = await request(method, url, { ...opts, headers, timeout: opts.timeout ?? 180, cookies: this.cookies });
    if ((r.status_code === 401 || r.status_code === 403) && retry) {
      await this.connect(true);
      return this.call(method, path, false, { ...opts, headers });
    }
    return r;
  }
}

export const myob = new Myob();

// Give the MYOB API login back when the app closes (Python's atexit): on Ctrl+C, on the
// host stopping the service (SIGTERM), on the window closing, and at a normal end.
let _closing = false;
async function _atexit(code) {
  if (_closing) return;
  _closing = true;
  try {
    await myob.logout();
  } finally {
    process.exit(code);
  }
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(signal, () => _atexit(signal === 'SIGINT' ? 130 : 0));
  } catch {
    // a signal this platform doesn't have
  }
}
process.on('beforeExit', () => {
  if (myob.token_expires && !_closing) {
    _closing = true;
    myob.logout().catch(() => {});
  }
});

/** Turn a MYOB error response into something readable: the message plus every field
 * MYOB flagged, on the record itself and on each of its lines. */
export function myob_error(r) {
  const fallback = () => _cut(r.text, 400) || `HTTP ${r.status_code}`;
  let data;
  try {
    data = r.json();
  } catch {
    return fallback();
  }
  if (!_isDict(data)) return fallback();
  const parts = [];
  const msg = data.exceptionMessage || data.message || '';
  if (msg) parts.push(String(msg));
  for (const [k, v] of Object.entries(_isDict(data.modelState) ? data.modelState : {})) {
    parts.push(`${k}: ${(Array.isArray(v) ? v : [...String(v)]).join(', ')}`);
  }
  // A rejected record comes back with "error" set on the offending fields and lines.
  for (const [k, v] of Object.entries(data)) {
    if (_isDict(v) && _truthy(v.error)) parts.push(`${k}: ${v.error}`);
  }
  const details = Array.isArray(data.Details) ? data.Details : [];
  details.forEach((line, i) => {
    if (!_isDict(line)) return;
    const errs = _truthy(line.error) ? [line.error] : [];
    for (const [k, v] of Object.entries(line)) {
      if (_isDict(v) && _truthy(v.error)) errs.push(`${k}: ${v.error}`);
    }
    if (errs.length) {
      const code = (_isDict(line.InventoryID) ? line.InventoryID.value : null) || '?';
      parts.push(`line ${i + 1} (${code}): ` + errs.join('; '));
    }
  });
  if (!parts.length && _truthy(data.error)) parts.push(String(data.error));
  return parts.join(' | ') || fallback();
}

const _isDict = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const _truthy = v => !(v === null || v === undefined || v === false || v === 0 || v === ''
  || (Array.isArray(v) && !v.length) || (_isDict(v) && !Object.keys(v).length));
/** s[:n], counted in characters as Python does. */
const _cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');
