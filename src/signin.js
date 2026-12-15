/**
 * "Connect Google" and "Connect Microsoft": a mailbox is read with the account's own
 * sign-in, so no password is needed in .env. One Google account and one Microsoft account
 * can be connected at the same time; both are read.
 *
 * 1. The page's Connect button opens /api/signin/<google|microsoft>/login, which sends the
 *    browser to that sign-in page, asking for mail access over IMAP and the address.
 * 2. Google or Microsoft sends the browser back to the page's own address (the one under the
 *    app's redirect URIs, http://localhost:3435) with a one-time code, and the page hands it
 *    on to /api/signin/callback. The code is swapped for a refresh token, kept in
 *    data/signins.json, and the browser goes back to the page.
 * 3. From then on the mail check (mailbox.js) logs in to that mailbox over IMAP with a
 *    short-lived access token made from the refresh token, every time it looks.
 *
 * Disconnect on the page forgets the sign-in (and hands it back to Google).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { GOOGLE_TOKEN, SIGNINS_FILE, fresh } from './config.js';
import { pyJsonDumps, pyRepr, request, RequestException, urlencode } from './myob.js';
import { pyFloat, pyInt } from './py.js';

// How long a sign-in that was started stays open for the browser to come back to
export const STATE_SECONDS = 15 * 60;
// MICROSOFT_TENANT values that let accounts of more than one organisation sign in
export const SHARED_TENANTS = ['common', 'organizations', 'consumers'];

/** One sign-in service. The client ID, secret and tenant are read from .env as they are
 * now (config.fresh), so filling them in needs no restart. */
export class Provider {
  constructor(key, name, id_key, secret_key, auth_url, token_url, scopes, mail_scope, imap_host, allow,
    { tenant_key = '', auth_extra = null, refresh_scope = false, revoke_url = '' } = {}) {
    this.key = key;
    this.name = name;
    this.id_key = id_key;
    this.secret_key = secret_key;
    this.tenant_key = tenant_key;
    this._auth_url = auth_url; // "{tenant}" filled in
    this._token_url = token_url;
    this.scopes = scopes;
    this.mail_scope = mail_scope.toLowerCase(); // the scope IMAP needs, as the answer lists it
    this.imap_host = imap_host;
    this.imap_port = 993;
    this.settings = `${id_key} and ${secret_key}`; // for "not set up" messages
    this.allow = allow; // what to tick on the consent screen
    this.auth_extra = auth_extra || {};
    this.refresh_scope = refresh_scope;
    this.revoke_url = revoke_url;
  }

  get client_id() {
    return fresh(this.id_key);
  }

  get client_secret() {
    return fresh(this.secret_key);
  }

  get tenant() {
    return this.tenant_key ? (fresh(this.tenant_key) || 'common') : '';
  }

  get auth_url() {
    return this._auth_url.replaceAll('{tenant}', this.tenant);
  }

  get token_url() {
    return this._token_url.replaceAll('{tenant}', this.tenant);
  }

  available() {
    return Boolean(this.client_id && this.client_secret);
  }

  /** What is filled in, for the page's Setup (no secrets, only whether they are set). */
  setup() {
    return {
      name: this.name, id_key: this.id_key, secret_key: this.secret_key,
      tenant_key: this.tenant_key, id_set: Boolean(this.client_id),
      secret_set: Boolean(this.client_secret), tenant: this.tenant,
    };
  }

  /** Whether the mail permission was allowed (both consent screens let it be unticked). */
  granted(scope) {
    if (scope === null || scope === undefined) return true; // not said: the IMAP login will tell
    return _pyStr(scope).split(/\s+/).filter(Boolean).some(s => s.toLowerCase().endsWith(this.mail_scope));
  }
}

