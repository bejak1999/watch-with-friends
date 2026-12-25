/**
 * Test bench for wwf-sync.user.js: a real server, Chrome as one viewer, Firefox
 * as the other, each in a throw-away profile. Tampermonkey is replaced by the
 * tiny extension in ./shim - same storage channel, same per-tab object, same
 * worlds - so autoplay rules, window.opener cuts and timers are the real ones.
 *
 *   npm run build && npm i --no-save puppeteer-core
 *   node userscript/test/room.mjs    files|lists|skips|youtube the room without the script
 *   node userscript/test/local.mjs   controls|players|series   fixture pages, no internet
 *                                    closing|opening|moving|tabs|updates   windows, tabs and versions that come and go
 *                                    skips|ads|patience        SponsorBlock, ads or a blocker on one side only
 *                                    nobody|alone              the last window closes
 *                                    people                    who watches along, who has an ad
 *                                    mixed|places|offers|jumps playlists of YouTube, other sites, restreams and files
 *                                    hidden                    a room tab the browser has slowed down
 *   node userscript/test/youtube.mjs watch|gated               the real YouTube
 *   node userscript/test/sites.mjs   chrome|firefox URL…       does it find the player there?
 *   node userscript/test/trace.mjs   chrome|firefox PORT URL   and if not, who touched it?
 *
 * Two test clips are needed, in ./media or wherever WWF_TEST_MEDIA points:
 *   ffmpeg -f lavfi -i testsrc2=s=640x360:r=25:d=90 -f lavfi -i sine=f=330:d=90 -c:v libvpx -g 25 -c:a libopus a.webm
 *   ffmpeg -f lavfi -i testsrc=s=640x360:r=25:d=20 -f lavfi -i sine=f=440:d=20 -c:v libvpx -g 25 -c:a libopus b.webm
 * WWF_LOG=1 prints the server log, SP=folder keeps screenshots of pages that failed.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CHROME = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const FIREFOX = process.env.FIREFOX_PATH || 'C:/Program Files/Mozilla Firefox/firefox.exe';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
const temp = (name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wwf-${name}-`));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};

/**
 * Puppeteer's evaluate counts as a click, which would hide every autoplay
 * problem. Switch that off before loading it.
 */
async function loadPuppeteer() {
  const base = path.dirname(createRequire(import.meta.url).resolve('puppeteer-core/package.json'));
  for (const [file, flag] of [['bidi/Realm.js', 'userActivation'], ['cdp/ExecutionContext.js', 'userGesture']]) {
    const target = path.join(base, 'lib', 'puppeteer', file);
    const src = fs.readFileSync(target, 'utf8');
    if (src.includes(`${flag}: true`)) fs.writeFileSync(target, src.replaceAll(`${flag}: true`, `${flag}: false`));
  }
  const entry = path.join(base, 'lib', 'puppeteer', 'puppeteer-core.js');
  return (await import(pathToFileURL(entry).href)).default;
}

/* ---------------- server ---------------- */

