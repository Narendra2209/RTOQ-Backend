/**
 * Quote Bridge - backend server.
 *
 * Reads a quote request or roof report (PDF) on this computer, pulls out the line items,
 * matches them to MYOB Advanced inventory codes, and creates a Quote in MYOB.
 *
 * Run:  npm start     (node server.js: API on http://127.0.0.1:2324, BACKEND_PORT in .env)
 * then start the page in ../RTOQ-Frontend (npm run dev) and open http://127.0.0.1:3435.
 *
 * On Render (it sets RENDER and PORT) it listens on 0.0.0.0:$PORT instead, as gunicorn did
 * there. One process on purpose: the item catalogue, the sync progress and the MYOB login
 * all live in this process's memory, and MYOB only allows a few API logins at once.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import * as mailbox from './src/mailbox.js';
import * as store from './src/store.js';
import { BACKEND_PORT, FRONTEND_DIST } from './src/config.js';
import { app } from './src/routes.js';

const ON_RENDER = Boolean(process.env.RENDER);
const HOST = ON_RENDER ? '0.0.0.0' : '127.0.0.1';
const PORT = ON_RENDER ? Number(process.env.PORT) || 10000 : BACKEND_PORT;

store.load_items();
if (ON_RENDER) {
  console.log(`  Quote Bridge: ${store._items.length} item codes loaded`);
  // Quotes from mail, when the MAIL_ settings are filled in (src/mailbox.js)
  mailbox.start();
} else {
  console.log(`\n  Quote Bridge backend running at http://127.0.0.1:${PORT}`);
  console.log(`  Item catalogue: ${store._items.length} codes loaded`);
  // Quotes from mail, when MAIL_ is filled in in .env (src/mailbox.js)
  mailbox.start();
  console.log();
  let built = false;
  try {
    built = fs.statSync(path.join(FRONTEND_DIST, 'index.html')).isFile();
  } catch {
    built = false;
  }
  if (!built) console.log('  The frontend is not built yet: run `npm install` then `npm run build` in ../RTOQ-Frontend\n');
}

// A background task (the mailbox, an item pull from MYOB) that fails in a way nobody caught
// is reported, as a Python thread's exception was, and the backend keeps serving the page.
process.on('unhandledRejection', exc => {
  console.log(`  Unexpected error in a background task (the backend keeps running):\n${exc && exc.stack ? exc.stack : exc}`);
});

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** One line per request in the backend window, as the Python development server wrote it:
 * 127.0.0.1 - - [15/Dec/2026 07:57:41] "GET /api/status HTTP/1.1" 200 - */
function logRequest(req, res) {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const when = `${p(d.getDate())}/${MONTHS[d.getMonth()]}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  process.stderr.write(`${req.socket.remoteAddress} - - [${when}] "${req.method} ${req.url} HTTP/${req.httpVersion}" ${res.statusCode} -\n`);
}

const server = http.createServer((req, res) => {
  if (!ON_RENDER) res.on('finish', () => logRequest(req, res));
  app(req, res).catch(exc => {
    console.error(exc);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    } else {
      res.destroy();
    }
  });
});
// gunicorn's --timeout 300: a big PDF and MYOB's own 180 s call fit in it
server.requestTimeout = 300 * 1000;
server.on('error', exc => {
  if (exc.code === 'EADDRINUSE') {
    console.log(`Address already in use\nPort ${PORT} is in use by another program. Either identify and stop that `
      + 'program, or start the server with a different port.');
  } else {
    console.log(`  The backend could not start: ${exc.message}`);
  }
  process.exit(1);
});
server.listen(PORT, HOST);