export const PROVIDERS = {
  google: new Provider(
    'google', 'Google', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'https://accounts.google.com/o/oauth2/v2/auth', 'https://oauth2.googleapis.com/token',
    'https://mail.google.com/ openid email', 'https://mail.google.com/', 'imap.gmail.com',
    'tick "Read, compose, send and permanently delete all your email from Gmail"',
    {
      // a refresh token, so it keeps working after an hour; Google only hands one out on
      // the consent screen
      auth_extra: { access_type: 'offline', prompt: 'consent' },
      revoke_url: 'https://oauth2.googleapis.com/revoke',
    },
  ),
  // Outlook.com / Hotmail and Microsoft 365 (work or school) mailboxes
  microsoft: new Provider(
    'microsoft', 'Microsoft', 'MICROSOFT_CLIENT_ID', 'MICROSOFT_CLIENT_SECRET',
    'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize',
    'https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token',
    // offline_access: a refresh token
    'https://outlook.office.com/IMAP.AccessAsUser.All offline_access openid email profile',
    'imap.accessasuser.all', 'outlook.office365.com',
    'accept the permissions Microsoft asks for',
    {
      tenant_key: 'MICROSOFT_TENANT',
      auth_extra: { response_mode: 'query', prompt: 'select_account' },
      refresh_scope: true,
    },
  ),
};

let _refresh_lock = Promise.resolve(); // one token refresh at a time
const _pending = new Map(); // state -> [provider, redirect_uri, return_to, expires]: sign-ins not yet back
let _saved = null; // data/signins.json once read: {google: {...}, microsoft: {...}}

/** Google or Microsoft said no, in words for the page. */
export class SignInError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SignInError';
  }
}

/** The saved sign-in no longer works (removed in the account, or expired): someone has to
 * press Connect again. */
export class SignInExpired extends SignInError {
  constructor(message) {
    super(message);
    this.name = 'SignInExpired';
  }
}

export function provider(key) {
  return Object.hasOwn(PROVIDERS, key) ? PROVIDERS[key] : null;
}

export function available(key) {
  const p = provider(key);
  return Boolean(p && p.available());
}

/** The address connected with this provider, or "". */
export function account(key) {
  const one = _load()[key];
  return _isDict(one) && Object.hasOwn(one, 'email') ? one.email : '';
}

/** [[provider, address]] of every account connected, Google first. */
export function accounts() {
  const saved = _load();
  return Object.keys(PROVIDERS)
    .filter(k => _isDict(saved[k]) && _truthy(saved[k].refresh_token))
    .map(k => {
      if (!Object.hasOwn(saved[k], 'email')) throw new Error("'email'");
      return [k, saved[k].email];
    });
}

// --------------------------------------------------------------------------
// Signing in
// --------------------------------------------------------------------------

/** The sign-in address for the browser to go to. `return_to` is the page to come back to
 * afterwards. */
export function login_url(key, redirect_uri, return_to) {
  const p = PROVIDERS[key];
  const state = crypto.randomBytes(24).toString('base64url'); // ties the answer to this browser's sign-in
  const now = Date.now() / 1000;
  for (const [s, v] of [..._pending]) {
    if (v[3] < now) _pending.delete(s);
  }
  _pending.set(state, [key, redirect_uri, return_to, now + STATE_SECONDS]);
  return _sign_in_address(p, redirect_uri, state);
}

export function _sign_in_address(p, redirect_uri, state) {
  return p.auth_url + '?' + urlencode({
    client_id: p.client_id,
    redirect_uri,
    response_type: 'code',
    scope: p.scopes,
    state,
    ...p.auth_extra,
  });
}

/** [provider, redirect_uri, return_to] of the sign-in that came back, once; null when it is
 * unknown, already used or too old. */
export function take_state(state) {
  const key = state || '';
  const found = _pending.get(key);
  _pending.delete(key);
  if (!found || found[3] < Date.now() / 1000) return null;
  return [found[0], found[1], found[2]];
}

