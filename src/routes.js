/**
 * HTTP API used by the React frontend, plus serving the built frontend itself.
 *
 * On node:http with no framework: `app(req, res)` answers each request the way the Flask
 * app did (its routing, its JSON, its error pages, its file sending), so the page cannot
 * tell the two apart.
 */

import fs from 'node:fs';
import path from 'node:path';

import * as mailbox from './mailbox.js';
import * as quotes from './quotes.js';
import * as signin from './signin.js';
import * as store from './store.js';
import {
  FRONTEND_DIST,
  FRONTEND_ORIGINS,
  fresh,
  MYOB_AUTH_MODE,
  MYOB_BASE_URL,
  MYOB_BRANCH,
  MYOB_CLIENT_ID,
  MYOB_CLIENT_SECRET,
  MYOB_PASSWORD,
  MYOB_USERNAME,
  MYOB_WAREHOUSE,
  QUOTE_ORDER_TYPE,
} from './config.js';
import { find_customers } from './customers.js';
import { myob, myob_error, pyJsonDumps, quote, RequestException, urlencode } from './myob.js';
import { refit } from './quoting.js';
import { UnreadableDocument } from './reader.js';
import { floatStr, isoNow, pyRstrip, pyStrip } from './py.js';

export const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Quote Bridge</title>
<body style="font-family:system-ui,sans-serif;max-width:620px;margin:10vh auto;padding:0 20px;line-height:1.5">
<h2>The frontend has not been built yet</h2>
<p>In the <code>frontend</code> folder run <code>npm install</code> and then <code>npm run build</code>,
and reload this page. (<code>run.bat</code> does this for you.)</p>
<p>Or run <code>npm run dev</code> there and open
<a href="http://127.0.0.1:3435">http://127.0.0.1:3435</a>.</p>
</body>`;

export const SIGN_IN_EXPIRED = `<!doctype html><meta charset="utf-8"><title>Quote Bridge</title>
<body style="font-family:system-ui,sans-serif;max-width:620px;margin:10vh auto;padding:0 20px;line-height:1.5">
<h2>This sign-in has run out</h2>
<p>It was started too long ago, used already, or the backend restarted in between.
Go back to the Quote Bridge page and press <b>Connect Google</b> or <b>Connect Microsoft</b> again.</p>
</body>`;

// --------------------------------------------------------------------------
// Answers, as Flask makes them
// --------------------------------------------------------------------------

/** One answer: status, headers in order ([name, value], a name may repeat), and a body (a
 * Buffer, or a part of a file to stream). */
export class Response {
  constructor(body = '', status = 200, headers = []) {
    this.status = status;
    this.headers = headers;
    this.body = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
    this.file = null; // {path, start, length}
  }

  get(name) {
    const h = this.headers.find(([k]) => k.toLowerCase() === name.toLowerCase());
    return h ? h[1] : null;
  }

  set(name, value) {
    this.remove(name);
    this.headers.push([name, value]);
  }

  add(name, value) {
    this.headers.push([name, value]);
  }

  remove(name) {
    this.headers = this.headers.filter(([k]) => k.toLowerCase() !== name.toLowerCase());
  }
}

/** flask.jsonify: sorted keys, ASCII only, compact, a newline at the end. */
export function jsonify(obj, status = 200) {
  return new Response(pyJsonDumps(obj, { sort_keys: true }) + '\n', status, [['Content-Type', 'application/json']]);
}

/** A page of HTML (a view returning a str). */
function html(text, status = 200) {
  return new Response(text, status, [['Content-Type', 'text/html; charset=utf-8']]);
}

const _ERRORS = {
  400: ['Bad Request', 'The browser (or proxy) sent a request that this server could not understand.'],
  404: ['Not Found', 'The requested URL was not found on the server. If you entered the URL manually please check your spelling and try again.'],
  405: ['Method Not Allowed', 'The method is not allowed for the requested URL.'],
  412: ['Precondition Failed', 'The precondition on the request for the URL failed positive evaluation.'],
  416: ['Requested Range Not Satisfiable', 'The server cannot provide the requested range.'],
  500: ['Internal Server Error', 'The server encountered an internal error and was unable to complete your request. Either the server is overloaded or there is an error in the application.'],
};

/** werkzeug's HTTPException: its own HTML page. */
export class HTTPException extends Error {
  constructor(code, headers = []) {
    super(`${code} ${_ERRORS[code][0]}`);
    this.code = code;
    this.headers = headers;
  }

  response() {
    const [name, description] = _ERRORS[this.code];
    const r = html(`<!doctype html>\n<html lang=en>\n<title>${this.code} ${name}</title>\n`
      + `<h1>${name}</h1>\n<p>${description}</p>\n`, this.code);
    for (const [k, v] of this.headers) r.add(k, v);
    return r;
  }
}

/** markupsafe.escape */
function _escape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&#34;').replace(/'/g, '&#39;');
}

/** flask.redirect (302), with the Location written as werkzeug writes it (iri_to_uri). */
export function redirect(location, code = 302) {
  const shown = _escape(location);
  return new Response('<!doctype html>\n<html lang=en>\n<title>Redirecting...</title>\n<h1>Redirecting...</h1>\n'
    + '<p>You should be redirected automatically to the target URL: '
    + `<a href="${shown}">${shown}</a>. If not, click the link.\n`, code,
  [['Content-Type', 'text/html; charset=utf-8'], ['Location', iri_to_uri(location)]]);
}

/** werkzeug.urls.iri_to_uri: everything unsafe in the path, query and fragment quoted. */
export function iri_to_uri(iri) {
  const parts = urlsplit(iri);
  const p = quote(parts.path, "%!$&'()*+,/:;=@");
  const q = quote(parts.query, "%!$&'()*+,/:;=?@");
  const f = quote(parts.fragment, "%!#$&'()*+,/:;=?@");
  let netloc = parts.netloc;
  if (netloc) {
    // the host in punycode, the rest kept
    const at = netloc.lastIndexOf('@');
    const auth = at >= 0 ? netloc.slice(0, at + 1) : '';
    let host = at >= 0 ? netloc.slice(at + 1) : netloc;
    const port = /:(\d*)$/.exec(host);
    const hostname = port && !host.endsWith(']') ? host.slice(0, port.index) : host;
    let ascii = hostname;
    try {
      if (/[^\x00-\x7f]/.test(hostname)) ascii = new URL(`http://${hostname}`).hostname;
    } catch {
      ascii = hostname;
    }
    host = ascii.toLowerCase() + (port && !host.endsWith(']') ? port[0] : '');
    netloc = (auth ? quote(auth.slice(0, -1), "%!$&'()*+,;=:") + '@' : '') + host;
  }
  return urlunsplit({ scheme: parts.scheme, netloc, path: p, query: q, fragment: f });
}

