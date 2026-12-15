/**
 * Quotes from mail.
 *
 * Every MAIL_CHECK_SECONDS (a minute) the mailbox is checked over IMAP, and every PDF
 * attached to a new mail that has lines to quote gets a quote in MYOB, made the way a
 * person makes one on the page.
 *
 * The mailboxes are the accounts connected with "Connect Google" and "Connect Microsoft" on
 * the page (signin.js), logged in to with their own sign-in; both are read when both are
 * connected. The one in .env (MAIL_IMAP_HOST, MAIL_USERNAME, MAIL_PASSWORD) is read too,
 * when it is filled in and isn't one of those.
 *
 * Only mail from MAIL_ALLOWED_SENDERS is read, when it is set. Anyone can write any address
 * on a mail's From line, so the mail server's own check of the sender is read as well
 * (Gmail's "Authentication-Results: mx.google.com; ... dmarc=pass"); a mail that fails it
 * is not read.
 *
 * What happens to a mail, which is also how a person sees it in the mailbox:
 *
 * - quoted: marked read. The quote's note says which mail and PDF it came from.
 * - a PDF with lines to quote that got no quote (no MYOB customer found, MYOB refused
 *   it, or MYOB was still down after MAX_TRIES checks): left unread and flagged
 *   (starred), for a person to do by hand.
 * - nothing to quote (no PDF, or PDFs with no line that matches an item code, such as a
 *   bill or a scan): left unread, exactly as it came, and no copy of it is kept.
 *
 * New mail is mail that is unread, not flagged, and came in during the last
 * MAIL_LOOKBACK_DAYS days, so an old backlog is never quoted and a flagged mail is never
 * tried twice. While a mail is worked on it is marked read, so the next check (or another
 * copy of this backend on the same mailbox) leaves it alone.
 *
 * The customer is the one the document names, when that name is exactly one MYOB customer
 * (the one the page would pick); failing that the sender's name, the same way; failing
 * that MAIL_DEFAULT_CUSTOMER. Lines with an item code and a quantity are quoted, priced by
 * MYOB from the customer's price class; lines left out, and lines to check (matched with
 * low confidence), are written in the quote's note.
 *
 * Each result is printed in the backend window (on Render, the service's Logs) and kept in
 * data/mail_log.json, which the page lists under "Quotes from mail" (/api/mail).
 *
 * IMAP is imapflow, the mail itself is taken apart by mailparser.
 */

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

import * as signin from './signin.js';
import * as store from './store.js';
import {
  MAIL_ALLOWED_SENDERS,
  MAIL_CHECK_SECONDS,
  MAIL_DEFAULT_CUSTOMER,
  MAIL_FOLDER,
  MAIL_IMAP_HOST,
  MAIL_IMAP_PORT,
  MAIL_LOG,
  MAIL_LOOKBACK_DAYS,
  MAIL_PASSWORD,
  MAIL_USERNAME,
  MYOB_BRANCH,
  MYOB_WAREHOUSE,
  UPLOADS_DIR,
} from './config.js';
import { find_customers } from './customers.js';
import { pyJsonDumps, pyRepr, RequestException } from './myob.js';
import { MAX_DOCUMENT_BYTES, QuoteError, create_quote, keep_upload, read_lines } from './quotes.js';
import { UnreadableDocument } from './reader.js';
import { cmpStr, escapeRx, isoNow, pyFloat, pyRstrip, pySplit, pyStrip } from './py.js';

// MAIL_CHECK_SECONDS=0 turns the checking off, whichever way the mailbox is logged in to
export const CHECKING = MAIL_CHECK_SECONDS > 0;
export const PASSWORD_SET = Boolean(MAIL_IMAP_HOST && MAIL_USERNAME && MAIL_PASSWORD);
export const CHECK_EVERY = Math.max(15, MAIL_CHECK_SECONDS);
// After the mailbox refuses the login: a failed login every minute can get the account
// locked (Gmail), so the next try waits this long.
export const LOGIN_RETRY_SECONDS = 15 * 60;
export const MAX_TRIES = 5;
export const LOG_KEEP = 200; // rows of data/mail_log.json, newest first

// Also part of /api/status, which anyone can open: counts only, no senders or subjects.
export const _state = {
  quoted: 0,
  not_quoted: 0,
  last_quote: '',
};
// Each mailbox read ("google:a@gmail.com"): whether its last login worked, what went wrong,
// when it was last looked at, and (after a refused login) when to try it again.
export const _boxes = new Map();
// A sign-in that stopped working, by provider: shown until it is connected again.
export const _expired = new Map();
export const _looked_at = new Set(); // mail already looked at with nothing to do: left alone from then on
export const _quoted = new Map(); // mail -> numbers of its PDFs already quoted, while others wait for MYOB
export const _tries = new Map(); // mail -> checks that ended with MYOB down or busy
let _started = false;
// Set when an account is connected or disconnected: look now
const _wake = { flag: false, waiter: null };

