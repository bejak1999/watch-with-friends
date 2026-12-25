/**
 * The real YouTube, without an account. `node youtube.mjs watch|gated`
 * Optional cookies are declined; an age check is only recognised, never answered.
 */
import { assert, clickText, enterRoom, launch, makeRoom, notice, openWindow, run, sleep, startServer, until, video } from './lib.mjs';

const GROUPS = { watch: 8170, gated: process.env.WWF_BROWSER === 'firefox' ? 8190 : 8180 };
const group = process.argv.splice(2, 1)[0];
if (!(group in GROUPS)) throw new Error('pick a group: watch or gated');

const server = await startServer(GROUPS[group]);
const yt = (id, title) => ({ source: 'youtube', sourceId: id, url: `https://www.youtube.com/watch?v=${id}`, title });
const NORMAL = yt('dQw4w9WgXcQ', 'normal');
const SHORT = yt('jNQXAC9IVRw', 'short');
const NO_EMBED = yt('MeJVWBSsPAY', 'embedding forbidden');
// Age-gated videos differ: HtVdAasjOgU plays in the embed without an account, this one does not.
const GATED = yt('Tq92D6wQ1mg', 'age-gated');

const seen = {};
/** Answers YouTube's cookie question with "reject all", like a person with a mouse. */
async function decline(w, who) {
  if ((await notice(w)) !== 'answer') return false;
  const at = await w.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => /alle ablehnen|reject all/i.test(`${x.innerText} ${x.ariaLabel ?? ''}`) && x.offsetWidth);
    if (!b) return null;
    b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }).catch(() => null); // reloading right now
  if (!at) return false;
  seen[who] = 'declined';
  await w.mouse.click(at.x, at.y).catch(() => undefined);
  await sleep(1200);
  return true;
}
const onVideo = (w, id) => until(`window shows ${id}`, async () => w.url().includes(id), 30000);
const adOn = (w) => w.evaluate(() => Boolean(document.querySelector('.ad-showing, .ad-interrupting'))).catch(() => false);
const windows = [];
const playingId = (w) => w.evaluate(() => document.getElementById('movie_player')?.getVideoData?.()?.video_id ?? null).catch(() => null);
async function plays(id, timeout = 45000) {
  let ads = 0;
  await until('everybody plays', async () => {
    const states = await Promise.all(windows.map(async ([w, who]) => {
      if (await decline(w, who)) return false;
      if ((await notice(w)) === 'click') { await w.mouse.click(500, 350).catch(() => undefined); await sleep(500); }
      if (await adOn(w)) { ads += 1; return false; }
      if ((await playingId(w)) !== id) return false;
      const v = await video(w);
      return Boolean(v && !v.paused && v.t > 0.3 && Math.abs(v.t - room.now()) < 3);
    }));
    return states.every(Boolean) && room.state.isPlaying && !room.state.waiting;
  }, timeout);
  return ads;
}
async function step(limit = 0.8) {
  return until('in step', async () => {
    const [x, y] = await Promise.all(windows.map(([w]) => video(w)));
    const g = x.t - y.t - ((x.at - y.at) / 1000) * (x.paused ? 0 : x.rate);
    return Math.abs(g) < limit ? `${g.toFixed(2)}s apart` : null;
  }, 15000).catch(explain);
}
/** What the windows showed when something went wrong. */
async function explain(err) {
  const say = await all(async (w, who) => {
    const v = await video(w).catch(() => null);
    return `${who}: notice ${await notice(w)}, ad ${await adOn(w)}, ${v ? `${v.paused ? 'paused' : 'runs'} at ${v.t.toFixed(1)}` : 'no video'}`;
  });
  throw new Error(`${err.message} [${say.join('; ')}; room ${room.state.isPlaying ? 'plays' : 'stands'} at ${room.now().toFixed(1)}]`);
}
const all = (fn) => Promise.all(windows.map(([w, who]) => fn(w, who)));