// --------------------------------------------------------------------------
// urllib.parse.urlsplit
// --------------------------------------------------------------------------

const _SCHEME_CHARS = /^[A-Za-z0-9+\-.]$/;

/** urllib.parse.urlsplit: {scheme, netloc, path, query, fragment}. Throws (ValueError) on
 * an unbalanced [ ] in the address, as Python does. */
export function urlsplit(url) {
  let s = String(url).replace(/^[\x00-\x20]+/, '').replace(/[\t\r\n]/g, '');
  let scheme = '';
  let netloc = '';
  let query = '';
  let fragment = '';
  const i = s.indexOf(':');
  if (i > 0 && /^[A-Za-z]$/.test(s[0]) && [...s.slice(0, i)].every(c => _SCHEME_CHARS.test(c))) {
    scheme = s.slice(0, i).toLowerCase();
    s = s.slice(i + 1);
  }
  if (s.slice(0, 2) === '//') {
    let delim = s.length;
    for (const c of '/?#') {
      const w = s.indexOf(c, 2);
      if (w >= 0) delim = Math.min(delim, w);
    }
    netloc = s.slice(2, delim);
    s = s.slice(delim);
    if ((netloc.includes('[') && !netloc.includes(']')) || (netloc.includes(']') && !netloc.includes('['))) {
      throw new Error('Invalid IPv6 URL');
    }
  }
  const hash = s.indexOf('#');
  if (hash >= 0) {
    fragment = s.slice(hash + 1);
    s = s.slice(0, hash);
  }
  const q = s.indexOf('?');
  if (q >= 0) {
    query = s.slice(q + 1);
    s = s.slice(0, q);
  }
  return { scheme, netloc, path: s, query, fragment };
}

function urlunsplit({ scheme, netloc, path: p, query, fragment }) {
  let url = p;
  if (netloc || (scheme && ['http', 'https', 'ftp', 'file', 'ws', 'wss'].includes(scheme) && url.slice(0, 2) !== '//')) {
    if (url && url[0] !== '/') url = '/' + url;
    url = '//' + (netloc || '') + url;
  }
  if (scheme) url = scheme + ':' + url;
  if (query) url += '?' + query;
  if (fragment) url += '#' + fragment;
  return url;
}

// --------------------------------------------------------------------------
// The request, as Flask's `request` reads it
// --------------------------------------------------------------------------