// How a mailbox is opened: tests put a stand-in here instead of a real IMAP connection.
export const _imap = { client: options => new ImapFlow(options) };

/** This PDF gets no quote, and trying again won't change that. */
export class NotQuoted extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotQuoted';
  }
}

/** The mailbox said no to the login (MAIL_USERNAME / MAIL_PASSWORD, or the Google or
 * Microsoft sign-in). */
export class LoginRefused extends Error {
  constructor(message) {
    super(message);
    this.name = 'LoginRefused';
  }
}

// --------------------------------------------------------------------------
// What the page shows
// --------------------------------------------------------------------------

/** [IMAP host, port, address, "google", "microsoft" or "password"] of every mailbox to
 * read: the accounts connected on the page, and the login in .env. */
export function _accounts() {
  if (!CHECKING) return [];
  const found = [];
  for (const [key, email] of signin.accounts()) {
    const p = signin.provider(key);
    found.push([p.imap_host, p.imap_port, email, key]);
  }
  if (PASSWORD_SET && !found.some(a => a[2] === MAIL_USERNAME.toLowerCase())) {
    found.push([MAIL_IMAP_HOST, MAIL_IMAP_PORT, MAIL_USERNAME, 'password']);
  }
  return found;
}

function _box(account) {
  const name = `${account[3]}:${account[2]}`;
  if (!_boxes.has(name)) _boxes.set(name, { connected: false, error: '', last_check: '', retry_at: 0.0 });
  return _boxes.get(name);
}

/** For /api/status: whether mail is read, and whether every mailbox is fine. */
export function state() {
  const boxes = _accounts().map(a => ({ ..._box(a) }));
  const on = boxes.length > 0;
  const errors = [...boxes.filter(b => b.error).map(b => b.error), ..._expired.values()];
  return {
    ..._state,
    on,
    connected: on && boxes.every(b => b.connected),
    error: errors.length ? errors[0] : '',
    last_check: boxes.reduce((best, b) => (cmpStr(b.last_check, best) > 0 ? b.last_check : best), ''),
    folder: on ? MAIL_FOLDER : '',
    every_seconds: on ? CHECK_EVERY : 0,
  };
}

/** Everything the page's "Quotes from mail" list shows (/api/mail). */
export function report() {
  const rows = _log.map(r => ({ ...r }));
  const mailboxes = _accounts().map(account => {
    const box = _box(account);
    return {
      mailbox: account[2], how: account[3], connected: box.connected,
      error: box.error, last_check: box.last_check,
    };
  });
  return {
    ...state(),
    checking: CHECKING,
    mailboxes,
    expired: [..._expired.values()],
    // The Connect buttons: whether each can work, and the account connected with it
    signin: Object.fromEntries(Object.entries(signin.PROVIDERS).map(([key, p]) => [
      key, { ...p.setup(), available: p.available(), account: signin.account(key) },
    ])),
    senders: MAIL_ALLOWED_SENDERS,
    log: rows,
  };
}

/** Look at the mailboxes now (called when an account is connected or disconnected on the
 * page; `key` is its provider, whose old status is dropped). */
export function wake(key = '') {
  if (key) {
    _expired.delete(key);
    for (const name of [..._boxes.keys()]) {
      if (name.startsWith(key + ':')) _boxes.delete(name);
    }
  }
  _wake.flag = true;
  if (_wake.waiter) _wake.waiter();
}

/** _wake.wait(seconds): true when woken before the time is up. Like the Python's daemon
 * thread, the wait alone doesn't keep the process running. */
function _wake_wait(ms) {
  if (_wake.flag) return Promise.resolve(true);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      _wake.waiter = null;
      resolve(_wake.flag);
    }, ms);
    if (timer.unref) timer.unref();
    _wake.waiter = () => {
      clearTimeout(timer);
      _wake.waiter = null;
      resolve(true);
    };
  });
}

function _find(row_id) {
  const row = _log.find(r => r.id === row_id);
  return row ? { ...row } : null;
}

/** [path, the mail's file name] of the roof report kept for this row of the mail log, or
 * null when there is none (nothing to quote in it, or the copy is gone). */
