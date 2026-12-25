// ==UserScript==
// @name         Watch With Friends – Sync-Fenster
// @namespace    watch-with-friends
// @version      1.3.0
// @description  Hält ein Video auf seiner Originalseite synchron mit deinem Watch-With-Friends-Raum – für alles, was sich nicht einbetten lässt (z. B. YouTube mit Altersbeschränkung). Außerhalb des Sync-Fensters tut das Skript nichts.
// @match        *://*/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// @grant        GM_addValueChangeListener
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @grant        window.close
// @grant        window.focus
// ==/UserScript==

/*
 * Drei Rollen, je nachdem, wo das Skript gerade läuft:
 *
 *   Raum-Tab       Brücke: reicht Nachrichten zwischen der WWF-Seite und dem Fenster durch.
 *   Sync-Fenster   Dirigent (oberste Seite): kennt den Raum, wechselt Seiten, zeigt Hinweise.
 *                  Halter (der Frame mit dem Video): hält den Player auf der Raumzeit.
 *   Alles andere   Eine einzige Abfrage ("bin ich das Sync-Fenster?"), dann Schluss.
 *
 * Raum-Tab und Fenster finden sich über Tampermonkeys Speicher. window.opener geht nicht:
 * YouTube und viele andere kappen die Verbindung per Cross-Origin-Opener-Policy.
 * Die Taktlogik läuft im Fenster, weil der Raum-Tab meist verdeckt ist und dort Timer stehen.
 */

