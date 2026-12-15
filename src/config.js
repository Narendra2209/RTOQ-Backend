/**
 * Settings and file locations.
 *
 * Settings come from RTOQ-Backend/.env (or the real environment, which wins).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { pyStrip, pyInt } from './py.js';

export const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// QUOTE_BRIDGE_DATA_DIR: another data folder (tests run against a copy, never the real one)
export const DATA_DIR = process.env.QUOTE_BRIDGE_DATA_DIR
  ? path.resolve(process.env.QUOTE_BRIDGE_DATA_DIR)
  : path.join(BACKEND_DIR, 'data');
// The page's folder sits next to this one: RTOQ-Frontend in the split repos, frontend
// in the original single-folder layout.
const isDir = p => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
export const FRONTEND_DIR = [path.join(BACKEND_DIR, '..', 'RTOQ-Frontend'), path.join(BACKEND_DIR, '..', 'frontend')]
  .find(isDir) || path.join(BACKEND_DIR, '..', 'frontend');
export const FRONTEND_DIST = path.join(FRONTEND_DIR, 'build');

export const ITEMS_CACHE = path.join(DATA_DIR, 'items.json');
export const ITEMS_CSV = path.join(DATA_DIR, 'items.csv');
export const SYNONYMS_CSV = path.join(DATA_DIR, 'synonyms.csv');
// A copy of every uploaded document. On Render this folder is wiped by each deploy.
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

export const ENV_FILE = path.join(BACKEND_DIR, '.env');
// Set outside .env (Render's dashboard, the shell): these win over .env, now and on re-reads
const _FROM_ENVIRONMENT = new Set(Object.keys(process.env));

/** The settings in a .env file ({} when there is none). */
function readEnvFile(file) {
  return parseEnv(fs.readFileSync(file, 'utf8'));
}

// as python-dotenv's load_dotenv: fills in what the environment doesn't already set
try {
  for (const [key, value] of Object.entries(readEnvFile(ENV_FILE))) {
    if (!(key in process.env)) process.env[key] = value;
  }
} catch (exc) {
  if (exc.code !== 'ENOENT') console.log(`  .env could not be read (${exc.message})`);
}

// --------------------------------------------------------------------------
// Settings
// --------------------------------------------------------------------------

export function cfg(key, defaultValue = '') {
  return pyStrip(process.env[key] ?? defaultValue);
}

const _env_file = { mtime: null, values: {} };

/** A setting as it is now, for those that can be filled in while the backend runs (the
 * Google and Microsoft sign-in): .env is read again once it has been saved since the last
 * look, so no restart is needed. Set outside .env, it wins, as at start. */
export function fresh(key, defaultValue = '') {
  if (_FROM_ENVIRONMENT.has(key)) return cfg(key, defaultValue);
  let mtime = null;
  try {
    mtime = fs.statSync(ENV_FILE).mtimeMs;
  } catch {
    mtime = null;
  }
  if (mtime !== _env_file.mtime) {
    try {
      _env_file.values = mtime !== null ? readEnvFile(ENV_FILE) : {};
    } catch (exc) { // a half-saved file: keep what was read before
      console.log(`  .env could not be read again (${exc.message}); keeping the settings read before`);
    }
    _env_file.mtime = mtime;
  }
  const value = _env_file.values[key];
  return pyStrip(value ?? defaultValue);
}

export const MYOB_BASE_URL = cfg('MYOB_BASE_URL').replace(/\/+$/, '');
export const MYOB_AUTH_MODE = cfg('MYOB_AUTH_MODE', 'cookie').toLowerCase();
export const MYOB_ENDPOINT_VERSION = cfg('MYOB_ENDPOINT_VERSION', '20.200.001');
export const MYOB_USERNAME = cfg('MYOB_USERNAME');
export const MYOB_PASSWORD = cfg('MYOB_PASSWORD');
export const MYOB_COMPANY = cfg('MYOB_COMPANY');
export const MYOB_BRANCH = cfg('MYOB_BRANCH');
export const MYOB_WAREHOUSE = cfg('MYOB_WAREHOUSE');
export const MYOB_CLIENT_ID = cfg('MYOB_CLIENT_ID');
export const MYOB_CLIENT_SECRET = cfg('MYOB_CLIENT_SECRET');
export const QUOTE_ORDER_TYPE = cfg('QUOTE_ORDER_TYPE', 'QT');