export function document(row_id) {
  const row = _find(row_id);
  const name = _truthy(row && row.document) ? _text(row.document) : '';
  if (!name || name !== path.basename(name)) return null; // a bare file name in data/uploads, nothing else
  const file = path.join(UPLOADS_DIR, name);
  return _isFile(file) ? [file, _truthy(row.file) ? row.file : name] : null;
}

/** A person made the quote for this mail's roof report on the page ("Make the quote"): its
 * number goes next to the mail. Returns the row, or null when there is no such row. */
export function quoted_by_hand(row_id, result) {
  const row = _find(row_id);
  if (row === null) return null;
  let total = null;
  if (result.total !== null && result.total !== undefined) {
    total = typeof result.total === 'boolean' ? Number(result.total)
      : typeof result.total === 'number' ? result.total
        : typeof result.total === 'string' ? pyFloat(result.total) : null;
  }
  Object.assign(row, {
    status: 'quoted', by: 'hand', checked: _now(), message: '',
    quote: _cut(pyStrip(_text(result.order_nbr)), 30),
    order_type: _cut(pyStrip(_text(result.order_type)), 10),
    customer: _cut(pyStrip(_text(result.customer)), 120),
    rows: Math.trunc(_number(result.rows)) || 0, total,
  });
  _record(row);
  console.log(`  Mail: quote ${row.order_type} ${row.quote} made by hand for ${row.file || 'a mail'} `
    + `from ${row.from}`);
  return row;
}

function _load_log() {
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(MAIL_LOG, 'utf8'));
  } catch {
    return [];
  }
  return Array.isArray(rows) ? rows.filter(r => _isDict(r) && _truthy(r.id)).slice(0, LOG_KEEP) : [];
}

export const _log = _load_log();

/** Put a row in the mail log, in place of the one with the same id (a PDF tried again once
 * MYOB answers) or else at the top, and save the log. */
export function _record(row) {
  const at = _log.findIndex(r => r.id === row.id);
  if (at < 0) {
    _log.unshift(row);
    if (_log.length > LOG_KEEP) _log.length = LOG_KEEP;
  } else {
    _log[at] = row;
  }
  const text = pyJsonDumps(_log, { indent: 1 });
  try {
    fs.mkdirSync(path.dirname(MAIL_LOG), { recursive: true });
    const tmp = MAIL_LOG.replace(/\.json$/, '') + '.json.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, MAIL_LOG);
  } catch (exc) {
    if (!exc || !exc.code) throw exc;
    console.log(`  Mail: the mail log could not be saved: ${exc.message}`);
  }
}

/** One row of the log: a mail, or one PDF of it. `status` is quoted, not_quoted, waiting,
 * nothing (nothing to quote) or ignored (not read). A quoted row's `by` is "mail" (made on
 * its own) or "hand" (a person made it on the page). `document` is the copy of the PDF in
 * data/uploads; `site` and `named` are the site address and customer the PDF gives. */
export function _row(mail, row_id, file, status, more = {}) {
  return {
    id: row_id, received: mail.received, checked: _now(), from: mail.from,
    subject: mail.subject, file, status, quote: '', order_type: '',
    customer: '', rows: 0, total: null, message: '', by: '', document: '',
    site: '', named: '', ...more,
  };
}

// --------------------------------------------------------------------------
// Checking
// --------------------------------------------------------------------------

/** Start checking the mailboxes in the background, once per process. With none connected
 * yet it waits, and starts looking as soon as one is connected on the page. */
export function start() {
  if (_started || !CHECKING) return;
  _started = true;
  setImmediate(() => {
    _run().catch(exc => console.log(`Exception in the mailbox check, it has stopped:\n${exc && exc.stack ? exc.stack : exc}`));
  });
  const only = MAIL_ALLOWED_SENDERS.length ? `, only mail from ${MAIL_ALLOWED_SENDERS.join(', ')}` : '';
  for (const account of _accounts()) {
    const how = account[3] !== 'password' ? ` (signed in with ${signin.provider(account[3]).name})` : '';
    console.log(`  Checking ${account[2]}${how} (${MAIL_FOLDER}) for PDFs to quote every ${CHECK_EVERY}s${only}`);
  }
  if (!_accounts().length) {
    const names = Object.values(signin.PROVIDERS).filter(p => p.available()).map(p => `Connect ${p.name}`).join(' or ');
    if (names) console.log(`  Quotes from mail: no mailbox yet. Press ${names} on the page.`);
  }
}