/** Swap the one-time code for the sign-in and keep it. Returns the address. */
export async function connect(key, code, redirect_uri) {
  const p = PROVIDERS[key];
  const r = await request('POST', p.token_url, {
    data: {
      code,
      client_id: p.client_id,
      client_secret: p.client_secret,
      redirect_uri,
      grant_type: 'authorization_code',
      scope: p.scopes,
    },
    timeout: 30,
  });
  const data = _answer(p, r);
  if (!p.granted(data.scope ?? null)) {
    await _revoke(p, data.refresh_token || data.access_token);
    throw new SignInError(`Mail access was not allowed. Connect ${p.name} again and ${p.allow}.`);
  }
  if (!_truthy(data.refresh_token)) {
    throw new SignInError(`${p.name} gave no lasting sign-in. Connect ${p.name} again.`);
  }
  const claims = _claims(data.id_token);
  const email = _pyStr(claims.email || claims.preferred_username || '').trim().toLowerCase();
  if (!email.includes('@')) {
    await _revoke(p, data.refresh_token);
    throw new SignInError(`${p.name} did not say which mailbox signed in. Connect ${p.name} again.`);
  }
  const saved = _load();
  const old = _isDict(saved[key]) ? saved[key].refresh_token : null;
  _save({
    ...saved,
    [key]: {
      email,
      refresh_token: data.refresh_token,
      access_token: data.access_token,
      expires_at: Date.now() / 1000 + _int(data.expires_in || 3600),
      connected: _strftimeNow(),
    },
  });
  if (_truthy(old) && old !== data.refresh_token) {
    await _revoke(p, old); // the account connected before, handed back
  }
  return email;
}

/** Forget the sign-in (Google: and hand it back). */
export async function disconnect(key) {
  const saved = _load();
  const token = _isDict(saved[key]) ? saved[key].refresh_token : null;
  _save(Object.fromEntries(Object.entries(saved).filter(([k]) => k !== key)));
  await _revoke(PROVIDERS[key], token);
}

// --------------------------------------------------------------------------
// Using it
// --------------------------------------------------------------------------

/** [address, access token] to log in to the mailbox with, made new when the last one is
 * about to run out; null when no account is connected. Throws SignInExpired when the saved
 * sign-in is no longer taken, and RequestException when the sign-in service can't be
 * reached. */
export async function access_token(key) {
  const p = PROVIDERS[key];
  // One refresh at a time. The saved sign-ins are only ever read and written in one go,
  // so the page's status (account()) never waits on the answer.
  const before = _refresh_lock;
  let release;
  _refresh_lock = new Promise(resolve => (release = resolve));
  try {
    await before;
    const saved = { ...(_isDict(_load()[key]) ? _load()[key] : {}) };
    if (!_truthy(saved.refresh_token)) return null;
    if (_truthy(saved.access_token) && _float(_truthy(saved.expires_at) ? saved.expires_at : 0) > Date.now() / 1000 + 120) {
      return [saved.email, saved.access_token];
    }
    const body = {
      grant_type: 'refresh_token',
      refresh_token: saved.refresh_token,
      client_id: p.client_id,
      client_secret: p.client_secret,
    };
    if (p.refresh_scope) body.scope = p.scopes;
    const r = await request('POST', p.token_url, { data: body, timeout: 30 });
    const everything = _load();
    const now = _isDict(everything[key]) ? everything[key] : {};
    if (now.refresh_token !== saved.refresh_token) {
      // connected again (or disconnected) while the answer came: that one counts
      return _truthy(now.refresh_token) ? [now.email, now.access_token] : null;
    }
    if ((r.status_code === 400 || r.status_code === 401)
      && ['invalid_grant', 'unauthorized_client'].includes(_error_code(r))) {
      _save(Object.fromEntries(Object.entries(everything).filter(([k]) => k !== key)));
      throw new SignInExpired(`The ${p.name} sign-in for ${Object.hasOwn(saved, 'email') ? _pyStr(saved.email) : ''} was removed or has `
        + `expired. Press Connect ${p.name} to sign in again.`);
    }
    const data = _answer(p, r);
    _save({
      ...everything,
      [key]: {
        ...now,
        access_token: data.access_token,
        // Microsoft hands out a new refresh token each time; the old one stops working
        refresh_token: data.refresh_token || now.refresh_token,
        expires_at: Date.now() / 1000 + _int(data.expires_in || 3600),
      },
    });
    return [now.email, data.access_token];
  } finally {
    release();
  }
}