// The page's own address when it is served from somewhere else (on Render it is a static
// site on its own domain, so the browser treats every /api call as cross-origin and the
// answers need to say that address is allowed). Comma-separated for more than one. Blank
// locally, where the page and the API already share an origin.
export const FRONTEND_ORIGINS = cfg('FRONTEND_ORIGIN').split(',')
  .map(o => pyStrip(o)).filter(Boolean).map(o => o.replace(/\/+$/, ''));

export function cfg_int(key, defaultValue) {
  const n = pyInt(cfg(key) || String(defaultValue));
  if (n === null) {
    console.log(`  ${key} in .env is not a whole number; using ${defaultValue}`);
    return defaultValue;
  }
  return n;
}

// Where the backend listens. The React page (frontend, port 3435) passes /api calls here.
// (On Render, server.js listens on Render's PORT instead.)
export const BACKEND_PORT = cfg_int('BACKEND_PORT', 2324);

// Quotes from mail (mailbox.js). The mailbox is checked when the host, login and password
// are all set; MAIL_CHECK_SECONDS=0 turns it off while keeping them.
export const MAIL_IMAP_HOST = cfg('MAIL_IMAP_HOST');
export const MAIL_IMAP_PORT = cfg_int('MAIL_IMAP_PORT', 993);
export const MAIL_USERNAME = cfg('MAIL_USERNAME');
export const MAIL_PASSWORD = cfg('MAIL_PASSWORD');
export const MAIL_FOLDER = cfg('MAIL_FOLDER') || 'INBOX';
export const MAIL_CHECK_SECONDS = cfg_int('MAIL_CHECK_SECONDS', 60);
// Unread mail older than this many days is never quoted, so a backlog isn't.
export const MAIL_LOOKBACK_DAYS = Math.max(0, cfg_int('MAIL_LOOKBACK_DAYS', 2));
// MYOB customer code for a document whose customer can't be found; blank = no quote.
export const MAIL_DEFAULT_CUSTOMER = cfg('MAIL_DEFAULT_CUSTOMER');
// Only mail from these addresses is read (comma-separated); blank = mail from anyone.
export const MAIL_ALLOWED_SENDERS = cfg('MAIL_ALLOWED_SENDERS').split(',')
  .map(a => pyStrip(a).toLowerCase()).filter(Boolean);
// What happened to each mail, for the page's "Quotes from mail" list.
export const MAIL_LOG = path.join(DATA_DIR, 'mail_log.json');

// "Connect Google" and "Connect Microsoft" on the page (signin.js): a mailbox is read with
// the account's own sign-in instead of a password. signin.js reads these with fresh(), so
// they can be filled in (and checked, Setup on the page) without restarting the backend.
// Google: an OAuth client from Google Cloud Console (APIs & Services > Credentials >
// OAuth client ID, type "Web application").
export const GOOGLE_CLIENT_ID = cfg('GOOGLE_CLIENT_ID');
export const GOOGLE_CLIENT_SECRET = cfg('GOOGLE_CLIENT_SECRET');
// Microsoft (Outlook.com, Hotmail, Microsoft 365): an app registration from the Azure
// portal (Microsoft Entra ID > App registrations), with a client secret.
export const MICROSOFT_CLIENT_ID = cfg('MICROSOFT_CLIENT_ID');
export const MICROSOFT_CLIENT_SECRET = cfg('MICROSOFT_CLIENT_SECRET');
// "common": personal and work accounts. A tenant ID: only that organisation's accounts
// (needed when the app registration is "single tenant").
export const MICROSOFT_TENANT = cfg('MICROSOFT_TENANT') || 'common';
// Where the sign-in sends the browser back to. Blank = the page's own address
// (http://localhost:3435, https://rtoq-frontend.onrender.com), which hands it on to the
// backend. Either way it has to be listed under the app's redirect URIs.
export const SIGNIN_REDIRECT_URI = cfg('SIGNIN_REDIRECT_URI') || cfg('GOOGLE_REDIRECT_URI');
// The sign-ins kept between restarts (refresh tokens: as secret as passwords)
export const SIGNINS_FILE = path.join(DATA_DIR, 'signins.json');
// Where a Google sign-in was kept before Microsoft could be connected too (moved on start)
export const GOOGLE_TOKEN = path.join(DATA_DIR, 'google_token.json');

export const ENTITY = `${MYOB_BASE_URL}/entity/Default/${MYOB_ENDPOINT_VERSION}`;