async function _run() {
  for (;;) {
    const began = performance.now();
    const reading = new Set();
    for (const account of _accounts()) {
      reading.add(`${account[3]}:${account[2]}`);
      const box = _box(account);
      if (box.retry_at > Date.now() / 1000) continue; // its login was refused a moment ago: not every minute
      let error;
      try {
        await check_once(account, box);
        error = '';
        box.retry_at = 0.0;
      } catch (exc) {
        if (exc instanceof signin.SignInExpired) {
          box.connected = false;
          error = _str(exc);
          _expired.set(account[3], error); // stays up until it is connected again
        } else if (exc instanceof LoginRefused || exc instanceof signin.SignInError) {
          box.connected = false;
          error = `${_why(exc)} Trying again in ${Math.floor(LOGIN_RETRY_SECONDS / 60)} minutes.`;
          box.retry_at = Date.now() / 1000 + LOGIN_RETRY_SECONDS;
        } else if (_connection_lost(exc)) {
          box.connected = false;
          error = `The mailbox can't be reached: ${_why(exc)}`;
        } else {
          error = _why(exc);
        }
      }
      box.last_check = _now();
      if (error && error !== box.error) console.log(`  Mail (${account[2]}): ${error}`); // once, not every minute
      box.error = error;
    }
    for (const name of [..._boxes.keys()]) {
      if (!reading.has(name)) _boxes.delete(name); // disconnected
    }
    // An account connected or disconnected on the page cuts the wait short
    if (await _wake_wait(Math.max(1000, CHECK_EVERY * 1000 - (performance.now() - began)))) _wake.flag = false;
  }
}

/** Look through one mailbox's new mail once. `box_state` is told when the login worked. */
export async function check_once(account, box_state = null) {
  const [host, port, , how] = account;
  let user = account[2];
  if (!_truthy(store._items)) {
    throw new Error('No item catalogue is loaded, so mail waits until there is one (pull the items in Setup).');
  }
  let auth;
  if (how === 'password') {
    auth = { user: MAIL_USERNAME, pass: MAIL_PASSWORD, loginMethod: 'LOGIN' };
  } else {
    const signed_in = await signin.access_token(how);
    if (!signed_in) return; // disconnected a moment ago
    user = signed_in[0];
    auth = { user: signed_in[0], accessToken: signed_in[1] };
  }
  const box = _imap.client({
    host, port, secure: true, auth, logger: false, disableAutoIdle: true,
    connectionTimeout: 60 * 1000, greetingTimeout: 60 * 1000, socketTimeout: 60 * 1000,
  });
  if (typeof box.on === 'function') box.on('error', () => {}); // also handed to the command that was running
  try {
    try {
      await box.connect();
    } catch (exc) {
      if (!(exc && (exc.authenticationFailed || exc.message === 'Unsupported authentication mechanism'))) throw exc;
      let hint;
      if (how === 'microsoft') {
        hint = ' A work or school (Microsoft 365) mailbox needs IMAP turned on for it in the '
          + 'Microsoft 365 admin center. Or press Connect Microsoft on the page to sign in again.';
      } else if (how !== 'password') {
        hint = ` Press Connect ${signin.provider(how).name} on the page to sign in again.`;
      } else if (host.toLowerCase().includes('gmail')) {
        hint = ' Gmail needs an app password here (Google account > Security > App passwords), '
          + "not the account's own password. Or press Connect Google on the page instead.";
      } else {
        hint = '';
      }
      throw new LoginRefused(`${user} can't log in to ${host}: ${_why(exc)}.${hint}`);
    }
    if (box_state !== null) box_state.connected = true;
    let opened;
    try {
      opened = await box.mailboxOpen(_folder(MAIL_FOLDER));
    } catch (exc) {
      if (exc && exc.responseStatus === 'NO') throw new Error(`There is no folder ${pyRepr(MAIL_FOLDER)} in ${user}.`);
      throw exc;
    }
    // A message's UID is only its own while the folder's UIDVALIDITY stays the same.
    const validity = opened && opened.uidValidity !== undefined && opened.uidValidity !== null
      ? String(opened.uidValidity) : '';
    let found;
    try {
      found = await box.search(_criteria(), { uid: true });
    } catch (exc) {
      if (exc && (exc.responseStatus === 'NO' || exc.responseStatus === 'BAD')) {
        throw new Error(`The mailbox would not list new mail: ${exc.responseText || ''}`);
      }
      throw exc;
    }
    if (!Array.isArray(found)) throw new Error('The mailbox would not list new mail: ');
    for (const uid of found.map(String)) {
      const key = `${user}/${MAIL_FOLDER}/${validity}:${uid}`;
      try {
        await _mail(box, key, uid);
      } catch (exc) {
        if (_connection_lost(exc)) throw exc; // the connection dropped: the next check starts over
        // a mail this code can't take apart must not stop every check after it
        _looked_at.add(key);
        console.log(`  Mail: skipped a mail that could not be taken apart: ${_why(exc)}`);
      }
    }
  } finally {
    try {
      await box.logout();
    } catch {
      try {
        if (typeof box.close === 'function') box.close();
      } catch {
        // gone already
      }
    }
  }
}

