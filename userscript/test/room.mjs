/**
 * What the room could do before there was a sync window, in browsers without
 * the userscript. `node room.mjs files|lists|youtube` (youtube needs internet)
 */
import fs from 'node:fs';
import path from 'node:path';
import { assert, clickText, enterRoom, external, launch, makeRoom, run, sleep, startFixtures, startServer, until, video } from './lib.mjs';

const GROUPS = { files: 8300, lists: 8310, youtube: 8320 };
const group = process.argv.splice(2, 1)[0];
if (!(group in GROUPS)) throw new Error('pick a group: files, lists or youtube');
const media = process.env.WWF_TEST_MEDIA || 'media';
const server = await startServer(GROUPS[group]);
const site = await startFixtures(GROUPS[group] + 5, media);
const [chrome, firefox] = await Promise.all(['chrome', 'firefox'].map((b) => launch(b, server.base, { shim: false })));

const file = (name, title = name) => ({ source: 'direct', sourceId: `${site}/media/${name}`, url: `${site}/media/${name}`, title });
const yt = (id, title) => ({ source: 'youtube', sourceId: id, url: `https://www.youtube.com/watch?v=${id}`, title });
let room, a, b;

async function enter(...items) {
  await Promise.all([a, b].map((p) => p?.close().catch(() => undefined)));
  room = await makeRoom(server);
  if (items.length) await room.add(...items);
  [a, b] = await Promise.all([enterRoom(chrome, server, 'alice', room.id), enterRoom(firefox, server, 'bob', room.id)]);
}
const join = () => Promise.all([a, b].map((p) => clickText(p, 'Join playback', 8000)));
const both = (fn, what, timeout = 12000) => until(what, async () => (await Promise.all([video(a), video(b)])).every((v) => v && fn(v)), timeout);
const bothPlay = (timeout) => both((v) => !v.paused && v.t > 0.2 && Math.abs(v.t - room.now()) < 2.5, 'both play with the room', timeout);
const inStep = () => until('in step', async () => {
  const [x, y] = await Promise.all([video(a), video(b)]);
  const g = x.t - y.t - ((x.at - y.at) / 1000) * (x.paused ? 0 : x.rate);
  // YouTube's embed is only pulled back beyond 1.2 s, so two of them may differ a little more.
  return Math.abs(g) < (group === 'youtube' ? 1.5 : 0.6) ? `${g.toFixed(2)}s apart` : null;
}, 12000);
const noWindow = async () => {
  for (const p of [a, b]) assert(!(await p.evaluate(() => /sync window/i.test(document.querySelector('.stage')?.innerText ?? ''))), 'the stage talks about the sync window');
};
const press = (p) => p.evaluate(() => document.querySelector('.controls button[title$="(space)"]').click());

const files = [
  ['two viewers join and are in step', async () => {
    await enter(file('a.webm'), file('b.webm'));
    await join();
    await bothPlay();
    await noWindow();
    return inStep();
  }],
  ['pause and play with the room button', async () => {
    await press(a);
    await both((v) => v.paused, 'both pause', 4000);
    await sleep(800);
    assert(!room.state.isPlaying, 'the room plays on');
    await press(b);
    await both((v) => !v.paused, 'both play', 4000);
    return inStep();
  }],
  ['jump and speed', async () => {
    room.socket.emit('player:seek', { position: 50 });
    await both((v) => v.t > 49 && v.t < 60, 'both jump', 6000);
    room.socket.emit('player:rate', { rate: 1.5 });
    await both((v) => Math.abs(v.rate - 1.5) < 0.12, 'both faster', 4000);
    room.socket.emit('player:rate', { rate: 1 });
    await both((v) => Math.abs(v.rate - 1) < 0.12, 'both normal', 4000);
    return inStep();
  }],
  ['a reload finds its way back', async () => {
    await b.reload({ waitUntil: 'domcontentloaded' });
    await clickText(b, 'Join playback', 8000);
    await bothPlay();
    return inStep();
  }],
  ['the queue goes on by itself, and ends', async () => {
    room.socket.emit('player:seek', { position: 87 });
    await until('next in the queue', async () => room.state.item?.title === 'b.webm', 9000);
    await bothPlay();
    assert(room.now() < 8, `starts at ${room.now()}`);
    return inStep();
  }],
  ['repeat one starts over', async () => {
    room.socket.emit('player:repeat', { mode: 'one' });
    await sleep(300);
    room.socket.emit('player:seek', { position: 17.5 });
    await until('back at the start', async () => room.state.isPlaying && room.now() < 5, 8000);
    await bothPlay();
    assert(room.state.item.title === 'b.webm', 'moved on');
    room.socket.emit('player:repeat', { mode: 'off' });
  }],
  ['the room waits for the one whose picture stalls', async () => {
    await room.add(file('stall-a.webm'));
    const before = room.waits;
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    await until('the room holds', async () => room.waits > before, 12000);
    await bothPlay(20000);
    await until('and goes on', async () => room.state.isPlaying && !room.state.waiting, 5000);
    return inStep();
  }],
];