/** %XX decoded to UTF-8 (bad sequences replaced), as werkzeug decodes the path. */
function _unquote(s, plus = false) {
  const text = plus ? s.replace(/\+/g, ' ') : s;
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '%' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const cp = text.codePointAt(i);
      if (cp > 0xffff) i++;
      bytes.push(...Buffer.from(String.fromCodePoint(cp), 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

export class Request {
  constructor(req, body) {
    this.method = req.method;
    this.headers = req.headers; // lower-case names
    this.raw_url = req.url || '/';
    const q = this.raw_url.indexOf('?');
    this.path = _unquote(q >= 0 ? this.raw_url.slice(0, q) : this.raw_url);
    this.query_string = q >= 0 ? this.raw_url.slice(q + 1) : '';
    this.body = body;
    this.local = req.socket ? `${req.socket.localAddress}:${req.socket.localPort}` : 'localhost';
    this.scheme = req.socket && req.socket.encrypted ? 'https' : 'http';
    this._json = undefined;
  }

  header(name) {
    const v = this.headers[name.toLowerCase()];
    return Array.isArray(v) ? v.join(', ') : v ?? null;
  }

  /** request.args.get(name): the first value, or null. */
  arg(name) {
    for (const part of this.query_string.split('&')) {
      if (!part) continue;
      const at = part.indexOf('=');
      const k = _unquote(at >= 0 ? part.slice(0, at) : part, true);
      if (k === name) return _unquote(at >= 0 ? part.slice(at + 1) : '', true);
    }
    return null;
  }

  /** request.host: the Host header, without the default port. */
  get host() {
    let host = this.header('host') ?? this.local;
    if (this.scheme === 'http' && host.endsWith(':80')) host = host.slice(0, -3);
    else if (this.scheme === 'https' && host.endsWith(':443')) host = host.slice(0, -4);
    return host;
  }

  get mimetype() {
    return (this.header('content-type') || '').split(';')[0].trim().toLowerCase();
  }

  /** request.is_json */
  get is_json() {
    const mt = this.mimetype;
    return mt === 'application/json' || (mt.startsWith('application/') && mt.endsWith('+json'));
  }

  /** request.get_json(force=, silent=): null when silent and it isn't JSON; a 400 page when
   * forced and it isn't. */
  get_json({ force = false, silent = false } = {}) {
    if (!force && !this.is_json) return null;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(this.body);
      return JSON.parse(text);
    } catch {
      if (silent) return null;
      throw new HTTPException(400);
    }
  }

  /** request.files.get(name): the first uploaded file of that field ({filename, data}), or
   * null; a file sent with no name counts as none (werkzeug's FileStorage is false then). */
  async file(name) {
    if (this.mimetype !== 'multipart/form-data') return null;
    let form;
    try {
      form = await new globalThis.Request('http://localhost/', {
        method: 'POST', headers: { 'content-type': this.header('content-type') }, body: this.body,
      }).formData();
    } catch {
      return null;
    }
    const f = form.getAll(name).find(v => typeof v !== 'string');
    if (!f || !f.name) return null;
    return { filename: f.name, data: Buffer.from(await f.arrayBuffer()) };
  }
}

// --------------------------------------------------------------------------
// Letting the page in when it is served from somewhere else
// --------------------------------------------------------------------------
// Nothing is added when FRONTEND_ORIGINS is empty, which is the local case: the vite proxy
// and this server both serve the page on this same origin, so the browser never asks.
// Only an address that was configured is echoed back, never whatever the caller claims,
// so this does not open the API up to any other site. The JSON posts are preflighted by
// the browser first; the OPTIONS answers come through here for the headers too.

function allow_page_origin(request, response) {
  const origin = pyRstrip(request.header('origin') || '', '/');
  if (origin && FRONTEND_ORIGINS.includes(origin)) {
    response.set('Access-Control-Allow-Origin', origin);
    response.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.set('Access-Control-Allow-Headers', 'Content-Type');
    response.set('Access-Control-Max-Age', '86400');
  }
  // Caches must keep the answers apart by origin even when it was not allowed.
  response.add('Vary', 'Origin');
  return response;
}

// --------------------------------------------------------------------------
// Sending files, as werkzeug's send_file does
// --------------------------------------------------------------------------

const _TYPES = {
  '.html': 'text/html', '.htm': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/vnd.microsoft.icon', '.webp': 'image/webp', '.txt': 'text/plain', '.pdf': 'application/pdf',
  '.xml': 'text/xml', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
};

/** werkzeug's get_content_type: a charset for text. */
function _content_type(mimetype) {
  const withCharset = mimetype.startsWith('text/') || mimetype.endsWith('+xml') || [
    'application/ecmascript', 'application/javascript', 'application/sql', 'application/xml',
    'application/xml-dtd', 'application/xml-external-parsed-entity'].includes(mimetype);
  return withCharset ? `${mimetype}; charset=utf-8` : mimetype;
}

/** zlib.adler32 */
function _adler32(buf) {
  let a = 1;
  let b = 0;
  for (const byte of buf) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** os.stat(path).st_mtime as Python gives it (seconds, a float). */
function _mtime(file) {
  const st = fs.statSync(file, { bigint: true });
  const sec = st.mtimeNs / 1000000000n;
  const nsec = st.mtimeNs % 1000000000n;
  return [Number(sec) + Number(nsec) * 1e-9, Number(st.size)];
}

/** RFC 1123 date of a time in seconds (whole seconds, as HTTP has them). */
function _http_date(seconds) {
  return new Date(Math.floor(seconds) * 1000).toUTCString();
}

/** The etags in an If-None-Match / If-Match header: [list, star]. */
function _parse_etags(value) {
  if (!value) return null;
  const tags = [];
  let star = false;
  const re = /\s*(?:(W\/)?"([^"]*)"|(\*)|([^,\s]+))\s*,?/g;
  let m;
  while ((m = re.exec(value)) && m[0]) {
    if (m[3]) star = true;
    else tags.push({ weak: Boolean(m[1]), tag: m[2] ?? m[4] });
  }
  return { tags, star };
}

/** werkzeug's is_resource_modified (ignoring If-Range unless asked). */
function _is_modified(request, etag, last_modified, ignore_if_range = true) {
  let unmodified = false;
  let ifRangeEtag = null;
  let modifiedSince = null;
  const range = request.header('range');
  if (!ignore_if_range && range !== null) {
    const ir = request.header('if-range');
    if (ir) {
      const date = Date.parse(ir);
      if (!ir.trim().startsWith('"') && !ir.trim().startsWith('W/') && !Number.isNaN(date)) modifiedSince = date / 1000;
      else ifRangeEtag = ir.trim();
    }
  }
  if (modifiedSince === null && ifRangeEtag === null) {
    const ims = request.header('if-modified-since');
    if (ims && !Number.isNaN(Date.parse(ims))) modifiedSince = Date.parse(ims) / 1000;
  }
  if (modifiedSince !== null && last_modified !== null && Math.floor(last_modified) <= modifiedSince) unmodified = true;
  if (etag) {
    if (ifRangeEtag !== null) {
      const parsed = _parse_etags(ifRangeEtag);
      unmodified = Boolean(parsed && (parsed.star || parsed.tags.some(t => !t.weak && t.tag === etag)));
    } else {
      const inm = _parse_etags(request.header('if-none-match'));
      if (inm && (inm.star || inm.tags.length)) unmodified = inm.star || inm.tags.some(t => t.tag === etag);
      const im = _parse_etags(request.header('if-match'));
      if (im && (im.star || im.tags.length)) unmodified = !(im.star || im.tags.some(t => !t.weak && t.tag === etag));
    }
  }
  return !unmodified;
}

/** werkzeug.utils.send_file(path, mimetype=, download_name=) with Flask's settings:
 * conditional (ETag, Last-Modified, 304, ranges), Cache-Control: no-cache. `shown_path` is
 * the path as werkzeug saw it (its ETag is made from it). */
function send_file(request, file, { mimetype = null, download_name = null, shown_path = file } = {}) {
  const [mtime, size] = _mtime(file);
  const name = download_name ?? path.basename(file);
  const type = mimetype || _TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
  const r = new Response(Buffer.alloc(0), 200, [['Content-Type', _content_type(type)]]);
  // werkzeug names every file it sends (the file's own name when no other is given)
  let disposition;
  if (/^[\x00-\x7f]*$/.test(name)) {
    disposition = `inline; filename=${_quote_header_value(name)}`;
  } else {
    const simple = name.normalize('NFKD').replace(/[^\x00-\x7f]/g, '');
    disposition = `inline; filename=${_quote_header_value(simple)}; filename*=UTF-8''${quote(name, '!#$&+-.^_`|~')}`;
  }
  r.set('Content-Disposition', disposition);
  r.set('Content-Length', String(size));
  r.set('Last-Modified', _http_date(mtime));
  r.set('Cache-Control', 'no-cache');
  const etag = `${floatStr(mtime)}-${size}-${_adler32(Buffer.from(shown_path, 'utf8'))}`;
  r.set('ETag', `"${etag}"`);
  r.file = { path: file, start: 0, length: size };
  // make_conditional(accept_ranges=True, complete_length=size)
  if (request.method === 'GET' || request.method === 'HEAD') {
    r.set('Accept-Ranges', 'bytes');
    let is206 = false;
    const range = request.header('range');
    if (size && range !== null && (request.header('if-range') === null || !_is_modified(request, etag, mtime, false))) {
      const m = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(range);
      let start = null;
      let stop = null;
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          stop = m[2] ? Number(m[2]) + 1 : size;
          if (m[2] && stop <= start) start = null;
        } else {
          start = Math.max(0, size - Number(m[2]));
          stop = size;
        }
      }
      if (start === null || start >= size) {
        throw new HTTPException(416, [['Content-Range', `bytes */${size}`]]);
      }
      stop = Math.min(stop, size);
      r.status = 206;
      r.set('Content-Length', String(stop - start));
      r.set('Content-Range', `bytes ${start}-${stop - 1}/${size}`);
      r.file = { path: file, start, length: stop - start };
      is206 = true;
    }
    if (!is206 && !_is_modified(request, etag, mtime)) {
      const im = _parse_etags(request.header('if-match'));
      r.status = im && (im.star || im.tags.length) ? 412 : 304;
      // werkzeug drops the entity headers from a 304
      for (const h of ['Content-Type', 'Content-Length', 'Last-Modified', 'Content-Range']) r.remove(h);
      r.file = null;
    }
  }
  return r;
}