export async function startServer(port) {
  const password = crypto.randomBytes(12).toString('hex');
  const env = { ...process.env, PORT: String(port), DATA_DIR: temp('data'), ADMIN_USERNAME: 'alice', ADMIN_PASSWORD: password, LOG_LEVEL: 'info' };
  const base = `http://localhost:${port}`;
  const log = [];
  let child = null;
  const up = async () => {
    child = spawn(process.execPath, [path.join(ROOT, 'server', 'dist', 'index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => log.push(...String(d).split('\n').filter(Boolean)));
    for (let i = 0; ; i++) {
      if (await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
      if (i > 60) throw new Error(`server did not start:\n${log.join('\n')}`);
      await sleep(150);
    }
  };
  const down = () => new Promise((r) => { child.once('exit', r); child.kill(); setTimeout(r, 2000); });
  cleanups.unshift(down);
  await up();
  const call = async (cookie, method, url, body) => {
    const res = await fetch(`${base}/api${url}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body && JSON.stringify(body) });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${JSON.stringify(data)}`);
    return { data, cookie: res.headers.get('set-cookie')?.split(';')[0] };
  };
  const admin = (await call(null, 'POST', '/auth/login', { username: 'alice', password })).cookie;
  const { codes } = (await call(admin, 'POST', '/admin/codes', {})).data;
  const bob = (await call(null, 'POST', '/auth/register', { code: codes[0], username: 'bob', password, displayName: 'bob' })).cookie;
  /** What a new image does: the server goes away for a moment and comes back with the same data. */
  const restart = async (ms) => { await down(); await sleep(ms); await up(); };
  return { base, log, restart, cookies: { alice: admin, bob }, api: (who, ...rest) => call({ alice: admin, bob }[who], ...rest).then((r) => r.data) };
}

/** A room plus a socket of alice's that queues things and knows what the room is doing. */
export async function makeRoom(server, options = {}) {
  const { io } = createRequire(path.join(ROOT, 'client', 'package.json'))('socket.io-client');
  const { data } = { data: await server.api('alice', 'POST', '/rooms', { name: 'Test', isPublic: true, ...options }) };
  const id = data.id ?? data.room?.id;
  const socket = io(server.base, { path: '/socket.io', extraHeaders: { cookie: server.cookies.alice }, transports: ['websocket'] });
  cleanups.unshift(() => socket.disconnect());
  const room = { id, state: null, queue: [], members: [], waits: 0, socket };
  // This connection only listens. Without a word it would count as a viewer who has the video open.
  const onState = (p) => {
    room.state = p;
    if (p.currentItemId) socket.emit('player:watching', { itemId: p.currentItemId, here: false });
  };
  socket.on('player:state', onState);
  socket.on('player:tick', onState);
  socket.on('queue:state', (p) => { room.queue = p.queue; });
  socket.on('members:state', (p) => { room.members = p.members; });
  socket.on('sync:waiting', (p) => { if (p.waiting) room.waits += 1; });
  await new Promise((r) => socket.on('connect', r));
  await new Promise((r) => socket.emit('room:join', { roomId: id, client: { hidden: true } }, r));
  room.now = () => {
    const s = room.state;
    return s.isPlaying && !s.starting ? s.position + ((Date.now() - s.stateAt) / 1000) * s.rate : s.position;
  };
  room.add = async (...items) => {
    socket.emit('queue:add', { items, silent: true });
    await sleep(300);
  };
  return room;
}

export const external = (url, title = url.split('/').filter(Boolean).pop()) => ({ source: 'external', sourceId: url, url, title });

/** Static files with ranges, on two ports so an iframe can be a foreign domain. */
export async function startFixtures(port, mediaDir) {
  const types = { '.html': 'text/html', '.webm': 'video/webm' };
  for (const p of [port, port + 1]) {
    const server = http.createServer((req, res) => {
      const name = new URL(req.url, 'http://x').pathname;
      const file = name.startsWith('/media/') ? path.join(mediaDir, path.basename(name).replace(/^(slow|stall)-/, '')) : path.join(HERE, 'fixtures', path.basename(name));
      // /media/slow-a.webm: the same clip, but Firefox has to wait for it.
      if (/^\/media\/slow-/.test(name)) {
        const late = /Firefox/.test(req.headers['user-agent']) && !req.slow ? 9000 : 0;
        if (late) { req.slow = true; setTimeout(() => server.emit('request', req, res), late); return; }
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
      const size = fs.statSync(file).size;
      const [, a, b] = req.headers.range?.match(/bytes=(\d+)-(\d*)/) ?? [];
      const from = Number(a ?? 0);
      const to = b ? Number(b) : size - 1;
      res.writeHead(a ? 206 : 200, {
        'content-type': types[path.extname(file)] ?? 'application/octet-stream', 'accept-ranges': 'bytes', 'content-length': to - from + 1,
        'cross-origin-opener-policy': 'same-origin',
        ...(a ? { 'content-range': `bytes ${from}-${to}/${size}` } : {}),
      });
      // /media/stall-a.webm: starts, then dries up for a while in Firefox.
      if (/^\/media\/stall-/.test(name) && /Firefox/.test(req.headers['user-agent']) && from === 0) {
        const part = Math.round(size * 0.06);
        fs.createReadStream(file, { start: 0, end: part }).pipe(res, { end: false });
        setTimeout(() => { if (!res.destroyed) fs.createReadStream(file, { start: part + 1, end: to }).pipe(res); }, 10000);
        return;
      }
      fs.createReadStream(file, { start: from, end: to }).pipe(res);
    });
    await new Promise((r) => server.listen(p, '127.0.0.1', r));
    cleanups.unshift(() => { server.closeAllConnections(); server.close(); });
  }
  return `http://127.0.0.1:${port}`;
}

/* ---------------- browsers ---------------- */

async function buildShim(base, firefox, change) {
  const dir = temp(firefox ? 'ffx' : 'crx');
  for (const f of ['background.js', 'isolated.js', 'gm.js']) fs.copyFileSync(path.join(HERE, 'shim', f), path.join(dir, f));
  // Taken from the server, so what is tested is what viewers install.
  const script = change(await fetch(`${base}/userscript/wwf-sync.user.js`).then((r) => r.text()));
  // Tampermonkey's own window.close() spares the last tab of a window, and the sync window has just the one.
  const installed = script.replaceAll('window.close()', 'void 0');
  const names = 'GM_getValue, GM_setValue, GM_deleteValue, GM_listValues, GM_addValueChangeListener, GM_getTab, GM_saveTab, GM_registerMenuCommand, unsafeWindow';
  fs.writeFileSync(path.join(dir, 'script.js'), `wwfShim(({ ${names} }) => {\n${installed}\n});`);
  const at = { matches: ['*://*/*'], run_at: 'document_start', all_frames: true };
  const manifest = firefox
    ? {
        manifest_version: 2, name: 'gm-shim', version: '1.0', permissions: ['storage', 'tabs', '<all_urls>'],
        browser_specific_settings: { gecko: { id: 'gm-shim@test' } }, background: { scripts: ['background.js'] },
        content_scripts: [{ ...at, js: ['isolated.js', 'gm.js', 'script.js'] }],
      }
    : {
        manifest_version: 3, name: 'gm-shim', version: '1.0', permissions: ['storage', 'tabs'], host_permissions: ['<all_urls>'],
        background: { service_worker: 'background.js' },
        content_scripts: [{ ...at, js: ['isolated.js'] }, { ...at, world: 'MAIN', js: ['gm.js', 'script.js'] }],
      };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

export async function launch(which, base, { shim = true, script = (js) => js, headless = process.env.HEADFUL ? false : true, chromeArgs = [], ignoreDefaultArgs = [] } = {}) {
  const puppeteer = await loadPuppeteer();
  const firefox = which === 'firefox';
  const dir = shim ? await buildShim(base, firefox, script) : null;
  const browser = await puppeteer.launch(
    firefox
      ? { browser: 'firefox', executablePath: FIREFOX, headless, defaultViewport: null, args: ['--width=1300', '--height=820'], extraPrefsFirefox: { 'media.volume_scale': '0.0', 'intl.accept_languages': 'de,en', ...(process.env.WWF_AUTOPLAY ? { 'media.autoplay.default': 0 } : {}) } }
      : { executablePath: CHROME, headless, ignoreDefaultArgs, defaultViewport: null, pipe: true, enableExtensions: dir ? [dir] : false, args: ['--mute-audio', '--window-size=1300,820', '--lang=de', ...chromeArgs, ...(process.env.WWF_AUTOPLAY ? ['--autoplay-policy=no-user-gesture-required'] : [])] }
  );
  if (firefox && dir) await browser.installExtension(dir);
  cleanups.unshift(() => browser.close().catch(() => undefined));
  return browser;
}

/** A signed-in viewer sitting in a room. Clicks go through real mouse input. */
export async function enterRoom(browser, server, who, roomId) {
  const page = await browser.newPage();
  await page.goto(`${server.base}/api/health`);
  const [name, value] = server.cookies[who].split('=');
  await page.setCookie({ name, value: decodeURIComponent(value), url: server.base, domain: 'localhost', path: '/' });
  await page.goto(`${server.base}/rooms/${roomId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.controls', { timeout: 15000 });
  return page;
}

export async function clickText(page, text, timeout = 15000) {
  const until = Date.now() + timeout;
  let before = null;
  for (;;) {
    const at = await page.evaluate((t) => {
      const el = [...document.querySelectorAll('button, a')].find((b) => b.innerText.trim().includes(t) && !b.disabled);
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, text);
    // Not while the layout still moves, or the click lands next to it.
    if (at && before && at.x === before.x && at.y === before.y) return page.mouse.click(at.x, at.y);
    before = at;
    if (Date.now() > until) throw new Error(`no button "${text}" on ${page.url()}: ${(await page.evaluate(() => document.querySelector('.stage')?.innerText ?? document.body.innerText)).slice(0, 300)}`);
    await sleep(150);
  }
}

/** Press "Open the sync window" and return that window. */
export async function openWindow(browser, room, label = 'Open the sync window') {
  const before = new Set(await browser.pages());
  await clickText(room, label);
  for (let i = 0; i < 60; i++) {
    const fresh = (await browser.pages()).find((p) => !before.has(p));
    if (fresh) return fresh;
    await sleep(150);
  }
  throw new Error('the sync window did not open');
}

/** A frame can vanish at any moment, and Puppeteer then throws before there is a promise to catch. */
async function inFrame(frame, fn, ...args) {
  try {
    return await frame.evaluate(fn, ...args);
  } catch {
    return null;
  }
}

/** State of the main video in the page, whatever frame or shadow root holds it. `act` calls one of its methods first. */
export async function video(page, act = null) {
  const read = (method) => {
    const found = [];
    const walk = (root) => {
      found.push(...root.querySelectorAll('video'));
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
        if (el.localName === 'iframe') try { if (el.contentDocument?.URL.startsWith('about:')) walk(el.contentDocument); } catch { /* foreign */ }
      }
    };
    walk(document);
    const v = found.find((x) => x.id === 'v') ?? found.sort((a, b) => b.offsetWidth * b.offsetHeight - a.offsetWidth * a.offsetHeight)[0];
    if (v && method) v[method]();
    return v ? { t: v.currentTime, paused: v.paused, rate: v.playbackRate, dur: v.duration, ended: v.ended, rs: v.readyState, muted: v.muted, at: Date.now() } : null;
  };
  let best = null;
  let where = null;
  for (const f of page.frames()) {
    const v = await inFrame(f, read, null);
    // Ads in other frames run muted and are not what anybody came for.
    const worth = (x) => x.rs + (x.muted ? 0 : 10);
    if (v && (!best || worth(v) > worth(best))) [best, where] = [v, f];
  }
  return act && where ? inFrame(where, read, act) : best;
}

/**
 * What SponsorBlock does to a player, at its most stubborn: whenever the video
 * is inside one of these parts, however it got there, it goes to the part's end.
 */
export async function skipParts(page, parts, { reload = false } = {}) {
  const arm = (list) => {
    const go = () => {
      const v = document.getElementById('v') ?? document.querySelector('video');
      if (!v) return false;
      const skip = () => {
        const hit = !v.paused && window.__parts.find(([from, to]) => v.currentTime >= from - 0.02 && v.currentTime < to - 0.1);
        if (hit) { window.__skips += 1; v.currentTime = hit[1]; }
      };
      if (!window.__parts) { for (const type of ['timeupdate', 'seeking', 'playing']) v.addEventListener(type, skip); setInterval(skip, 50); }
      window.__parts = list;
      window.__skips = 0;
      return true;
    };
    if (!go()) document.addEventListener('DOMContentLoaded', go);
  };
  if (reload) await page.evaluateOnNewDocument(arm, parts);
  else await page.evaluate(arm, parts);
}
export const skips = (page) => page.evaluate(() => window.__skips);

/** Key of the notice on show, in the page or in the frame that holds the player. */
export async function notice(page) {
  for (const f of page.frames()) {
    const key = await inFrame(f, () => document.querySelector('[data-wwf-notice]')?.dataset.wwfNotice ?? null);
    if (key) return key;
  }
  return null;
}

export async function until(what, check, timeout = 12000) {
  const end = Date.now() + timeout;
  let last;
  for (;;) {
    last = await check();
    if (last) return last;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(200);
  }
}

/* ---------------- running ---------------- */

export async function run(name, cases) {
  const only = process.argv.slice(2);
  const results = [];
  const started = Date.now();
  let failed = 0;
  try {
    for (const [title, fn] of cases) {
      if (only.length && !only.some((o) => title.includes(o))) continue;
      const at = Date.now();
      try {
        const note = await fn();
        results.push(`  ok    ${title} (${((Date.now() - at) / 1000).toFixed(1)}s)${note ? ` - ${note}` : ''}`);
      } catch (err) {
        failed += 1;
        results.push(`  FAIL  ${title}: ${err.message}`);
      }
      console.log(results.at(-1));
    }
  } finally {
    await shutdown();
  }
  console.log(`${name}: ${results.length - failed}/${results.length} ok in ${Math.round((Date.now() - started) / 1000)}s`);
  process.exit(failed ? 1 : 0);
}

export async function shutdown() {
  for (const fn of cleanups.splice(0)) await Promise.resolve().then(fn).catch(() => undefined);
}

export function assert(ok, message) {
  if (!ok) throw new Error(message);
}
