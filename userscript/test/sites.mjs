/**
 * Does the sync window work on these pages? `node sites.mjs chrome|firefox URL…`
 * One room per page, three pages at a time. Cookie banners are declined, and
 * where a page only builds its player after a click, that click is made - by
 * hand is how a viewer would do it. Bot checks and paywalls are left alone.
 * "URL @Load" first presses the button called Load, "URL @css=…" that element.
 */
import { enterRoom, external, launch, makeRoom, notice, openWindow, shutdown, sleep, startServer, until, video } from './lib.mjs';

const [which, ...urls] = process.argv.slice(2);
const server = await startServer(which === 'firefox' ? 8230 : 8220);
const browser = await launch(which, server.base);

const DECLINE = /^(alle(s)? ablehnen|ablehnen|reject( all)?( cookies)?|decline( all)?|refuse|nur (notwendige|erforderliche|essenzielle).*|(only )?(necessary|essential).*|use necessary.*|do not (accept|consent).*|disagree.*|deny( all)?|weiter ohne.*|continue without.*)$/i;
const PLAY = /^(play|wiedergabe|abspielen|play video|video abspielen|wiedergeben|start|play now|再生)$/i;

/** Middle of the first visible button whose label fits, in any frame. */
async function button(page, pattern) {
  for (const f of page.frames()) {
    try {
      const at = await f.evaluate((source) => {
        const re = new RegExp(source, 'i');
        const all = [];
        const walk = (root) => {
          for (const el of root.querySelectorAll('*')) {
            if (el.matches('button, [role=button], a, .vjs-big-play-button')) all.push(el);
            if (el.shadowRoot) walk(el.shadowRoot);
          }
        };
        walk(document);
        const el = all.find((x) => {
          const r = x.getBoundingClientRect();
          return r.width > 8 && r.height > 8 && r.top < innerHeight && r.bottom > 0 && !x.closest('[data-wwf-notice]') &&
            [x.innerText, x.ariaLabel, x.title].some((t) => t && re.test(t.trim()));
        });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: (el.innerText || el.ariaLabel || el.title).trim().slice(0, 30) };
      }, pattern.source);
      if (!at) continue;
      for (let up = f; up.parentFrame(); up = up.parentFrame()) {
        const box = await (await up.frameElement())?.boundingBox();
        if (!box) return null;
        at.x += box.x; at.y += box.y;
        break; // boundingBox already counts from the top page
      }
      return at;
    } catch { /* frame went away */ }
  }
  return null;
}
/** The element a hint names, scrolled into view. */
const named = (page, hint) => page.evaluate((h) => {
  const all = [];
  const walk = (root) => { for (const el of root.querySelectorAll('*')) { all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
  walk(document);
  const el = h.startsWith('css=')
    ? all.filter((x) => x.matches(h.slice(4))).at(-1)
    : all.find((x) => x.matches('button, [role=button], a') && x.offsetWidth && x.innerText.trim().toLowerCase() === h.toLowerCase());
  if (!el) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, label: h };
}, hint).catch(() => null);
/** Where a viewer would click to start: the middle of the biggest loud video, or of the biggest frame. */
async function middle(page) {
  let best = null;
  for (const f of page.frames()) {
    try {
      const handle = await f.evaluateHandle((top) => {
        const found = [];
        const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'video' ? !el.muted : top && el.localName === 'iframe') found.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
        walk(document);
        const size = (el) => el.offsetWidth * el.offsetHeight * (el.localName === 'video' ? 4 : 1);
        return found.sort((a, b) => size(b) - size(a))[0] ?? null;
      }, f === page.mainFrame());
      const el = handle.asElement();
      let box = await el?.boundingBox();
      // YouTube parks its <video> above the frame until it starts: click the frame instead.
      if (box && f !== page.mainFrame() && await el.evaluate((x) => x.getBoundingClientRect().bottom <= 0)) box = await (await f.frameElement()).boundingBox();
      if (!box || box.width < 200 || box.height < 100) continue;
      const worth = box.width * box.height * ((await el.evaluate((x) => x.localName)) === 'video' ? 4 : 1);
      if (!best || worth > best.worth) best = { worth, x: box.x + box.width / 2, y: box.y + box.height / 2 };
    } catch { /* frame went away */ }
  }
  return best;
}

/** Every video on the page, for the cases that need a look. */
async function inventory(page) {
  const out = [];
  for (const f of page.frames()) {
    try {
      out.push(...await f.evaluate(() => {
        const found = [];
        const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el instanceof HTMLMediaElement) found.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
        walk(document);
        return found.map((v) => `${v.localName}${v.id ? `#${v.id}` : ''} ${v.offsetWidth}x${v.offsetHeight} t=${v.currentTime.toFixed(1)}/${Math.round(v.duration)} ${v.paused ? 'paused' : 'runs'} rs=${v.readyState}${v.muted ? ' muted' : ''}${v.loop ? ' loop' : ''}${v.error ? ` error ${v.error.code}` : ''} in ${location.host}`);
      }));
    } catch (err) { out.push(`${f.url().slice(0, 60)}: ${err.message.slice(0, 80)}`); }
  }
  return out;
}

