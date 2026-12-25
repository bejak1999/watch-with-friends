/** Two viewers, fixture pages, no internet. `node local.mjs controls|players|series|closing|opening|moving|tabs|updates|skips|ads|patience|nobody|alone|people|mixed|places|offers|jumps|hidden [case…]` */
import {
  assert, clickText, enterRoom, external, launch, makeRoom, notice, openWindow, run, skipParts, skips, sleep, startFixtures, startServer, until, video,
} from './lib.mjs';
import fs from 'node:fs';

const GROUPS = { controls: 8140, players: 8150, series: 8160, closing: 8240, opening: 8250, moving: 8260, tabs: 8270, updates: 8280, skips: 8330, ads: 8340, patience: 8350, nobody: 8370, alone: 8380, people: 8390, mixed: 8400, places: 8410, offers: 8430, jumps: 8440, hidden: 8450 };
const group = process.argv.splice(2, 1)[0];
if (!(group in GROUPS)) throw new Error(`pick a group: ${Object.keys(GROUPS).join(', ')}`);
const port = GROUPS[group];

const server = await startServer(port);
const media = process.env.WWF_TEST_MEDIA || 'media';
const site = await startFixtures(port + 5, media);
/** For the updates: Bob's script is older, and Alice's can be replaced while she watches. */
const older = (js) => js.replace(/const VERSION = '[^']+'/, "const VERSION = '0.9.0'").replace(/^(\/\/ @version\s+)\S+/m, '$10.9.0');
const replaceable = (js) => js
  .replace(/const VERSION = ('[^']+')/, "const VERSION = GM_getValue('test:version', $1)")
  .replace(/const PROTOCOL = (\d+)/, "const PROTOCOL = GM_getValue('test:protocol', $1)");
/** Names are out of the page's reach, and so out of ours. */
const readable = (js) => js.replace("mode: 'closed'", "mode: 'open'");
const scripts = group === 'updates' ? [{ script: replaceable }, { script: older }] : [{ script: readable }, { script: readable }];
// Chrome slows a tab down to one timer a minute after five minutes out of sight. Here after ten seconds.
if (group === 'hidden') {
  scripts[0].chromeArgs = ['--enable-features=IntensiveWakeUpThrottling:grace_period_seconds/10'];
  // Puppeteer switches that off.
  scripts[0].ignoreDefaultArgs = ['--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding'];
}
const [chrome, firefox] = await Promise.all([launch('chrome', server.base, scripts[0]), launch('firefox', server.base, scripts[1])]);

let room, a, b, wa, wb;
const page = (name) => external(`${site}/${name}`);

/** Both open their window with one click each. Firefox may want one more for sound. */
async function start(items, options) {
  for (const p of [wa, wb, a, b]) await p?.close().catch(() => undefined);
  room = await makeRoom(server, options);
  await room.add(...items);
  [a, b] = await Promise.all([enterRoom(chrome, server, 'alice', room.id), enterRoom(firefox, server, 'bob', room.id)]);
  [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
}
let clicks = 0;
async function clickIfAsked(w) {
  if ((await notice(w)) !== 'click') return false;
  clicks += 1;
  await w.mouse.click(400, 400);
  await sleep(700); // a second click would pause it again
  return true;
}
async function bothPlay(timeout = 15000) {
  await until('both players run', async () => {
    await Promise.all([clickIfAsked(wa), clickIfAsked(wb)]);
    const [x, y] = await Promise.all([video(wa), video(wb)]);
    return x && y && !x.paused && !y.paused && x.t > 0.2 && y.t > 0.2;
  }, timeout).catch(async (err) => {
    const say = async (w) => { const v = await video(w); return `${await notice(w)}, ${v ? `${v.paused ? 'paused' : 'runs'} at ${v.t.toFixed(1)}, ready ${v.rs}` : 'no video'}`; };
    throw new Error(`${err.message} [alice: ${await say(wa)}; bob: ${await say(wb)}; room ${room.state.isPlaying ? 'plays' : 'stands'}${room.state.waiting ? ', waiting' : ''} at ${room.now().toFixed(1)}]`);
  });
}
async function gap() {
  const [x, y] = await Promise.all([video(wa), video(wb)]);
  return x.t - y.t - ((x.at - y.at) / 1000) * (x.paused ? 0 : x.rate);
}
const inStep = (limit = 0.6, timeout = 12000) =>
  (async () => {
    const seen = [];
    return until('the two are in step', async () => {
      const g = await gap();
      seen.push(g.toFixed(1));
      return Math.abs(g) < limit ? `${g.toFixed(2)}s apart` : null;
    }, timeout).catch((err) => { throw new Error(`${err.message}, apart: ${seen.filter((_, i) => i % 5 === 0).join(' ')}`); });
  })();
/** Both windows went by themselves. */
const gone = () => until('the windows close', async () => [wa, wb].every((w) => !w || w.isClosed()), 5000);
const paused = (w) => until('player pauses', async () => (await video(w))?.paused, 5000);
const plays = (w) => until('player plays', async () => (await video(w))?.paused === false, 6000);
const at = (w, name) => until(`window goes to ${name}`, async () => w.url().includes(name), 12000);

const controls = [
  ['one click each and both watch in step', async () => {
    await start([page('plain.html')]);
    await bothPlay();
    const g = await inStep();
    assert(room.now() < 25, `the clock ran ahead while the windows opened: ${room.now()}`);
    return g;
  }],
  ["the site's own pause button stops both", async () => {
    await sleep(1500);
    await wa.mouse.click(400, 300);
    await Promise.all([paused(wa), paused(wb)]);
    await sleep(2500);
    const [x, y] = await Promise.all([video(wa), video(wb)]);
    assert(x.paused && y.paused && !room.state.isPlaying, 'did not stay paused');
    return inStep(0.7);
  }],
  ['and play in the other browser starts both', async () => {
    await wb.mouse.click(400, 300);
    await Promise.all([plays(wa), plays(wb)]);
    await sleep(2500);
    const [x, y] = await Promise.all([video(wa), video(wb)]);
    assert(!x.paused && !y.paused && room.state.isPlaying, 'did not keep playing');
    return inStep();
  }],
  ['quick pause and play does not flap', async () => {
    await wa.mouse.click(400, 300);
    await sleep(500);
    await wa.mouse.click(400, 300);
    await sleep(2500);
    const [x, y] = await Promise.all([video(wa), video(wb)]);
    assert(!x.paused && !y.paused && room.state.isPlaying, `after pause+play: ${x.paused} ${y.paused} ${room.state.isPlaying}`);
    return inStep();
  }],
  ['jumping on the page moves the room', async () => {
    await sleep(6000); // past the warm-up, so a jump without a key press counts too
    await wa.evaluate(() => { document.getElementById('v').currentTime = 60; });
    await until('bob follows the jump', async () => (await video(wb)).t > 58, 6000);
    await sleep(1500);
    assert(Math.abs(room.now() - (await video(wa)).t) < 1, 'room clock is elsewhere');
    return inStep();
  }],
  ['speed changed on the page changes it for both', async () => {
    await wb.evaluate(() => { document.getElementById('v').playbackRate = 1.5; });
    await until('room rate', async () => room.state.rate === 1.5, 4000);
    await until('alice speeds up', async () => Math.abs((await video(wa)).rate - 1.5) < 0.12, 4000);
    room.socket.emit('player:rate', { rate: 1 });
    await until('back to normal', async () => Math.abs((await video(wb)).rate - 1) < 0.1, 4000);
  }],
  ["the room's own buttons steer the windows", async () => {
    room.socket.emit('player:seek', { position: 20 });
    await until('both jump back', async () => (await video(wa)).t < 30 && (await video(wb)).t < 30, 5000);
    room.socket.emit('player:pause', {});
    await Promise.all([paused(wa), paused(wb)]);
    room.socket.emit('player:play', {});
    await Promise.all([plays(wa), plays(wb)]);
    return inStep();
  }],
  ['with the room tab hidden the window still steers and follows', async () => {
    const cover = await chrome.newPage();
    await cover.bringToFront();
    const hidden = await a.evaluate(() => document.visibilityState);
    await wa.mouse.click(400, 300);
    await Promise.all([paused(wa), paused(wb)]);
    await wb.mouse.click(400, 300);
    await Promise.all([plays(wa), plays(wb)]);
    await cover.close();
    return `room tab was ${hidden}`;
  }],
  ['reloading the room tab keeps the window', async () => {
    await a.reload({ waitUntil: 'domcontentloaded' });
    await until('card shows it playing', async () => (await a.evaluate(() => document.querySelector('.sync-window-card')?.innerText ?? '')).includes('Playing in the sync window'), 8000);
    assert(!(await video(wa)).paused, 'the reload paused the window');
  }],
  ['without control the site buttons change nothing', async () => {
    await server.api('alice', 'PATCH', `/rooms/${room.id}`, { controlMode: 'hosts' });
    await sleep(6500); // the window hears of it with the next heartbeat
    await wb.mouse.click(400, 300);
    await sleep(2500);
    const [x, y] = await Promise.all([video(wa), video(wb)]);
    assert(!x.paused && !y.paused && room.state.isPlaying, `bob paused the room: ${x.paused} ${y.paused}`);
    await wb.evaluate(() => { document.getElementById('v').currentTime = 5; });
    await sleep(3500);
    assert(room.now() > 15, 'bob moved the room');
    return inStep(0.8);
  }],
  ['closing the window hands the room back', async () => {
    await wa.close();
    await until('card offers to open it again', async () => (await a.evaluate(() => document.querySelector('.sync-window-card')?.innerText ?? '')).includes('Open the sync window'), 15000);
    assert(room.state.isPlaying, 'the closed window holds the room up');
  }],
];

const found = (name, extra) => [`finds the player: ${name}`, async () => {
  const n = room ? room.queue.length : 0;
  if (!room) await start([page(name)]);
  else { await room.add(page(name)); room.socket.emit('player:select', { itemId: room.queue.at(-1).id }); }
  await Promise.all([at(wa, name), at(wb, name)]);
  if (extra) await extra();
  await bothPlay();
  return inStep(0.8);
}];

const players = [
  found('shadow.html'),
  found('frame.html'),
  found('srcdoc.html'),
  found('late.html', async () => {
    await until('it says what to do', async () => (await notice(wa)) === 'no-video', 12000);
    await Promise.all([wa.click('#start'), wb.click('#start')]);
  }),
  ['the script leaves ordinary tabs alone', async () => {
    for (const browser of [chrome, firefox]) {
      const tab = await browser.newPage();
      await tab.goto(`${site}/plain.html`);
      const wasPlaying = room.state.isPlaying;
      await tab.mouse.click(400, 300);
      await until('an ordinary video plays', async () => !(await video(tab))?.paused, 4000);
      await tab.evaluate(() => { document.getElementById('v').currentTime = 40; });
      await sleep(2500);
      const v = await video(tab);
      assert(!v.paused && v.t > 40 && v.t < 46 && v.rate === 1, `touched: ${JSON.stringify(v)}`);
      assert((await notice(tab)) === null, 'shows a notice');
      const traces = await tab.evaluate(() => Object.keys(window).filter((k) => /wwf(?!Shim)/i.test(k)).concat([...document.querySelectorAll('*')].filter((e) => /wwf/i.test(e.outerHTML.slice(0, 200)) && !/^(HTML|HEAD|BODY)$/.test(e.tagName)).map((e) => e.tagName)));
      assert(traces.length === 0, `left traces: ${traces}`);
      assert(room.state.isPlaying === wasPlaying, 'reached the room');
      await tab.close();
    }
  }],
  ['a page without a video says so and holds nobody up', async () => {
    await room.add(page('canvas.html'));
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    await at(wa, 'canvas.html');
    await until('notice in the window', async () => (await notice(wa)) === 'no-video', 14000);
    const card = await a.evaluate(() => document.querySelector('.sync-window-card').innerText);
    assert(card.includes('No video found'), `card says: ${card}`);
    assert(!room.state.waiting, 'the room waits for a page without a video');
  }],
  ['the room waits for the one who is still loading', async () => {
    await room.add(page('slow.html'));
    const before = room.waits;
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    await until('the room holds', async () => { await clickIfAsked(wb); return room.waits > before; }, 14000);
    await bothPlay(20000);
    await until('and goes on', async () => room.state.isPlaying && !room.state.waiting, 5000);
    return inStep(0.8);
  }],
  ['a direct file plays in the room and the window closes, the next page asks for it again', async () => {
    await room.add({ source: 'direct', sourceId: `${site}/media/b.webm`, url: `${site}/media/b.webm`, title: 'file' }, page('plain.html'));
    const [file, next] = room.queue.slice(-2);
    room.socket.emit('player:select', { itemId: file.id });
    await until('plays in the room', async () => (await video(a))?.t > 0.3, 8000);
    await gone();
    room.socket.emit('player:select', { itemId: next.id });
    [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
    await bothPlay();
  }],
];

const episode = (n) => external(`${site}/spa.html?ep=${n}`, `Episode ${n}`);
const series = [
  ['a playlist moves both windows on by itself', async () => {
    const list = await server.api('alice', 'POST', '/playlists', { name: 'Series', items: [page('short.html'), page('plain.html')], isShared: true });
    series.id = list.id;
    room = await makeRoom(server);
    await server.api('alice', 'POST', `/playlists/${list.id}/play/${room.id}`, {});
    [a, b] = await Promise.all([enterRoom(chrome, server, 'alice', room.id), enterRoom(firefox, server, 'bob', room.id)]);
    [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
    await bothPlay();
    room.socket.emit('player:seek', { position: 16 });
    await Promise.all([at(wa, 'plain.html'), at(wb, 'plain.html')]);
    await bothPlay();
    return inStep();
  }],
  ['with its watched mark and bookmark', async () => {
    await sleep(6000);
    const list = await server.api('alice', 'GET', `/playlists/${series.id}`);
    const items = list.items ?? list.playlist?.items;
    const text = JSON.stringify(list);
    assert(/"(watched|watchedAt|finished)":(true|\d+)/.test(text), `no watched mark: ${text.slice(0, 600)}`);
    assert(items[0].title && list.progress ? list.progress.position > 0 : /position":[1-9]/.test(text), 'no bookmark');
  }],
  ["the site's next-episode button takes everybody along", async () => {
    await room.add(episode(1));
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    await Promise.all([at(wa, 'ep=1'), at(wb, 'ep=1')]);
    await bothPlay();
    await sleep(1000);
    await wa.click('#next');
    await until('the room follows', async () => room.state.item?.sourceId.endsWith('ep=2'), 10000);
    await at(wb, 'ep=2');
    await bothPlay();
    return `${await inStep()}, titled "${room.state.item.title}"`;
  }],
  ["the site's own autoplay takes them along once, not twice", async () => {
    await room.add(episode(3));
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    await Promise.all([at(wa, 'ep=3'), at(wb, 'ep=3')]);
    await bothPlay();
    const before = room.queue.length;
    room.socket.emit('player:seek', { position: 17 });
    await until('the room follows', async () => room.state.item?.sourceId.endsWith('ep=4'), 15000);
    await bothPlay();
    await sleep(3000);
    assert(room.queue.length === before + 1, `added ${room.queue.length - before} times`);
    assert(room.state.item.sourceId.endsWith('ep=4'), `went on to ${room.state.item.sourceId}`);
    return inStep();
  }],
];

/* ---------------- windows, tabs and versions that come and go ---------------- */

const card = (p) => p.evaluate(() => document.querySelector('.sync-window-card')?.innerText ?? '').catch(() => '');
const says = (p, text, timeout = 12000) => until(`card says "${text}"`, async () => (await card(p)).includes(text), timeout);
const tells = (w, key, timeout = 12000) => until(`window says ${key}`, async () => (await notice(w)) === key, timeout);
const select = async (item) => {
  await room.add(item);
  room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
};
const running = async (w, timeout = 15000) =>
  until('player runs', async () => { await clickIfAsked(w); const v = await video(w); return v && !v.paused && v.t > 0.2; }, timeout);
/** So that each of these cases can also be run by itself. */
const watching = async () => {
  if (room) return;
  await start([page('plain.html')]);
  await bothPlay();
};
/** Everything that happens to a viewer while something goes wrong for the other one. */
async function undisturbed(w, ms, what) {
  const waits = room.waits;
  const from = Date.now();
  let last = await video(w);
  while (Date.now() - from < ms) {
    await sleep(250);
    const v = await video(w);
    assert(v && !v.paused, `${what}: the other viewer was paused after ${((Date.now() - from) / 1000).toFixed(1)}s`);
    assert(v.t > last.t - 0.05, `${what}: the other viewer was thrown back from ${last.t} to ${v.t}`);
    last = v;
  }
  assert(room.waits === waits && room.state.isPlaying, `${what}: the room waited`);
}

const closing = [
  ['closing a window does not interrupt the other viewer', async () => {
    await start([page('plain.html')]);
    await bothPlay();
    await inStep();
    await wa.close();
    await undisturbed(wb, 11000, 'closed');
    await says(a, 'Open the sync window', 3000);
  }],
  ['opened again it joins where the others are', async () => {
    await watching();
    wa = await openWindow(chrome, a);
    await bothPlay();
    assert((await video(wa)).t > 10, 'started from the beginning');
    return inStep();
  }],
  ['the same in Firefox', async () => {
    await watching();
    room.socket.emit('player:seek', { position: 5 });
    await sleep(1500);
    await wb.close();
    await undisturbed(wa, 11000, 'closed');
    await says(b, 'Open the sync window', 3000);
    wb = await openWindow(firefox, b);
    await bothPlay();
    return inStep();
  }],
  ['closed and opened again while the room is paused', async () => {
    await watching();
    room.socket.emit('player:seek', { position: 30 });
    await sleep(800);
    room.socket.emit('player:pause', {});
    await Promise.all([paused(wa), paused(wb)]);
    await wa.close();
    await says(a, 'Open the sync window');
    wa = await openWindow(chrome, a);
    await until('it stands where the room stands', async () => { const v = await video(wa); return v?.paused && Math.abs(v.t - room.now()) < 0.7; }, 10000);
    assert(!room.state.isPlaying, 'opening the window started the room');
    room.socket.emit('player:play', {});
    await bothPlay();
    return inStep();
  }],
  ['closed while the room waits for exactly this window', async () => {
    await watching();
    const waits = room.waits;
    await select(page('slow.html'));
    await until('the room holds', async () => { await clickIfAsked(wa); await clickIfAsked(wb); return room.waits > waits && room.state.waiting; }, 16000);
    const at = Date.now();
    await wb.close();
    await until('the room goes on', async () => room.state.isPlaying && !room.state.waiting, 15000);
    const held = (Date.now() - at) / 1000;
    assert(held < 10, `held for ${held}s by a closed window`);
    await plays(wa);
    return `released after ${held.toFixed(1)}s`;
  }],
  ['closed while the next page is still loading', async () => {
    await watching();
    await says(b, 'Open the sync window');
    wb = await openWindow(firefox, b);
    await select(page('plain.html'));
    await at(wa, 'plain.html');
    await wb.close();
    await running(wa);
    await undisturbed(wa, 14000, 'closed while loading');
    await says(b, 'Open the sync window', 3000);
  }],
];

const opening = [
  ['closed right after the click, it can be opened again at once', async () => {
    await watching();
    await wb.close();
    await says(b, 'Open the sync window');
    wb = await openWindow(firefox, b);
    await wb.close();
    const closedAt = Date.now();
    await says(b, 'Open the sync window', 30000);
    const took = (Date.now() - closedAt) / 1000;
    assert(took < 10, `the button came back after ${took}s`);
    wb = await openWindow(firefox, b);
    await bothPlay();
    return `button back after ${took.toFixed(1)}s, ${await inStep()}`;
  }],
  ['the next video starts without the one whose window is closed', async () => {
    await watching();
    await wb.close();
    await says(b, 'Open the sync window');
    await select(page('plain.html?second'));
    await at(wa, 'second');
    await running(wa);
    await undisturbed(wa, 8000, 'next video');
    wb = await openWindow(firefox, b);
    await at(wb, 'second');
    await bothPlay();
    return inStep();
  }],
  ['everybody closed near the end: it stays on that video, and goes on to the next one from there', async () => {
    await watching();
    await room.add(page('short.html'), page('plain.html?last'));
    room.socket.emit('player:select', { itemId: room.queue.at(-2).id });
    await Promise.all([at(wa, 'short'), at(wb, 'short')]);
    await bothPlay();
    await until('knows the length', async () => room.state.item?.duration > 0, 6000);
    room.socket.emit('player:seek', { position: 10 });
    await sleep(1200);
    await Promise.all([wa.close(), wb.close()]);
    await until('the room stops', async () => !room.state.isPlaying, 8000);
    await sleep(12000);
    assert(room.state.item.sourceId.includes('short'), 'the room moved on with nobody there');
    [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
    await bothPlay();
    await Promise.all([at(wa, 'last'), at(wb, 'last')]);
    await bothPlay();
    return inStep();
  }],
  ['a blocked pop-up says so, and the second try works', async () => {
    await watching();
    await wa.close();
    await says(a, 'Open the sync window');
    await a.evaluate(() => { window.__open = window.open; window.open = () => null; });
    await clickText(a, 'Open the sync window');
    await says(a, 'Your browser blocked the window', 3000);
    await a.evaluate(() => { window.open = window.__open; });
    wa = await openWindow(chrome, a);
    await bothPlay();
    return inStep();
  }],
];

const press = async (w, label) => {
  const at = await w.evaluate((t) => {
    const el = [...(document.querySelector('[data-wwf-notice]')?.querySelectorAll('button') ?? [])].find((x) => x.textContent === t);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, label);
  assert(at, `no "${label}" in the window`);
  await w.mouse.click(at.x, at.y);
};

const moving = [
  ['reloading the window brings it back in step', async () => {
    await start([page('plain.html')]);
    await bothPlay();
    await inStep();
    for (const [w, other] of [[wa, wb], [wb, wa]]) {
      await w.reload({ waitUntil: 'domcontentloaded' });
      await undisturbed(other, 4000, 'reload');
      await running(w); // may need its click for sound again
    }
    await bothPlay();
    return inStep();
  }],
  ['wandering off to another page disturbs nobody, one click leads back', async () => {
    await watching();
    await wa.goto(`${site}/canvas.html`);
    await tells(wa, 'away-may');
    await undisturbed(wb, 7000, 'wandered off');
    await says(a, 'on another page', 3000);
    await press(wa, 'Zurück zum Raum-Video');
    await at(wa, 'plain.html');
    await bothPlay();
    return inStep();
  }],
  ["another page's link takes everybody along", async () => {
    await watching();
    await select(page('pages.html?ep=1'));
    await Promise.all([at(wa, 'ep=1'), at(wb, 'ep=1')]);
    await bothPlay();
    await sleep(1000);
    for (const [w, other, n] of [[wa, wb, 2], [wb, wa, 3]]) {
      await w.click('#next');
      await at(w, `ep=${n}`);
      await tells(w, 'away-may');
      assert(!room.state.item.sourceId.endsWith(`ep=${n}`), 'just looking at a page moved the room');
      await w.mouse.click(400, 350);
      await until('the room follows', async () => room.state.item?.sourceId.endsWith(`ep=${n}`), 12000);
      await at(other, `ep=${n}`);
      await bothPlay();
    }
    return `${await inStep()}, titled "${room.state.item.title}"`;
  }],
  ['clicking on before the video even started', async () => {
    await watching();
    await select(page('pages.html?ep=5'));
    await Promise.all([at(wa, 'ep=5'), at(wb, 'ep=5')]);
    await until('the player is found', async () => (await notice(wb)) === 'click', 8000);
    await wb.click('#next');
    await at(wb, 'ep=6');
    await tells(wb, 'away-may');
    await press(wb, 'Zurück zum Raum-Video');
    await at(wb, 'ep=5');
    await bothPlay();
    return inStep();
  }],
  ["without control it stays that viewer's detour", async () => {
    await watching();
    await select(page('pages.html?ep=1&again'));
    await Promise.all([at(wa, 'again'), at(wb, 'again')]);
    await bothPlay();
    await server.api('alice', 'PATCH', `/rooms/${room.id}`, { controlMode: 'hosts' });
    await sleep(6500);
    const before = room.state.item.id;
    await wb.click('#next');
    await tells(wb, 'away');
    await undisturbed(wa, 5000, 'detour');
    assert(room.state.item.id === before, 'the room was taken along');
    // Not page.goBack(): a page kept in memory fires no load event, and it would wait for one.
    await wb.evaluate(() => history.back());
    let where;
    await until('back on the video', async () => {
      where = await wb.evaluate(() => `${location.search} ${document.querySelector('[data-wwf-notice]')?.dataset.wwfNotice ?? ''}`).catch((err) => err.message);
      return where.startsWith('?ep=1') && !where.includes('away');
    }, 8000).catch((err) => { throw new Error(`${err.message}, it is on "${where}"`); });
    await bothPlay();
    await server.api('alice', 'PATCH', `/rooms/${room.id}`, { controlMode: 'everyone' });
    return inStep();
  }],
  ['an address that forwards somewhere else is still the video', async () => {
    await watching();
    await select(page('moved.html'));
    await Promise.all([at(wa, 'ep=7'), at(wb, 'ep=7')]);
    await bothPlay();
    await sleep(2000);
    assert(room.state.item.sourceId.endsWith('moved.html'), `the room went to ${room.state.item.sourceId}`);
    for (const w of [wa, wb]) assert((await notice(w)) !== 'away-may', 'it is taken for another video');
    return inStep();
  }],
  ['a site that moves itself to another address under way is still the video', async () => {
    await watching();
    await select(page('pages.html?ep=1&settle'));
    await Promise.all([at(wa, 'settle'), at(wb, 'settle')]);
    await bothPlay();
    await Promise.all([at(wa, 'lang=de'), at(wb, 'lang=de')]);
    await sleep(1500);
    for (const w of [wa, wb]) assert(!/^away/.test((await notice(w)) ?? ''), 'it is taken for another video');
    await bothPlay();
    assert(room.state.item.sourceId.endsWith('settle'), `the room went to ${room.state.item.sourceId}`);
    // From there, a click is a click again.
    await wa.click('#next');
    await tells(wa, 'away-may');
    await press(wa, 'Zurück zum Raum-Video');
    await bothPlay();
    return inStep();
  }],
  ['skipping three times at once ends on the last one', async () => {
    await watching();
    await room.add(page('short.html?1'), page('short.html?2'), page('plain.html?3'));
    for (const q of room.queue.slice(-3)) { room.socket.emit('player:select', { itemId: q.id }); await sleep(120); }
    await Promise.all([at(wa, '?3'), at(wb, '?3')]);
    await bothPlay();
    await sleep(2500);
    assert(wa.url().includes('?3') && wb.url().includes('?3'), 'a window ended up elsewhere');
    return inStep();
  }],
  ['a site that swaps its player under way', async () => {
    await watching();
    await wa.evaluate(() => {
      const old = document.getElementById('v');
      const fresh = old.cloneNode();
      old.pause();
      old.replaceWith(fresh);
      fresh.play();
    });
    await sleep(3000);
    await bothPlay();
    assert(room.now() > 4, `the new player threw the room back to ${room.now()}`);
    return inStep();
  }],
  ['the queue is cleared under way', async () => {
    await watching();
    room.socket.emit('queue:clear', { keepCurrent: false });
    await until('nothing is on', async () => !room.state.item, 5000);
    await Promise.all([at(wa, '/sync-window'), at(wb, '/sync-window')]);
    await until('the window says so', async () => (await wa.evaluate(() => document.body.innerText)).includes('Gerade läuft nichts'), 5000);
    await select(page('plain.html?after'));
    await Promise.all([at(wa, 'after'), at(wb, 'after')]);
    await bothPlay();
    return inStep();
  }],
];

const tabs = [
  ['leaving the room stops the window, coming back picks it up again', async () => {
    await watching();
    const id = room.id;
    await a.evaluate(() => { history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate')); });
    await until('left the room', async () => !(await a.$('.controls')), 5000);
    await paused(wa);
    await tells(wa, 'gone');
    await undisturbed(wb, 5000, 'left');
    await a.evaluate((r) => { history.pushState({}, '', `/rooms/${r}`); dispatchEvent(new PopStateEvent('popstate')); }, id);
    await a.waitForSelector('.controls');
    await running(wa);
    return inStep();
  }],
  ['closing the room tab: the window says so, the other one watches on', async () => {
    await watching();
    await a.close();
    await tells(wa, 'gone');
    await undisturbed(wb, 5000, 'room tab closed');
  }],
  ['a new window takes over from the old one', async () => {
    await watching();
    a = await enterRoom(chrome, server, 'alice', room.id);
    const old = wa;
    wa = await openWindow(chrome, a);
    await running(wa);
    await inStep();
    // Losing track of a window that is still there: the second one wins.
    await a.evaluate(() => sessionStorage.removeItem('wwf.syncWindow'));
    await a.reload({ waitUntil: 'domcontentloaded' });
    const first = wa;
    wa = await openWindow(chrome, a);
    await tells(first, 'replaced');
    await paused(first);
    await bothPlay();
    await Promise.all([old.close(), first.close()]);
    await sleep(1000);
    assert(!(await video(wa)).paused, 'closing the old window stopped the new one');
    return inStep();
  }],
  ['a room tab the browser froze does not lose its window', async () => {
    await watching();
    const cdp = await a.createCDPSession();
    await cdp.send('Page.setWebLifecycleState', { state: 'frozen' });
    await undisturbed(wb, 16000, 'frozen');
    const seen = await a.evaluate(() => {
      window.__cards = [];
      new MutationObserver(() => window.__cards.push(document.querySelector('.sync-window-card')?.innerText.split('\n')[1] ?? '')).observe(document.querySelector('.stage'), { subtree: true, childList: true, characterData: true });
      return true;
    }).catch(() => false);
    await cdp.send('Page.setWebLifecycleState', { state: 'active' });
    await sleep(5000);
    const cards = await a.evaluate(() => window.__cards);
    assert(!cards.some((t) => t.includes('Watch this one')), `thought the window was gone: ${JSON.stringify(cards)}`);
    await bothPlay();
    return `${seen ? cards.length : 'no'} changes, ${await inStep()}`;
  }],
  ['a computer that slept does not lose its window either', async () => {
    await watching();
    await a.evaluate(() => {
      window.__cards = [];
      new MutationObserver(() => window.__cards.push(document.querySelector('.sync-window-card')?.innerText ?? '')).observe(document.querySelector('.stage'), { subtree: true, childList: true, characterData: true });
      const real = Date.now;
      const from = real();
      Date.now = () => real() + (real() - from < 1500 ? 3_600_000 : 0);
    });
    await sleep(4000);
    const cards = await a.evaluate(() => window.__cards);
    assert(!cards.some((t) => t.includes('Watch this one')), 'thought the window was gone');
    await a.reload({ waitUntil: 'domcontentloaded' });
    await bothPlay();
    return inStep();
  }],
  ['thrown out of the room, the window stops', async () => {
    await watching();
    const bob = room.members.find((m) => m.username === 'bob');
    await server.api('alice', 'POST', `/rooms/${room.id}/members/${bob.userId}/kick`, {});
    await until('bob is out', async () => (await b.evaluate(() => document.body.innerText)).includes('You left this room'), 6000);
    await paused(wb);
    await undisturbed(wa, 4000, 'thrown out');
  }],
];

const updates = [
  ['an older and a newer script watch in step, only the older one is told', async () => {
    await start([page('plain.html')]);
    await bothPlay();
    await says(b, 'A newer version of the userscript is out');
    assert(!(await card(a)).includes('newer version'), 'told the one who is up to date');
    return inStep();
  }],
  ['updated while watching: the next video already runs the new one', async () => {
    await watching();
    await a.evaluate(() => document.dispatchEvent(new CustomEvent('gm-shim-out', { detail: JSON.stringify({ type: 'set', key: 'test:version', value: '9.9.9' }) })));
    await select(page('plain.html?next'));
    await Promise.all([at(wa, 'next'), at(wb, 'next')]);
    await bothPlay();
    return inStep();
  }],
  ['the server is updated under way: everybody carries on by themselves', async () => {
    await watching();
    await server.restart(3000);
    const socket = await until('the room is back', async () => room.socket.connected || null, 15000);
    await new Promise((r) => room.socket.emit('room:join', { roomId: room.id, client: { hidden: true } }, (x) => { room.state = x.room.playback; r(socket); }));
    await sleep(6000);
    await bothPlay();
    assert(room.state.isPlaying, 'the room stopped');
    return inStep();
  }],
  ['an incompatible window says so instead of hanging', async () => {
    await watching();
    await a.evaluate(() => document.dispatchEvent(new CustomEvent('gm-shim-out', { detail: JSON.stringify({ type: 'set', key: 'test:protocol', value: 99 }) })));
    await select(page('plain.html?protocol'));
    await at(wb, 'protocol');
    await running(wb);
    await says(a, 'does not match', 12000);
    await undisturbed(wb, 7000, 'incompatible');
  }],
  ['and an incompatible script holds nobody up either', async () => {
    await watching();
    await wa.close().catch(() => undefined);
    await a.reload({ waitUntil: 'domcontentloaded' });
    await says(a, 'does not match');
    assert((await card(a)).includes('Install the userscript'), 'no link to the right version');
    await select(page('plain.html?again'));
    await at(wb, 'again');
    await running(wb);
    await undisturbed(wb, 7000, 'incompatible');
  }],
  ['a browser that crashes while the room waits for it', async () => {
    await watching();
    const waits = room.waits;
    await a.evaluate(() => document.dispatchEvent(new CustomEvent('gm-shim-out', { detail: JSON.stringify({ type: 'remove', key: 'test:protocol' }) })));
    await a.reload({ waitUntil: 'domcontentloaded' });
    wa = await openWindow(chrome, a);
    await bothPlay();
    await select(page('slow.html'));
    await until('the room holds', async () => { await clickIfAsked(wa); await clickIfAsked(wb); return room.waits > waits && room.state.waiting; }, 16000);
    const at = Date.now();
    firefox.process().kill('SIGKILL');
    await until('the room goes on', async () => room.state.isPlaying && !room.state.waiting, 40000);
    await plays(wa);
    return `after ${((Date.now() - at) / 1000).toFixed(1)}s`;
  }],
];

/* ---------------- one has a blocker, the other does not ---------------- */

const hostsOnly = async (on) => {
  await server.api('alice', 'PATCH', `/rooms/${room.id}`, { controlMode: on ? 'hosts' : 'everyone' });
  await sleep(6000);
};
/** How often the clock was set while `fn` ran. Two sides pulling at each other show up here. */
async function clockSets(fn) {
  let n = 0;
  const count = () => { n += 1; };
  room.socket.on('player:state', count);
  try { await fn(); } finally { room.socket.off('player:state', count); }
  return n;
}

/* ---------------- nobody has it open any more ---------------- */

const stands = async (ms = 5000) => {
  assert(!room.state.isPlaying || room.state.starting, 'the clock runs');
  const from = room.now();
  await sleep(ms);
  assert(Math.abs(room.now() - from) < 0.2, `the clock went from ${from.toFixed(1)} to ${room.now().toFixed(1)}`);
  return from;
};
/** The time the room's own page shows, as somebody sitting in front of it sees it. */
const shown = (p) => p.evaluate(() => {
  const m = document.querySelector('.controls')?.innerText.match(/(\d+):(\d\d)\s*\/|(\d+):(\d\d)/);
  return m ? Number(m[1] ?? m[3]) * 60 + Number(m[2] ?? m[4]) : null;
});
const nobody = [
  ['both windows closed: the room stops where they were', async () => {
    await start([page('plain.html')]);
    await bothPlay();
    await sleep(4000);
    const last = Math.max((await video(wa)).t, (await video(wb)).t);
    await Promise.all([wa.close(), wb.close()]);
    const closedAt = Date.now();
    await until('the room stops', async () => !room.state.isPlaying, 8000);
    const took = (Date.now() - closedAt) / 1000;
    const from = await stands(8000);
    assert(Math.abs(from - last) < 1.6, `closed at ${last.toFixed(1)}, stands at ${from.toFixed(1)}`);
    const [x, y] = await Promise.all([shown(a), shown(b)]);
    assert(Math.abs(x - from) < 1.5 && Math.abs(y - from) < 1.5, `the pages show ${x} and ${y}`);
    return `after ${took.toFixed(1)}s, closed at ${last.toFixed(1)}, stands at ${from.toFixed(1)}`;
  }],
  ['one opens it again: it goes on from there by itself, the other one joins', async () => {
    const from = room.now();
    wa = await openWindow(chrome, a);
    await running(wa);
    const t = (await video(wa)).t;
    assert(t > from - 1 && t < from + 6, `went on at ${t.toFixed(1)} instead of ${from.toFixed(1)}`);
    await undisturbed(wa, 6000, 'watching alone');
    wb = await openWindow(firefox, b);
    await bothPlay();
    return `stood at ${from.toFixed(1)}, went on at ${t.toFixed(1)}, ${await inStep()}`;
  }],
  ['first one, then the other: only the last one stops the room', async () => {
    await watching();
    await wb.close();
    await undisturbed(wa, 9000, 'the other window closed');
    const last = (await video(wa)).t;
    await wa.close();
    await until('the room stops', async () => !room.state.isPlaying, 8000);
    assert(Math.abs(room.now() - last) < 1.6, `closed at ${last.toFixed(1)}, stands at ${room.now().toFixed(1)}`);
  }],
  ['play and jump with no window open: the time waits for one', async () => {
    await a.click('.controls .btn.primary.icon');
    await until('play got through', async () => room.state.isPlaying, 3000);
    await stands(6000);
    room.socket.emit('player:seek', { position: 40 });
    await sleep(500);
    assert(Math.abs(await stands(5000) - 40) < 0.5, `stands at ${room.now()}`);
    [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
    await bothPlay();
    assert((await video(wa)).t > 39 && (await video(wa)).t < 50, `went on at ${(await video(wa)).t}`);
    return inStep();
  }],
];
const alone = [
  ['paused by hand, then closed: opening it does not start it', async () => {
    await watching();
    room.socket.emit('player:pause', {});
    await Promise.all([paused(wa), paused(wb)]);
    await Promise.all([wa.close(), wb.close()]);
    await says(a, 'Open the sync window');
    await says(b, 'Open the sync window');
    await sleep(4000);
    [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
    await until('both are there', async () => (await video(wa))?.paused && (await video(wb))?.paused, 12000);
    await sleep(4000);
    assert(!room.state.isPlaying, 'opening the window started the room');
    room.socket.emit('player:play', {});
    await bothPlay();
    return inStep();
  }],
  ['the last one wanders off to another page, and comes back', async () => {
    await watching();
    await wb.close();
    await says(b, 'Open the sync window');
    await sleep(3500);
    const last = (await video(wa)).t;
    await wa.goto(`${site}/canvas.html`);
    await until('the room stops', async () => !room.state.isPlaying, 9000);
    const from = await stands(4000);
    assert(Math.abs(from - last) < 1.6, `left at ${last.toFixed(1)}, stands at ${from.toFixed(1)}`);
    await press(wa, 'Zurück zum Raum-Video');
    await at(wa, 'plain.html');
    await running(wa);
    const t = (await video(wa)).t;
    assert(Math.abs(t - from) < 5, `went on at ${t.toFixed(1)} instead of ${from.toFixed(1)}`);
    return `left at ${last.toFixed(1)}, went on at ${t.toFixed(1)}`;
  }],
  ['reloading the only window loses nothing', async () => {
    await watching();
    if (!wb.isClosed()) { await wb.close(); await says(b, 'Open the sync window'); await sleep(3500); }
    const before = (await video(wa)).t;
    await wa.reload({ waitUntil: 'domcontentloaded' });
    await running(wa);
    await undisturbed(wa, 6000, 'reload');
    const gone = (await video(wa)).t - before;
    assert(gone > 4 && gone < 16, `${gone.toFixed(1)}s went by`);
  }],
  ['the only one watching closes the whole room, the other one has no window', async () => {
    await watching();
    if (!wb.isClosed()) { await wb.close(); await says(b, 'Open the sync window'); await sleep(3500); }
    await a.close();
    await wa.close();
    await until('the room stops', async () => !room.state.isPlaying, 9000);
    await stands(4000);
    wb = await openWindow(firefox, b);
    await running(wb);
  }],
];

/* ---------------- who watches along, and who does not ---------------- */

const pills = (p) => p.evaluate(() => [...document.querySelectorAll('.stage-badges .pill')].map((e) => e.innerText.trim()).join(' | '));
const pill = (p, text, timeout = 4000) => until(`the page says "${text}"`, async () => (await pills(p)).includes(text), timeout);
/** The words of the notice in the window. */
const reads = (w) => w.evaluate(() => { const n = document.querySelector('[data-wwf-notice]'); return n ? (n.shadowRoot ?? n).textContent : ''; }).catch(() => '');
const read = (w, text, timeout = 4000) => until(`the window says "${text}"`, async () => (await reads(w)).includes(text), timeout);
const list = async (p) => {
  await p.evaluate(() => [...document.querySelectorAll('button')].find((b) => /^People/.test(b.innerText.trim()))?.click());
  await sleep(200);
  return p.evaluate(() => document.querySelector('.side-body')?.innerText ?? '');
};
/** Everything these pages said while `what` happened. */
async function heard(pages, look, ms, what) {
  const said = pages.map(() => new Map());
  const from = Date.now();
  const busy = what();
  busy.catch(() => undefined); // reported by the await below
  while (Date.now() - from < ms) {
    await Promise.all(pages.map(async (p, i) => { const t = await look(p).catch(() => ''); if (!said[i].has(t)) said[i].set(t, Date.now() - from); }));
    await sleep(40);
  }
  await busy;
  return said;
}
const people = [
  ['a closed window: the card offers it again at once, and never speaks of opening', async () => {
    await start([page('plain.html')]);
    await bothPlay();
    await inStep();
    await Promise.all([says(a, 'Playing in the sync window'), says(b, 'Playing in the sync window')]);
    const [x, y] = await heard([a, b], card, 3500, () => Promise.all([wa.close(), wb.close()]));
    const took = [x, y].map((said) => {
      const words = [...said.keys()];
      assert(!words.some((t) => t.includes('Opening')), `the card went through: ${words.map((t) => t.split('\n')[0]).join(' > ')}`);
      const back = [...said].find(([t]) => t.includes('Open the sync window'));
      assert(back && back[1] < 2600, `the button came back after ${back?.[1]}ms`);
      return back[1];
    });
    [wa, wb] = await Promise.all([openWindow(chrome, a), openWindow(firefox, b)]);
    await bothPlay();
    return `after ${took.join(' and ')}ms`;
  }],
  ['the others see that nothing runs there, on the page and in the window', async () => {
    await watching();
    await wa.close();
    await pill(b, 'alice is not watching - no sync window open', 5000);
    await read(wb, 'alice schaut nicht mit: hat kein Sync-Fenster offen');
    assert(!(await pills(a)).includes('watching'), `alice reads about herself: ${await pills(a)}`);
    const text = await list(b);
    assert(/watching now — 1/i.test(text) && /not watching — 1/i.test(text) && text.includes('no sync window open'), `the list says: ${text}`);
    await undisturbed(wb, 9000, 'notice');
    assert(!(await reads(wb)), `it still covers the picture: ${await reads(wb)}`);
    await wb.mouse.move(300, 300);
    await wb.mouse.move(320, 310);
    await read(wb, 'alice schaut nicht mit', 1500);
    assert((await pills(b)).includes('alice is not watching'), 'the page forgot about it');
    wa = await openWindow(chrome, a);
    await bothPlay();
    await until('both notices are gone', async () => !(await pills(b)).includes('alice') && !(await reads(wb)).includes('alice'), 4000);
    assert(/watching now — 2/i.test(await list(b)), `the list says: ${await list(b)}`);
    return inStep();
  }],
  ['a reload or the next video is not reported as somebody leaving', async () => {
    await watching();
    const seen = await heard([a, b], async (p) => `${await pills(p)} / ${(await card(p)).split('\n')[0]}`, 6000, async () => {
      await wa.reload({ waitUntil: 'domcontentloaded' });
      await sleep(1500);
      await select(page('plain.html?next'));
    });
    const words = seen.flatMap((m) => [...m.keys()]);
    // The browser may really want another click for the sound, and that is worth saying.
    assert(!words.some((t) => /no sync window|another page|Watch this one/.test(t)), `it said: ${words.join(' > ')}`);
    await bothPlay();
    return inStep();
  }],
  ['somebody on another page', async () => {
    await watching();
    await bothPlay();
    // Before it really runs, a change of address passes for the site's own redirect.
    await says(b, 'Playing in the sync window');
    await sleep(800);
    await wb.goto(`${site}/canvas.html`);
    await pill(a, 'bob is not watching - on another page', 5000);
    await read(wa, 'bob schaut nicht mit: ist im Sync-Fenster auf einer anderen Seite');
    await press(wb, 'Zurück zum Raum-Video');
    await bothPlay();
    await until('the notice is gone', async () => !(await pills(a)).includes('bob'), 4000);
  }],
  ['waiting for an ad says so, by name', async () => {
    await show('AAAAAAAAAA5');
    await bothPlay();
    await sleep(1500);
    await wa.evaluate(() => window.ad(6000));
    await Promise.all([
      pill(b, 'Waiting for alice - an ad is running there'),
      pill(a, 'Waiting for you - an ad is running there'),
      read(wb, 'Warte auf alice – dort läuft Werbung'),
    ]);
    await until('it goes on', async () => room.state.isPlaying && !room.state.waiting, 10000);
    await bothPlay();
    await until('nothing left to say', async () => !(await pills(b)) && !(await reads(wb)), 4000);
  }],
  ['and so does waiting for a slow page', async () => {
    await select(page('slow.html'));
    await until('the room holds', async () => { await clickIfAsked(wa); await clickIfAsked(wb); return room.state.waiting; }, 14000);
    await Promise.all([pill(a, 'Waiting for bob - still loading'), read(wa, 'Warte auf bob – dort lädt es noch')]);
    await bothPlay(20000);
  }],
];

const skipCases = [
  ["one person's skip skips it for both, once", async () => {
    await start([page('plain.html')]);
    await bothPlay();
    await sleep(3000);
    await skipParts(wa, [[16, 32]]);
    room.socket.emit('player:seek', { position: 12 });
    await sleep(800);
    const waits = room.waits;
    const sets = await clockSets(async () => {
      await until('both are past it', async () => (await video(wa)).t > 32 && (await video(wb)).t > 32, 9000);
      await sleep(3000);
    });
    assert(sets <= 2, `the clock was set ${sets} times`);
    assert((await skips(wa)) <= 2, `skipped ${await skips(wa)} times`);
    assert(room.waits === waits, 'the room waited');
    return inStep();
  }],
  ['the other one goes back to see it: the skipper waits at its end', async () => {
    room.socket.emit('player:seek', { position: 20 });
    await until('the other one is there', async () => { const t = (await video(wb)).t; return t > 19.5 && t < 24; }, 5000);
    await until('the skipper stands at the end', async () => { const v = await video(wa); return v.paused && Math.abs(v.t - 32) < 1; }, 5000);
    const sets = await clockSets(() => undisturbed(wb, 6000, 'going back'));
    assert(sets === 0, `the clock was set ${sets} times`);
    assert((await notice(wa)) === 'ahead', `window says ${await notice(wa)}`);
    await says(a, 'a little ahead', 3000);
    await bothPlay();
    assert(Math.abs((await video(wa)).t - 32) < 5, 'went on somewhere else');
    return `${await skips(wa)} skips, ${await inStep()}`;
  }],
  ['pausing and playing while the skipper waits', async () => {
    room.socket.emit('player:seek', { position: 18 });
    await until('the skipper waits', async () => (await notice(wa)) === 'ahead', 6000);
    room.socket.emit('player:pause', {});
    await paused(wb);
    room.socket.emit('player:play', {});
    await plays(wb);
    await undisturbed(wb, 4000, 'pause and play');
    room.socket.emit('player:seek', { position: 40 });
    await bothPlay();
    return inStep();
  }],
  ['a skipper without control waits too, instead of being dragged back for ever', async () => {
    await hostsOnly(true);
    await skipParts(wb, [[60, 70]]);
    room.socket.emit('player:seek', { position: 56 });
    await sleep(1000);
    await undisturbed(wa, 8000, 'skip without control');
    assert((await notice(wb)) === 'ahead', `window says ${await notice(wb)}`);
    await bothPlay();
    const n = await skips(wb);
    assert(n <= 3, `skipped ${n} times`);
    assert(room.now() < 76, 'the room was moved');
    await hostsOnly(false);
    return `${n} skips, ${await inStep()}`;
  }],
  ['a part at the very start', async () => {
    const waits = room.waits;
    await skipParts(wa, [[0, 12]], { reload: true });
    await select(page('plain.html?intro'));
    await Promise.all([at(wa, 'intro'), at(wb, 'intro')]);
    await until('both are past it', async () => { await clickIfAsked(wb); return (await video(wa)).t > 12 && (await video(wb))?.t > 12; }, 9000);
    await bothPlay();
    assert(room.waits === waits, 'the room waited');
    return `${await skips(wa)} skips, ${await inStep()}`;
  }],
  ['skipped credits end the video only for the one without control', async () => {
    await skipParts(wb, [[13, 20]], { reload: true });
    await room.add(page('short.html?credits'), page('plain.html?after'));
    room.socket.emit('player:select', { itemId: room.queue.at(-2).id });
    await Promise.all([at(wa, 'credits'), at(wb, 'credits')]);
    await bothPlay();
    await hostsOnly(true);
    if (room.now() < 11) { room.socket.emit('player:seek', { position: 11 }); await sleep(700); }
    await until('bob is at the end', async () => (await video(wb)).t > 19, 6000);
    assert(wa.url().includes('credits') && room.now() < 17, 'bob ended it for everybody');
    await until('alice sees the rest', async () => (await video(wa)).t > 18.5, 9000);
    await Promise.all([at(wa, 'after'), at(wb, 'after')]);
    await bothPlay();
    await hostsOnly(false);
    return inStep();
  }],
];

const youtube = (id) => ({ source: 'youtube', sourceId: id, url: `https://www.youtube.com/watch?v=${id}`, title: id, duration: 90 });
/**
 * YouTube inside the room, imitated: the embed plays NORM…, never gets STUCK…
 * going, refuses the rest like an age-restricted video, and the server can only
 * restream REST….
 */
const pretendEmbeds = (site) => {
  window.YT = {
    PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 },
    Player: class {
      constructor(host, { videoId, events }) {
        this.state = -1;
        this.v = document.createElement('video');
        host.replaceWith(this.v);
        const say = (data) => { this.state = data; events.onStateChange({ data }); };
        this.stuck = videoId.startsWith('STUCK');
        if (!this.stuck && !videoId.startsWith('NORM')) {
          setTimeout(() => events.onReady({}), 200);
          setTimeout(() => events.onError({ data: 150 }), 400);
          return;
        }
        for (const [type, data] of [['playing', 1], ['pause', 2], ['waiting', 3], ['ended', 0]]) this.v.addEventListener(type, () => say(data));
        this.v.addEventListener('loadedmetadata', () => events.onReady({}), { once: true });
        this.v.src = `${site}/media/a.webm`;
      }
      playVideo() { if (this.v.src && !this.stuck) this.v.play().catch(() => undefined); }
      pauseVideo() { this.v.pause(); }
      seekTo(t) { this.v.currentTime = t; }
      getCurrentTime() { return this.v.currentTime; }
      getDuration() { return this.v.duration || 0; }
      getPlayerState() { return this.state; }
      getVideoLoadedFraction() { return 1; }
      getVolume() { return this.v.volume * 100; }
      setVolume(n) { this.v.volume = n / 100; }
      isMuted() { return this.v.muted; }
      mute() { this.v.muted = true; }
      unMute() { this.v.muted = false; }
      setPlaybackRate(n) { this.v.playbackRate = n; }
      getAvailableQualityLevels() { return []; }
      getPlaybackQuality() { return 'auto'; }
      setPlaybackQuality() {}
      destroy() { this.v.remove(); }
    },
  };
  const real = window.fetch;
  window.fetch = async (url, options) => {
    if (!String(url).endsWith('/restream/resolve')) return real(url, options);
    await new Promise((r) => setTimeout(r, 1500)); // yt-dlp takes its time
    const ok = JSON.parse(options.body).sourceId.startsWith('REST');
    const answer = ok ? { url: `${site}/media/a.webm`, kind: 'file' } : { error: 'This video is age-restricted', kind: 'login' };
    return new Response(JSON.stringify(answer), { status: ok ? 200 : 502, headers: { 'content-type': 'application/json' } });
  };
};

/** youtube.com is the fixture from here on, for these windows. */
async function pretendYouTube(...windows) {
  if (!windows.length) {
    await watching();
    windows = [wa, wb];
    await Promise.all([a, b].filter((p) => !p.__embeds).map((p) => {
      p.__embeds = true;
      return Promise.all([p.evaluate(pretendEmbeds, site), p.evaluateOnNewDocument(pretendEmbeds, site)]);
    }));
  }
  const html = fs.readFileSync(new URL('./fixtures/youtube.html', import.meta.url));
  // The clips too: Chrome does not let a public site fetch them from this computer.
  const answer = (name, range) => {
    if (name === '/watch') return { status: 200, contentType: 'text/html', body: html };
    if (!name.startsWith('/media/')) return { status: 404, body: '' };
    const clip = fs.readFileSync(`${media}/${name.slice(7)}`);
    const [, from = 0, to = clip.length - 1] = (range?.match(/bytes=(\d+)-(\d+)?/) ?? []).map((x) => (x === undefined ? undefined : Number(x)));
    const headers = { 'accept-ranges': 'bytes', 'content-range': `bytes ${from}-${to}/${clip.length}` };
    return { status: 206, contentType: 'video/webm', headers, body: clip.subarray(from, to + 1) };
  };
  for (const w of windows) {
    if (w.__youtube) continue;
    w.__youtube = true;
    await w.setRequestInterception(true);
    w.on('request', (req) => {
      const { hostname, pathname } = new URL(req.url());
      if (!/(^|\.)youtube\.com$/.test(hostname)) return void req.continue().catch(() => undefined);
      return void req.respond(answer(pathname, req.headers().range)).catch(() => undefined);
    });
  }
}
const show = async (id) => {
  await pretendYouTube();
  await room.add(youtube(id));
  room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
  await Promise.all([at(wa, id), at(wb, id)]);
};

const ads = [
  ['an ad for one: the room holds, then both go on together', async () => {
    await show('AAAAAAAAAA1');
    await bothPlay();
    await inStep();
    await sleep(2000);
    const before = room.now();
    await wa.evaluate(() => window.ad(7000));
    await until('the room holds', async () => room.state.waiting && !room.state.isPlaying, 4000);
    await paused(wb);
    await Promise.all([tells(wa, 'ad', 2000), tells(wb, 'waiting', 2000)]);
    await until('and goes on', async () => room.state.isPlaying && !room.state.waiting, 12000);
    await bothPlay();
    assert(room.now() - before < 6, `${(room.now() - before).toFixed(1)}s of the video went by`);
    return inStep();
  }],
  ['an ad before the video, the other one has a blocker', async () => {
    await wa.evaluateOnNewDocument(() => { if (location.hostname === 'www.youtube.com') window.__preroll = 6000; });
    await show('AAAAAAAAAA2');
    await until('the ad runs', async () => (await notice(wa)) === 'ad', 8000);
    await until('the ad is over', async () => !(await wa.evaluate(() => document.querySelector('.ad-showing'))), 9000);
    await bothPlay();
    const g = await inStep();
    assert(room.now() < 8, `the room is already at ${room.now()}`);
    return `at ${room.now().toFixed(1)}s, ${g}`;
  }],
  ['a tool that rushes through ads does not rush the room', async () => {
    await sleep(3000);
    const before = room.now();
    await wb.evaluate(() => window.ad(3500, { rush: true }));
    let fast = false;
    const end = Date.now() + 7000;
    while (Date.now() < end) { fast ||= room.state.rate !== 1; await sleep(100); }
    assert(!fast, 'the room took over the speed');
    await bothPlay();
    assert(room.now() - before > 0 && room.now() - before < 9, `the room went from ${before} to ${room.now()}`);
    return inStep();
  }],
  ["YouTube's message to people with a blocker stops only them", async () => {
    await wb.evaluate(() => window.wall(true));
    await undisturbed(wa, 6000, 'blocker message');
    assert((await notice(wb)) === 'answer', `window says ${await notice(wb)}`);
    await says(b, 'asking you something', 3000);
    await wb.evaluate(() => window.wall(false));
    await bothPlay();
    return inStep();
  }],
  ['the cookie question comes up under way: the other one watches on', async () => {
    for (const stop of [true, false]) {
      await wb.evaluate((s) => window.consent(true, { stop: s }), stop);
      await tells(wb, 'answer', 3000);
      await undisturbed(wa, 4000, 'cookie question');
      await wb.evaluate(() => window.consent(false));
      await bothPlay();
      await inStep();
      // Afterwards the site's own controls count again.
      await wb.bringToFront();
      await wb.keyboard.press('Shift');
      await video(wb, 'pause');
      await until('the room stops', async () => !room.state.isPlaying, 4000);
      room.socket.emit('player:play', {});
      await bothPlay();
    }
    return inStep();
  }],
  ['the skipper has ads, the other one has neither ads nor skips', async () => {
    await skipParts(wa, [[50, 62]]);
    room.socket.emit('player:seek', { position: 44 });
    await sleep(800);
    await wa.evaluate(() => window.ad(3000));
    await until('both are past it', async () => (await video(wa)).t > 62 && (await video(wb)).t > 62 && room.state.isPlaying, 20000);
    await bothPlay();
    return inStep();
  }],
];

const patience = [
  ['a very long ad: the room goes on without waiting for ever, and the viewer catches up', async () => {
    await show('AAAAAAAAAA3');
    await bothPlay();
    await sleep(1500);
    await wa.evaluate(() => window.ad(33000));
    await until('the room holds', async () => room.state.waiting, 4000);
    const from = Date.now();
    await until('and goes on', async () => room.state.isPlaying && !room.state.waiting, 34000);
    const held = (Date.now() - from) / 1000;
    assert(held < 32, 'it waited for the whole ad');
    await undisturbed(wb, 2000, 'rest of the ad');
    await until('the ad is over', async () => !(await wa.evaluate(() => document.querySelector('.ad-showing'))), 15000);
    await bothPlay();
    return `held ${held.toFixed(0)}s, ${await inStep()}`;
  }],
  ['with "wait for everyone" off an ad holds nobody up', async () => {
    await watching();
    if (!wa.__youtube) { await show('AAAAAAAAAA4'); await bothPlay(); }
    await server.api('alice', 'PATCH', `/rooms/${room.id}`, { waitForBuffer: false });
    await sleep(500);
    await wa.evaluate(() => window.ad(5000));
    await undisturbed(wb, 5000, 'ad without waiting');
    await bothPlay();
    return inStep();
  }],
  ['everybody gone before anybody had it open: nothing is missed', async () => {
    const empty = await makeRoom(server);
    await empty.add(page('plain.html'));
    await until('it is on', async () => empty.state?.isPlaying && empty.state.starting, 5000);
    empty.socket.disconnect();
    await sleep(47000);
    empty.socket.connect();
    const { room: back } = await new Promise((r) => empty.socket.emit('room:join', { roomId: empty.id, client: { hidden: true } }, r));
    assert(!back.playback.isPlaying && back.playback.position === 0, `it stands at ${back.playback.position}`);
  }],
];

/* ---------------- one kind of video after another ---------------- */

const direct = (name) => ({ source: 'direct', sourceId: `${site}/media/${name}`, url: `${site}/media/${name}`, title: name });
const stage = (p) => p.evaluate(() => document.querySelector('.stage')?.innerText ?? '');

/** Both windows are open on something harmless, and www.youtube.com is ours from here on. */
async function prepare() {
  await start([page('plain.html')]);
  await bothPlay();
  await pretendYouTube();
  await Promise.all([wa, wb].map((w) => w.evaluateOnNewDocument(() => { window.__app = true; })));
}
/** Opens the window from the notice in the room. It stays empty for a moment, so that it never sees the real YouTube. */
async function openHere(browser, p) {
  await p.evaluate(() => {
    if (window.__open) return;
    window.__open = window.open;
    window.open = (url, ...rest) => {
      const w = window.__open.call(window, 'about:blank', ...rest);
      setTimeout(() => { w.location.href = new URL(url, location.href).href; }, 1500);
      return w;
    };
  });
  const w = await openWindow(browser, p, 'sync window');
  await Promise.all([pretendYouTube(w), w.evaluateOnNewDocument(() => { window.__app = true; })]);
  return w;
}
/** Plays these one after another as a saved playlist. */
async function playlist(items) {
  const list = await server.api('alice', 'POST', '/playlists', { name: `Mix ${Date.now()}`, items, isShared: true });
  await server.api('alice', 'POST', `/playlists/${list.id}/play/${room.id}`, {});
}
const inRoom = async (p) => { const v = await video(p); return Boolean(v && !v.paused && v.t > 0.2); };
/** This one is on for both: in their windows, or in the room with the windows closed. */
async function isOn(item, where) {
  const from = Date.now();
  const before = clicks;
  let opened = '';
  if (where === 'window') {
    if (!wa) {
      // They closed for the one before, and only a click may open them.
      [wa, wb] = await Promise.all([openHere(chrome, a), openHere(firefox, b)]);
      opened = ' (windows opened again)';
    }
    await Promise.all([at(wa, item.sourceId), at(wb, item.sourceId)]);
    await bothPlay();
  } else {
    await until(`${item.title} plays in the room`, async () => (await inRoom(a)) && (await inRoom(b)), 15000)
      .catch(async (err) => { throw new Error(`${err.message}: alice sees "${(await stage(a)).slice(0, 160)}", bob "${(await stage(b)).slice(0, 160)}"`); });
  }
  const took = (Date.now() - from) / 1000;
  if (where === 'room') {
    await gone();
    [wa, wb] = [null, null];
  }
  const [x, y] = where === 'window' ? [wa, wb] : [a, b];
  let g;
  await until(`${item.title}: in step`, async () => {
    const [v, u] = await Promise.all([video(x), video(y)]);
    g = v.t - u.t - ((v.at - u.at) / 1000) * (v.paused ? 0 : v.rate);
    return Math.abs(g) < 1.3 && Math.abs(v.t - room.now()) < 2;
  }, 9000);
  const missed = room.now() - (Date.now() - from) / 1000;
  assert(room.now() < 12 && missed < 1.5, `${item.title} is already at ${room.now().toFixed(1)}`);
  return `${item.title} ${took.toFixed(1)}s${clicks > before ? ` with ${clicks - before} click(s)` : ''}${opened}`;
}
/** Let it run out, and see the next one start by itself. */
async function runsOutInto(item, where) {
  const length = room.state.item.duration;
  assert(length > 0, `${room.state.item.title} has no length`);
  room.socket.emit('player:seek', { position: length - 2.5 });
  await until(`${item.title} is next`, async () => room.state.item?.title === item.title, 12000);
  return isOn(item, where);
}
const GATED = [1, 2, 3].map((n) => ({ ...youtube(`GATED00000${n}`), title: `restricted ${n}` }));
const NORMAL = [1, 2].map((n) => ({ ...youtube(`NORMAL0000${n}`), title: `normal ${n}` }));
const RESTREAM = { ...youtube('RESTREAM001'), title: 'restream' };
const OTHER = [1, 2].map((n) => ({ ...page(`plain.html?other${n}`), title: `other site ${n}`, duration: 90 }));

const mixed = [
  ['three age-restricted ones in a row change by themselves', async () => {
    await prepare();
    await playlist(GATED);
    const said = [await isOn(GATED[0], 'window')];
    said.push(await runsOutInto(GATED[1], 'window'), await runsOutInto(GATED[2], 'window'));
    const [x, y] = await Promise.all([wa, wb].map((w) => w.evaluate(() => window.__changes)));
    assert(x === 2 && y === 2, `changed ${x} and ${y} times without a new page`);
    return said.join(', ');
  }],
  ['the length is learned after such a change, and it is the right one', async () => {
    if (!room) await prepare();
    const [first, second] = GATED.map((item) => ({ ...item, duration: undefined }));
    await playlist([first, second]);
    await isOn(first, 'window');
    const known = async (item) => {
      const from = Date.now();
      await until('its length is known', async () => room.state.item?.title === item.title && room.state.item.duration > 0, 12000);
      assert(Math.abs(room.state.item.duration - 90) < 1.5, `taken for ${room.state.item.duration}s`);
      return `${((Date.now() - from) / 1000).toFixed(1)}s`;
    };
    const said = [await known(first)];
    await runsOutInto(second, 'window');
    said.push(await known(second));
    return `after ${said.join(' and ')}`;
  }],
  ['age-restricted, another site, a file in the room, another site, age-restricted', async () => {
    if (!room) await prepare();
    const items = [GATED[0], OTHER[0], direct('b.webm'), OTHER[1], GATED[1]];
    await playlist(items);
    const said = [await isOn(items[0], 'window')];
    for (const item of items.slice(1)) said.push(await runsOutInto(item, item.source === 'direct' ? 'room' : 'window'));
    return said.join(', ');
  }],
];

/** Go to one the room has not looked at yet. */
const jumpTo = async (item) => {
  await room.add(item);
  room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
};

const offers = [
  ['normal and restricted in turn: the window opens with a click and closes by itself', async () => {
    await prepare();
    await playlist([NORMAL[0], GATED[0], NORMAL[1], GATED[1]]);
    const said = [await isOn(NORMAL[0], 'room')];
    said.push(await runsOutInto(GATED[0], 'window'), await runsOutInto(NORMAL[1], 'room'), await runsOutInto(GATED[1], 'window'));
    return said.join(', ');
  }],
  ['one has the window, the other does not: a restricted one waits for nobody', async () => {
    if (!room) await prepare();
    await isOn(GATED[1], 'window').catch(() => undefined);
    await playlist([GATED[0], GATED[2]]);
    await isOn(GATED[0], 'window');
    await wb.close();
    await undisturbed(wa, 6000, 'the other one has no window');
    await pill(a, 'bob is not watching');
    room.socket.emit('player:seek', { position: 87.5 });
    await until('the next one is on', async () => room.state.item?.title === GATED[2].title, 12000);
    await running(wa);
    await until('bob is offered the window', async () => (await stage(b)).includes('sync window'), 9000);
    wb = await openHere(firefox, b);
    await bothPlay();
    return inStep();
  }],
  // Last, because alice leaves: Chrome would start without being asked, and then somebody is watching.
  ['back on YouTube and nobody clicks for a while: nothing is missed', async () => {
    if (!room) await prepare();
    await playlist([OTHER[0], GATED[0]]);
    await isOn(OTHER[0], 'window');
    await Promise.all([a.close(), wa.close()]);
    room.socket.emit('player:seek', { position: 87.5 });
    await until('the restricted one is next', async () => room.state.item?.title === GATED[0].title, 12000);
    await at(wb, 'GATED');
    await tells(wb, 'click');
    await sleep(18000);
    assert(room.now() < 1, `it ran on to ${room.now().toFixed(1)} with nobody watching`);
    await running(wb);
    const { t } = await video(wb);
    assert(t < 4, `begins at ${t.toFixed(1)}`);
  }],
];

const places = [
  ['restricted, normal, restream, restricted: the window is there only for the restricted ones', async () => {
    await prepare();
    await playlist([GATED[0], NORMAL[0], RESTREAM, GATED[1]]);
    const said = [await isOn(GATED[0], 'window')];
    said.push(await runsOutInto(NORMAL[0], 'room'), await runsOutInto(RESTREAM, 'room'), await runsOutInto(GATED[1], 'window'));
    return said.join(', ');
  }],
  ['without a window an age-restricted one asks for it, and the time waits', async () => {
    if (!room) await prepare();
    await Promise.all([wa, wb].map((w) => w?.close()));
    [wa, wb] = [null, null];
    await playlist([NORMAL[1], GATED[2]]);
    const said = await isOn(NORMAL[1], 'room');
    room.socket.emit('player:seek', { position: 87.5 });
    await until('the restricted one is next', async () => room.state.item?.title === GATED[2].title, 12000);
    await Promise.all([a, b].map((p) => until('the room offers the window', async () => (await stage(p)).includes('Watch it in the sync window'), 9000)));
    await sleep(17000);
    assert(room.now() < 1, `with nobody watching it ran on to ${room.now().toFixed(1)}`);
    return said;
  }],
];

const jumps = [
  ['jumping to a restricted one nobody has looked at yet: the window stops, stays and goes there', async () => {
    await prepare();
    await playlist([GATED[0]]);
    await isOn(GATED[0], 'window');
    await jumpTo(GATED[1]);
    const old = await until('the old one stops', async () => { const [x, y] = await Promise.all([video(wa), video(wb)]); return x?.paused && y?.paused && wa.url().includes('GATED000001'); }, 4000).then(() => 'stopped meanwhile', () => 'gone before it could stop');
    return `${await isOn(GATED[1], 'window')}, ${old}`;
  }],
  ['reloading the room keeps the window playing', async () => {
    if (!room) { await prepare(); await jumpTo(GATED[1]); await isOn(GATED[1], 'window'); }
    await wa.evaluate(() => { window.__pauses = 0; document.querySelector('video').addEventListener('pause', () => { window.__pauses += 1; }); });
    await a.reload({ waitUntil: 'domcontentloaded' });
    await until('card shows it playing', async () => (await stage(a)).includes('Playing in the sync window'), 8000);
    await sleep(3000);
    assert((await wa.evaluate(() => window.__pauses)) === 0 && !(await video(wa)).paused, 'the reload paused the window');
    return inStep();
  }],
  ['three steps at once end on the last one, a normal one, with the window closed', async () => {
    if (!room) { await prepare(); await jumpTo(GATED[1]); await isOn(GATED[1], 'window'); }
    await room.add(GATED[2], RESTREAM, NORMAL[0]);
    for (const { id } of room.queue.slice(-3)) { room.socket.emit('player:select', { itemId: id }); await sleep(250); }
    // Reloaded in the case before: this page has not been clicked since, and now it is the one to play.
    if (process.argv.length < 3) await clickText(a, 'Join playback', 5000);
    return isOn(NORMAL[0], 'room');
  }],
  ['the embed does not start for one of them: the window stays for the next ones too', async () => {
    if (!room) await prepare();
    const stuck = [1, 2].map((n) => ({ ...youtube(`STUCK00000${n}`), title: `stuck ${n}` }));
    await playlist(stuck);
    for (const w of [wa, wb]) await w?.close().catch(() => undefined);
    [wa, wb] = [null, null];
    await until('the way out is offered', async () => (await stage(a)).includes('Use the sync window') && (await stage(b)).includes('Use the sync window'), 25000);
    [wa, wb] = await Promise.all([openHere(chrome, a), openHere(firefox, b)]);
    await bothPlay();
    const said = await runsOutInto(stuck[1], 'window');
    // The way back, once it works again.
    await room.add(NORMAL[0]);
    await clickText(a, 'Play it here instead');
    await until('her window closes', async () => wa.isClosed(), 5000);
    assert(!wb.isClosed(), 'the other one lost his window too');
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    await until('the next one plays in her room again', async () => room.state.item?.title === NORMAL[0].title && inRoom(a), 9000);
    return said;
  }],
];

const hidden = [
  ['with the room tab long out of sight the window closes all the same', async () => {
    await prepare();
    await playlist([GATED[0], NORMAL[1]]);
    await isOn(GATED[0], 'window');
    // An empty tab next to it, to see that the brake is on at all.
    const other = await chrome.newPage();
    const cover = await chrome.newPage();
    await cover.bringToFront();
    const count = () => {
      window.__ticks = 0;
      setInterval(() => { window.__ticks += 1; }, 1000);
      return document.visibilityState;
    };
    const seen = await a.evaluate(count);
    await other.evaluate(count);
    await sleep(45000); // and it has to be silent for half a minute, too
    const both = () => Promise.all([a, other].map((p) => p.evaluate(() => window.__ticks)));
    const before = await both();
    await sleep(6000);
    const [ticks, idle] = (await both()).map((n, i) => n - before[i]);
    await other.close();
    room.socket.emit('player:seek', { position: 87.5 });
    await until('the normal one is next', async () => room.state.item?.title === NORMAL[1].title, 12000);
    const from = Date.now();
    await gone();
    const took = Date.now() - from;
    await cover.close();
    await a.bringToFront();
    await until('and it runs in the room', async () => (await inRoom(a)) && (await inRoom(b)), 8000);
    assert(seen === 'hidden' && idle <= 1, `the brake is not on: ${seen}, ${idle} timers in 6s in an empty tab`);
    return `room tab was ${seen} with ${ticks} timers in 6s (an empty tab: ${idle}), closed after ${took}ms`;
  }],
];

const cases = { nobody, alone, people, mixed, places, offers, jumps, hidden, skips: skipCases, ads, patience, controls, players, series, closing, opening, moving, tabs, updates }[group];
if (process.env.WWF_LOG) process.on('exit', () => console.log(server.log.filter((l) => /client|sync/.test(l)).slice(-60).join('\n')));
await run(group, cases);
