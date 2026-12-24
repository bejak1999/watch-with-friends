/**
 * Who touched the player, and when? `node trace.mjs chrome|firefox PORT URL [clicks]`
 * For the pages sites.mjs reports as LOOK. In Firefox the userscript works from
 * outside the page, so its own calls show up only through the events they cause.
 * BASE=1 leaves the script out and just clicks the player, for comparison.
 */
import { enterRoom, external, launch, makeRoom, notice, openWindow, startServer, sleep, shutdown, video } from './lib.mjs';

const [which, port, url, clicks = 1] = process.argv.slice(2);
const server = await startServer(Number(port));
const base = Boolean(process.env.BASE);
const browser = await launch(which, server.base, { shim: !base });
const room = await makeRoom(server);
await room.add(external(url));
let w;
if (base) {
  w = await browser.newPage();
  await w.bringToFront();
  void w.goto(url).catch(() => undefined);
} else w = await openWindow(browser, await enterRoom(browser, server, 'alice', room.id));
const began = Date.now();

const hook = () => {
  if (window.__wwfTrace) return;
  const log = (window.__wwfTrace = []);
  const say = (s) => log.push(`${Date.now() % 100000} ${s}`);
  const P = HTMLMediaElement.prototype;
  const who = () => (/script\.js|gm-shim|extension/.test(new Error().stack) ? 'WWF' : 'site');
  for (const m of ['play', 'pause', 'load']) {
    const own = P[m];
    P[m] = function (...x) {
      say(`${who()} ${m}() rs=${this.readyState} net=${this.networkState}`);
      const r = own.apply(this, x);
      r?.catch?.((e) => say(`   rejected ${e.name}`));
      return r;
    };
  }
  for (const p of ['currentTime', 'src']) {
    const d = Object.getOwnPropertyDescriptor(P, p);
    Object.defineProperty(P, p, { ...d, set(v) { say(`${who()} ${p}=${String(v).slice(0, 70)}`); d.set.call(this, v); } });
  }
  const seen = new WeakSet();
  const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'video' && !seen.has(el)) { seen.add(el);
    for (const t of ['play', 'pause', 'playing', 'waiting', 'seeking', 'seeked', 'loadedmetadata', 'canplay', 'emptied', 'stalled', 'suspend', 'error', 'ended', 'ratechange']) el.addEventListener(t, () => say(`  ${t} t=${el.currentTime.toFixed(2)} rs=${el.readyState} net=${el.networkState} x${el.playbackRate} ${el.paused ? 'paused' : 'runs'}${el.muted ? ' muted' : ''}`)); } if (el.shadowRoot) walk(el.shadowRoot); } };
  setInterval(() => walk(document), 200);
  window.addEventListener('pointerdown', (e) => say(`CLICK on ${e.composedPath()[0].tagName} ${String(e.composedPath()[0].className).slice(0, 40)}`), true);
};
let clicked = 0;
const kept = [];
for (const end = Date.now() + 32000; Date.now() < end;) {
  await sleep(300);
  if (!/^https/.test(w.url())) continue;
  await w.evaluate(hook).catch(() => undefined);
  const now = await w.evaluate(() => window.__wwfTrace?.splice(0)).catch(() => null);
  if (now) kept.push(...now);
  if ((base ? Date.now() - began > 6000 : (await notice(w)) === 'click') && clicked < Number(clicks)) {
    clicked += 1;
    await sleep(800);
    const at = await w.evaluate(() => { const all = [];
      const walk = (root) => { for (const el of root.querySelectorAll('*')) { if (el.localName === 'video') all.push(el); if (el.shadowRoot) walk(el.shadowRoot); } };
      walk(document);
      const r = all[0]?.getBoundingClientRect(); return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : { x: 400, y: 300 }; });
    await w.mouse.click(at.x, at.y);
    kept.push(`${Date.now() % 100000} --- mouse click`);
  }
}
console.log(kept.join('\n'));
console.log(server.log.filter((l) => /win-|WARN|stall/.test(l)).map((l) => l.replace(/"(user|room|browser|hidden|windowHidden)":("[^"]*"|\w+),?/g, '')).join('\n'));
console.log(JSON.stringify(await video(w)), await notice(w), 'room', room.state.position, room.state.isPlaying);
await shutdown();
process.exit(0);