/** What an XOAUTH2 login sends for this account (imapflow builds the same itself from
 * {user, accessToken}). */
export function xoauth2(email, token) {
  return Buffer.from(`user=${email}\x01auth=Bearer ${token}\x01\x01`);
}

// --------------------------------------------------------------------------
// Checking the settings (Setup on the page), before anyone signs in
// --------------------------------------------------------------------------

export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether this sign-in's settings in .env are right, as far as Google or Microsoft will
 * say before anyone signs in: a list of {item, ok, text}, `ok` being true, false, or null
 * when it can't be told yet. */
export async function check(key, redirect_uri) {
  const p = PROVIDERS[key];
  return key === 'google' ? _check_google(p, redirect_uri) : _check_microsoft(p, redirect_uri);
}

function _row(item, ok, text) {
  return { item, ok, text };
}

async function _check_google(p, redirect_uri) {
  const found = [];
  const client_id = p.client_id;
  const secret = p.client_secret;
  if (!client_id) {
    found.push(_row('Client ID', false, `${p.id_key} is empty in the backend's .env.`));
  } else if (!client_id.endsWith('.apps.googleusercontent.com')) {
    found.push(_row('Client ID', false, "This isn't a Google OAuth client ID: it ends in "
      + '.apps.googleusercontent.com (Google Cloud Console > Credentials).'));
  }
  if (!secret) found.push(_row('Client secret', false, `${p.secret_key} is empty in the backend's .env.`));
  if (found.length) return found;
  try {
    // A made-up sign-in code: Google checks the client and its secret before the code.
    const r = await request('POST', p.token_url, {
      data: {
        code: 'quote-bridge-settings-check', client_id, client_secret: secret, redirect_uri,
        grant_type: 'authorization_code',
      },
      timeout: 30,
    });
    const said = _said(r);
    if (_error_code(r) === 'invalid_grant') {
      found.push(_row('Client ID', true, 'Google knows this OAuth client.'),
        _row('Client secret', true, 'Google accepts the secret.'));
    } else if (_error_code(r) === 'invalid_client' && said.toLowerCase().includes('not found')) {
      found.push(_row('Client ID', false, `Google has no OAuth client with this ID (${said}).`));
    } else if (['invalid_client', 'unauthorized_client'].includes(_error_code(r))) {
      found.push(_row('Client ID', true, 'Google knows this OAuth client.'),
        _row('Client secret', false, `Google refused the secret (${said}). Copy it again `
          + 'from the OAuth client in Google Cloud Console.'));
    } else {
      found.push(_row('Client ID and secret', null, `Google said: ${said}`));
    }
    // The sign-in page: Google says there whether the redirect address is allowed
    const g = await request('GET', _sign_in_address(p, redirect_uri, 'settings-check'),
      { allow_redirects: false, timeout: 30 });
    const where = g.headers.get('Location') || '';
    if (where.includes('/signin/oauth/error') || g.status_code >= 400) {
      const why = _google_auth_error(where) || `HTTP ${g.status_code}`;
      const text = why === 'redirect_uri_mismatch'
        ? `Google doesn't accept ${redirect_uri}: add it under Authorized redirect URIs of the `
          + 'OAuth client (exactly, no slash on the end).'
        : `Google refuses the sign-in page: ${why}.`;
      found.push(_row('Redirect URI', false, text));
    } else {
      found.push(_row('Redirect URI', true, `Google accepts ${redirect_uri}.`));
    }
  } catch (exc) {
    if (!(exc instanceof RequestException)) throw exc;
    found.push(_row('Google', null, `Google can't be reached: ${exc.message}`));
  }
  return found;
}