const lists = [
  ['an uploaded file plays', async () => {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(path.join(media, 'a.webm'))], { type: 'video/webm' }), 'mine.webm');
    const res = await fetch(`${server.base}/api/uploads`, { method: 'POST', headers: { cookie: server.cookies.alice }, body: form });
    const { upload } = await res.json();
    await enter({ source: 'upload', sourceId: upload.id, url: upload.url, title: 'mine.webm' });
    await join();
    await bothPlay();
    await noWindow();
    return inStep();
  }],
  ['a playlist runs on, with watched mark and bookmark', async () => {
    const list = await server.api('alice', 'POST', '/playlists', { name: 'Old', items: [file('b.webm', 'one'), file('a.webm', 'two')], isShared: true });
    await server.api('alice', 'POST', `/playlists/${list.id}/play/${room.id}`, {});
    await until('episode one', async () => room.state.item?.title === 'one', 5000);
    await bothPlay();
    room.socket.emit('player:seek', { position: 17.5 });
    await until('episode two', async () => room.state.item?.title === 'two', 9000);
    await bothPlay();
    await sleep(6000);
    const { items } = await server.api('alice', 'GET', `/playlists/${list.id}`);
    assert(items[0].watched === true, 'episode one is not marked as watched');
    assert(items[1].position > 0, 'no bookmark in episode two');
    return inStep();
  }],
  ['only hosts may steer when the room says so', async () => {
    await server.api('alice', 'PATCH', `/rooms/${room.id}`, { controlMode: 'hosts' });
    await sleep(500);
    await b.keyboard.press('Space');
    await sleep(1200);
    assert(room.state.isPlaying, 'a member stopped the room');
    await server.api('alice', 'PATCH', `/rooms/${room.id}`, { controlMode: 'everyone' });
  }],
  ['a link that plays in the room is not sent to the window', async () => {
    const direct = await server.api('alice', 'POST', '/media/resolve', { url: `${site}/media/a.webm` });
    assert(direct.items[0].source === 'direct' && !direct.syncWindow, JSON.stringify(direct));
  }],
  ['without the script, a page only the window can play explains itself', async () => {
    await room.add(external(`${site}/plain.html`));
    room.socket.emit('player:select', { itemId: room.queue.at(-1).id });
    const text = () => a.evaluate(() => document.querySelector('.sync-window-card')?.innerText ?? '');
    await until('the card with the install steps', async () => /Tampermonkey/.test(await text()), 6000);
    await sleep(6000);
    assert(!room.state.waiting, 'the room waits for a window nobody has');
    return (await text()).split('\n')[0];
  }],
];

const youtube = [
  ['a normal YouTube video plays in the room', async () => {
    await enter(yt('dQw4w9WgXcQ', 'normal'), yt('jNQXAC9IVRw', 'short'));
    await join();
    await bothPlay(45000); // YouTube sometimes takes its time
    await noWindow();
    return inStep();
  }],
  ['pause, play and jump reach the embed', async () => {
    room.socket.emit('player:pause', {});
    await both((v) => v.paused, 'both pause', 5000);
    room.socket.emit('player:play', {});
    await both((v) => !v.paused, 'both play', 5000);
    room.socket.emit('player:seek', { position: 60 });
    await both((v) => v.t > 59 && v.t < 75, 'both jump', 9000);
    return inStep();
  }],
  ['and the next one follows', async () => {
    room.socket.emit('player:next');
    await until('the short one', async () => room.state.item?.title === 'short', 5000);
    await bothPlay(45000);
    return inStep();
  }],
];

if (process.env.WWF_LOG) process.on('exit', () => console.log(server.log.filter((l) => /client|sync/.test(l)).slice(-60).join('\n')));
await run(group, { files, lists, youtube }[group]);
