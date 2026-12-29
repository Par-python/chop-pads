/*
 * Chop Pads — content script for YouTube.
 *
 * Keys (while the pads are on):
 *   0-9              play that chop (an empty pad is set to the current time)
 *   Shift + 0-9      set / move that chop to the current time
 *   Shift + ← / →    nudge the last-used chop by 50 ms (add Alt for 10 ms)
 *   Esc              stop playback
 * Mouse: click a pad to play it, Shift+click to set it, right-click to clear it.
 */
(() => {
  'use strict';

  if (window.__chopPadsLoaded) return;
  window.__chopPadsLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;

  const PADS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
  const HUES = [350, 20, 45, 90, 150, 180, 205, 235, 270, 310];
  const MODES = {
    oneshot: 'One-shot', // play until the next chop, then stop
    hold: 'Hold', // play only while the key / pad is held
    jump: 'Jump', // jump there and keep playing
  };
  const RATES = [0.5, 0.75, 0.85, 0.9, 1, 1.1, 1.15, 1.25, 1.5, 2];
  const NUDGE = 0.05;
  const FINE_NUDGE = 0.01;
  const DEFAULT_SETTINGS = { mode: 'oneshot', rate: 1, keepPitch: true, on: true };

  const state = {
    videoId: null,
    cues: {}, // pad key -> seconds
    selected: null, // pad last played / set
    playing: null, // { pad, start, end } while a one-shot / hold chop is sounding
    settings: { ...DEFAULT_SETTINGS },
  };

  // ---------------------------------------------------------------- helpers

  function getVideoId(href = location.href) {
    const url = new URL(href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const shorts = url.pathname.match(/^\/shorts\/([\w-]+)/);
    return shorts ? shorts[1] : null;
  }

  function getVideo() {
    return (
      document.querySelector('#movie_player video') ||
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }

  function padFromCode(code) {
    const m = /^(?:Digit|Numpad)(\d)$/.exec(code || '');
    return m ? m[1] : null;
  }

  function isTyping(e) {
    const el = e.composedPath ? e.composedPath()[0] : e.target;
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  function fmt(t) {
    if (t == null || !isFinite(t)) return '—';
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s.toFixed(2).padStart(5, '0')}`;
  }

  function round3(t) {
    return Math.round(t * 1000) / 1000;
  }

  function sortedCueTimes() {
    return Object.values(state.cues).sort((a, b) => a - b);
  }

  function nextCueAfter(t) {
    return sortedCueTimes().find((c) => c > t + 0.001) ?? Infinity;
  }

  // ---------------------------------------------------------------- storage

  const storage = api.storage.local;
  const cueKey = (id) => `cues:${id}`;

  async function loadSettings() {
    const got = await storage.get('settings');
    state.settings = { ...DEFAULT_SETTINGS, ...(got.settings || {}) };
  }

  function saveSettings() {
    return storage.set({ settings: state.settings });
  }

  async function loadCues(id) {
    if (!id) return {};
    const got = await storage.get(cueKey(id));
    return got[cueKey(id)] || {};
  }

  function saveCues() {
    if (!state.videoId) return;
    const key = cueKey(state.videoId);
    if (Object.keys(state.cues).length) return storage.set({ [key]: state.cues });
    return storage.remove(key);
  }

  // ---------------------------------------------------------------- sharing

  function encodeCues(cues) {
    return PADS.filter((p) => cues[p] != null)
      .map((p) => `${p}:${cues[p].toFixed(3).replace(/\.?0+$/, '')}`)
      .join(',');
  }

  function decodeCues(text) {
    const raw = String(text || '').trim();
    const m = raw.match(/chops=([\d:.,]+)/);
    const body = m ? m[1] : raw;
    const cues = {};
    for (const part of body.split(',')) {
      const [pad, t] = part.split(':');
      const secs = parseFloat(t);
      if (PADS.includes(pad) && isFinite(secs) && secs >= 0) cues[pad] = round3(secs);
    }
    return cues;
  }

  function shareLink() {
    return `https://www.youtube.com/watch?v=${state.videoId}#chops=${encodeCues(state.cues)}`;
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Chop link copied');
    } catch {
      window.prompt('Copy your chops:', text);
    }
  }

  // ---------------------------------------------------------------- playback

  function applyPlaybackSettings(video) {
    if (video.playbackRate !== state.settings.rate) video.playbackRate = state.settings.rate;
    video.preservesPitch = state.settings.keepPitch;
  }

  function setCue(pad) {
    const video = getVideo();
    if (!video) return;
    state.cues[pad] = round3(video.currentTime);
    state.selected = pad;
    saveCues();
    flash(pad);
    render();
  }

  function clearCue(pad) {
    delete state.cues[pad];
    if (state.selected === pad) state.selected = null;
    if (state.playing?.pad === pad) state.playing = null;
    saveCues();
    render();
  }

  function trigger(pad) {
    const video = getVideo();
    if (!video) return;
    const start = state.cues[pad];
    if (start == null) {
      setCue(pad);
      return;
    }
    state.selected = pad;
    const mode = state.settings.mode;
    state.playing =
      mode === 'jump' ? null : { pad, start, end: mode === 'oneshot' ? nextCueAfter(start) : Infinity };
    applyPlaybackSettings(video);
    video.currentTime = start;
    const p = video.play();
    if (p && p.catch) p.catch(() => {});
    scheduleStop();
    flash(pad);
    render();
  }

  // A timer aimed just before the chop's end, so one-shots cut off on time
  // even when animation frames are slow. tick() is the backup check.
  let stopTimer;
  function scheduleStop() {
    clearTimeout(stopTimer);
    const play = state.playing;
    const video = getVideo();
    if (!play || !video || !isFinite(play.end)) return;
    const remaining = (play.end - video.currentTime) / (video.playbackRate || 1);
    if (remaining <= 0.004) {
      if (video.currentTime >= play.start - 0.05) stop();
      else stopTimer = setTimeout(scheduleStop, 10); // still seeking to the start
      return;
    }
    stopTimer = setTimeout(() => {
      if (state.playing === play) scheduleStop();
    }, Math.max(4, remaining * 1000 - 12));
  }

  function release(pad) {
    if (state.settings.mode !== 'hold' || state.playing?.pad !== pad) return;
    stop();
  }

  function stop() {
    const video = getVideo();
    clearTimeout(stopTimer);
    state.playing = null;
    if (video && !video.paused) video.pause();
    render();
  }

  function nudge(delta) {
    const pad = state.selected;
    const video = getVideo();
    if (pad == null || state.cues[pad] == null || !video) return;
    const max = isFinite(video.duration) ? video.duration : Infinity;
    state.cues[pad] = round3(Math.min(max, Math.max(0, state.cues[pad] + delta)));
    saveCues();
    trigger(pad); // audition the new start point
  }

  // Watches the playhead so one-shot chops stop exactly at the next chop.
  function tick() {
    const video = getVideo();
    const play = state.playing;
    if (video && play) {
      const t = video.currentTime;
      if (t >= play.end) {
        stop();
      } else if (t < play.start - 0.3 || (isFinite(play.end) && t > play.end + 0.3)) {
        state.playing = null; // the user seeked somewhere else
        render();
      }
    }
    updateActivePad(video);
    requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------- keyboard

  function active() {
    return state.settings.on && !!state.videoId;
  }

  function consume(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKeyDown(e) {
    if (!active() || isTyping(e) || e.ctrlKey || e.metaKey) return;
    const pad = padFromCode(e.code);
    if (pad && !e.altKey) {
      consume(e);
      if (e.repeat) return;
      if (e.shiftKey) setCue(pad);
      else trigger(pad);
      return;
    }
    if (e.shiftKey && (e.code === 'ArrowLeft' || e.code === 'ArrowRight') && state.selected != null) {
      consume(e);
      const step = e.altKey ? FINE_NUDGE : NUDGE;
      nudge(e.code === 'ArrowLeft' ? -step : step);
      return;
    }
    if (e.code === 'Escape' && state.playing) {
      consume(e);
      stop();
    }
  }

  function onKeyUp(e) {
    if (!active()) return;
    const pad = padFromCode(e.code);
    if (!pad || e.altKey || e.ctrlKey || e.metaKey) return;
    consume(e);
    release(pad);
  }

  // Capture on window so we run before YouTube's own 0-9 seek shortcuts.
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);

  // ---------------------------------------------------------------- UI

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .wrap {
      position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
      font: 12px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #eee;
    }
    .panel {
      width: 320px; padding: 10px; border-radius: 12px;
      background: rgba(18, 18, 20, 0.94); border: 1px solid #333;
      box-shadow: 0 8px 30px rgba(0,0,0,.45);
    }
    header { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
    .title { font-weight: 700; font-size: 13px; letter-spacing: .02em; flex: 1; }
    .count { color: #999; font-size: 11px; }
    button, select {
      font: inherit; color: inherit; background: #2a2a2e; border: 1px solid #3a3a40;
      border-radius: 6px; padding: 4px 8px; cursor: pointer;
    }
    button:hover, select:hover { background: #34343a; }
    button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 1px; }
    .icon { padding: 2px 8px; }
    .grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; }
    .pad {
      --h: 0;
      position: relative; height: 54px; padding: 4px; border-radius: 8px;
      display: flex; flex-direction: column; justify-content: space-between; align-items: flex-start;
      background: #222226; border: 1px solid #333; text-align: left;
      transition: background .12s, box-shadow .12s, transform .05s;
    }
    .pad .key { font-weight: 700; font-size: 15px; color: #777; }
    .pad .time { font-size: 10.5px; color: #666; font-variant-numeric: tabular-nums; }
    .pad.set { background: hsl(var(--h) 45% 20%); border-color: hsl(var(--h) 55% 38%); }
    .pad.set .key { color: hsl(var(--h) 85% 78%); }
    .pad.set .time { color: #ccc; }
    .pad.selected { box-shadow: 0 0 0 2px hsl(var(--h) 80% 65%) inset; }
    .pad.playing { background: hsl(var(--h) 60% 36%); }
    .pad.flash { transform: scale(.94); background: hsl(var(--h) 75% 55%); }
    .controls { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 10px; }
    .controls label { display: flex; flex-direction: column; gap: 3px; color: #aaa; font-size: 11px; }
    .controls select { width: 100%; }
    .controls .check { flex-direction: row; align-items: center; gap: 6px; grid-column: span 2; color: #ccc; }
    .actions { display: flex; gap: 6px; margin-top: 8px; }
    .actions button { flex: 1; }
    .hint { margin-top: 8px; color: #888; font-size: 10.5px; line-height: 1.45; }
    kbd { font: inherit; background: #2a2a2e; border: 1px solid #3a3a40; border-radius: 3px; padding: 0 3px; color: #ccc; }
    .pill {
      display: flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 999px;
      background: rgba(18, 18, 20, 0.9); border: 1px solid #333; box-shadow: 0 4px 16px rgba(0,0,0,.4);
    }
    .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #666; }
    .toast {
      position: absolute; right: 0; bottom: calc(100% + 8px); white-space: nowrap;
      background: #111; border: 1px solid #444; padding: 6px 10px; border-radius: 6px;
      opacity: 0; transition: opacity .2s; pointer-events: none;
    }
    .toast.show { opacity: 1; }
  `;

  let host, root, ui;

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else node.setAttribute(k, v);
    }
    for (const c of children) node.append(c);
    return node;
  }

  function buildUI() {
    host = document.createElement('chop-pads');
    root = host.attachShadow({ mode: 'open' });
    root.append(el('style', { text: CSS }));

    const pads = PADS.map((p, i) => {
      const b = el('button', { class: 'pad', 'data-pad': p, title: '' }, [
        el('span', { class: 'key', text: p }),
        el('span', { class: 'time', text: '—' }),
      ]);
      b.style.setProperty('--h', HUES[i]);
      return b;
    });

    const modeSel = el(
      'select',
      { 'data-ctl': 'mode' },
      Object.entries(MODES).map(([v, label]) => el('option', { value: v, text: label }))
    );
    const rateSel = el(
      'select',
      { 'data-ctl': 'rate' },
      RATES.map((r) => el('option', { value: String(r), text: `${r}×` }))
    );
    const pitchBox = el('input', { type: 'checkbox', 'data-ctl': 'keepPitch' });

    const panel = el('div', { class: 'panel' }, [
      el('header', {}, [
        el('span', { class: 'title', text: 'Chop Pads' }),
        el('span', { class: 'count' }),
        el('button', { class: 'icon', 'data-act': 'off', title: 'Turn pads off (YouTube keys work again)', text: '✕' }),
      ]),
      el('div', { class: 'grid' }, pads),
      el('div', { class: 'controls' }, [
        el('label', {}, ['Mode', modeSel]),
        el('label', {}, ['Speed', rateSel]),
        el('label', { class: 'check' }, [pitchBox, 'Keep pitch when changing speed']),
      ]),
      el('div', { class: 'actions' }, [
        el('button', { 'data-act': 'copy', text: 'Copy link' }),
        el('button', { 'data-act': 'paste', text: 'Paste' }),
        el('button', { 'data-act': 'clear', text: 'Clear all' }),
      ]),
    ]);
    const kbd = (t) => el('kbd', { text: t });
    const hint = el('div', { class: 'hint' }, [
      kbd('0-9'), ' play · ', kbd('Shift'), '+', kbd('0-9'), ' set · ',
      kbd('Shift'), '+', kbd('←'), '/', kbd('→'), ' nudge · ', kbd('Esc'), ' stop · right-click a pad to clear',
    ]);
    panel.append(hint);

    const pill = el('button', { class: 'pill', 'data-act': 'on', title: 'Turn Chop Pads on' }, [
      el('span', { class: 'dot' }),
      'Chop Pads',
    ]);
    const toastEl = el('div', { class: 'toast' });
    const wrap = el('div', { class: 'wrap' }, [panel, pill, toastEl]);
    root.append(wrap);

    ui = { wrap, panel, pill, pads, modeSel, rateSel, pitchBox, toastEl, count: panel.querySelector('.count') };

    // Pads: mouse support.
    for (const b of pads) {
      const pad = b.dataset.pad;
      b.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault(); // keep keyboard focus on the page
        if (e.shiftKey) setCue(pad);
        else trigger(pad);
      });
      b.addEventListener('mouseup', (e) => e.button === 0 && release(pad));
      b.addEventListener('mouseleave', () => release(pad));
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        clearCue(pad);
      });
    }

    modeSel.addEventListener('change', () => updateSetting('mode', modeSel.value));
    rateSel.addEventListener('change', () => updateSetting('rate', parseFloat(rateSel.value)));
    pitchBox.addEventListener('change', () => updateSetting('keepPitch', pitchBox.checked));
    // Don't let the selects keep focus, or 0-9 would be eaten as "typing".
    for (const s of [modeSel, rateSel, pitchBox]) s.addEventListener('change', () => s.blur());

    wrap.addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (!act) return;
      if (act === 'off') setOn(false);
      else if (act === 'on') setOn(true);
      else if (act === 'copy') {
        if (!Object.keys(state.cues).length) return toast('Set some chops first');
        copyText(shareLink());
      } else if (act === 'paste') {
        const text = window.prompt('Paste a Chop Pads link or chop list (e.g. 1:12.5,2:30):');
        if (text == null) return;
        const cues = decodeCues(text);
        if (!Object.keys(cues).length) return toast('No chops found in that text');
        state.cues = cues;
        saveCues();
        render();
        toast(`Loaded ${Object.keys(cues).length} chops`);
      } else if (act === 'clear') {
        if (!Object.keys(state.cues).length) return;
        if (!window.confirm('Clear all chops for this video?')) return;
        state.cues = {};
        state.selected = null;
        state.playing = null;
        saveCues();
        render();
      }
    });

    mountHost();
  }

  // Fullscreen only renders the fullscreen element's subtree, so follow it there.
  function mountHost() {
    const parent = document.fullscreenElement || document.body;
    if (host.parentNode !== parent) parent.append(host);
  }
  document.addEventListener('fullscreenchange', () => host && mountHost());

  let toastTimer;
  function toast(msg) {
    if (!ui) return;
    ui.toastEl.textContent = msg;
    ui.toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ui.toastEl.classList.remove('show'), 1600);
  }

  function flash(pad) {
    const b = ui?.pads[PADS.indexOf(pad)];
    if (!b) return;
    b.classList.add('flash');
    setTimeout(() => b.classList.remove('flash'), 90);
  }

  let lastActive = null;
  function updateActivePad(video) {
    if (!ui || !active()) return;
    let current = null;
    if (video && !video.paused) {
      if (state.playing) current = state.playing.pad;
      else {
        // In jump mode, light up whichever chop the playhead is inside.
        const t = video.currentTime;
        let best = -1;
        for (const p of PADS) {
          const c = state.cues[p];
          if (c != null && c <= t + 0.001 && c > best) {
            best = c;
            current = p;
          }
        }
      }
    }
    if (current === lastActive) return;
    lastActive = current;
    ui.pads.forEach((b) => b.classList.toggle('playing', b.dataset.pad === current));
  }

  function render() {
    if (!ui) return;
    const visible = !!state.videoId;
    host.style.display = visible ? '' : 'none';
    ui.panel.style.display = state.settings.on ? '' : 'none';
    ui.pill.style.display = state.settings.on ? 'none' : '';

    ui.pads.forEach((b) => {
      const p = b.dataset.pad;
      const t = state.cues[p];
      b.classList.toggle('set', t != null);
      b.classList.toggle('selected', p === state.selected);
      b.querySelector('.time').textContent = t != null ? fmt(t) : 'empty';
      b.title = t != null ? `Chop ${p} at ${fmt(t)} — click to play, Shift+click to move, right-click to clear` : `Empty — press ${p} or click to set at the current time`;
    });
    const n = Object.keys(state.cues).length;
    ui.count.textContent = n ? `${n}/10 chops` : '';
    ui.modeSel.value = state.settings.mode;
    ui.rateSel.value = String(state.settings.rate);
    ui.pitchBox.checked = state.settings.keepPitch;
    lastActive = undefined;
    renderMarkers();
  }

  // Coloured chop markers on YouTube's progress bar.
  let markerLayer;
  function renderMarkers() {
    const bar = document.querySelector('#movie_player .ytp-progress-bar');
    const video = getVideo();
    if (!bar || !video) return;
    if (!markerLayer || !bar.contains(markerLayer)) {
      markerLayer = document.createElement('div');
      markerLayer.className = 'chop-pads-markers';
      Object.assign(markerLayer.style, {
        position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '40',
      });
      bar.append(markerLayer);
    }
    markerLayer.replaceChildren();
    const dur = video.duration;
    if (!active() || !isFinite(dur) || dur <= 0) return;
    PADS.forEach((p, i) => {
      const t = state.cues[p];
      if (t == null) return;
      const m = document.createElement('div');
      const color = `hsl(${HUES[i]} 85% 62%)`;
      Object.assign(m.style, {
        position: 'absolute', left: `${(t / dur) * 100}%`, top: '-3px', bottom: '-3px',
        width: '2px', background: color, transform: 'translateX(-1px)',
      });
      const label = document.createElement('span');
      label.textContent = p;
      Object.assign(label.style, {
        position: 'absolute', bottom: '100%', left: '50%', transform: 'translateX(-50%)',
        font: '700 10px system-ui, sans-serif', color, textShadow: '0 0 3px #000',
      });
      m.append(label);
      markerLayer.append(m);
    });
  }

  // ---------------------------------------------------------------- state changes

  function updateSetting(key, value) {
    state.settings[key] = value;
    saveSettings();
    const video = getVideo();
    if (video && (key === 'rate' || key === 'keepPitch')) applyPlaybackSettings(video);
    render();
  }

  function setOn(on) {
    state.settings.on = on;
    if (!on) state.playing = null;
    saveSettings();
    render();
  }

  let loadToken = 0;
  async function onLocationChange() {
    const id = getVideoId();
    if (id === state.videoId) return;
    const token = ++loadToken;
    state.videoId = id;
    state.cues = {};
    state.selected = null;
    state.playing = null;
    const cues = await loadCues(id);
    if (token !== loadToken) return;
    state.cues = cues;

    // Shared link: https://www.youtube.com/watch?v=ID#chops=1:12.5,2:30
    if (id && /chops=/.test(location.hash)) {
      const shared = decodeCues(location.hash);
      const n = Object.keys(shared).length;
      if (n && (!Object.keys(cues).length || window.confirm(`Load ${n} shared chops? This replaces your chops for this video.`))) {
        state.cues = shared;
        saveCues();
        toast(`Loaded ${n} shared chops`);
      }
    }
    render();
  }

  // YouTube is a single-page app: watch for in-app navigation.
  document.addEventListener('yt-navigate-finish', onLocationChange);
  let lastHref = location.href;
  setInterval(() => {
    if (location.href !== lastHref) {
      lastHref = location.href;
      onLocationChange();
    }
    if (markerLayer && !markerLayer.isConnected) renderMarkers();
  }, 1000);
  document.addEventListener(
    'loadedmetadata',
    (e) => e.target === getVideo() && renderMarkers(),
    true
  );
  // If the user pauses from YouTube's own controls, forget the sounding chop.
  document.addEventListener('pause', (e) => {
    if (e.target === getVideo()) state.playing = null;
  }, true);

  // Messages from the toolbar popup / keyboard command.
  api.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'toggle') setOn(!state.settings.on);
    if (msg?.type === 'toggle' || msg?.type === 'status') {
      return Promise.resolve({
        on: state.settings.on,
        videoId: state.videoId,
        chops: Object.keys(state.cues).length,
      });
    }
  });

  // Settings can change from another tab.
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      state.settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
      render();
    }
  });

  // ---------------------------------------------------------------- start

  (async () => {
    await loadSettings();
    buildUI();
    await onLocationChange();
    render();
    requestAnimationFrame(tick);
  })();
})();