/** IMAP SEARCH for new mail: unread, not flagged, recent, and from an allowed sender
 * (imapflow's form of UNSEEN UNFLAGGED SINCE 13-Dec-2026 [FROM a | OR FROM a FROM b ...]).
 * SINCE is this computer's date, MAIL_LOOKBACK_DAYS ago. */
export function _criteria() {
  const today = new Date();
  // imapflow writes the date of the Date it gets in UTC: midnight UTC of the local date
  const since = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate() - MAIL_LOOKBACK_DAYS));
  const found = { unseen: true, unflagged: true, since };
  if (MAIL_ALLOWED_SENDERS.length === 1) {
    found.from = MAIL_ALLOWED_SENDERS[0];
  } else if (MAIL_ALLOWED_SENDERS.length > 1) {
    found.or = MAIL_ALLOWED_SENDERS.map(a => ({ from: a }));
  }
  return found;
}

export async function _mail(box, key, uid) {
  if (_looked_at.has(key)) return;
  let fetched;
  try {
    fetched = await box.fetchOne(uid, { source: true }, { uid: true }); // BODY.PEEK[]: looking doesn't mark it read
  } catch (exc) {
    if (exc && exc.responseStatus === 'NO') return; // moved or deleted since the search
    throw exc;
  }
  const raw = fetched ? fetched.source : null;
  if (!raw || !raw.length) return; // moved or deleted since the search
  const msg = await _parse(raw);
  const from = (msg.from && Array.isArray(msg.from.value) && msg.from.value[0]) || {};
  const sender_name = from.name || '';
  const sender = pyStrip(from.address || '').toLowerCase();
  const subject = pySplit(msg.subject || '').join(' ');
  const mail = { from: sender, subject, received: _received(msg) };
  const came = `${sender || '?'}, "${subject}"`;

  if (MAIL_ALLOWED_SENDERS.length) {
    if (!MAIL_ALLOWED_SENDERS.includes(sender)) {
      // the search's FROM matches part of the From line: this one only looked like it
      _looked_at.add(key);
      return;
    }
    const doubt = _not_verified(msg, sender);
    if (doubt) {
      _looked_at.add(key);
      console.log(`  Mail: not read, ${came}: ${doubt}`);
      _record(_row(mail, key, '', 'ignored', { message: `${doubt.slice(0, 1).toUpperCase()}${doubt.slice(1)}.` }));
      return;
    }
  }
  const pdfs = await _pdfs(msg);
  if (!pdfs.length) {
    _looked_at.add(key);
    if (MAIL_ALLOWED_SENDERS.length) { // every mail from the allowed senders is listed
      _record(_row(mail, key, '', 'nothing', { message: 'No PDF attached.' }));
    }
    return;
  }
  await box.messageFlagsAdd(uid, ['\\Seen'], { uid: true }); // being worked on: see the top of this file

  if (!_quoted.has(key)) _quoted.set(key, new Set());
  const done = _quoted.get(key);
  const waiting = new Map();
  let failed = false;
  for (const [n, [name, pdf]] of pdfs.entries()) {
    if (done.has(n)) continue;
    const [outcome, info] = await _one_pdf(pdf, name, sender_name, sender, subject, came);
    const row = _row(mail, `${key}#${n}`, name, outcome, info);
    if (outcome === 'quoted') done.add(n);
    else if (outcome === 'waiting') waiting.set(n, row);
    else if (outcome === 'not_quoted') failed = true;
    // From anyone at all, a PDF with nothing to quote (a bill) isn't worth listing.
    if (outcome !== 'nothing' || MAIL_ALLOWED_SENDERS.length) _record(row);
  }

  if (waiting.size) {
    const tries = (_tries.get(key) || 0) + 1;
    _tries.set(key, tries);
    if (tries < MAX_TRIES) {
      await box.messageFlagsRemove(uid, ['\\Seen'], { uid: true }); // unread again: tried at the next check
      return;
    }
    console.log(`  Mail: gave up on ${[...waiting.values()].map(r => r.file).join(', ')} from ${came} `
      + `after ${tries} tries`);
    _state.not_quoted += waiting.size;
    for (const row of waiting.values()) {
      const at = row.message.indexOf(': ');
      const last = at < 0 ? row.message : row.message.slice(at + 2); // MYOB's own words, without "trying again"
      _record({ ...row, status: 'not_quoted', checked: _now(), message: `MYOB was busy or down for ${tries} checks: ${last}` });
    }
    failed = true;
  }
  _tries.delete(key);
  _quoted.delete(key);
  if (failed) {
    // Unread and flagged, for a person to do by hand. Flagged mail is never searched for
    // again, so it isn't tried twice even after a restart.
    await box.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
    await box.messageFlagsAdd(uid, ['\\Flagged'], { uid: true });
  } else if (!done.size) {
    // Nothing in it to quote: left unread, as it came.
    await box.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
    _looked_at.add(key);
  }
}

