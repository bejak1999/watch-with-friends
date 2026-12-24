/** Two viewers, fixture pages, no internet. `node local.mjs controls|players|series [case…]` */
import {
  assert, clickText, enterRoom, external, launch, makeRoom, notice, openWindow, run, sleep, startFixtures, startServer, until, video,
} from './lib.mjs';

const GROUPS = { controls: 0, players: 1, series: 2 };
const group = process.argv.splice(2, 1)[0];
if (!(group in GROUPS)) throw new Error('pick a group: controls, players or series');
const port = 8140 + GROUPS[group] * 10;

const server = await startServer(port);
const site = await startFixtures(port + 5, process.env.WWF_TEST_MEDIA || 'media');
const [chrome, firefox] = await Promise.all([launch('chrome', server.base), launch('firefox', server.base)]);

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
async function clickIfAsked(w) {
  if ((await notice(w)) !== 'click') return false;
  await w.mouse.click(400, 400);
  await sleep(700); // a second click would pause it again
  return true;
}
async function bothPlay(timeout = 15000) {
  await until('both players run', async () => {
    await Promise.all([clickIfAsked(wa), clickIfAsked(wb)]);
    const [x, y] = await Promise.all([video(wa), video(wb)]);
    return x && y && !x.paused && !y.paused && x.t > 0.2 && y.t > 0.2;
  }, timeout);
}
async function gap() {
  const [x, y] = await Promise.all([video(wa), video(wb)]);
  return x.t - y.t - ((x.at - y.at) / 1000) * (x.paused ? 0 : x.rate);
}
const inStep = (limit = 0.6, timeout = 12000) =>
  until('the two are in step', async () => { const g = await gap(); return Math.abs(g) < limit ? `${g.toFixed(2)}s apart` : null; }, timeout);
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
  ['a direct file plays in the room, the window waits for its next turn', async () => {
    await room.add({ source: 'direct', sourceId: `${site}/media/b.webm`, url: `${site}/media/b.webm`, title: 'file' }, page('plain.html'));
    const [file, next] = room.queue.slice(-2);
    room.socket.emit('player:select', { itemId: file.id });
    await at(wa, '/sync-window');
    await until('plays in the room', async () => (await video(a))?.t > 0.3, 8000);
    room.socket.emit('player:select', { itemId: next.id });
    await at(wa, 'plain.html');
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

const cases = { controls, players, series }[group];
if (process.env.WWF_LOG) process.on('exit', () => console.log(server.log.filter((l) => /client|sync/.test(l)).slice(-60).join('\n')));
await run(group, cases);