let opening = Promise.resolve();
async function check(line) {
  const [url, hint] = line.split(' @');
  const did = [];
  const row = { url, found: false, follows: '', steers: '', did };
  const began = Date.now();
  let a, w;
  try {
    const resolved = await server.api('alice', 'POST', '/media/resolve', { url }).catch((e) => ({ error: e.message }));
    const item = resolved.items?.[0];
    row.room = item ? `${item.source}${resolved.syncWindow ? ' (offered)' : ''}: ${item.title}`.slice(0, 70) : (resolved.error ?? 'nothing').slice(0, 70);
    const room = await makeRoom(server);
    row.id = room.id;
    await room.add(item?.source === 'external' ? item : external(url));
    // One at a time: a new window is told apart by being new.
    await (opening = opening.catch(() => undefined).then(async () => {
      a = await enterRoom(browser, server, 'alice', room.id);
      w = await openWindow(browser, a);
    }));
    let played = false;
    let lastNotice = null;
    let clicks = 0;
    for (const end = Date.now() + 26000; Date.now() < end && !played;) {
      await sleep(700);
      const key = await notice(w);
      if (key && key !== lastNotice) did.push(`notice ${key}`);
      lastNotice = key;
      const v = await video(w);
      if (v && !v.paused && v.t > 0.4 && room.state.isPlaying) { played = !key || key === 'waiting'; continue; }
      const no = did.some((d) => d.startsWith('declined')) ? null : await button(w, DECLINE);
      if (no) { await w.mouse.click(no.x, no.y).catch(() => undefined); did.push(`declined "${no.label}"`); continue; }
      if (clicks < 3 && (key === 'click' || key === 'no-video')) {
        const at = (hint && !clicks && (await named(w, hint))) || (key === 'no-video' && (await button(w, PLAY))) || (await middle(w));
        if (at) { clicks += 1; await w.mouse.click(at.x, at.y).catch(() => undefined); did.push(at.label ? `clicked "${at.label}"` : 'clicked the player'); await sleep(900); }
      }
    }
    const line = server.log.filter((l) => l.includes('win-player-found') && l.includes(room.id)).at(-1);
    row.found = Boolean(line);
    if (line) row.how = `${/"frame":true/.test(line) ? 'iframe' : 'page'}, ${line.match(/"videos":(\d+)/)?.[1]} video(s)`;
    const v = await video(w);
    if (!played) {
      row.stuck = `phase ${await a.evaluate(() => document.querySelector('.sync-window-card h2, .sync-window-card')?.innerText.split('\n')[0] ?? '?')}, video ${JSON.stringify(v && { t: v.t, paused: v.paused, rs: v.rs, dur: v.dur })}`;
      if (process.env.SP) await w.screenshot({ path: `${process.env.SP}/site-${new URL(url).hostname}-${which}.png` }).catch(() => undefined);
      return row;
    }
    row.length = Number.isFinite(v.dur) ? `${Math.round(v.dur)}s` : 'live';
    const near = async (limit) => Math.abs(((await video(w))?.t ?? -99) - room.now()) < limit;
    const test = async (name, fn) => { try { await fn(); return name; } catch { return `${name} FAILED`; } };
    const out = [];
    out.push(await test('in step', () => until('', () => near(0.8), 9000)));
    if (v.dur > 40) {
      const to = Math.min(60, v.dur / 2);
      out.push(await test('jump', async () => { room.socket.emit('player:seek', { position: to }); await until('', async () => (await near(1.2)) && Math.abs(room.now() - to) < 12, 9000); }));
    }
    out.push(await test('pause', async () => { room.socket.emit('player:pause', {}); await until('', async () => (await video(w))?.paused, 5000); }));
    out.push(await test('play', async () => { room.socket.emit('player:play', {}); await until('', async () => (await video(w))?.paused === false, 6000); }));
    row.follows = out.join(', ');
    await sleep(1200);
    row.steers = await test('its pause stops the room', async () => {
      await w.keyboard.press('Shift'); // a viewer at the keyboard
      await video(w, 'pause');
      await until('', async () => room.state.isPlaying === false, 4000);
    });
  } catch (err) {
    row.error = err.message.slice(0, 160);
  } finally {
    if (w && (process.env.SHOW_ALL || row.error || row.stuck || /FAILED/.test(row.follows + row.steers))) {
      row.all = await inventory(w).catch(() => []);
      row.log = server.log.filter((l) => l.includes(row.id) && /win-|stall|WARN|waiting|caught/.test(l)).slice(-10).map((l) => l.replace(/"(user|room|browser|hidden|windowHidden)":("[^"]*"|\w+),?/g, '').slice(0, 200));
    }
    row.s = Math.round((Date.now() - began) / 1000);
    await Promise.all([w?.close().catch(() => undefined), a?.close().catch(() => undefined)]);
  }
  return row;
}

const queue = [...urls];
let good = 0;
// Three pages at a time; LANES=1 when a page fails, to rule out plain slowness.
await Promise.all([0, 1, 2].slice(0, Number(process.env.LANES ?? 3)).map(async () => {
  for (let url; (url = queue.shift());) {
    const r = await check(url);
    const ok = r.follows && !/FAILED/.test(r.follows + r.steers);
    if (ok) good += 1;
    console.log(`${ok ? 'ok  ' : 'LOOK'} ${r.url}  (${r.s}s)\n       room: ${r.room}\n       ${[r.found ? `found: ${r.how}` : 'no player found', r.length, r.follows, r.steers, r.stuck, r.error].filter(Boolean).join(' | ')}${r.did.length ? `\n       ${r.did.join(' → ')}` : ''}${[...(r.all ?? []), ...(r.log ?? [])].map((x) => `\n         · ${x}`).join('')}`);
  }
}));
console.log(`${which}: ${good}/${urls.length} fully in sync`);
if (process.env.WWF_LOG) console.log(server.log.filter((l) => /WARN|ERROR/.test(l)).slice(-30).join('\n'));
await shutdown();
process.exit(0);