(() => {
  'use strict';

  const VERSION = '1.3.0';
  /** Ändert sich nur, wenn alte Skripte mit neuen Raum-Seiten nicht mehr reden können. */
  const PROTOCOL = 1;
  /** Trägt der eigene Server beim Ausliefern ein. */
  const BUILT_FOR = '';

  const HOME_PATH = '/sync-window';
  const TICK_MS = 400;

  // ---------- Kleinkram ----------

  const parse = (json) => {
    try {
      return typeof json === 'string' ? JSON.parse(json) : null;
    } catch {
      return null;
    }
  };
  const round = (n, digits = 1) => (Number.isFinite(n) ? Math.round(n * 10 ** digits) / 10 ** digits : null);
  const page = () => (typeof unsafeWindow === 'undefined' ? window : unsafeWindow);
  const isHttp = (url) => /^https?:\/\//i.test(String(url || ''));
  const toUrl = (href) => {
    try {
      return new URL(href);
    } catch {
      return null;
    }
  };

  /** Klicks und Tasten in diesem Frame: unterscheidet Bedienung von dem, was die Seite selbst tut. */
  const gesture = { at: 0, link: false };
  const watched = new WeakSet();
  /** Auf Seiten mit mehreren Playern zählt vor allem, welchen der Zuschauer angeklickt hat. */
  const chosen = new WeakSet();
  let known = [];
  function watchGestures(target) {
    if (watched.has(target)) return;
    watched.add(target);
    for (const type of ['pointerdown', 'keydown', 'touchstart']) {
      target.addEventListener(type, (e) => { if (e.isTrusted) gesture.at = Date.now(); }, { capture: true, passive: true });
    }
    target.addEventListener('pointerdown', (e) => {
      if (!e.isTrusted) return;
      gesture.link = e.composedPath().some((el) => el.localName === 'a' && el.href);
      for (const video of known) {
        const box = video.getBoundingClientRect();
        if (e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom) chosen.add(video);
      }
    }, { capture: true, passive: true });
  }

  /** Firefox verschweigt der Seite Klicks auf die eingebauten Videoknöpfe, merkt sie sich aber selbst. */
  const lastGesture = () => (navigator.userActivation?.isActive ? Math.max(gesture.at, Date.now() - 1000) : gesture.at);

  // ---------- Seiten-Module ----------

  /** Parameter, die nichts darüber sagen, welches Video gemeint ist. */
  const NOISE = /^(utm_.*|fbclid|gclid|si|ref|ref_src|t|start|autoplay|pp|feature|ab_channel)$/i;

  function pageKey(href) {
    const url = toUrl(href);
    if (!url) return '';
    const params = [...url.searchParams].filter(([k]) => !NOISE.test(k)).map(([k, v]) => `${k}=${v}`).sort().join('&');
    // "#/folge/3" ist bei manchen Seiten die eigentliche Adresse, "#kommentare" nicht.
    const route = /^#[/!]/.test(url.hash) ? url.hash : '';
    return `${url.hostname.replace(/^(www|m)\./, '')}${url.pathname.replace(/\/+$/, '')}?${params}${route}`;
  }

  const generic = {
    id: 'generic',
    /** Meint diese Adresse dasselbe Video? */
    same: (a, b) => Boolean(a && b) && pageKey(a) === pageKey(b),
    /** Etwas steht vor dem Video, das nur der Mensch erledigen kann. */
    blocked: () => null,
    adPlaying: () => false,
    /** Hat die Seite schon das Video geladen, das der Raum meint? */
    loaded: () => true,
    /** Ohne Neuladen wechseln – behält Vollbild und die Klick-Freigabe für Ton. */
    navigate: null,
    /** Spielt die Seite nach dem Ende irgendetwas Zufälliges ab? */
    randomNext: false,
    stopAutoNext: () => {},
    driver: null,
    nudge: true,
    seekGap: 0,
  };

  const youtubeId = (href) => {
    const url = toUrl(href);
    if (!url) return null;
    if (/(^|\.)youtu\.be$/.test(url.hostname)) return url.pathname.slice(1, 12) || null;
    if (!/(^|\.)youtube(-nocookie)?\.com$/.test(url.hostname)) return null;
    return url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/)?.[1] || null;
  };

  const youtube = {
    ...generic,
    id: 'youtube',
    randomNext: true,
    match: (host) => /(^|\.)youtube\.com$/.test(host),
    same: (a, b) => {
      const id = youtubeId(a);
      return id ? id === youtubeId(b) : generic.same(a, b);
    },
    player() {
      try {
        return page().document.getElementById('movie_player') || null;
      } catch {
        return null;
      }
    },
    loaded(url) {
      // Als eingebetteter Player auf einer fremden Seite: Welches Video dort steckt, ist deren Sache.
      if (!youtubeId(url)) return true;
      // Während der Werbung nennt der Player womöglich deren Video.
      if (youtube.adPlaying()) return youtube.same(url, location.href);
      try {
        const now = youtube.player()?.getVideoData?.()?.video_id;
        return !now || now === youtubeId(url);
      } catch {
        return true;
      }
    },
    blocked() {
      if (/^consent\./.test(location.hostname)) return { phase: 'answer', reason: 'consent' };
      const consent = document.querySelector('ytd-consent-bump-v2-lightbox tp-yt-paper-dialog');
      if (consent && consent.getBoundingClientRect().height > 0) return { phase: 'answer', reason: 'consent' };
      // YouTubes Hinweis an Leute mit Werbeblocker. Was sie damit machen, ist ihre Sache; der Raum läuft weiter.
      const wall = document.querySelector('ytd-enforcement-message-view-model');
      if (wall && wall.getBoundingClientRect().height > 0) return { phase: 'answer', reason: 'adblock' };
      let status = null;
      try {
        status = youtube.player()?.getPlayerResponse?.()?.playabilityStatus || null;
      } catch {
        /* Player noch nicht so weit */
      }
      if (!status || status.status === 'OK') return null;
      const reason = String(status.reason || '').slice(0, 160);
      if (status.status === 'LOGIN_REQUIRED') return { phase: 'login', reason };
      if (/CHECK_REQUIRED/.test(status.status)) return { phase: 'answer', reason };
      if (status.status === 'UNPLAYABLE' || status.status === 'ERROR') return { phase: 'refused', reason };
      return null;
    },
    /** Nur erkennen, nie überspringen: Während der Werbung wartet der Raum. */
    adPlaying: () => Boolean(document.querySelector('.html5-video-player.ad-showing, .html5-video-player.ad-interrupting')),
    navigate(url) {
      const id = youtubeId(url);
      const app = document.querySelector('ytd-app');
      if (!id || !app || location.hostname !== 'www.youtube.com') return false;
      const detail = {
        endpoint: {
          commandMetadata: { webCommandMetadata: { url: `/watch?v=${id}`, webPageType: 'WEB_PAGE_TYPE_WATCH', rootVe: 3832 } },
          watchEndpoint: { videoId: id },
        },
      };
      try {
        const shared = typeof cloneInto === 'function' ? cloneInto(detail, page()) : detail;
        const Event = page().CustomEvent || CustomEvent;
        const options = { bubbles: true, composed: true, detail: shared };
        app.dispatchEvent(new Event('yt-navigate', typeof cloneInto === 'function' ? cloneInto(options, page()) : options));
        return true;
      } catch {
        return false;
      }
    },
    stopAutoNext() {
      document.querySelector('.ytp-autonav-endscreen-upnext-cancel-button')?.click();
    },
    driver: {
      start() {
        const player = youtube.player();
        if (!player?.playVideo) return false;
        player.playVideo();
        return true;
      },
    },
  };

  /**
   * Netflix bricht mit einem Fehler ab, wenn man video.currentTime setzt. Gesprungen wird
   * deshalb über dessen eigene Player-Schnittstelle, und das nicht zu oft (Fehler M7375).
   */
  const netflix = {
    ...generic,
    id: 'netflix',
    nudge: false,
    seekGap: 4000,
    match: (host) => /(^|\.)netflix\.com$/.test(host),
    same: (a, b) => {
      const id = (href) => toUrl(href)?.pathname.match(/\/watch\/(\d+)/)?.[1];
      return id(a) ? id(a) === id(b) : generic.same(a, b);
    },
    player() {
      try {
        const api = page().netflix.appContext.state.playerApp.getAPI().videoPlayer;
        const ids = api.getAllPlayerSessionIds();
        return api.getVideoPlayerBySessionId([...ids].find((id) => String(id).startsWith('watch-')) || ids[0]) || null;
      } catch {
        return null;
      }
    },
    driver: {
      seek(video, seconds) {
        const player = netflix.player();
        if (!player) return false;
        player.seek(Math.round(seconds * 1000));
        return true;
      },
      play(video) {
        const player = netflix.player();
        if (!player) return video.play();
        player.play();
        return Promise.resolve();
      },
      pause(video) {
        const player = netflix.player();
        if (player) player.pause();
        else video.pause();
      },
    },
  };

  const SITES = [youtube, netflix];
  const siteFor = (host) => SITES.find((s) => s.match(host)) || generic;

  // ---------- Das richtige Video finden ----------

  /** Alle <video> dieses Dokuments, auch in offenen Shadow-Roots und in Frames ohne eigene Adresse. */
  function findVideos(root, out = [], deep = true) {
    out.push(...root.querySelectorAll('video'));
    if (!deep) return out;
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) findVideos(el.shadowRoot, out);
      else if (el.localName === 'iframe') {
        // Frames ohne eigene Adresse füllt die Seite selbst; dort startet Tampermonkey nicht.
        if (/^https?:/i.test(el.getAttribute('src') || '')) continue;
        let doc = null;
        try {
          doc = el.contentDocument;
        } catch {
          /* doch eine fremde Domain: dort läuft eine eigene Instanz */
        }
        if (doc) {
          watchGestures(doc);
          findVideos(doc, out);
        }
      }
    }
    return out;
  }

  /** Wie sehr sieht das nach dem Hauptvideo aus? Werbung, Vorschauen und Hintergründe verlieren. */
  function scoreVideo(video) {
    // Schnipsel, mit denen Werbung prüft, ob der Browser von selbst abspielt.
    if (video.duration < 2) return 0;
    const box = video.getBoundingClientRect();
    const area = Math.max(0, box.width) * Math.max(0, box.height);
    let score = Math.min(1, area / (960 * 540)) * 50;
    if (area < 120 * 60) score -= 30;
    if (video.readyState >= 1 || video.currentSrc) score += 20;
    const length = video.duration;
    if (length === Infinity) score += 10;
    else if (length > 600) score += 25;
    else if (length > 120) score += 20;
    else if (length > 45) score += 10;
    if (!video.paused) score += 10;
    // Zierde und Werbung laufen stumm. Ein stummer Hauptplayer gewinnt trotzdem, er ist der größte.
    if (video.muted) score -= video.loop ? 40 : 25;
    if (chosen.has(video)) score += 45;
    return score;
  }

  const MIN_SCORE = 12;

  class Finder {
    constructor(root) {
      this.root = root;
      this.best = null;
      this.deepAt = 0;
      this.seen = [];
    }

    look() {
      const now = Date.now();
      // Alle Elemente nach Shadow-Roots abzusuchen ist teuer; das passiert seltener.
      if (now - this.deepAt > (this.best ? 6000 : 1500)) {
        this.deepAt = now;
        this.seen = findVideos(this.root);
      } else {
        this.seen = [...new Set([...this.seen.filter((v) => v.isConnected), ...findVideos(this.root, [], false)])];
      }
      known = this.seen;
      const ranked = this.seen.map((video) => ({ video, score: scoreVideo(video) })).sort((a, b) => b.score - a.score);
      const top = ranked[0];
      const current = ranked.find((r) => r.video === this.best);
      // Nicht wegen ein paar Punkten umspringen: Seiten bauen ihren Player gern kurz um.
      if (current && current.score >= MIN_SCORE && (!top || top.score < current.score + 25)) return current;
      this.best = top && top.score >= MIN_SCORE ? top.video : null;
      return this.best ? top : null;
    }
  }

  // ---------- Der Halter: ein Player auf Raumzeit ----------

  /** Ab hier wird gesprungen statt sanft nachgeregelt. */
  const HARD_DRIFT = 2.0;
  /** Dasselbe für Player, deren Tempo wir in Ruhe lassen. */
  const COARSE_DRIFT = 1.2;
  const NUDGE_DRIFT = 0.35;
  /** Einmal dabei, wird bis hierher nachgeregelt. Sonst läge einer davor, der andere dahinter, und beide blieben so. */
  const NUDGED_DRIFT = 0.1;
  /** Weiter daneben gelandet als das: noch einmal springen, denn sanft dauerte es eine halbe Minute. */
  const MISSED_DRIFT = 0.6;
  /** Kleinere Sprünge gehen im Rauschen unter und bewegen den Raum nicht. */
  const USER_JUMP = 1.5;
  const STALL_GRACE_MS = 900;
  const START_GRACE_MS = 5000;
  const SETTLE_MS = 1200;
  /** So lange nach dem Andocken zählt nur, was nachweislich ein Mensch getan hat. */
  const WARMUP_MS = 10_000;
  /** Bis der Server eine eigene Eingabe bestätigt, gilt sie – sonst zuckt der Player zurück. */
  const CONFIRM_MS = 1800;

  class Keeper {
    /**
     * @param video   das <video>-Element
     * @param site    Seiten-Modul
     * @param emit    (typ, daten) an den Dirigenten
     * @param clock   { now(), visible(), gestureAt() } – für Tests austauschbar
     */
    constructor(video, site, emit, clock) {
      this.video = video;
      this.site = site;
      this.emit = emit;
      this.clock = clock;
      this.room = null;
      this.handlers = [];
      this.stuck = false;
      this.phase = 'starting';
      this.reset();
      this.on('play', () => this.onPlay());
      this.on('pause', () => this.onPause());
      this.on('seeking', () => this.onSeeking());
      this.on('ratechange', () => this.onRate());
      this.on('ended', () => this.onEnded());
      this.on('waiting', () => { if (!this.bufferingSince) this.bufferingSince = this.clock.now(); });
      for (const type of ['playing', 'canplay', 'canplaythrough']) this.on(type, () => { this.bufferingSince = 0; });
      this.on('playing', () => { this.needsClick = false; });
      this.on('emptied', () => { this.emptiedAt = this.clock.now(); this.sample = null; });
    }

    on(type, fn) {
      this.video.addEventListener(type, fn);
      this.handlers.push([type, fn]);
    }

    /** Neues Video im selben Player (oder frisch angedockt). */
    reset() {
      this.attachedAt = this.clock.now();
      this.started = false;
      this.settled = false;
      this.finished = false;
      this.needsClick = false;
      this.sample = null;
      this.askedAt = 0;
      this.seekAt = 0;
      this.seekTarget = null;
      this.failedSeeks = 0;
      this.nudging = false;
      /** Gerade gesprungen oder losgelaufen: Wie genau, zeigt sich, sobald das Bild wieder läuft. */
      this.landing = null;
      this.movedAt = 0;
      /** So viel braucht ein Sprung hier, also zielen wir um so viel weiter nach vorn. */
      this.lead = 0.25;
      this.misses = { at: 0, count: 0 };
      this.placeTries = 0;
      this.starts = 0;
      this.startedAt = 0;
      this.playAskedAt = 0;
      this.pauseAskedAt = 0;
      this.playEcho = 0;
      this.pauseEcho = 0;
      this.pauseSeenAt = 0;
      clearTimeout(this.pauseCheck);
      this.pauseCheck = 0;
      this.pauseDue = 0;
      this.emptiedAt = 0;
      this.quietUntil = 0;
      this.bufferingSince = 0;
      this.stalledSince = 0;
      this.pending = null;
      this.deferred = null;
      this.userSeekAt = 0;
      /** Wohin eine Erweiterung nach unserem Spulen gesprungen ist, und wie oft schon dorthin. */
      this.pushed = { to: -10, count: 0 };
      /** Dort steht der Player still, bis der Raum ankommt. */
      this.ahead = null;
      /** Wohin der Raum zuletzt gespult wurde. */
      this.movedTo = -10;
      this.ad = false;
      this.setRate = null;
      this.toldNoControl = 0;
    }

    detach() {
      this.setStuck(false, 'detached');
      for (const [type, fn] of this.handlers) this.video.removeEventListener(type, fn);
      this.handlers = [];
      this.room = null;
    }

    // ----- was der Player kann -----

    get time() { return this.video.currentTime || 0; }
    get duration() { return this.video.duration; }
    get live() { return this.video.duration === Infinity; }

    play() {
      if (this.bare()) return this.start(this.clock.now());
      this.playAskedAt = this.clock.now();
      if (!this.landing) this.landing = { at: this.clock.now(), aimed: null };
      if (this.video.paused) this.playEcho = this.playAskedAt;
      let promise;
      try {
        promise = this.site.driver?.play ? this.site.driver.play(this.video) : this.video.play();
      } catch (err) {
        promise = Promise.reject(err);
      }
      Promise.resolve(promise).then(
        () => { this.needsClick = false; },
        (err) => {
          // Nur dieser eine Fehler heißt "Ton erst nach einem Klick". Alles andere ist Ladegeplänkel.
          if (err?.name !== 'NotAllowedError' || this.needsClick) return;
          this.needsClick = true;
          this.emit('diag', { kind: 'win-needs-click', level: 'warn' });
        }
      );
    }

    /** Noch keine Quelle: Die Seite baut ihren Player erst beim Start zusammen (YouTube in fremden Seiten). */
    bare() {
      const { video } = this;
      return !video.srcObject && (video.networkState === 0 || video.networkState === 3 || !video.currentSrc);
    }

    /**
     * "Läuft", hat aber nach Sekunden noch kein einziges Bild: Mancher Player (Vimeo etwa) holt
     * seine Daten erst, wenn sein eigener Startknopf gedrückt wird. Eine langsame Datei ist etwas anderes.
     */
    hollow(now) {
      const { video } = this;
      if (video.paused || video.readyState !== 0 || now - this.playAskedAt < 3000) return false;
      return this.bare() || video.currentSrc.startsWith('blob:');
    }

    /** Die Seite selbst starten lassen – über ihre Schnittstelle oder ihren Knopf in der Bildmitte. */
    start(now) {
      if (now - this.startedAt < 3000) return;
      this.startedAt = this.playAskedAt = now;
      this.starts += 1;
      if (!this.video.paused) this.pause();
      if (this.starts > 2) {
        this.starts = 0;
        this.needsClick = true;
        this.emit('diag', { kind: 'win-needs-click', level: 'warn', detail: { why: 'page did not start' } });
        return;
      }
      this.emit('diag', { kind: 'win-press-play' });
      if (this.site.driver?.start?.()) return;
      const box = this.video.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      let el = this.video.ownerDocument.elementFromPoint(x, y);
      while (el?.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(x, y);
        if (!inner || inner === el) break;
        el = inner;
      }
      // Nur der Player selbst, kein Link und keine Abfrage, die gerade darüber liegt.
      if (!el || el.closest('a[href], [role="dialog"], dialog')) return;
      el.click();
    }

    pause() {
      this.pauseAskedAt = this.clock.now();
      if (!this.video.paused) this.pauseEcho = this.pauseAskedAt;
      if (this.site.driver?.pause) this.site.driver.pause(this.video);
      else this.video.pause();
    }

    seek(seconds) {
      const now = this.clock.now();
      if (now - this.seekAt < this.site.seekGap) return;
      const end = Number.isFinite(this.duration) ? Math.max(0, this.duration - 0.2) : Infinity;
      const to = Math.min(end, Math.max(0, seconds));
      this.seekAt = now;
      this.seekTarget = to;
      this.sample = null;
      // Aus dem Stand dauert es immer länger. Daraus lässt sich für Sprünge im Lauf nichts lernen.
      const running = now - this.movedAt < 1000;
      this.landing = this.room?.isPlaying ? { at: now, aimed: running ? to - this.target() : null } : null;
      try {
        if (!this.site.driver?.seek || this.site.driver.seek(this.video, to) === false) this.video.currentTime = to;
      } catch {
        /* noch nicht spulbar – der nächste Takt versucht es wieder */
      }
    }

    rate(value) {
      if (this.setRate !== null && Math.abs(this.setRate - value) < 0.005 && Math.abs(this.video.playbackRate - value) < 0.005) return;
      this.setRate = value;
      try {
        this.video.playbackRate = value;
      } catch {
        /* Tempo außerhalb dessen, was der Browser kann */
      }
    }

    // ----- was der Raum will -----

    /** Raumzeit in Sekunden, jetzt. */
    target(room = this.room) {
      if (!room) return 0;
      // Noch hat niemand angefangen: Die Uhr richtet sich gleich nach dem Ersten.
      if (!room.isPlaying || room.starting) return Math.max(0, room.position);
      const elapsed = Math.max(0, this.clock.now() + room.offset - room.stateAt) / 1000;
      return Math.max(0, room.position + elapsed * (room.rate || 1));
    }

    /** Neuer Stand vom Raum; null lässt den Player in Ruhe. */
    follow(room) {
      if (!room) {
        this.room = null;
        this.pending = this.deferred = null;
        this.setStuck(false, 'released');
        return;
      }
      if (this.room && room.itemId !== this.room.itemId) {
        this.setStuck(false, 'next video');
        this.reset();
      }
      if (this.pending && this.clock.now() < this.pending.until) {
        const agrees =
          room.isPlaying === this.pending.isPlaying && Math.abs(this.target(room) - this.target()) < USER_JUMP + 0.5;
        if (!agrees) {
          this.deferred = room;
          return;
        }
      }
      this.pending = this.deferred = null;
      if (this.room && Math.abs(this.target(room) - this.target()) > USER_JUMP) {
        this.movedTo = this.target(room);
        this.ahead = null;
      }
      // Wir laufen schon und haben es gemeldet, der Server weiß es nur noch nicht.
      if (this.started && room.starting && this.room && !this.room.starting) {
        room = { ...room, starting: false, position: this.room.position, stateAt: this.room.stateAt };
      }
      this.room = room;
      this.enforce();
    }

    /** Den Player sofort in den Zustand des Raums bringen. */
    enforce() {
      const room = this.room;
      if (!room || this.ad || this.finished || !this.site.loaded(room.url) || this.site.blocked()) return;
      this.rate(room.rate || 1);
      if (this.ahead !== null) return;
      const ready = this.video.readyState >= 1;
      const target = this.target();
      // Auch während der Raum wartet: Wer jetzt lädt, hält ihn nicht noch einmal auf.
      const loadNow = room.waiting && (!this.started || this.stuck);

      if (room.isPlaying || loadNow) {
        this.pauseDue = 0;
        if (ready && !this.live) {
          const off = Math.abs(this.time - target);
          if (this.started ? off > HARD_DRIFT && !this.userSeekAt : off > 1 && this.placeTries === 0) {
            if (!this.started) this.placeTries += 1;
            this.seek(target);
          }
        }
        // Eine Pause von eben wird noch geprüft (siehe onPause); eine Meldung vom Raum darf sie nicht wegwischen.
        if (this.video.paused && !this.needsClick && !this.pauseCheck) this.play();
        return;
      }

      if (!this.video.paused) this.pause();
      if (!this.started) this.askedAt = 0;
      const atEnd = this.video.ended && Number.isFinite(this.duration) && room.position >= this.duration - 2;
      if (ready && !this.live && !atEnd && Math.abs(this.time - room.position) > 0.6) this.seek(room.position);
    }

    // ----- was der Mensch will -----

    byHand() {
      return this.clock.now() - this.clock.gestureAt() < 2000;
    }

    /** Darf dieses Ereignis als Absicht gelten, oder war es die Seite, der Browser, wir selbst? */
    meantIt() {
      const now = this.clock.now();
      if (!this.room || this.ad || this.finished || !this.settled || now < this.quietUntil) return false;
      if (now - this.emptiedAt < 1500 || this.video.readyState < 1) return false;
      if (this.byHand()) return true;
      // Medientasten erzeugen keine Eingabe-Ereignisse, deshalb zählt nach dem Einschwingen alles
      // im sichtbaren Fenster. Im verdeckten pausiert der Browser auch von sich aus.
      return now - this.attachedAt > WARMUP_MS && this.clock.visible();
    }

    intent(type, patch) {
      const room = this.room;
      if (type === 'seek' && !this.byHand() && this.time > this.target() + USER_JUMP && !this.mayTakeAlong()) {
        // Kein Klick, trotzdem weiter vorn: SponsorBlock und Verwandte. Zurückspulen hilft da nicht.
        this.userSeekAt = 0;
        this.waitAhead();
        return;
      }
      if (!room.canControl) {
        const now = this.clock.now();
        if (now - this.toldNoControl > 4000) {
          this.toldNoControl = now;
          this.emit('note', { text: 'no-control' });
        }
        this.userSeekAt = 0;
        this.enforce();
        return;
      }
      const position = round(this.time, 3);
      this.room = {
        ...room,
        starting: false,
        waiting: false,
        position,
        stateAt: this.clock.now() + room.offset,
        ...patch,
      };
      this.pending = { until: this.clock.now() + CONFIRM_MS, isPlaying: this.room.isPlaying };
      this.seekAt = this.clock.now();
      this.seekTarget = position;
      this.sample = null;
      this.emit(type, { itemId: room.itemId, position, isPlaying: this.room.isPlaying, rate: this.room.rate });
    }

    /** Ist das die Antwort auf unseren eigenen Befehl? Zählt genau einmal, der nächste Klick gilt wieder. */
    isEcho(which) {
      const at = this[which];
      this[which] = 0;
      return this.clock.now() - at < 1000;
    }

    onPlay() {
      const room = this.room;
      if (this.isEcho('playEcho') || !room || room.isPlaying || !this.meantIt()) return;
      this.intent('play', { isPlaying: true });
    }

    onPause() {
      const room = this.room;
      // Auch während der Raum auf jemanden wartet, darf man ihn anhalten – aber nur nachweislich von Hand.
      if (this.isEcho('pauseEcho') || !(room?.isPlaying || (room?.waiting && this.byHand()))) return;
      if (this.video.ended || this.duration - this.time < 0.7 || !this.meantIt()) return;
      // Manche Player pausieren kurz beim Spulen oder Umschalten. Erst wenn es dabei bleibt, zählt es.
      const itemId = room.itemId;
      this.pauseSeenAt = this.clock.now();
      clearTimeout(this.pauseCheck);
      let looks = 0;
      const look = () => {
        this.pauseCheck = 0;
        const now = this.room;
        if (!(now?.isPlaying || now?.waiting) || now.itemId !== itemId || !this.video.paused || this.video.ended) return;
        if (this.site.adPlaying() || this.site.blocked() || this.clock.now() - this.emptiedAt < 1500) return;
        if (this.video.seeking) {
          if ((looks += 1) < 12) this.pauseCheck = setTimeout(look, 180);
          return;
        }
        this.intent('pause', { isPlaying: false });
      };
      this.pauseCheck = setTimeout(look, 180);
    }

    onSeeking() {
      const now = this.clock.now();
      const ours = this.seekTarget !== null && now - this.seekAt < 2500 && Math.abs(this.time - this.seekTarget) < 1;
      if (ours || this.live || this.site.adPlaying()) return;
      if (this.ahead !== null && !this.byHand()) return;
      if (this.room && this.seekTarget !== null && now - this.seekAt < 1500 && !this.byHand() && this.time > this.seekTarget + USER_JUMP) {
        this.pushedAway();
        return;
      }
      if (!this.meantIt()) return;
      if (Math.abs(this.time - this.target()) < (this.room.isPlaying ? USER_JUMP : 0.6)) return;
      // Beim Ziehen am Regler kommen viele davon; der Takt schickt erst das Ergebnis.
      this.userSeekAt = now;
      this.ahead = null;
    }

    /**
     * Kaum haben wir gespult, steht der Player wieder weiter vorn. SponsorBlock überspringt eine Stelle jedes Mal,
     * wenn man auf sie trifft; dagegen anzuspulen gäbe ein endloses Hin und Her. Also nachgeben: Der Raum kommt mit
     * wie bei jedem Sprung – oder wir warten vorn auf ihn (siehe mayTakeAlong).
     */
    pushedAway() {
      const again = Math.abs(this.time - this.pushed.to) < 2.5;
      this.pushed = { to: this.time, count: again ? this.pushed.count + 1 : 1 };
      this.seekTarget = null;
      // Vor dem Start springen Seiten auch einmal von selbst ("weiterschauen bei …").
      if (!this.started && this.pushed.count < 2) return;
      if (!this.started) this.begin(this.clock.now(), this.target());
      if (this.mayTakeAlong()) this.intent('seek', {});
      else this.waitAhead();
    }

    /** Nicht, wenn jemand den Raum genau in diese Stelle gespult hat: Der will sie sehen. */
    mayTakeAlong() {
      const since = this.target() - this.movedTo;
      return this.room.canControl && this.clock.visible() && !(since > -0.5 && since < 2.5);
    }

    waitAhead() {
      this.ahead = this.time;
      this.emit('diag', { kind: 'win-ahead', detail: { by: round(this.time - this.target()) } });
      this.setStuck(false, 'ahead');
      this.pause();
    }

    /** Der Player läuft: dem Raum sagen, dass die Uhr ab hier zählt. */
    begin(now, position) {
      const room = this.room;
      this.started = this.settled = true;
      this.emit('started', { itemId: room.itemId, position: round(position, 3), afterMs: this.askedAt ? now - this.askedAt : 0 });
      if (room.starting) this.room = { ...room, starting: false, position, stateAt: now + room.offset };
      this.seekAt = now;
      this.landing ??= { at: now, aimed: null };
      this.stalledSince = 0;
      this.setStuck(false, 'started');
    }

    onRate() {
      const room = this.room;
      const rate = this.video.playbackRate;
      // Manche Blocker spulen Werbung im Zeitraffer vor. Das Tempo geht den Raum nichts an.
      if (this.site.adPlaying()) return;
      // 0 und winzige Abweichungen sind Streaming-Player, die beim Puffern selbst regeln.
      if (!room || rate < 0.2 || Math.abs(rate - (this.setRate ?? 1)) < 0.01) return;
      if (Math.abs(rate - (room.rate || 1)) < 0.08 || !this.meantIt()) return;
      this.setRate = rate;
      this.intent('rate', { rate });
    }

    onEnded() {
      if (!this.room || !this.started || this.ad || this.site.adPlaying() || this.finished || this.ahead !== null) return;
      if (this.room.isPlaying && !this.byHand() && this.duration - this.target() > 3) {
        // Den Abspann übersprungen, während der Raum ihn noch zeigt.
        if (!this.room.canControl) {
          this.waitAhead();
          return;
        }
        this.intent('seek', {});
      }
      this.finished = true;
      this.setStuck(false, 'ended');
      this.emit('ended', { itemId: this.room.itemId });
    }

    // ----- der Takt -----

    setStuck(stuck, why) {
      if (stuck === this.stuck) return;
      if (stuck && !this.clock.visible()) return;
      this.stuck = stuck;
      if (stuck) this.stuckSince = this.clock.now();
      this.emit('stuck', { stuck, why, heldMs: stuck ? 0 : this.clock.now() - this.stuckSince });
    }

    tick() {
      this.phase = this.step();
      return this.phase;
    }

    step() {
      const now = this.clock.now();
      if (this.pending && now >= this.pending.until) {
        this.pending = null;
        if (this.deferred) {
          const room = this.deferred;
          this.deferred = null;
          this.follow(room);
        }
      }
      const room = this.room;
      if (!room) return 'free';

      if (!this.site.loaded(room.url)) return 'loading';
      const blocked = this.site.blocked();
      if (blocked) {
        this.setStuck(false, blocked.phase);
        this.sample = this.landing = null;
        if (!this.video.paused) this.pause();
        return blocked.phase;
      }

      const ad = this.site.adPlaying();
      if (ad !== this.ad) {
        this.ad = ad;
        this.sample = null;
        this.emit('diag', { kind: ad ? 'win-ad' : 'win-ad-over' });
        if (!ad) {
          this.quietUntil = now + 2500;
          this.seekAt = now;
          this.landing = { at: now, aimed: null };
          this.askedAt = 0;
        }
      }
      if (ad) {
        // Werbung läuft, wie die Seite sie zeigt. Der Raum wartet, wenn er auf alle warten soll.
        if (room.isPlaying) this.setStuck(true, 'ad');
        return 'ad';
      }

      if (this.finished) {
        // Wiederholung oder Zurückspringen holt das Video wieder hervor.
        const again = Number.isFinite(this.duration) && this.target() < this.duration - 3;
        if (!again) {
          if (!room.isPlaying) this.site.stopAutoNext();
          return 'ended';
        }
        this.finished = false;
        this.started = false;
        this.placeTries = 0;
        this.enforce();
      }

      if (this.needsClick && this.video.paused) {
        this.setStuck(false, 'needs click');
        this.sample = null;
        // Ein Klick irgendwo reicht dem Browser. Traf er den Player, startet die Seite aber selbst:
        // Kämen wir ihr zuvor, hielte sie ihren Player für laufend und pausierte ihn gleich wieder.
        const clicked = this.clock.gestureAt();
        if (clicked <= this.playAskedAt || !(room.isPlaying || room.waiting)) return 'click';
        if (now - clicked > (this.bare() ? 3000 : 900)) this.play();
        return 'starting';
      }

      const time = this.time;
      const before = this.sample;
      const moved = before ? time - before.time : 0;
      this.sample = { time, at: now };
      if (moved > 0.05) this.movedAt = now;
      const wanted = room.isPlaying || room.waiting;

      if (!this.started && !this.live) {
        if (wanted && !this.askedAt) this.askedAt = now;
        const off = Math.abs(time - this.target());
        if (moved > 0.05 && moved < 1.5 && !this.video.paused && off < 3) {
          this.begin(now, time);
        } else {
          if (!wanted) {
            if (!this.video.paused) this.pause();
            else if (this.video.readyState >= 1 && off < USER_JUMP) this.settled = true;
            return 'paused';
          }
          if (this.video.paused && now - this.playAskedAt > 1500) this.play();
          else if (this.hollow(now)) this.start(now);
          // Die Seite hat selbst woanders begonnen ("weiterschauen bei …").
          if (this.video.readyState >= 1 && off >= 1 && now - this.seekAt > 1500 && this.placeTries < 6) {
            this.placeTries += 1;
            this.seek(this.target());
          }
          if (room.isPlaying && now - this.askedAt > START_GRACE_MS) this.setStuck(true, 'slow start');
          return 'starting';
        }
      }
      if (this.live && !this.video.paused) {
        this.started = this.settled = true;
      }

      // Eine Eingabe am Regler: warten, bis Ruhe ist, dann den Raum mitnehmen.
      if (this.userSeekAt) {
        if (now - this.userSeekAt < 350) return 'playing';
        this.userSeekAt = 0;
        this.intent('seek', {});
        return this.room?.isPlaying ? 'playing' : 'paused';
      }

      if (this.ahead !== null) {
        this.sample = null;
        if (this.ahead - this.target() > 0.15) {
          if (!this.video.paused && now - this.pauseAskedAt > 1000) this.pause();
          return room.isPlaying ? 'ahead' : 'paused';
        }
        this.ahead = null;
        this.seekAt = now;
        if (this.video.ended) {
          this.onEnded();
          return 'ended';
        }
        this.play();
        return 'playing';
      }

      // Fertig geladen, aber der Raum wartet noch auf jemand anderen.
      if (room.waiting && !room.isPlaying && !this.stuck && moved > 0.05) {
        if (!this.pauseDue) this.pauseDue = now + 700;
        else if (now > this.pauseDue) {
          this.pauseDue = 0;
          this.pause();
          if (!this.live) this.seek(room.position);
          return 'waiting';
        }
      }

      if (this.bufferingSince && !this.video.paused && now - this.bufferingSince > STALL_GRACE_MS && room.isPlaying) {
        this.setStuck(true, 'buffering');
      }

      const settledDown = now - this.seekAt > SETTLE_MS;
      if (room.isPlaying && before && settledDown) {
        const elapsed = (now - before.at) / 1000;
        if (this.video.paused) {
          // Pausiert, obwohl der Raum läuft, und niemand hat es so gemeint.
          if (now - this.playAskedAt > 1500 && now - this.pauseSeenAt > 600 && !this.pauseCheck && !this.pending) this.play();
        } else if (Math.abs(moved) < 0.05 && elapsed > 0.3) {
          if (!this.stalledSince) this.stalledSince = now;
          if (now - this.stalledSince > 2500) this.setStuck(true, 'time stood still');
        } else {
          this.stalledSince = 0;
        }
      }
      if (!room.isPlaying) this.stalledSince = 0;

      const stillStuck =
        (this.bufferingSince !== 0 && moved < 0.05) ||
        (room.isPlaying ? this.stalledSince !== 0 : room.waiting && moved < 0.05);
      if (this.stuck && !stillStuck) this.setStuck(false, 'playing again');

      if (!room.isPlaying) {
        if (!this.video.paused && !room.waiting && now - this.pauseAskedAt > 1000 && !this.pending) this.pause();
        return room.waiting ? 'waiting' : 'paused';
      }
      if (this.live) return 'playing';

      // Endlosschleife der Seite: kein "ended", nur ein Sprung zurück an den Anfang.
      if (this.video.loop && before && before.time > this.duration - 1.5 && time < 2) {
        this.onEnded();
        return 'ended';
      }

      const drift = time - this.target();
      this.drift = drift;
      const backoff = SETTLE_MS * 2 ** Math.min(5, this.failedSeeks);
      const far = Math.abs(drift) > (this.site.nudge ? HARD_DRIFT : COARSE_DRIFT);
      // Die wachsende Pause gilt Playern, die nicht springen, wohin sie sollen. Wer angekommen ist, wird nachgeregelt.
      if (!settledDown || (far && now - this.seekAt < backoff)) return 'playing';

      if (far) {
        // Springt der Player nicht, wohin er soll, dann nicht im Sekundentakt weiter daran rütteln.
        this.failedSeeks += 1;
        if (this.failedSeeks === 4) {
          this.emit('diag', { kind: 'win-seek-refused', level: 'warn', detail: { drift: round(drift) } });
        }
        this.rate(room.rate || 1);
        this.seek(this.target() + this.lead);
        return 'playing';
      }
      if (now - this.seekAt > 8000) this.failedSeeks = 0;
      if (this.site.nudge && this.missed(now, drift, moved)) {
        this.seek(this.target() + this.lead);
        if (this.landing) this.landing.again = true;
        return 'playing';
      }

      const base = room.rate || 1;
      this.nudging = this.site.nudge && Math.abs(drift) > (this.nudging ? NUDGED_DRIFT : NUDGE_DRIFT);
      this.rate(this.nudging ? base * (drift > 0 ? 0.94 : 1.06) : base);
      return 'playing';
    }

    /** Ist der letzte Sprung oder Start so weit danebengegangen, dass sich ein zweiter lohnt? */
    missed(now, drift, moved) {
      if (!this.landing) {
        // Kurze Ladehänger werfen auch ohne Sprung zurück.
        if (Math.abs(drift) > MISSED_DRIFT && now - this.seekAt > 6000) this.landing = { at: now, aimed: null };
        return false;
      }
      if (moved < 0.05) this.landing.at = now;
      if (now - this.landing.at < 1200) return false;
      const { aimed, again } = this.landing;
      this.landing = null;
      if (aimed !== null) this.lead = Math.min(2.5, Math.max(0, aimed - drift));
      if (Math.abs(drift) < MISSED_DRIFT) {
        this.misses.count = 0;
        return false;
      }
      // Wer eine lahme Leitung hat, soll nicht dauernd nachladen müssen: Bringt es zweimal nichts, ist Pause.
      if (now - this.misses.at > 30_000) this.misses.count = 0;
      if (again) this.misses = { at: now, count: this.misses.count + 1 };
      return this.misses.count < 2;
    }

    /** Das Fenster ist wieder vorn: aufholen, was der Browser im Hintergrund angehalten hat. */
    returned() {
      this.sample = null;
      this.stalledSince = 0;
      const room = this.room;
      if (!room?.isPlaying || !this.started || this.finished || this.ahead !== null) return;
      if (this.video.paused) this.play();
      if (!this.live && Math.abs(this.time - this.target()) > 0.75) this.seek(this.target() + 0.1);
    }

    status() {
      const ranges = this.video.buffered;
      let buffered = 0;
      for (let i = 0; i < ranges.length; i++) {
        if (ranges.start(i) <= this.time + 0.5 && ranges.end(i) >= this.time) buffered = ranges.end(i);
      }
      return {
        phase: this.phase,
        time: round(this.time, 3),
        duration: Number.isFinite(this.duration) ? round(this.duration, 2) : 0,
        live: this.live,
        paused: this.video.paused,
        buffered: round(buffered, 1),
        muted: this.video.muted || this.video.volume === 0,
      };
    }
  }

  // ---------- Hinweise auf der Seite ----------

  /**
   * Kleine Karte über der Seite. Keine Leiste: Solange alles läuft, ist sie unsichtbar. Als Popover
   * liegt sie auch über dem Vollbild. Nur Inline-Styles über das CSSOM, die verbietet keine CSP.
   */
  class Notice {
    constructor() {
      this.said = '';
      this.host = null;
    }

    box(tag, css, text) {
      const el = document.createElement(tag);
      for (const [k, v] of Object.entries(css)) el.style.setProperty(k, v);
      if (text) el.textContent = text;
      return el;
    }

    show(key, { title, text, buttons = [], quiet = false, names = false }) {
      const said = `${key}|${title}`;
      if (this.said === said && this.host?.isConnected) return;
      this.hide();
      const parent = document.body || document.documentElement;
      if (!parent) return;
      this.said = said;
      const host = this.box('div', {
        all: 'initial', position: 'fixed', inset: quiet ? '14px auto auto 50%' : '22px auto auto 50%', transform: 'translateX(-50%)',
        margin: '0', padding: '0', border: '0', background: 'transparent', 'z-index': '2147483647', overflow: 'visible',
        'pointer-events': quiet ? 'none' : 'auto',
      });
      const card = this.box('div', {
        'box-sizing': 'border-box', 'max-width': 'min(440px, calc(100vw - 32px))', padding: quiet ? '7px 14px' : '14px 18px',
        'border-radius': quiet ? '99px' : '14px', background: 'rgba(12, 13, 18, .94)', color: '#e8eaf2', 'text-align': 'center',
        border: '1px solid rgba(255, 255, 255, .16)', 'box-shadow': '0 8px 30px rgba(0, 0, 0, .45)',
        font: '400 14px/1.45 system-ui, sans-serif',
      });
      card.setAttribute('role', 'status');
      if (title) card.append(this.box('div', { 'font-weight': '600', 'font-size': quiet ? '13px' : '15px' }, title));
      if (text) card.append(this.box('div', { color: '#a2a8bd', 'margin-top': '3px', 'font-size': '13px' }, text));
      if (buttons.length) {
        const row = this.box('div', { display: 'flex', gap: '8px', 'justify-content': 'center', 'flex-wrap': 'wrap', 'margin-top': '11px' });
        buttons.forEach(({ label, run }, i) => {
          const button = this.box('button', {
            all: 'unset', 'box-sizing': 'border-box', cursor: 'pointer', padding: '8px 15px', 'border-radius': '9px',
            background: i === 0 ? '#7c5cff' : 'rgba(255, 255, 255, .12)', color: '#fff', font: '600 13px/1.3 system-ui, sans-serif',
          }, label);
          button.addEventListener('focus', () => button.style.setProperty('outline', '2px solid #fff'));
          button.addEventListener('blur', () => button.style.setProperty('outline', 'none'));
          for (const type of ['pointerdown', 'mousedown', 'mouseup', 'pointerup', 'keydown', 'dblclick']) {
            button.addEventListener(type, (e) => e.stopPropagation());
          }
          button.addEventListener('click', (e) => {
            e.stopPropagation();
            e.preventDefault();
            run();
          });
          row.append(button);
        });
        card.append(row);
      }
      // Wer mit dir schaut, geht die Seite nichts an.
      (names ? host.attachShadow({ mode: 'closed' }) : host).append(card);
      host.dataset.wwfNotice = key;
      parent.append(host);
      this.host = host;
      try {
        host.setAttribute('popover', 'manual');
        host.showPopover();
      } catch {
        host.removeAttribute('popover');
      }
    }

    hide() {
      this.host?.remove();
      this.host = null;
      this.said = '';
    }
  }

  const TEXT = {
    click: {
      title: 'Einmal klicken, dann geht es los',
      text: 'Dein Browser startet Ton auf dieser Seite erst nach einem Klick. In Firefox lässt sich das links in der Adressleiste unter „Automatische Wiedergabe“ dauerhaft erlauben.',
    },
    login: { title: 'Diese Seite möchte, dass du dich anmeldest', text: 'Melde dich hier im Fenster an. Danach läuft das Video von selbst mit dem Raum weiter.' },
    answer: { title: 'Die Seite fragt dich etwas', text: 'Beantworte die Abfrage hier im Fenster, dann geht es von selbst weiter.' },
    'no-video': { title: 'Noch kein Video gefunden', text: 'Klick auf der Seite auf Play oder beantworte ihre Cookie-Abfrage. Sobald ihr Player da ist, übernimmt der Raum.' },
    'no-video-long': {
      title: 'Hier ist kein Video, das sich steuern lässt',
      text: 'Entweder wartet die Seite noch auf dich, oder sie zeigt ihr Bild ohne normalen Videoplayer. Dann kann das Skript sie nicht synchron halten.',
    },
    'no-control': { title: 'Nur Hosts steuern diesen Raum', quiet: true },
    waiting: { title: 'Warte auf die anderen …', quiet: true },
    ad: { title: 'Werbung – danach geht es mit dem Raum weiter', quiet: true },
    ahead: { title: 'Hier wurde etwas übersprungen – gleich ist der Raum auch so weit', quiet: true },
    offline: { title: 'Keine Verbindung zum Raum', text: 'Ist der Raum-Tab noch offen? Bis dahin gehört der Player dir allein.' },
    gone: { title: 'Der Raum ist nicht mehr offen', text: 'Dieses Fenster kannst du schließen. Im Raum lässt sich jederzeit ein neues öffnen.' },
    replaced: { title: 'Ein neueres Sync-Fenster hat übernommen', text: 'Dieses hier kannst du schließen.' },
  };

  /** Warum bei jemand anderem im Raum gerade nichts läuft. Was hier fehlt, kennt erst eine neuere Raum-Seite. */
  const ABSENT = {
    closed: 'hat kein Sync-Fenster offen',
    script: 'hat das Sync-Fenster noch nicht eingerichtet',
    away: 'ist im Sync-Fenster auf einer anderen Seite',
    login: 'muss sich dort erst anmelden',
    answer: 'muss dort erst eine Abfrage beantworten',
    click: 'muss dort erst einmal klicken',
    refused: 'bekommt das Video dort nicht abgespielt',
    'no-video': 'hat dort noch kein Video gefunden',
    join: 'hat im Raum noch nicht auf „Join playback“ geklickt',
    failed: 'bekommt das Video nicht geladen',
  };
  /** So lange bleibt der Hinweis über dem laufenden Video, und so lange nach einer Mausbewegung. */
  const PEOPLE_MS = 8000;
  const PEOPLE_AGAIN_MS = 2500;

  function waitingFor(people) {
    const holding = people.filter((p) => p.holds);
    if (!holding.length) return TEXT.waiting.title;
    if (holding.length > 1) return `Warte auf ${holding.map((p) => `${p.name} (${p.status === 'ad' ? 'Werbung' : 'lädt'})`).join(', ')}`;
    return `Warte auf ${holding[0].name} – dort ${holding[0].status === 'ad' ? 'läuft Werbung' : 'lädt es noch'}`;
  }

  function aboutPeople(people) {
    return people
      .filter((p) => p.status)
      .map((p) => (p.status === 'ad' ? `Bei ${p.name} läuft gerade Werbung` : `${p.name} schaut nicht mit: ${ABSENT[p.status] ?? 'dort läuft nichts'}`))
      .join(' · ');
  }

  // ---------- Agent: läuft in jedem Frame des Sync-Fensters ----------

  /** Sucht in seinem Frame nach dem Video und führt den Halter, wenn der Dirigent ihn auswählt. */
  class Agent {
    constructor(send) {
      this.send = send;
      this.site = siteFor(location.hostname);
      this.finder = new Finder(document);
      this.keeper = null;
      this.leading = false;
      this.room = null;
      this.notice = new Notice();
      this.broughtUp = new WeakSet();
      this.lastCandidate = 0;
      this.clock = {
        now: () => Date.now(),
        visible: () => document.visibilityState === 'visible',
        gestureAt: lastGesture,
      };
      document.addEventListener('visibilitychange', () => {
        if (this.clock.visible()) this.keeper?.returned();
        // Wer nicht hinsieht, hält den Raum nicht auf.
        else this.keeper?.setStuck(false, 'hidden');
      });
    }

    /** Vom Dirigenten: Bist du dran, und was macht der Raum? */
    lead(leading, room, pause = false) {
      if (pause) this.halt();
      this.leading = leading;
      this.room = leading ? room : null;
      if (!leading) this.drop();
      else if (this.keeper) this.keeper.follow(this.room);
    }

    halt() {
      const video = this.keeper?.video ?? this.finder.look()?.video;
      if (this.keeper) this.keeper.pause();
      else if (video && this.site.driver?.pause) this.site.driver.pause(video);
      else video?.pause();
    }

    drop() {
      this.keeper?.detach();
      this.keeper = null;
      this.notice.hide();
    }

    tick() {
      const found = this.finder.look();
      if (this.keeper && this.keeper.video !== found?.video) this.drop();
      if (found) {
        const now = Date.now();
        if (now - this.lastCandidate > 900) {
          this.lastCandidate = now;
          this.send('candidate', {
            leading: this.leading,
            score: Math.round(found.score),
            playing: !found.video.paused && !found.video.ended,
            length: Number.isFinite(found.video.duration) ? Math.round(found.video.duration) : 0,
            count: this.finder.seen.length,
          });
        }
      }
      if (!this.leading || !found) return;
      if (!this.keeper) {
        this.keeper = new Keeper(found.video, this.site, (type, data) => this.send('event', { type, ...data }), this.clock);
        this.send('event', {
          type: 'diag', kind: 'win-player-found',
          detail: { site: this.site.id, frame: window !== window.top, videos: this.finder.seen.length, score: Math.round(found.score) },
        });
        if (this.room) this.keeper.follow(this.room);
      }
      const phase = this.keeper.tick();
      if (phase === 'click') {
        // Auf langen Seiten sähe sonst niemand, worum es geht. Der Browser reicht das Rollen durch alle Frames weiter.
        if (!this.broughtUp.has(found.video)) {
          this.broughtUp.add(found.video);
          found.video.scrollIntoView({ block: 'center', behavior: 'instant' });
        }
        // Muss in diesem Frame stehen: Der Klick gibt den Ton nur dort frei, wo er landet.
        this.notice.show('click', { ...TEXT.click, buttons: [{ label: 'Mitschauen', run: () => { this.keeper?.play(); this.notice.hide(); } }] });
      } else {
        this.notice.hide();
      }
      this.send('status', this.keeper.status());
    }
  }

  /** In einem iframe des Sync-Fensters: melden und auf den Dirigenten hören. */
  function runFrame(mark) {
    const token = mark.windowId;
    const top = window.top;
    const agent = new Agent((type, data) => top.postMessage({ wwfFrame: token, type, data }, '*'));
    window.addEventListener('message', (e) => {
      if (e.source !== top || e.data?.wwfLead !== token) return;
      agent.lead(Boolean(e.data.leading), e.data.room, Boolean(e.data.pause));
    });
    whenReady(() => setInterval(() => agent.tick(), TICK_MS));
  }

  // ---------- Dirigent: oberste Seite des Sync-Fensters ----------

  const ROOM_STALE_MS = 45_000;
  /** So lange nach dem Ankommen gilt ein Seitenwechsel noch als Weiterleitung. */
  const REDIRECT_MS = 15_000;

  class Conductor {
    constructor(mark, atHome) {
      this.mark = mark;
      this.atHome = atHome;
      this.site = siteFor(location.hostname);
      this.roomKey = `room:${mark.session}`;
      this.winKey = `win:${mark.session}`;
      this.room = null;
      this.roomAt = 0;
      this.phase = atHome ? 'idle' : 'loading';
      this.status = {};
      this.events = [];
      this.eventId = Date.now();
      this.frames = new Map();
      this.leader = null;
      this.lastLeader = null;
      this.notice = new Notice();
      this.flash = null;
      this.bornAt = Date.now();
      this.pageAt = Date.now();
      this.href = location.href;
      this.away = false;
      this.awaySince = 0;
      this.byHand = true;
      this.offered = false;
      this.endedAt = 0;
      this.sentAt = 0;
      this.sentPhase = '';
      this.doneCommand = 0;
      this.stoodDown = false;
      this.leaving = false;
      this.clickedAway = false;
      this.going = null;
      this.inPage = null;
      this.titled = null;
      this.about = '';
      this.aboutUntil = 0;
      this.mouseAt = 0;
      this.agent = atHome ? null : new Agent((type, data) => this.fromAgent('top', null, type, data));
    }

    start() {
      GM_addValueChangeListener(this.roomKey, (_key, _old, value) => this.onRoom(parse(value)));
      window.addEventListener('message', (e) => {
        if (e.data?.wwfFrame !== this.mark.windowId || !e.source || e.source === window) return;
        this.fromAgent(e.source, e.source, e.data.type, e.data.data || {});
      });
      // Kommt gleich nach dem Klick, der wegführt. pagehide kommt erst, wenn die neue Seite antwortet.
      window.addEventListener('beforeunload', () => { this.clickedAway = Date.now() - gesture.at < 2000; });
      window.addEventListener('pagehide', () => {
        this.leaving = true;
        this.phase = 'leaving';
        this.publish(true);
      });
      window.addEventListener('pageshow', (e) => { if (e.persisted) this.revive(); });
      document.addEventListener('visibilitychange', () => this.publish(true));
      window.addEventListener('mousemove', () => { this.mouseAt = Date.now(); }, { capture: true, passive: true });

      if (!this.atHome) this.land();
      this.publish(true);
      this.onRoom(parse(GM_getValue(this.roomKey, '')));
      whenReady(() => {
        setInterval(() => this.tick(), TICK_MS);
        this.tick();
      });
    }

    save(patch) {
      Object.assign(this.mark, patch);
      GM_getTab((tab) => {
        tab.wwfSync = this.mark;
        GM_saveTab(tab);
      });
    }

    /**
     * Eine Seite wurde geladen. Leitet die Adresse des Raums gleich weiter, ist das Ziel "das Video".
     * Lief es schon, war man länger dort oder kam ein Klick auf einen Link, hat dagegen jemand weitergeklickt –
     * außer die Seite hat sich selbst umgeleitet (Bilibili wechselt nach einigen Sekunden auf die Sprachfassung).
     */
    land(revived = false) {
      if (!this.mark.url) return;
      const { landed, arrived = 0, played } = this.mark;
      if (this.onVideoPage()) {
        if (!landed) this.save({ landed: location.href, arrived: Date.now() });
        return;
      }
      // Die Anmeldung ist nur ein Umweg, danach kommt das Video wieder.
      if (signInPage()) return;
      const last = parse(GM_getValue(this.winKey, ''));
      const how = last?.windowId === this.mark.windowId ? last.left : null;
      const on = played || how === 'link' || Date.now() - arrived > REDIRECT_MS;
      if (landed && on && (revived || how !== 'by-site' || !this.cameFromVideo())) this.leftVideo(true);
      else this.save({ landed: location.href, arrived: Date.now() });
    }

    /** Hat die Video-Seite selbst hierher geführt? */
    cameFromVideo() {
      // Adresszeile und Lesezeichen haben keinen Verweis, "Zurück" ist immer Absicht.
      if (performance.getEntriesByType('navigation')[0]?.type === 'back_forward') return false;
      return Boolean(document.referrer) && domainOf(document.referrer) === domainOf(this.mark.landed);
    }

    /** Mit "Zurück" holt der Browser die alte Seite samt Skript aus dem Speicher, statt sie neu zu laden. */
    revive() {
      GM_getTab((tab) => {
        if (!tab?.wwfSync) return;
        this.mark = tab.wwfSync;
        this.leaving = this.away = this.clickedAway = false;
        this.going = this.inPage = null;
        this.href = location.href;
        this.pageAt = Date.now();
        this.phase = 'loading';
        // Inzwischen hat eine andere Seite gemeldet, mit höheren Nummern.
        this.events = [];
        this.eventId = Date.now();
        this.land(true);
        this.publish(true);
        this.onRoom(parse(GM_getValue(this.roomKey, '')));
      });
    }

    onVideoPage() {
      return this.site.same(this.mark.url, location.href) || this.site.same(this.mark.landed, location.href);
    }

    /** Für die nächste Seite in diesem Tab, siehe land(). */
    howLeft() {
      if (this.away) return undefined;
      if (this.clickedAway) return gesture.link && this.leader ? 'link' : undefined;
      return this.endedAt ? undefined : 'by-site';
    }

    leftVideo(byHand) {
      this.away = true;
      this.awaySince = Date.now();
      this.byHand = byHand;
      this.offered = false;
      this.lead(null);
      this.emit('diag', { kind: 'win-left-video', detail: { host: location.hostname, byHand } });
    }

    // ----- Raum -----

    onRoom(room) {
      if (!room || typeof room !== 'object' || this.leaving) return;
      // Beim Start liegt evtl. noch ein alter Stand im Speicher.
      if (Date.now() - room.at > ROOM_STALE_MS) return;
      if (room.windowId && room.windowId !== this.mark.windowId) {
        this.standDown();
        return;
      }
      this.stoodDown = false;
      this.room = room;
      this.roomAt = Date.now();

      if (room.command && room.command.id > this.doneCommand) {
        this.doneCommand = room.command.id;
        if (Date.now() - room.command.id < 10_000) this.command(room.command.name);
      }
      if (room.mode === 'idle' || room.mode === 'gone') {
        this.release(room.mode === 'gone' && room.pause);
        if (room.mode === 'idle' && !this.atHome && isHttp(room.home)) this.goHome();
        return;
      }
      if (room.mode !== 'play' || !isHttp(room.url)) return;

      if (room.itemId !== this.mark.itemId || this.atHome) {
        if (!this.atHome && this.site.same(room.url, location.href)) {
          this.away = false;
          this.pageAt = Date.now();
          this.going = null;
          this.save({ itemId: room.itemId, url: room.url, landed: location.href, arrived: Date.now(), played: false });
        } else {
          this.go(room);
          return;
        }
      }
      this.conduct();
    }

    command(name) {
      if (name === 'focus') window.focus();
      if (name === 'close') {
        this.release(true);
        // Tampermonkey schließt den letzten Tab eines Fensters nicht. Die Seite selbst darf es: Der Raum hat es geöffnet.
        try {
          page().close();
        } catch {
          /* dann eben über Tampermonkey */
        }
        window.close();
      }
    }

    standDown() {
      if (this.stoodDown) return;
      this.stoodDown = true;
      this.release(true);
    }

    release(pause) {
      const player = this.leader || this.lastLeader;
      if (pause && player) this.tell(player, false, true);
      this.lead(null);
    }

    goHome() {
      this.save({ itemId: null, url: null, landed: null });
      this.moveTo(this.room.home);
    }

    /** Das nächste Video – im selben Fenster. */
    go(room) {
      if (this.going === room.itemId) return;
      this.going = room.itemId;
      const url = room.url;
      this.lead(null);
      this.phase = 'loading';
      this.away = false;
      this.pageAt = Date.now();
      this.endedAt = 0;
      this.mark = { ...this.mark, itemId: room.itemId, url, landed: null, played: false };
      this.publish(true);
      this.emit('diag', { kind: 'win-goto', detail: { host: toUrl(url)?.hostname } });
      // Erst merken, dann wechseln: Die nächste Seite muss wissen, wofür sie da ist.
      GM_getTab((tab) => {
        tab.wwfSync = this.mark;
        let moved = false;
        const move = () => {
          if (moved || this.mark.itemId !== room.itemId) return;
          moved = true;
          if (!this.atHome && this.site.navigate?.(url)) this.inPage = { url, until: Date.now() + 3000 };
          else this.moveTo(url);
        };
        GM_saveTab(tab, move);
        // Ältere Tampermonkey-Versionen kennen den Rückruf nicht.
        setTimeout(move, 400);
      });
    }

    moveTo(url) {
      if (this.site.same(url, location.href) && !this.atHome) location.reload();
      else if (this.atHome) location.replace(url);
      else location.assign(url);
    }

    // ----- Frames -----

    fromAgent(id, source, type, data) {
      if (type === 'candidate') {
        this.frames.set(id, { source, score: Number(data.score) || 0, playing: Boolean(data.playing), length: Number(data.length) || 0, count: data.count, at: Date.now() });
        // Der Frame wurde neu geladen und weiß nichts mehr von seiner Aufgabe.
        if (id === this.leader && !data.leading) this.conduct();
        return;
      }
      if (id !== this.leader) return;
      if (type === 'status') {
        this.status = data;
        return;
      }
      if (type !== 'event') return;
      const { type: name, ...rest } = data;
      if (name === 'note') {
        this.flash = { key: rest.text, until: Date.now() + 3000 };
        return;
      }
      if (name === 'ended') this.endedAt = Date.now();
      if (name === 'started') {
        this.reportTitle();
        if (!this.mark.played) this.save({ played: true });
      }
      this.emit(name, rest);
    }

    elect() {
      const now = Date.now();
      for (const [id, f] of this.frames) if (now - f.at > 4000) this.frames.delete(id);
      const current = this.frames.get(this.leader);
      let best = null;
      for (const [id, f] of this.frames) if (!best || f.score > best.score) best = { id, score: f.score };
      if (current && (!best || best.score < current.score + 25)) return this.leader;
      return best?.id ?? null;
    }

    lead(id) {
      if (id === this.leader) return;
      if (this.leader) {
        this.tell(this.leader, false);
        this.lastLeader = this.leader;
      }
      this.leader = id;
      this.status = {};
    }

    tell(id, leading, pause = false) {
      const room = leading ? this.room : null;
      if (id === 'top') this.agent?.lead(leading, room, pause);
      else {
        try {
          (this.frames.get(id)?.source || id).postMessage({ wwfLead: this.mark.windowId, leading, room, pause }, '*');
        } catch {
          /* der Frame ist schon weg */
        }
      }
    }

    conduct() {
      if (this.atHome || this.away || this.stoodDown || this.room?.mode !== 'play') return;
      if (this.leader) this.tell(this.leader, true);
    }

    // ----- Takt -----

    tick() {
      if (this.leaving) return;
      const now = Date.now();
      if (this.atHome) {
        this.homeTick(now);
        return;
      }
      // Zuerst die Adresse: Ein neues Video darf nicht noch nach der alten Raumzeit behandelt werden.
      this.watchAddress(now);
      this.agent.tick();

      const connected = Boolean(this.room) && now - this.roomAt < ROOM_STALE_MS;
      const playing = connected && this.room.mode === 'play' && !this.stoodDown && !this.inPage;
      if (!playing || this.away) {
        if (this.leader) this.release(false);
      } else {
        const next = this.elect();
        if (next !== this.leader) {
          this.lead(next);
          this.conduct();
        }
      }

      this.phase = this.readPhase(now, playing);
      if (this.away && playing) this.considerFollowing(now);
      this.showNotice(now, connected);
      this.publish();
    }

    readPhase(now, playing) {
      if (!playing) return 'free';
      if (this.away) return 'away';
      const blocked = this.site.blocked();
      if (blocked) {
        this.reason = blocked.reason;
        return blocked.phase;
      }
      if (signInPage()) return 'login';
      if (this.leader && this.status.phase) return this.status.phase;
      return now - this.pageAt > (document.readyState === 'complete' ? 7000 : 15_000) ? 'no-video' : 'loading';
    }

    watchAddress(now) {
      if (this.inPage) {
        if (this.site.same(this.inPage.url, location.href)) {
          this.inPage = null;
          this.href = location.href;
          this.going = null;
          this.conduct();
        } else if (now > this.inPage.until) {
          const { url } = this.inPage;
          this.inPage = null;
          this.moveTo(url);
        }
        return;
      }
      if (location.href === this.href) return;
      this.href = location.href;
      if (this.onVideoPage()) {
        if (this.away) this.pageAt = now;
        this.away = false;
        return;
      }
      const byHand = now - lastGesture() < 15_000;
      // Viele Seiten schreiben ihre Adresse kurz nach dem Laden um. Das ist noch dasselbe Video.
      if (!this.away && !byHand && !this.endedAt && now - this.pageAt < 12_000) {
        this.save({ landed: location.href });
        return;
      }
      this.leftVideo(byHand);
    }

    /** Auf einem anderen Video gelandet: den Raum mitnehmen, wenn das offensichtlich gemeint ist. */
    considerFollowing(now) {
      if (!this.room.canControl || !this.room.canFollow || this.offered) return;
      const video = [...this.frames.values()].find((f) => f.playing && f.score >= 40);
      if (!video || now - this.awaySince < 1500 || (!this.byHand && this.site.randomNext)) return;
      if (domainOf(this.mark.url) !== domainOf(location.href)) return;
      this.takeRoomAlong();
    }

    takeRoomAlong() {
      this.offered = true;
      this.emit('follow', { itemId: this.mark.itemId, url: location.href, title: pageTitle() });
    }

    reportTitle() {
      if (this.titled === this.mark.itemId) return;
      this.titled = this.mark.itemId;
      const title = pageTitle();
      if (title) this.emit('title', { itemId: this.mark.itemId, title });
    }

    showNotice(now, connected) {
      const phase = this.phase;
      const show = (key, extra = {}) => this.notice.show(key, { ...TEXT[key], ...extra });
      if (this.stoodDown) return show('replaced');
      if (!connected) return now - this.bornAt > 6000 ? show('offline') : this.notice.hide();
      // Beim Neuladen des Raum-Tabs ist er nur einen Moment weg.
      if (this.room.mode === 'gone') return this.room.pause || now - this.roomAt > 4000 ? show('gone') : this.notice.hide();
      if (this.flash && now < this.flash.until) return show(this.flash.key);
      if (phase === 'away') {
        const back = { label: 'Zurück zum Raum-Video', run: () => this.moveTo(this.mark.url) };
        const take = { label: 'Für alle abspielen', run: () => this.takeRoomAlong() };
        const may = this.room.canControl && this.room.canFollow;
        return this.notice.show(may ? 'away-may' : 'away', {
          title: 'Hier läuft nicht das Video des Raums',
          text: may ? 'Du kannst alle auf diese Seite mitnehmen.' : 'Der Raum schaut etwas anderes.',
          buttons: may ? [take, back] : [back],
        });
      }
      if (phase === 'refused') {
        return this.notice.show('refused', { title: 'Die Seite spielt dieses Video nicht ab', text: this.reason || undefined });
      }
      if (phase === 'no-video') return show(now - this.pageAt > 40_000 ? 'no-video-long' : 'no-video');
      if (phase === 'login' || phase === 'answer' || phase === 'ad') return show(phase);
      if (phase === 'waiting') return show(phase, { title: waitingFor(this.people()), names: true });
      if (phase === 'ahead') return show(phase);
      // Im Raum sein heißt nicht mitschauen. Über dem laufenden Bild nur kurz, sonst stört es.
      const about = aboutPeople(this.people());
      if (about !== this.about) {
        this.about = about;
        this.aboutUntil = now + PEOPLE_MS;
      }
      const due = now < this.aboutUntil || now - this.mouseAt < PEOPLE_AGAIN_MS || !this.room.isPlaying;
      if (about && due && (phase === 'playing' || phase === 'paused')) {
        return this.notice.show('people', { title: about, quiet: true, names: true });
      }
      return this.notice.hide();
    }

    /** Die anderen im Raum, soweit es über sie etwas zu sagen gibt. */
    people() {
      const { people } = this.room;
      return Array.isArray(people) ? people.filter((p) => p && typeof p.name === 'string').slice(0, 5) : [];
    }

    homeTick(now) {
      const title = document.getElementById('wwf-title');
      const text = document.getElementById('wwf-text');
      const connected = this.room && now - this.roomAt < ROOM_STALE_MS;
      const say = (a, b) => {
        if (title && title.textContent !== a) title.textContent = a;
        if (text && text.textContent !== b) text.textContent = b;
      };
      if (this.stoodDown) say(TEXT.replaced.title, TEXT.replaced.text);
      else if (this.room?.windowId === '') say('Das Video läuft jetzt im Raum', 'Dieses Fenster wird nicht mehr gebraucht. Du kannst es schließen.');
      else if (!connected) say('Warte auf den Raum …', 'Lass den Raum-Tab offen. Das nächste Video erscheint hier.');
      else if (this.room.mode === 'gone') say(TEXT.gone.title, TEXT.gone.text);
      else if (this.room.empty) say('Gerade läuft nichts', 'Lass das Fenster offen: Das nächste Video erscheint wieder hier.');
      else say('Öffne das Video …', this.room.title || '');
      this.phase = 'idle';
      this.publish();
    }

    // ----- Meldungen an den Raum -----

    emit(type, data) {
      this.events.push({ id: ++this.eventId, at: Date.now(), type, ...data });
      if (this.events.length > 25) this.events.shift();
      this.publish(true);
    }

    publish(now = false) {
      const t = Date.now();
      const changed = this.phase !== this.sentPhase;
      if (!now && !changed && t - this.sentAt < (this.phase === 'playing' ? 1000 : 2000)) return;
      if (this.stoodDown) return;
      this.sentAt = t;
      this.sentPhase = this.phase;
      GM_setValue(this.winKey, JSON.stringify({
        at: t,
        protocol: PROTOCOL,
        windowId: this.mark.windowId,
        itemId: this.mark.itemId ?? null,
        phase: this.phase,
        left: this.leaving ? this.howLeft() : undefined,
        reason: this.phase === 'refused' ? this.reason : undefined,
        hidden: document.visibilityState !== 'visible',
        host: location.hostname,
        ...(this.leader ? { time: this.status.time, duration: this.status.duration, live: this.status.live, paused: this.status.paused, buffered: this.status.buffered, muted: this.status.muted } : {}),
        events: this.events,
      }));
    }
  }

  const domainOf = (href) => toUrl(href)?.hostname.split('.').slice(-2).join('.');

  function signInPage() {
    return (
      /^(accounts\.google\.com|login\.|signin\.|auth\.|sso\.)/i.test(location.hostname) ||
      /\/(log-?in|sign-?in|anmelden|anmeldung)(\/|\.|$)/i.test(location.pathname)
    );
  }

  function pageTitle() {
    const name = document.title.replace(/^\(\d+\)\s*/, '').trim();
    return (siteFor(location.hostname) === youtube ? name.replace(/ - YouTube$/, '') : name).slice(0, 300);
  }

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => fn(), { once: true });
    else fn();
  }

  // ---------- Brücke: auf der WWF-Seite ----------

  function runBridge() {
    const listening = new Set();
    const rooms = new Map();
    // Reste alter Sitzungen: Jeder Raum-Tab hinterlässt zwei Einträge.
    for (const key of GM_listValues()) {
      if (/^(room|win):/.test(key) && Date.now() - (parse(GM_getValue(key, ''))?.at || 0) > 2 * 86_400_000) GM_deleteValue(key);
    }
    const toPage = (msg) => window.postMessage({ wwfSync: 'script', ...msg }, location.origin);
    const hello = () => toPage({ type: 'hello', version: VERSION, protocol: PROTOCOL });
    const listen = (session) => {
      if (listening.has(session)) return;
      listening.add(session);
      GM_addValueChangeListener(`win:${session}`, (_key, _old, value) => toPage({ type: 'window', session, msg: parse(value) }));
    };
    window.addEventListener('message', (e) => {
      if (e.origin !== location.origin || e.data?.wwfSync !== 'page') return;
      const { type, session } = e.data;
      if (type === 'hello') hello();
      if (typeof session !== 'string' || !/^[\w-]{8,64}$/.test(session)) return;
      listen(session);
      if (type === 'hello') {
        // Nach einem Neuladen des Raums: Läuft das Fenster von vorhin noch?
        const last = parse(GM_getValue(`win:${session}`, ''));
        if (last) toPage({ type: 'window', session, msg: { ...last, replay: true } });
      }
      if (type === 'room') {
        rooms.set(session, e.data.room);
        GM_setValue(`room:${session}`, JSON.stringify(e.data.room));
      }
    });
    // Raum-Tab zu oder neu geladen. Die Seite selbst kommt hier nicht mehr dazu, etwas zu schicken.
    window.addEventListener('pagehide', () => {
      for (const [session, room] of rooms) {
        if (room?.mode === 'gone') continue;
        GM_setValue(`room:${session}`, JSON.stringify({ ...room, command: undefined, mode: 'gone', pause: false, at: Date.now() }));
      }
    });
    hello();
  }

  // ---------- Start ----------

  function trusted(origin) {
    if (BUILT_FOR && origin === BUILT_FOR) return true;
    const more = parse(GM_getValue('servers', '[]'));
    return Array.isArray(more) && more.includes(origin);
  }

  function boot() {
    const top = window === window.top;
    const ours = trusted(location.origin);

    if (top && !ours) {
      GM_registerMenuCommand('Diese Seite ist mein Watch-With-Friends-Server', () => {
        if (!confirm(`${location.origin} darf dann das Sync-Fenster steuern. Nur für deinen eigenen Server bestätigen.`)) return;
        const more = parse(GM_getValue('servers', '[]')) || [];
        GM_setValue('servers', JSON.stringify([...new Set([...more, location.origin])]));
        location.reload();
      });
    }

    if (top && ours && location.pathname !== HOME_PATH) {
      runBridge();
      return;
    }

    GM_getTab((tab) => {
      let mark = tab?.wwfSync;
      if (top && ours) {
        whenReady(() => { document.documentElement.dataset.wwfSync = VERSION; });
        const asked = new URLSearchParams(location.hash.slice(1));
        const session = asked.get('session');
        const windowId = asked.get('window');
        if (session && windowId && mark?.windowId !== windowId) {
          mark = { session, windowId, itemId: null, url: null, landed: null };
          tab.wwfSync = mark;
          GM_saveTab(tab);
        }
      }
      if (!mark?.session) return;
      watchGestures(window);
      if (top) new Conductor(mark, ours).start();
      else runFrame(mark);
    });
  }

  boot();
})();