/** Why this mail can't be taken to be from `sender`, or "" when it can. The mail server
 * that took it in writes its check of the sender at the top of the mail (Gmail:
 * "Authentication-Results: mx.google.com; dkim=pass header.i=@gmail.com ...; dmarc=pass
 * ..."). Lower down, the sender could have written one of their own. A mail with no such
 * line at all is taken on its From line: this mailbox doesn't check senders. */
export function _not_verified(msg, sender) {
  const results = _headers(msg, 'authentication-results');
  if (!results.length) return '';
  const top = results[0].toLowerCase();
  if (/\bdmarc=pass\b/.test(top)) return '';
  const domain = escapeRx(sender.slice(sender.lastIndexOf('@') + 1));
  if (new RegExp(`\\bdkim=pass\\b[^;]*\\bheader\\.[id]=@?(?:[\\w.-]+\\.)?${domain}\\b`).test(top)) return '';
  const found = [...top.matchAll(/\b(dkim|spf|dmarc)=([a-z]+)/g)].map(m => `${m[1]}=${m[2]}`).join(', ') || 'no result';
  return `the mail server could not confirm it came from ${sender} (${found})`;
}

/** Quote one PDF. Returns [outcome, what to show], the outcome being "quoted", "nothing"
 * (nothing in it to quote), "not_quoted" (a person has to do it) or "waiting" (MYOB down
 * or busy: try again). */
export async function _one_pdf(raw, name, sender_name, sender, subject, came) {
  let data;
  let lines;
  try {
    [data, lines] = await _read(raw, name);
  } catch (exc) {
    if (!(exc instanceof NotQuoted)) throw exc;
    console.log(`  Mail: nothing to quote in ${name} from ${came}: ${exc.message}`);
    return ['nothing', { message: `Nothing to quote: ${exc.message}.` }];
  }
  // A copy, as for a document dropped on the page; the page opens it from the mail's row
  // ("Make the quote", or to look at it next to its quote).
  const seen = {
    document: keep_upload(raw, name),
    site: pyStrip(_text(data.site_address)),
    named: pyStrip(_text(data.customer)),
  };
  let message;
  try {
    const [result, who] = await _make(data, lines, name, sender_name, sender, subject);
    _state.quoted += 1;
    _state.last_quote = _truthy(result.order_nbr) ? _text(result.order_nbr) : '';
    console.log(`  Mail: quote ${_text(result.order_type)} ${_text(result.order_nbr)} for ${who} `
      + `from ${came}, ${name}: ${(result.lines || []).length} rows`);
    return ['quoted', {
      ...seen, by: 'mail',
      quote: _truthy(result.order_nbr) ? _text(result.order_nbr) : '',
      order_type: _truthy(result.order_type) ? _text(result.order_type) : '',
      customer: who, rows: (result.lines || []).length, total: result.total ?? null,
    }];
  } catch (exc) {
    if (exc instanceof NotQuoted) {
      console.log(`  Mail: no quote for ${name} from ${came}: ${exc.message}`);
      message = `${exc.message}.`;
    } else if (exc instanceof QuoteError) {
      if (exc.retry) {
        console.log(`  Mail: ${name} from ${came} waits for the next check, MYOB is busy: ${exc.message}`);
        return ['waiting', { ...seen, message: `MYOB is busy, trying again: ${exc.message}` }];
      }
      console.log(`  Mail: no quote for ${name} from ${came}, MYOB refused it: ${exc.message}`);
      message = `MYOB refused it: ${exc.message}`;
    } else { // MYOB or the network down
      console.log(`  Mail: ${name} from ${came} waits for the next check: ${_why(exc)}`);
      return ['waiting', { ...seen, message: `MYOB can't be reached, trying again: ${_why(exc)}` }];
    }
  }
  _state.not_quoted += 1;
  return ['not_quoted', { ...seen, message }];
}