let room;
const rooms = [];
/** Plays in the embed for both. Its picture is out of reach, but the room knows where the players are. */
async function inRoom(item) {
  const from = Date.now();
  const at = (p) => p.evaluate(() => [...document.querySelectorAll('.player-mount iframe')].map((f) => f.src).join()).catch(() => '');
  await until(`${item.title} runs in the room`, async () =>
    room.state.item?.sourceId === item.sourceId && room.state.isPlaying && !room.state.starting && !room.state.waiting && room.now() > 1 &&
    (await Promise.all(rooms.map(([p]) => at(p)))).every((src) => src.includes(item.sourceId)), 30000)
    .catch(async (err) => { throw new Error(`${err.message}: ${JSON.stringify(await Promise.all(rooms.map(([p]) => p.evaluate(() => document.querySelector('.stage')?.innerText.slice(0, 200)))))}`); });
  const started = server.log.filter((l) => l.includes('video-started') && !l.includes('"window":true')).length;
  return `plays ${((Date.now() - from) / 1000).toFixed(1)}s later, ${started} starts in the room so far`;
}
const watch = [
  ['embedding forbidden: the room offers the window, one click each', async () => {
    const [chrome, firefox] = await Promise.all([launch('chrome', server.base), launch('firefox', server.base)]);
    room = await makeRoom(server);
    await room.add(NO_EMBED, GATED, NORMAL, SHORT);
    const [a, b] = await Promise.all([enterRoom(chrome, server, 'alice', room.id), enterRoom(firefox, server, 'bob', room.id)]);
    rooms.push([a, 'chrome'], [b, 'firefox']);
    await Promise.all([a, b].map((p) => p.evaluate(() => {
      window.__heard = [];
      window.addEventListener('message', (e) => { if (e.data?.wwfSync === 'script' && e.data.type === 'window' && e.data.msg) window.__heard.push([Date.now(), e.data.msg.phase]); });
    })));
    const label = 'Watch it in the sync window';
    const [wa, wb] = await Promise.all([openWindow(chrome, a, label), openWindow(firefox, b, label)]);
    windows.push([wa, 'chrome'], [wb, 'firefox']);
    await all((w) => onVideo(w, NO_EMBED.sourceId));
    let ads = await plays(NO_EMBED.sourceId);
    // The cookie question sometimes only comes up once the video runs. Nothing works until it is answered.
    for (const end = Date.now() + 10000; Date.now() < end && Object.keys(seen).length < 2;) {
      await all(decline);
      await sleep(500);
    }
    ads += await plays(NO_EMBED.sourceId);
    return `${await step()}, cookies ${JSON.stringify(seen)}, ad polls ${ads}`;
  }],
  ["YouTube's own pause and play steer the room", async () => {
    const [wa, wb] = windows.map(([w]) => w);
    await wa.focus('#movie_player');
    await wa.keyboard.press('k');
    await until('both pause', async () => (await Promise.all([video(wa), video(wb)])).every((v) => v.paused), 6000);
    await sleep(2000);
    if (room.state.isPlaying) await explain(new Error('the room plays on'));
    await wb.focus('#movie_player');
    await wb.keyboard.press('k');
    await until('both play', async () => (await Promise.all([video(wa), video(wb)])).every((v) => !v.paused), 6000);
    return step();
  }],
  ['the arrow keys move both', async () => {
    const [wa, wb] = windows.map(([w]) => w);
    const before = (await video(wb)).t;
    for (let i = 0; i < 3; i++) await wa.keyboard.press('l');
    await until('the other one jumps too', async () => (await video(wb)).t > before + 25, 8000).catch(explain);
    return step();
  }],
  ['one restricted video follows the other in the same window, without a reload', async () => {
    await all((w) => w.evaluate(() => { window.__same = true; }));
    const from = Date.now();
    room.socket.emit('player:next');
    await all((w) => onVideo(w, GATED.sourceId));
    const took = ((Date.now() - from) / 1000).toFixed(1);
    // Nobody is signed in here, so this is as far as it goes.
    await until('asks to sign in', async () => (await all((w) => notice(w))).every((n) => n === 'login'), 25000);
    return `after ${took}s, same document ${await all((w) => w.evaluate(() => window.__same === true))}`;
  }],
  ['how long the window is silent while it changes pages', async () => {
    const gaps = await Promise.all(rooms.map(([p, who]) => p.evaluate(() => window.__heard.flatMap(([at, phase], i, all) => (phase === 'leaving' && all[i + 1] ? [all[i + 1][0] - at] : []))).then((g) => `${who} ${g.join('/')}ms`)));
    return gaps.join(', ');
  }],
  ['a normal one plays in the room, and the window closes by itself', async () => {
    const from = Date.now();
    room.socket.emit('player:next');
    await until('the windows close', async () => windows.every(([w]) => w.isClosed()), 10000);
    const took = ((Date.now() - from) / 1000).toFixed(1);
    return `closed after ${took}s, ${await inRoom(NORMAL)}`;
  }],
  ['and there one runs out, and the next one starts by itself', async () => {
    const length = await until('its length is known', async () => room.state.item?.duration, 12000);
    room.socket.emit('player:seek', { position: length - 5 });
    await until('the next one is on', async () => room.state.item?.sourceId === SHORT.sourceId, 45000);
    return inRoom(SHORT);
  }],
];

const gated = [
  ['age-gated: says to sign in and holds nobody up', async () => {
    const which = process.env.WWF_BROWSER || 'chrome';
    const browser = await launch(which, server.base);
    room = await makeRoom(server);
    await room.add(GATED, NORMAL);
    const a = await enterRoom(browser, server, 'alice', room.id);
    rooms.push([a, which]);
    const w = await openWindow(browser, a, 'Watch it in the sync window');
    windows.push([w, which]);
    await onVideo(w, GATED.sourceId);
    let last;
    await until('asks to sign in', async () => { await decline(w, which); last = await notice(w); return last === 'login'; }, 25000).catch(async (err) => {
      const state = await w.evaluate(() => {
        const mp = document.getElementById('movie_player');
        return { url: location.href, id: mp?.getVideoData?.()?.video_id, status: mp?.getPlayerResponse?.()?.playabilityStatus, text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 300) };
      }).catch((e) => e.message);
      if (process.env.SP) await w.screenshot({ path: `${process.env.SP}/gated-${which}.png` });
      throw new Error(`${err.message}; notice ${last}; ${JSON.stringify(state)}`);
    });
    await until('card says the same', async () => (await a.evaluate(() => document.querySelector('.stage')?.innerText ?? '')).includes('wants you to sign in'), 5000);
    assert(!room.state.waiting, 'the room waits for a sign-in');
    return JSON.stringify(seen);
  }],
  ['and the next one, a normal one, closes that window', async () => {
    room.socket.emit('player:next', {});
    await until('the window closes', async () => windows[0][0].isClosed(), 10000);
    return inRoom(NORMAL);
  }],
];

if (process.env.WWF_LOG) process.on('exit', () => console.log(server.log.filter((l) => /client|sync/.test(l)).slice(-60).join('\n')));
await run(group, { watch, gated }[group]);