async function _check_microsoft(p, redirect_uri) {
  const found = [];
  const client_id = p.client_id;
  const secret = p.client_secret;
  const tenant = p.tenant;
  if (!client_id) {
    found.push(_row('Client ID', false, `${p.id_key} is empty in the backend's .env: the app's `
      + '"Application (client) ID".'));
  } else if (!GUID.test(client_id)) {
    found.push(_row('Client ID', false, "This isn't an Application (client) ID: that looks like "
      + "1a2b3c4d-1234-5678-9abc-1a2b3c4d5e6f (the app's Overview page)."));
  }
  if (!secret) {
    found.push(_row('Client secret', false, `${p.secret_key} is empty in the backend's .env: the `
      + "client secret's Value (Certificates & secrets)."));
  } else if (GUID.test(secret)) {
    found.push(_row('Client secret', false, 'This is the secret\'s "Secret ID". Use its "Value" '
      + 'instead (shown once, when the secret is made: make a new '
      + "one if it's gone)."));
  }
  try {
    let r = await request('GET', `https://login.microsoftonline.com/${tenant}/v2.0/.well-known/openid-configuration`,
      { timeout: 30 });
    if (r.ok) {
      const who = {
        common: 'personal (Outlook.com, Hotmail) and work or school accounts can sign in',
        organizations: 'only work or school accounts can sign in',
        consumers: 'only personal accounts (Outlook.com, Hotmail) can sign in',
      }[tenant.toLowerCase()] || 'only accounts of that organisation can sign in';
      found.push(_row('Tenant', true, `${tenant}: ${who}.`));
    } else {
      found.push(_row('Tenant', false, `Microsoft has no tenant ${pyRepr(tenant)} (${_said(r)}). Use common, `
        + "or the app's Directory (tenant) ID."));
      return found;
    }
    if (found.length && found.some(f => f.ok === false)) return found;
    if (SHARED_TENANTS.includes(tenant.toLowerCase())) {
      found.push(_row('Client ID and secret', null,
        'Microsoft checks these on the first Connect Microsoft: with tenant '
        + `${pyRepr(tenant)} they can't be checked before someone signs in. If one is wrong, `
        + 'the page shows what Microsoft said.'));
    } else {
      // The app's own organisation: Microsoft says straight away whether the pair is right
      r = await request('POST', p.token_url, {
        data: {
          grant_type: 'client_credentials', client_id, client_secret: secret,
          scope: 'https://graph.microsoft.com/.default',
        },
        timeout: 30,
      });
      const said = _said(r);
      if (r.ok) {
        found.push(_row('Client ID', true, 'Microsoft knows this app in that tenant.'),
          _row('Client secret', true, 'Microsoft accepts the secret.'));
      } else if (said.includes('AADSTS700016')) {
        found.push(_row('Client ID', false, `Tenant ${tenant} has no app with this ID. Check the `
          + 'Application (client) ID and Directory (tenant) ID.'));
      } else if (said.includes('AADSTS7000215')) {
        found.push(_row('Client ID', true, 'Microsoft knows this app in that tenant.'),
          _row('Client secret', false, "Microsoft refused the secret: use the secret's Value, "
            + 'not its Secret ID.'));
      } else if (said.includes('AADSTS7000222')) {
        found.push(_row('Client ID', true, 'Microsoft knows this app in that tenant.'),
          _row('Client secret', false, 'The secret has expired: make a new one under '
            + 'Certificates & secrets.'));
      } else {
        found.push(_row('Client ID and secret', null, `Microsoft said: ${said}`));
      }
    }
  } catch (exc) {
    if (!(exc instanceof RequestException)) throw exc;
    found.push(_row('Microsoft', null, `Microsoft can't be reached: ${exc.message}`));
  }
  found.push(_row('Redirect URI', null, `Make sure ${redirect_uri} is a redirect URI of the app, platform `
    + '"Web" (Authentication). Microsoft only says so at the sign-in.'));
  return found;
}