/** [file name, bytes] of every PDF in the mail, also those in a forwarded mail. */
export async function _pdfs(msg) {
  const found = [];
  for (const part of msg.attachments || []) {
    if (part.contentType === 'message/rfc822') {
      // a mail forwarded as an attachment: its PDFs, where it sits among the others
      if (part.content && part.content.length) found.push(...await _pdfs(await _parse(part.content)));
      continue;
    }
    const name = part.filename || '';
    if (part.contentType !== 'application/pdf' && !name.toLowerCase().endsWith('.pdf')) continue;
    const raw = part.content;
    if (raw && raw.length) found.push([name || 'document.pdf', raw]);
  }
  return found;
}

/** The document read, and its lines that can be quoted (an item code and a quantity).
 * Throws NotQuoted when there are none: it isn't something to quote. */
export async function _read(raw, filename) {
  if (raw.length > MAX_DOCUMENT_BYTES) throw new NotQuoted('it is over 30 MB');
  let data;
  try {
    data = await read_lines(raw, filename);
  } catch (exc) {
    if (exc instanceof UnreadableDocument) throw new NotQuoted(pyRstrip(_str(exc), '.'));
    throw new NotQuoted(`it could not be read: ${_str(exc)}`);
  }
  const read = _truthy(data.lines) ? data.lines : [];
  const lines = read.filter(ln => _truthy(ln.code) && _number(ln.quantity) > 0);
  if (!lines.length) {
    throw new NotQuoted(read.length ? `none of the ${read.length} lines read from it matched an item code`
      : 'no lines to quote were found in it');
  }
  return [data, lines];
}

/** Create the quote in MYOB. Returns [MYOB's answer, who it is for]. */
export async function _make(data, lines, filename, sender_name, sender, subject) {
  const named = pyStrip(_text(data.customer));
  const customer = await _customer(named, pyStrip(sender_name));
  if (!customer) {
    const tried = [[named, 'the name on the PDF'], [pyStrip(sender_name), 'the sender']]
      .filter(([n]) => [...n].length >= 2).map(([n, where]) => `${pyRepr(n)} (${where})`);
    throw new NotQuoted('No one MYOB customer is ' + (tried.join(' or ') || 'named on the PDF')
      + ', and MAIL_DEFAULT_CUSTOMER is blank');
  }

  const check = [];
  const left_out = [];
  for (const ln of _truthy(data.lines) ? data.lines : []) {
    const what = pyStrip(_text(ln.description)) || 'a line';
    if (!lines.includes(ln)) {
      left_out.push(what);
    } else if (ln.confidence === 'low' || ln.match_confidence === 'low' || _truthy(ln.unit_warning)) {
      // the lines the page marks "unsure" for a person to look at
      check.push(`${ln.code} for ${what}`);
    }
  }
  const note = [`Made from an email from ${sender_name ? `${sender_name} <${sender}>` : sender}: `
    + `"${subject}", ${filename}.`];
  if (_truthy(customer.default)) {
    note.push(`Customer not found (${named || 'the document names none'}): `
      + `quoted to ${MAIL_DEFAULT_CUSTOMER}, change it if needed.`);
  }
  if (check.length) note.push('Check these lines: ' + check.join('; '));
  if (left_out.length) note.push('Not quoted, no item code or quantity: ' + left_out.join('; '));
  if (_truthy(data.notes)) note.push(_text(data.notes));

  const body = {
    customer_id: customer.id,
    branch: MYOB_BRANCH,
    warehouse: MYOB_WAREHOUSE,
    reference: pyStrip(_text(data.reference)),
    // the page's own default description
    description: _cut([pyStrip(_text(data.site_address)), named].filter(Boolean).join(' — '), 250),
    note: note.join('\n'),
    lines: lines.map(ln => ({
      code: ln.code,
      quantity: ln.quantity,
      uom: _or(ln.uom, ln.unit, ''),
      description: ln.description ?? null,
      cut_lengths: _or(ln.cut_lengths, ''),
      unit_price: null, // MYOB prices it from the customer's price class
    })),
  };
  const who = `${customer.id} (${_or(customer.name, 'MAIL_DEFAULT_CUSTOMER')})`;
  return [await create_quote(body), who];
}

/** The MYOB customer that is exactly the first of these names to be one (the one the page
 * would pick), else MAIL_DEFAULT_CUSTOMER, else null. */
export async function _customer(...names) {
  for (const name of names) {
    if ([...name].length >= 2) {
      const exact = (await find_customers(name)).filter(c => _truthy(c.exact));
      if (exact.length === 1) return exact[0];
    }
  }
  if (MAIL_DEFAULT_CUSTOMER) return { id: MAIL_DEFAULT_CUSTOMER, name: '', default: true };
  return null;
}

// --------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------

