/**
 * Settings and file locations.
 *
 * Settings come from backend/.env (or the real environment, which wins). Next.js loads
 * .env itself; server.mjs loads it too, before the port is read.
 */

import path from 'node:path';

export const BACKEND_DIR = process.env.QB_BACKEND_DIR || process.cwd();
export const DATA_DIR = path.join(BACKEND_DIR, 'data');
export const FRONTEND_DIST = path.join(BACKEND_DIR, '..', 'frontend', 'dist');

export const ITEMS_CACHE = path.join(DATA_DIR, 'items.json');
export const ITEMS_CSV = path.join(DATA_DIR, 'items.csv');
export const SYNONYMS_CSV = path.join(DATA_DIR, 'synonyms.csv');

// --------------------------------------------------------------------------
// Settings
// --------------------------------------------------------------------------

function cfg(key, fallback = '') {
  const v = process.env[key];
  return (v === undefined || v === null ? fallback : String(v)).trim();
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

// Where the backend listens. The React page (frontend, port 3435) passes /api calls here.
export const BACKEND_PORT = Number(cfg('BACKEND_PORT', '2324') || '2324');

export const ENTITY = `${MYOB_BASE_URL}/entity/Default/${MYOB_ENDPOINT_VERSION}`;