/** What the sign-in service said: its error description, first line, without Microsoft's
 * trace and correlation ids. */
export function _said(r) {
  let data;
  try {
    data = r.json();
  } catch {
    return _cut(r.text, 200) || `HTTP ${r.status_code}`;
  }
  if (!_isDict(data)) throw new Error(`'${Array.isArray(data) ? 'list' : typeof data}' object has no attribute 'get'`);
  const said = _pyStr(data.error_description || data.error || `HTTP ${r.status_code}`);
  return said.split('\r\n')[0].split(' Trace ID:')[0];
}

/** The reason in Google's sign-in error address (authError is a small protobuf whose first
 * field is the reason, e.g. redirect_uri_mismatch). */
export function _google_auth_error(location) {
  const code = _parse_qs_first(_urlsplit_query(location), 'authError');
  let raw;
  try {
    raw = _b64decode(code);
  } catch {
    return '';
  }
  const found = raw.toString('latin1').match(/[a-z_]{6,}/);
  return found ? found[0] : '';
}

/** urlsplit(url).query */
function _urlsplit_query(url) {
  let s = String(url).replace(/^[\x00-\x20]+/, '').replace(/[\t\r\n]/g, '');
  const hash = s.indexOf('#');
  if (hash >= 0) s = s.slice(0, hash);
  const q = s.indexOf('?');
  return q >= 0 ? s.slice(q + 1) : '';
}

/** parse_qs(query).get(name, [""])[0]: blank values are left out, as parse_qs does. */
function _parse_qs_first(query, name) {
  for (const part of query.split('&')) {
    if (!part) continue;
    const at = part.indexOf('=');
    if (at < 0) continue;
    const k = _unquote_plus(part.slice(0, at));
    const v = _unquote_plus(part.slice(at + 1));
    if (k === name && v) return v;
  }
  return '';
}

