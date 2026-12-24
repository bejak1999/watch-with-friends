import fs from 'fs';
import path from 'path';
import { Router, type Request, type Response } from 'express';
import { createLogger } from '../services/logger';

const log = createLogger('userscript');

/** server/src in development and server/dist in the image sit equally deep. */
const FILE = path.resolve(__dirname, '..', '..', '..', 'userscript', 'wwf-sync.user.js');

function source(): string | null {
  try {
    return fs.readFileSync(FILE, 'utf8');
  } catch (err) {
    log.error('the sync userscript is missing from this build', { file: FILE, message: (err as Error).message });
    return null;
  }
}

/** The version this server hands out, so the room can say "yours is older". */
export function syncScriptVersion(): string | null {
  return source()?.match(/^\/\/ @version\s+(\S+)/m)?.[1] ?? null;
}

/**
 * Address the viewer's browser uses for this server. The script obeys only pages
 * from there, so it has to be exact - and behind a tunnel this process sees
 * plain http, which is why the page the link was clicked on is asked first.
 */
function publicOrigin(req: Request): string | null {
  const host = String(req.headers.host ?? '').toLowerCase();
  if (!/^([a-z0-9.-]+|\[[0-9a-f:.]+\])(:\d{1,5})?$/.test(host)) return null;
  try {
    const from = new URL(String(req.headers.referer ?? ''));
    if (from.host.toLowerCase() === host && /^https?:$/.test(from.protocol)) return from.origin;
  } catch {
    /* typed in, or fetched by Tampermonkey's update check */
  }
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim();
  const proto = forwarded === 'https' || forwarded === 'http' ? forwarded : req.protocol === 'https' ? 'https' : 'http';
  return `${proto}://${host}`;
}

/** The file with this server's address filled in: whom to obey, where to update. */
function forServer(js: string, origin: string): string {
  const base = `${origin}/userscript/wwf-sync`;
  return js
    .replace(/^\/\/ ==\/UserScript==/m, `// @updateURL    ${base}.meta.js\n// @downloadURL  ${base}.user.js\n// ==/UserScript==`)
    .replace(/const BUILT_FOR = '';/, `const BUILT_FOR = '${origin}';`);
}

function send(req: Request, res: Response, pick: (js: string) => string): void {
  const js = source();
  const origin = publicOrigin(req);
  if (!js || !origin) {
    res.status(js ? 400 : 404).type('text/plain').send(js ? 'Bad host name' : 'This build has no userscript');
    return;
  }
  // A CDN in front would happily keep a .js file for hours and hide updates.
  res.setHeader('Cache-Control', 'no-store');
  res.type('text/javascript').send(pick(forServer(js, origin)));
}

/**
 * Public on purpose: Tampermonkey checks for updates without the viewer's
 * login, and the script holds nothing but this server's own address.
 */
export const userscriptRouter = Router();
userscriptRouter.get('/wwf-sync.user.js', (req, res) => send(req, res, (js) => js));
userscriptRouter.get('/wwf-sync.meta.js', (req, res) =>
  send(req, res, (js) => js.slice(0, js.indexOf('// ==/UserScript==')) + '// ==/UserScript==\n')
);

/**
 * Where the sync window starts out, and where it waits while a video plays in
 * the room itself. Being on our own address lets the userscript mark the window
 * as the sync window before it moves on to a foreign page.
 */
const WINDOW_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sync window - Watch With Friends</title>
<style>
  html, body { height: 100%; margin: 0; }
  body { display: grid; place-items: center; background: #0c0d12; color: #e8eaf2; font: 16px/1.5 system-ui, sans-serif; }
  main { max-width: 440px; padding: 24px; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 8px; }
  p { margin: 0 0 16px; color: #a2a8bd; }
  a { display: inline-block; padding: 9px 16px; border-radius: 9px; background: #7c5cff; color: #fff; text-decoration: none; }
  a:focus-visible { outline: 3px solid #fff; outline-offset: 2px; }
</style>
</head>
<body>
<main id="wwf-window" role="status">
  <h1 id="wwf-title">Opening the video…</h1>
  <p id="wwf-text">This window follows the room.</p>
  <a id="wwf-install" href="/userscript/wwf-sync.user.js" hidden>Install the userscript</a>
</main>
<script>
  // The userscript takes this page over. If nothing does, say what is missing.
  setTimeout(function () {
    if (document.documentElement.dataset.wwfSync) return;
    document.getElementById('wwf-title').textContent = 'The userscript is not running here';
    document.getElementById('wwf-text').textContent =
      'This window needs the Watch With Friends userscript in Tampermonkey. Install it, reload the room and open the window again. In Chrome, Tampermonkey also needs "Allow User Scripts" switched on in its extension settings.';
    document.getElementById('wwf-install').hidden = false;
  }, 3000);
</script>
</body>
</html>
`;

export function syncWindowPage(_req: Request, res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(WINDOW_PAGE);
}