/** werkzeug's quote_header_value: bare when it is a token, else in quotes. */
function _quote_header_value(value) {
  if (!value) return '""';
  if (/^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** werkzeug's safe_join for one path: null when it would leave the folder. */
function _safe_join(directory, filename) {
  let name = filename;
  if (name !== '') name = _normpath(name);
  if ((process.platform === 'win32' && name.includes('\\')) || path.isAbsolute(name) || name.startsWith('/')
    || name === '..' || name.startsWith('../')) {
    return null;
  }
  return `${directory}/${name}`;
}

/** posixpath.normpath */
function _normpath(p) {
  if (p === '') return '.';
  const initial = p.startsWith('/') ? (p.startsWith('//') && !p.startsWith('///') ? 2 : 1) : 0;
  const out = [];
  for (const comp of p.split('/')) {
    if (comp === '' || comp === '.') continue;
    if (comp !== '..' || (!initial && !out.length) || (out.length && out.at(-1) === '..')) out.push(comp);
    else if (out.length) out.pop();
  }
  const s = '/'.repeat(initial) + out.join('/');
  return s || '.';
}

function _isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** flask.send_from_directory */
function send_from_directory(request, directory, filename) {
  const joined = _safe_join(directory, filename);
  if (joined === null || !_isFile(joined)) throw new HTTPException(404);
  return send_file(request, joined, { shown_path: joined });
}

// --------------------------------------------------------------------------
// Routes
// --------------------------------------------------------------------------

/** The built React app (frontend/build): its files as they are, and index.html for the page
 * itself. */
function index(request, { path: page }) {
  if (page && _isFile(path.resolve(FRONTEND_DIST, page))) return send_from_directory(request, FRONTEND_DIST, page);
  if (_isFile(path.join(FRONTEND_DIST, 'index.html'))) return send_from_directory(request, FRONTEND_DIST, 'index.html');
  return html(NOT_BUILT, 503);
}

function status() {
  const missing = Object.entries({
    MYOB_BASE_URL,
    MYOB_USERNAME,
    MYOB_PASSWORD,
  }).filter(([, v]) => !v).map(([k]) => k);
  if (MYOB_AUTH_MODE === 'oauth' && !(MYOB_CLIENT_ID && MYOB_CLIENT_SECRET)) missing.push('MYOB_CLIENT_ID / MYOB_CLIENT_SECRET');
  return jsonify({
    missing,
    items: store._items.length,
    branch: MYOB_BRANCH,
    warehouse: MYOB_WAREHOUSE,
    order_type: QUOTE_ORDER_TYPE,
    sync: store._sync_state,
    // So a page that is being blocked can show which address this backend actually lets
    // in, instead of it being a guess. Empty means same-origin only, which is right
    // locally and wrong once the page is hosted apart.
    allowed_origins: FRONTEND_ORIGINS,
    // Quotes made from mail (mailbox.js): whether it is on, when it last looked, and how
    // many it has made. Who sent what is in the backend window only.
    mail: mailbox.state(),
    // Setup's mail sign-in: which settings are filled in (never their values), and whether
    // an account is connected (not which)
    signin: Object.fromEntries(Object.entries(signin.PROVIDERS).map(([key, p]) => [
      key, { ...p.setup(), connected: _truthy(signin.account(key)) },
    ])),
  });
}

/** Quotes from mail: whether the mailbox is connected, and what came of each mail (the
 * page's "Quotes from mail" list). */
function mail() {
  return jsonify(mailbox.report());
}

/** The roof report that came with a mail, to look at, or to make its quote by hand. */
function mail_document(request) {
  const found = mailbox.document(request.arg('id') || '');
  if (!found) return jsonify({ error: 'The roof report from that mail is no longer kept here.' }, 404);
  const [file, name] = found;
  return send_file(request, file, { mimetype: 'application/pdf', download_name: name });
}

/** A quote a person made on the page for a mail's roof report: its number goes next to the
 * mail in "Quotes from mail". */
function mail_quoted(request) {
  const body = _or(request.get_json({ silent: true }), {});
  const result = _isDict(_get(body, 'result')) ? body.result : {};
  const row = mailbox.quoted_by_hand(_pyStr(_or(_get(body, 'id'), '')), result);
  if (!row) return jsonify({ error: 'That mail is no longer in the list.' }, 404);
  return jsonify(row);
}

// --------------------------------------------------------------------------
// "Connect Google" / "Connect Microsoft": a mailbox read with the account's own sign-in
// (signin.js)
// --------------------------------------------------------------------------

/** This backend's address as the browser reached it (https on Render, whose proxy passes
 * the request on as http and says so in X-Forwarded-Proto). */
function _own_origin(request) {
  const proto = pyStrip((request.header('x-forwarded-proto') || request.scheme).split(',')[0]);
  return `${proto}://${request.host}`;
}

/** The page to come back to after signing in: only this backend's own address or a
 * FRONTEND_ORIGIN, so the sign-in can't be used to send someone to another site. */
function _back_to(request, url) {
  const parts = urlsplit(_truthy(url) ? _pyStr(url) : '');
  const origin = `${parts.scheme}://${parts.netloc}`.toLowerCase();
  if (['http', 'https'].includes(parts.scheme)
    && [_own_origin(request).toLowerCase(), ...FRONTEND_ORIGINS.map(o => o.toLowerCase())].includes(origin)) {
    return `${parts.scheme}://${parts.netloc}${parts.path || '/'}`;
  }
  return _own_origin(request) + '/';
}

function _with(url, params) {
  return `${url}?${urlencode(params)}`;
}

/** The page's Connect Google / Connect Microsoft button: on to that sign-in page. */
function signin_login(request, { key }) {
  const p = signin.provider(key);
  if (!p) return jsonify({ error: 'There is no such sign-in.' }, 404);
  const back = _back_to(request, request.arg('return_to'));
  if (!p.available()) return redirect(_with(back, { signin_error: `${p.settings} are not in the backend's .env.` }));
  return redirect(signin.login_url(key, _callback_for(back), back));
}

/** Where the sign-in comes back to: the page's own address (http://localhost:3435, the
 * Render page), which is what goes under the app's redirect URIs; the page hands the answer
 * on to /api/signin/callback (RTOQ-Frontend/src/main.jsx). */
function _callback_for(page) {
  const parts = urlsplit(page);
  return fresh('SIGNIN_REDIRECT_URI') || fresh('GOOGLE_REDIRECT_URI') || `${parts.scheme}://${parts.netloc}`;
}

/** Setup's "Check" button: whether the client ID, secret, tenant and redirect address in
 * .env are right, as far as Google or Microsoft say before anyone signs in. */
async function signin_check(request, { key }) {
  const p = signin.provider(key);
  if (!p) return jsonify({ error: 'There is no such sign-in.' }, 404);
  const body = _or(request.get_json({ silent: true }), {});
  const callback = _callback_for(_back_to(request, _get(body, 'page')));
  const checks = await signin.check(key, callback);
  return jsonify({ ...p.setup(), redirect_uri: callback, checks, ok: checks.every(c => _truthy(c.ok)) });
}

/** Google's or Microsoft's answer, handed on by the page it came back to; then back to the
 * page. */
async function signin_callback(request) {
  const started = signin.take_state(request.arg('state'));
  if (!started) return html(SIGN_IN_EXPIRED, 400);
  const [key, callback, back] = started;
  const p = signin.provider(key);
  const error = request.arg('error');
  if (error) {
    const said = ['access_denied', 'consent_required'].includes(error) ? `${p.name} sign-in was cancelled.`
      : `${p.name} said: ${request.arg('error_description') || error}`;
    return redirect(_with(back, { signin_error: [...said.split('\r\n')[0]].slice(0, 400).join('') }));
  }
  let email;
  try {
    email = await signin.connect(key, request.arg('code') || '', callback);
  } catch (exc) {
    if (exc instanceof signin.SignInError) return redirect(_with(back, { signin_error: exc.message }));
    if (exc instanceof RequestException) return redirect(_with(back, { signin_error: `${p.name} can't be reached: ${exc.message}` }));
    throw exc;
  }
  console.log(`  ${p.name}: ${email} connected, its mail is read with its sign-in from now on`);
  mailbox.wake(key);
  return redirect(_with(back, { signed_in: key }));
}

async function signin_disconnect(request, { key }) {
  const p = signin.provider(key);
  if (!p) return jsonify({ error: 'There is no such sign-in.' }, 404);
  // Only a JSON post, which another site's page can't send here without the browser asking
  // first (and being told no): a plain form could otherwise disconnect it.
  if (!request.is_json) return jsonify({ error: 'Send this as JSON.' }, 415);
  const email = signin.account(key);
  await signin.disconnect(key);
  if (_truthy(email)) console.log(`  ${p.name}: ${email} disconnected`);
  mailbox.wake(key);
  return jsonify({ ok: true });
}

async function test_connection() {
  try {
    const r = await myob.call('GET', 'Customer', true, { params: { $top: '1', $select: 'CustomerID' } });
    if (r.status_code !== 200) return jsonify({ ok: false, error: myob_error(r) }, 400);
    return jsonify({ ok: true });
  } catch (exc) {
    return jsonify({ ok: false, error: _str(exc) }, 400);
  }
}

function items_sync(request) {
  if (store._sync_state.running) return jsonify({ ok: false, error: 'Sync already running' }, 409);
  const body = _or(request.get_json({ silent: true }), {});
  const active_only = _truthy(_get(body, 'active_only', true));
  // in the background, as the Python's thread: the page follows it in /api/status
  Promise.resolve()
    .then(() => store.sync_items_from_myob(0, active_only))
    .catch(exc => console.error('Exception in the item sync:', exc));
  return jsonify({ ok: true });
}

function items_search(request) {
  const q = pyStrip(request.arg('q') || '');
  if (!q || !store._catalogue) return jsonify([]);
  return jsonify(store._catalogue.search(q, 30));
}

/** Quantity and unit for a line after a person picks a different item for it (1500 screws
 * are 2 packs of one screw, 15 bags of another). */
function fit(request) {
  const body = _or(request.get_json({ silent: true }), {});
  const code = pyStrip(_pyStr(_or(_get(body, 'code'), '')));
  const item = store._catalogue && code ? store._catalogue.get(code) : null;
  if (!_truthy(item)) return jsonify({ error: "That code isn't in the item catalogue." }, 400);
  return jsonify(refit(_or(_get(body, 'line'), {}), item));
}

async function customers(request) {
  const q = pyStrip(request.arg('q') || '');
  try {
    return jsonify(await find_customers(q));
  } catch (exc) {
    return jsonify({ error: _str(exc) }, 400);
  }
}

async function extract(request) {
  const f = await request.file('file');
  if (!f) return jsonify({ error: 'No file was uploaded.' }, 400);
  const raw = f.data;
  if (raw.length > quotes.MAX_DOCUMENT_BYTES) {
    return jsonify({ error: 'That file is over 30 MB. Split it into smaller PDFs.' }, 400);
  }
  quotes.keep_upload(raw, f.filename);

  try {
    return jsonify(await quotes.read_lines(raw, f.filename));
  } catch (exc) {
    if (exc instanceof UnreadableDocument) return jsonify({ error: _str(exc) }, 400);
    return jsonify({ error: `Could not read that document: ${_str(exc)}` }, 400);
  }
}

async function create_quote(request) {
  const body = request.get_json({ force: true });
  try {
    return jsonify(await quotes.create_quote(body));
  } catch (exc) {
    return jsonify({ error: _str(exc) }, 400);
  }
}

// The address rules, as Flask's url_map had them. <key> is one path segment; the page rule
// is any address except /api/... (so API addresses keep the 404 / 405 pages).
const RULES = [
  ['/api/status', ['GET'], status],
  ['/api/mail', ['GET'], mail],
  ['/api/mail/document', ['GET'], mail_document],
  ['/api/mail/quoted', ['POST'], mail_quoted],
  ['/api/signin/<key>/login', ['GET'], signin_login],
  ['/api/signin/<key>/check', ['POST'], signin_check],
  ['/api/signin/callback', ['GET'], signin_callback],
  ['/api/signin/<key>/disconnect', ['POST'], signin_disconnect],
  ['/api/test-connection', ['POST'], test_connection],
  ['/api/items/sync', ['POST'], items_sync],
  ['/api/items/search', ['GET'], items_search],
  ['/api/fit', ['POST'], fit],
  ['/api/customers', ['GET'], customers],
  ['/api/extract', ['POST'], extract],
  ['/api/quote', ['POST'], create_quote],
].map(([rule, methods, view]) => {
  const names = [];
  const source = rule.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<(\w+)>/g, (m, name) => {
    names.push(name);
    return '([^/]+)';
  });
  return { rule, regex: new RegExp(`^${source}$`), names, methods: _methods(methods), view };
});
const PAGE = { rule: '/<page:path>', methods: _methods(['GET']), view: index };
const PAGE_RX = /^\/((?!api(?:\/|$))[^/].*?)$/;

function _methods(methods) {
  const all = new Set(methods);
  if (all.has('GET')) all.add('HEAD');
  all.add('OPTIONS');
  return all;
}

/** The rule for this address: [rule, arguments], or null. */
function _match(p) {
  for (const r of RULES) {
    const m = r.regex.exec(p);
    if (m) return [r, Object.fromEntries(r.names.map((n, i) => [n, m[i + 1]]))];
  }
  if (p === '/') return [PAGE, { path: '' }];
  const m = PAGE_RX.exec(p);
  return m ? [PAGE, { path: m[1] }] : null;
}

async function _dispatch(request) {
  // werkzeug matches the path without its extra leading slashes (//api/status is /api/status)
  const p = '/' + request.path.replace(/^\/+/, '');
  const found = _match(p);
  if (!found && p.includes('//')) {
    // werkzeug's merge_slashes: /api//status is sent on to /api/status
    const merged = p.replace(/\/{2,}/g, '/');
    const again = _match(merged);
    if (again) {
      const qs = request.query_string ? `?${request.query_string}` : '';
      const target = `${request.scheme}://${request.host}${quote(merged, "/%!$&'()*+,:;=@")}${qs}`;
      return redirect(target, 308);
    }
  }
  if (!found) throw new HTTPException(404);
  const [rule, args] = found;
  const allow = [...rule.methods];
  if (!rule.methods.has(request.method)) throw new HTTPException(405, [['Allow', allow.join(', ')]]);
  if (request.method === 'OPTIONS') {
    // Flask's own answer to OPTIONS: which methods the address takes
    return new Response('', 200, [['Content-Type', 'text/html; charset=utf-8'], ['Allow', allow.join(', ')]]);
  }
  return rule.view(request, args);
}

/** Read the whole request body. */
function _readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** The HTTP API: a node:http request listener. */
export async function app(req, res) {
  let request;
  let response;
  try {
    request = new Request(req, await _readBody(req));
  } catch {
    res.destroy();
    return;
  }
  try {
    response = await _dispatch(request);
  } catch (exc) {
    if (exc instanceof HTTPException) {
      response = exc.response();
    } else {
      // as Flask logged it: [2026-12-15 08:05:52,462] ERROR in app: Exception on /api/... [POST]
      const d = new Date();
      const when = `${isoNow(false, d).replace('T', ' ')},${String(d.getMilliseconds()).padStart(3, '0')}`;
      console.error(`[${when}] ERROR in app: Exception on ${request.path} [${request.method}]\n`
        + `${exc && exc.stack ? exc.stack : exc}`);
      response = new HTTPException(500).response();
    }
  }
  allow_page_origin(request, response);
  _send(req, res, request, response);
}

function _send(req, res, request, response) {
  const headers = [...response.headers];
  const has = name => headers.some(([k]) => k.toLowerCase() === name);
  const noBody = request.method === 'HEAD' || response.status === 304 || response.status === 204
    || (response.status >= 100 && response.status < 200);
  if (!response.file && !has('content-length') && response.status !== 304 && response.status !== 204) {
    headers.push(['Content-Length', String(response.body.length)]);
  }
  res.writeHead(response.status, headers.flat());
  if (noBody) {
    res.end();
  } else if (response.file) {
    const { path: file, start, length } = response.file;
    if (!length) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(file, { start, end: start + length - 1 });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } else {
    res.end(response.body);
  }
}

// -- small Python behaviours ----------------------------------------------

const _isDict = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function _truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** `a or b` */
const _or = (a, b) => (_truthy(a) ? a : b);

function _type(v) {
  if (v === null || v === undefined) return 'NoneType';
  if (typeof v === 'boolean') return 'bool';
  if (typeof v === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (typeof v === 'string') return 'str';
  return Array.isArray(v) ? 'list' : 'dict';
}

/** body.get(key, default): an error (a 500, as in Flask) when the body isn't a dict. */
function _get(d, key, dflt = null) {
  if (!_isDict(d)) throw new Error(`'${_type(d)}' object has no attribute 'get'`);
  return Object.hasOwn(d, key) ? d[key] : dflt;
}

/** str(x) */
function _pyStr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : floatStr(v);
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function _str(exc) {
  return exc instanceof Error ? exc.message : String(exc);
}