function _unquote_plus(s) {
  const bytes = [];
  const text = s.replace(/\+/g, ' ');
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '%' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 1, i + 3))) {
      bytes.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(text[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** base64.urlsafe_b64decode(code + padding): letters outside the alphabet are skipped, a
 * wrong length is an error (as binascii's). */
function _b64decode(code) {
  const clean = String(code).replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  if (clean.length % 4 === 1) throw new Error('Incorrect padding');
  return Buffer.from(clean, 'base64');
}

// --------------------------------------------------------------------------
// Helpers
// --------------------------------------------------------------------------

/** The saved sign-ins. A Google sign-in kept the old way (data/google_token.json) is moved
 * into data/signins.json. */
export function _load() {
  if (_saved === null) {
    try {
      const data = JSON.parse(fs.readFileSync(SIGNINS_FILE, 'utf8'));
      _saved = _isDict(data) ? data : {};
    } catch {
      _saved = {};
      let old = null;
      try {
        old = JSON.parse(fs.readFileSync(GOOGLE_TOKEN, 'utf8'));
      } catch {
        old = null;
      }
      if (_isDict(old) && _truthy(old.refresh_token)) {
        _save({ google: old });
        if (_isFile(SIGNINS_FILE)) {
          try {
            fs.unlinkSync(GOOGLE_TOKEN);
          } catch (exc) {
            if (exc.code !== 'ENOENT') throw exc;
          }
        }
      }
    }
  }
  return _saved;
}

/** Keep the sign-ins. */
export function _save(data) {
  _saved = Object.fromEntries(Object.entries(data || {}).filter(([, v]) => _isDict(v)));
  try {
    if (!Object.keys(_saved).length) {
      try {
        fs.unlinkSync(SIGNINS_FILE);
      } catch (exc) {
        if (exc.code !== 'ENOENT') throw exc;
      }
      return;
    }
    fs.mkdirSync(path.dirname(SIGNINS_FILE), { recursive: true });
    const tmp = SIGNINS_FILE.replace(/\.json$/, '') + '.json.tmp';
    fs.writeFileSync(tmp, pyJsonDumps(_saved, { indent: 1 }), 'utf8');
    fs.renameSync(tmp, SIGNINS_FILE);
  } catch (exc) {
    if (!exc || !exc.code) throw exc;
    console.log(`  Sign-in could not be saved to ${SIGNINS_FILE}: ${exc.message}`);
  }
}

/** What the ID token says about the account (email, preferred_username). It came straight
 * from the token endpoint over HTTPS, so it is read, not checked. */
export function _claims(id_token) {
  try {
    const part = _pyStr(id_token || '').split('.')[1];
    if (part === undefined) return {};
    const claims = JSON.parse(_b64decode(part).toString('utf8'));
    return _isDict(claims) ? claims : {};
  } catch {
    return {};
  }
}

export async function _revoke(p, token) {
  if (!_truthy(token) || !p.revoke_url) return; // Microsoft has no way to hand one back: it runs out by itself
  try {
    await request('POST', p.revoke_url, { data: { token }, timeout: 15 });
  } catch (exc) {
    if (!(exc instanceof RequestException)) throw exc;
  }
}

export function _error_code(r) {
  let data;
  try {
    data = r.json();
  } catch {
    return '';
  }
  if (!_isDict(data)) throw new Error(`'${Array.isArray(data) ? 'list' : typeof data}' object has no attribute 'get'`);
  return _pyStr(data.error || '');
}

/** The JSON answer, or SignInError with what was said. */
export function _answer(p, r) {
  let data;
  try {
    data = r.json();
  } catch {
    data = {};
  }
  if (!_isDict(data)) data = {};
  if (r.ok && _truthy(data.access_token)) return data;
  let said = _pyStr(data.error_description || data.error || _cut(r.text, 200) || `HTTP ${r.status_code}`);
  said = said.split('\r\n')[0].split(' Trace ID:')[0]; // Microsoft adds trace and correlation ids
  if (_error_code(r) === 'redirect_uri_mismatch' || said.includes('AADSTS50011')) {
    said += ' (add the page\'s address, e.g. http://localhost:3435, to the app\'s redirect URIs)';
  }
  if (said.includes('AADSTS7000215')) {
    said += " (MICROSOFT_CLIENT_SECRET must be the secret's Value, not its Secret ID)";
  }
  throw new SignInError(`${p.name} refused the sign-in: ${said}`);
}

// -- small Python behaviours ----------------------------------------------

const _isDict = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function _truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** str(x) */
function _pyStr(v) {
  if (v === null || v === undefined) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** int(x): an error where Python raises */
function _int(v) {
  const n = pyInt(typeof v === 'boolean' ? Number(v) : v);
  if (n === null) throw new Error(`invalid literal for int() with base 10: ${pyRepr(v)}`);
  return n;
}

/** float(x): an error where Python raises */
function _float(v) {
  const n = typeof v === 'boolean' ? Number(v) : pyFloat(v);
  if (n === null) throw new Error(`could not convert string to float: ${pyRepr(v)}`);
  return n;
}

/** s[:n] in characters */
const _cut = (s, n) => [...String(s ?? '')].slice(0, n).join('');

function _isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** time.strftime("%Y-%m-%dT%H:%M:%S%z"): "2026-12-15T07:47:48+0530" */
function _strftimeNow(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:`
    + `${p(d.getSeconds())}${sign}${p(Math.floor(Math.abs(off) / 60))}${p(Math.abs(off) % 60)}`;
}