/** The answer to an XOAUTH2 login (Gmail, Outlook): the sign-in first. When the server
 * refuses it, it sends its reasons back as a second question, which an empty answer ends.
 * (imapflow does this itself from {user, accessToken}; kept for the record.) */
export function _xoauth2(email, token) {
  const asked = [];
  return () => {
    if (asked.length) return Buffer.alloc(0);
    asked.push(true);
    return signin.xoauth2(email, token);
  };
}

/** A folder name or search word in quotes, as IMAP needs for spaces ("Quote Requests"). */
export function _imap_string(s) {
  if (s.startsWith('"')) return s;
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/** The folder name for imapflow, which quotes it itself: MAIL_FOLDER written in quotes
 * already ("\"Quote Requests\"") is unquoted. */
function _folder(s) {
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(s);
  return m ? m[1].replace(/\\(.)/g, '$1') : s;
}

/** A mail taken apart. */
function _parse(raw) {
  return simpleParser(raw, {
    skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, skipTextLinks: true, keepCidLinks: true,
  });
}

/** Every value of a header of the mail itself, top first, unfolded as Python's email does
 * (the line breaks go, the spaces after them stay). */
function _headers(msg, name) {
  return (msg.headerLines || []).filter(h => h.key === name).map(h => {
    const line = String(h.line);
    const value = line.slice(line.indexOf(':') + 1).replace(/\r?\n/g, '');
    return value.replace(/^[ \t]+/, '');
  });
}

export function _now() {
  return isoNow();
}

/** When the mail was sent, with its time zone, for the page to show in its own. */
export function _received(msg) {
  const said = _headers(msg, 'date')[0];
  if (!said) return '';
  let s = said.replace(/\([^()]*\)/g, ' ').trim();
  // "-0000" says no time zone is known: read as this computer's own time, as Python does
  s = s.replace(/\s-0000$/, '');
  const t = Date.parse(s);
  return Number.isNaN(t) ? '' : isoNow(true, new Date(t));
}

/** float(x), 0.0 when it isn't a number. */
export function _number(x) {
  if (typeof x === 'number') return x;
  if (typeof x === 'boolean') return Number(x);
  if (typeof x === 'string') return pyFloat(x) ?? 0.0;
  return 0.0;
}

export function _text(x) {
  if (x === null || x === undefined) return '';
  if (x instanceof Uint8Array) return Buffer.from(x).toString('utf8');
  if (Array.isArray(x)) return x.filter(v => v !== null && v !== undefined).map(_text).join(' ');
  if (x === true) return 'True';
  if (x === false) return 'False';
  if (typeof x === 'object') return pyRepr(x);
  return String(x);
}

/** An error as a sentence: an IMAP refusal as the server's own words, as imaplib gave them
 * ("[AUTHENTICATIONFAILED] Invalid credentials (Failure)"). */
export function _why(exc) {
  if (exc && exc.responseText) {
    return exc.serverResponseCode ? `[${exc.serverResponseCode}] ${exc.responseText}` : String(exc.responseText);
  }
  return _str(exc) || (exc && exc.constructor ? exc.constructor.name : 'Error');
}

/** str(exc) */
function _str(exc) {
  return exc instanceof Error ? exc.message : String(exc ?? '');
}

// Python's (imaplib.IMAP4.abort, OSError): the connection went, or the network is down
const _CONNECTION_CODES = new Set([
  'NoConnection', 'EConnectionClosed', 'StateLogout', 'ClosedAfterConnectText', 'ClosedAfterConnectTLS',
  'CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT', 'ProxyError', 'EPROXY',
]);

function _connection_lost(exc) {
  if (exc instanceof RequestException) return true;
  if (!exc || typeof exc.code !== 'string') return false;
  return _CONNECTION_CODES.has(exc.code) || typeof exc.errno === 'number' || Boolean(exc.syscall)
    || /^(E[A-Z]+|ERR_TLS_|ERR_SSL_|CERT_|DEPTH_|UNABLE_TO_|SELF_SIGNED)/.test(exc.code);
}

function _isDict(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array);
}

function _truthy(v) {
  if (v === null || v === undefined || v === false || v === 0 || v === '' || Number.isNaN(v)) return false;
  if (Array.isArray(v) || v instanceof Uint8Array) return v.length > 0;
  if (v instanceof Set || v instanceof Map) return v.size > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** Python's `a or b or c` */
function _or(...xs) {
  for (const x of xs.slice(0, -1)) if (_truthy(x)) return x;
  return xs.at(-1);
}

/** s[:n] in characters */
function _cut(s, n) {
  return [...String(s)].slice(0, n).join('');
}

function _isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
