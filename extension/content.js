/*
 * Chop Pads — content script for YouTube.
 *
 * Keys (while the pads are on):
 *   0-9              play that chop (an empty pad is set to the current time)
 *   Shift + 0-9      set / move that chop to the current time
 *   Shift + ← / →    nudge the selected chop's start by 50 ms (add Alt for 10 ms)
 *   Shift + ↑ / ↓    pitch the selected chop up / down a semitone
 *   [ / ]            slow down / speed up the selected chop (Shift for fine steps)
 *   B                start / stop the drums
 *   Esc              stop the chop
 * Mouse: click a pad to play it, Shift+click to set it, right-click to clear it.
 */
(() => {
  'use strict';

  if (window.__chopPadsLoaded) return;
  window.__chopPadsLoaded = true;

  const api = globalThis.browser ?? globalThis.chrome;
  const { STYLES, STYLE_ORDER } = globalThis.ChopPads.patterns;
  const { Engine } = globalThis.ChopPads.audio;
  const { wav24, zip } = globalThis.ChopPads.exporter;

  const PADS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'];
  const MODES = ['oneshot', 'hold', 'jump'];
  const MODE_LABEL = { oneshot: '1-SHOT', hold: 'HOLD', jump: 'JUMP' };
  const SPEED_MIN = 0.5;
  const SPEED_MAX = 2;
  const PITCH_RANGE = 12;
  const NUDGE = 0.05;
  const FINE_NUDGE = 0.01;
  const DEFAULT_SETTINGS = {
    on: true,
    mode: 'oneshot',
    tape: false, // speed also changes pitch, like a record
    drums: { style: 'boombap', bpm: 90, vol: 0.8, fills: true },
  };

  const state = {
    videoId: null,
    cues: {}, // pad -> { t, speed, pitch }
    selected: null,
    playing: null, // { pad, start, end } while a one-shot / hold chop is sounding
    settings: structuredClone(DEFAULT_SETTINGS),
    drumsLoading: false,
    exporting: null, // { i, n, pad, cancel } while recording chops to WAV
  };

  const engine = new Engine((path) => api.runtime.getURL(path));

  // ---------------------------------------------------------------- helpers

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const round3 = (t) => Math.round(t * 1000) / 1000;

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
    if (t == null || !isFinite(t)) return '-:--.--';
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    return `${m}:${s.toFixed(2).padStart(5, '0')}`;
  }

  const fmtSpeed = (s) => `${s.toFixed(2)}x`;
  const fmtPitch = (p) => (p > 0 ? `+${p}` : p < 0 ? `${p}` : ' 0');

  function makeCue(t, speed = 1, pitch = 0) {
    return { t: round3(t), speed: clamp(Math.round(speed * 100) / 100, SPEED_MIN, SPEED_MAX), pitch: clamp(Math.round(pitch), -PITCH_RANGE, PITCH_RANGE) };
  }

  function normalizeCues(raw) {
    const out = {};
    for (const p of PADS) {
      const v = raw?.[p];
      if (typeof v === 'number') out[p] = makeCue(v); // saved by v0.1
      else if (v && typeof v.t === 'number') out[p] = makeCue(v.t, v.speed ?? 1, v.pitch ?? 0);
    }
    return out;
  }

  function nextCueAfter(t) {
    return Object.values(state.cues)
      .map((c) => c.t)
      .sort((a, b) => a - b)
      .find((c) => c > t + 0.001) ?? Infinity;
  }

  // ---------------------------------------------------------------- storage

  const storage = api.storage.local;
  const cueKey = (id) => `cues:${id}`;

  async function loadSettings() {
    const got = await storage.get('settings');
    const s = got.settings || {};
    state.settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      ...s,
      drums: { ...DEFAULT_SETTINGS.drums, ...(s.drums || {}) },
    };
    if (!MODES.includes(state.settings.mode)) state.settings.mode = 'oneshot';
    if (!STYLES[state.settings.drums.style]) state.settings.drums.style = 'boombap';
  }

  const saveSettings = () => storage.set({ settings: state.settings });

  async function loadCues(id) {
    if (!id) return {};
    const got = await storage.get(cueKey(id));
    return normalizeCues(got[cueKey(id)]);
  }

  function saveCues() {
    if (!state.videoId) return;
    const key = cueKey(state.videoId);
    if (Object.keys(state.cues).length) return storage.set({ [key]: state.cues });
    return storage.remove(key);
  }

  // ---------------------------------------------------------------- sharing
  // Format: pad:time[:speed[:pitch]] joined by commas, e.g. 1:12.5,2:30:1.1:-2

  const num = (n) => String(+n.toFixed(3));

  function encodeCues(cues) {
    return PADS.filter((p) => cues[p])
      .map((p) => {
        const c = cues[p];
        const parts = [p, num(c.t)];
        if (c.speed !== 1 || c.pitch !== 0) parts.push(num(c.speed));
        if (c.pitch !== 0) parts.push(String(c.pitch));
        return parts.join(':');
      })
      .join(',');
  }

  function decodeCues(text) {
    const raw = String(text || '').trim();
    const m = raw.match(/chops=([\d:.,-]+)/);
    const body = m ? m[1] : raw;
    const cues = {};
    for (const part of body.split(',')) {
      const [pad, t, speed, pitch] = part.split(':');
      const secs = parseFloat(t);
      if (!PADS.includes(pad) || !isFinite(secs) || secs < 0) continue;
      const sp = parseFloat(speed);
      const pi = parseInt(pitch, 10);
      cues[pad] = makeCue(secs, isFinite(sp) ? sp : 1, isFinite(pi) ? pi : 0);
    }
    return cues;
  }

  const shareLink = () => `https://www.youtube.com/watch?v=${state.videoId}#chops=${encodeCues(state.cues)}`;

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('LINK COPIED');
    } catch {
      window.prompt('Copy your chops:', text);
    }
  }

  // ---------------------------------------------------------------- playback

  let lastOwnSeek = 0;

  function applyChopSound(video, cue) {
    video.preservesPitch = !state.settings.tape;
    if (video.playbackRate !== cue.speed) video.playbackRate = cue.speed;
    if (cue.pitch !== 0 && engine.routed !== video) {
      // Web Audio can only read a video's sound if it's same-origin (YouTube's usual
      // blob: stream). Routing a cross-origin file would silence it, so don't.
      const src = video.currentSrc || '';
      const readable = src.startsWith('blob:') || src.startsWith(location.origin);
      try {
        if (!readable) throw new Error('cross-origin media: ' + src.slice(0, 40));
        engine.routeVideo(video);
        host.dataset.audio = 'routed';
      } catch (err) {
        host.dataset.audio = 'error: ' + err.message;
        console.warn('[Chop Pads] pitch shifting unavailable:', err);
        toast('PITCH UNAVAILABLE ON THIS VIDEO');
      }
    }
    if (engine.routed === video) engine.setVideoPitch(cue.pitch);
  }

  // Back to normal when the user takes over (seeks with YouTube's own controls).
  function restoreNormalSound(video) {
    if (video.playbackRate !== 1) video.playbackRate = 1;
    video.preservesPitch = true;
    if (engine.routed === video) engine.setVideoPitch(0);
  }

  function setCue(pad) {
    const video = getVideo();
    if (!video) return;
    const old = state.cues[pad];
    state.cues[pad] = makeCue(video.currentTime, old?.speed ?? 1, old?.pitch ?? 0);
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
    const cue = state.cues[pad];
    if (!cue) {
      setCue(pad);
      return;
    }
    state.selected = pad;
    const mode = state.settings.mode;
    state.playing = mode === 'jump' ? null : { pad, start: cue.t, end: mode === 'oneshot' ? nextCueAfter(cue.t) : Infinity };
    applyChopSound(video, cue);
    lastOwnSeek = performance.now();
    video.currentTime = cue.t;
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
    const cue = state.cues[state.selected];
    const video = getVideo();
    if (!cue || !video) return;
    const max = isFinite(video.duration) ? video.duration : Infinity;
    cue.t = round3(clamp(cue.t + delta, 0, max));
    saveCues();
    trigger(state.selected); // audition the new start point
  }

  /** Change the selected chop's speed or pitch; heard live if it's sounding. */
  function adjust(field, delta) {
    const pad = state.selected;
    const cue = state.cues[pad];
    if (!cue) return toast('PICK A CHOP FIRST');
    if (field === 'speed') cue.speed = clamp(Math.round((cue.speed + delta) * 100) / 100, SPEED_MIN, SPEED_MAX);
    else if (field === 'pitch') cue.pitch = clamp(cue.pitch + delta, -PITCH_RANGE, PITCH_RANGE);
    else if (field === 'reset') {
      cue.speed = 1;
      cue.pitch = 0;
    }
    saveCues();
    const video = getVideo();
    if (video && !video.paused && soundingPad(video) === pad) applyChopSound(video, cue);
    render();
  }

  /** Which pad is being heard: the one-shot/hold chop, or the chop the playhead is in. */
  function soundingPad(video) {
    if (!video || video.paused) return null;
    if (state.playing) return state.playing.pad;
    const t = video.currentTime;
    let best = -1;
    let pad = null;
    for (const p of PADS) {
      const c = state.cues[p];
      if (c && c.t <= t + 0.001 && c.t > best) {
        best = c.t;
        pad = p;
      }
    }
    return pad;
  }

  function tick() {
    const video = getVideo();
    const play = state.playing;
    if (video && play) {
      const t = video.currentTime;
      if (t >= play.end) stop();
      else if (t < play.start - 0.3 || (isFinite(play.end) && t > play.end + 0.3)) {
        state.playing = null; // the user seeked somewhere else
        render();
      }
    }
    updateLive(video);
    requestAnimationFrame(tick);
  }

  // ---------------------------------------------------------------- drums

  async function toggleDrums() {
    engine.ensure();
    const seq = engine.seq;
    if (seq.playing) {
      seq.stop();
      render();
      return;
    }
    state.drumsLoading = true;
    render();
    try {
      await engine.kit.load();
    } catch (err) {
      console.warn('[Chop Pads] could not load drum samples:', err);
      state.drumsLoading = false;
      toast('DRUM KIT FAILED TO LOAD');
      render();
      return;
    }
    state.drumsLoading = false;
    syncDrumSettings();
    seq.start();
    render();
  }

  function syncDrumSettings() {
    if (!engine.ctx) return;
    const d = state.settings.drums;
    engine.seq.style = d.style;
    engine.seq.bpm = d.bpm;
    engine.seq.fills = d.fills;
    engine.drumBus.gain.setTargetAtTime(d.vol, engine.ctx.currentTime, 0.02);
  }

  function setDrum(key, value) {
    state.settings.drums[key] = value;
    saveSettings();
    syncDrumSettings();
    render();
  }

  function cycleStyle(dir) {
    const i = STYLE_ORDER.indexOf(state.settings.drums.style);
    const style = STYLE_ORDER[(i + dir + STYLE_ORDER.length) % STYLE_ORDER.length];
    state.settings.drums.style = style;
    state.settings.drums.bpm = STYLES[style].bpm;
    saveSettings();
    syncDrumSettings();
    render();
  }

  let taps = [];
  function tapTempo() {
    const now = performance.now();
    if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
    taps.push(now);
    if (taps.length > 5) taps.shift();
    if (taps.length < 2) return toast('TAP AGAIN');
    const avg = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    setDrum('bpm', clamp(Math.round(60000 / avg), 50, 200));
  }

  // ---------------------------------------------------------------- export
  /*
   * Records every chop to its own WAV (original speed and pitch, 24-bit) and
   * downloads them in one ZIP with a notes file. Recording happens in real time,
   * silently: the video plays each chop while its sound is captured.
   */
  const EXPORT_MAX_SECONDS = 16;
  const PRE_ROLL = 0.4;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function canReadAudio(video) {
    const src = video.currentSrc || '';
    return src.startsWith('blob:') || src.startsWith(location.origin);
  }

  function seekTo(video, t) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        video.removeEventListener('seeked', done);
        resolve();
      };
      const timer = setTimeout(done, 5000);
      video.addEventListener('seeked', done);
      lastOwnSeek = performance.now();
      video.currentTime = t;
    });
  }

  const adShowing = () => !!document.querySelector('#movie_player.ad-showing');

  /** Plays [start, end) and returns that stretch of audio, lined up to media time. */
  async function recordSegment(video, start, end, opts) {
    // The video keeps playing (silently) between chops: Firefox only lets a page
    // start playback right after a click, so we never pause until the end.
    await seekTo(video, Math.max(0, start - PRE_ROLL));
    if (video.paused) {
      try {
        await video.play();
      } catch {
        throw new Error('Firefox blocked playback, click EXPORT again');
      }
    }
    engine.startCapture(video);
    const deadline = performance.now() + ((end - start + PRE_ROLL) * 1000 + 10000);
    while (video.currentTime < end + 0.2 && !video.ended) {
      if (state.exporting?.cancel) break;
      if (adShowing()) throw new Error('An ad started playing');
      if (performance.now() > deadline) throw new Error('Playback stalled');
      await sleep(40);
    }
    const cap = engine.stopCapture();
    if (state.exporting?.cancel) return null;

    // Each mark is [samples recorded so far, video clock at that moment].
    const sr = cap.sampleRate;
    const offs = cap.marks
      .filter(([, t]) => t > start - PRE_ROLL + 0.15 && t <= end + 0.2)
      .map(([n, t]) => n - sr * t)
      .sort((a, b) => a - b);
    if (offs.length < 3) throw new Error('Could not line up the recording');
    const offset = offs[Math.floor(offs.length / 2)];
    // Firefox reports the video clock as what you hear, which trails the audio the
    // recorder receives by the output latency (measured: 19.6 ms vs 19.9 reported).
    const latency = /Firefox\//.test(navigator.userAgent) ? engine.ctx.outputLatency || 0 : 0;
    let s0 = Math.round(offset + sr * (start - latency));

    // Start exactly on the hit: snap to the sharpest attack within ±30 ms.
    if (opts.snap) s0 = snapToAttack(cap, s0, Math.round(sr * 0.03));

    const len = Math.max(1, Math.round(sr * (end - start)));
    const take = (ch) => {
      const out = new Float32Array(len);
      for (let i = 0; i < len; i++) out[i] = ch[s0 + i] ?? 0;
      const fadeIn = Math.min(48, len);
      const fadeOut = Math.min(Math.round(sr * 0.008), len);
      for (let i = 0; i < fadeIn; i++) out[i] *= i / fadeIn;
      for (let i = 0; i < fadeOut; i++) out[len - 1 - i] *= i / fadeOut;
      return out;
    };
    return { channels: [take(cap.left), take(cap.right)], sampleRate: sr };
  }

  function snapToAttack(cap, s0, radius) {
    const frame = 64;
    const energy = (i) => {
      let e = 0;
      for (let k = i; k < i + frame; k++) {
        const l = cap.left[k] ?? 0;
        const r = cap.right[k] ?? 0;
        e += l * l + r * r;
      }
      return e;
    };
    let best = s0;
    let bestRise = 0;
    const rises = [];
    for (let i = s0 - radius; i <= s0 + radius; i += frame / 4) {
      const rise = energy(i) - energy(i - frame);
      rises.push(Math.abs(rise));
      if (rise > bestRise) {
        bestRise = rise;
        best = i;
      }
    }
    rises.sort((a, b) => a - b);
    const typical = rises[Math.floor(rises.length / 2)] || 0;
    return bestRise > typical * 4 && bestRise > 1e-4 ? best : s0;
  }

  const safeName = (s) =>
    s.normalize('NFKC').replace(/ - YouTube$/, '').replace(/[^\p{L}\p{N} ()&'.,_-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'video';

  const fileTime = (t) => {
    const m = Math.floor(t / 60);
    return `${m}m${(t - m * 60).toFixed(2).padStart(5, '0')}s`;
  };

  async function exportChops(opts = { snap: true }) {
    const video = getVideo();
    if (state.exporting) {
      state.exporting.cancel = true;
      return;
    }
    const pads = PADS.filter((p) => state.cues[p]);
    if (!video || !pads.length) return toast('NO CHOPS TO EXPORT');
    if (!canReadAudio(video)) return toast('CAN’T RECORD THIS VIDEO');
    if (adShowing()) return toast('WAIT FOR THE AD TO END');

    const saved = { t: video.currentTime, paused: video.paused, rate: video.playbackRate, muted: video.muted, vol: video.volume, pp: video.preservesPitch };
    engine.ensure();
    engine.routeVideo(video);
    engine.setMonitor(false);
    // Start playback now, while we still have the click: later play() calls can be blocked.
    video.muted = false;
    video.playbackRate = 1;
    const started = video.paused ? video.play() : null;
    if (started && started.catch) started.catch(() => {});
    engine.seq.stop();
    clearTimeout(stopTimer);
    state.playing = null;
    state.exporting = { i: 0, n: pads.length, pad: null, cancel: false };
    render();

    const title = safeName(document.title);
    const files = [];
    const rows = [];
    let error = null;
    try {
      engine.setVideoPitch(0);
      video.volume = 1;
      for (const pad of pads) {
        const cue = state.cues[pad];
        const end = Math.min(nextCueAfter(cue.t), cue.t + EXPORT_MAX_SECONDS, isFinite(video.duration) ? video.duration : Infinity);
        state.exporting.i++;
        state.exporting.pad = pad;
        render();
        const seg = await recordSegment(video, cue.t, end, opts);
        if (!seg) break; // cancelled
        const name = `pad ${pad} - ${fileTime(cue.t)}.wav`;
        files.push({ name, data: wav24(seg.channels, seg.sampleRate) });
        rows.push(`${pad}    ${fmt(cue.t).padEnd(9)}  ${(end - cue.t).toFixed(2).padStart(6)}s   ${cue.speed.toFixed(2)}x   ${fmtPitch(cue.pitch).trim()} st   ${name}`);
      }
    } catch (err) {
      error = err;
      console.warn('[Chop Pads] export failed:', err);
    } finally {
      engine.setMonitor(true);
      video.pause();
      video.muted = saved.muted;
      video.volume = saved.vol;
      video.playbackRate = saved.rate;
      video.preservesPitch = saved.pp;
      await seekTo(video, saved.t);
      if (!saved.paused) video.play().catch(() => {});
    }

    const cancelled = state.exporting.cancel;
    state.exporting = null;
    render();
    if (error) return toast(`EXPORT FAILED: ${error.message.toUpperCase()}`);
    if (cancelled || !files.length) return toast('EXPORT CANCELLED');

    const d = state.settings.drums;
    const notes = [
      'Chop Pads export',
      '',
      `Video:    https://www.youtube.com/watch?v=${state.videoId}`,
      `Title:    ${title}`,
      `Exported: ${new Date().toLocaleString()}`,
      `Chop link (load these chops again): ${shareLink()}`,
      '',
      `Each WAV starts on its chop and runs to the next chop (at most ${EXPORT_MAX_SECONDS} s),`,
      'at the original speed and pitch, 24-bit, ' + `${files.length ? (engine.ctx.sampleRate / 1000).toFixed(1) : ''} kHz stereo.`,
      'The speed and pitch columns are what you set in Chop Pads, so you can redo them in your DAW.',
      '',
      'pad  start      length   speed   pitch  file',
      ...rows,
      '',
      `Drums in Chop Pads were set to ${STYLES[d.style].name} at ${d.bpm} BPM.`,
      '',
      'GarageBand: drag the WAVs from Finder onto an audio track (or below the tracks to make',
      'new ones), then arrange, cut and copy the regions on the grid.',
      '',
    ].join('\n');
    files.push({ name: 'chops.txt', data: new TextEncoder().encode(notes) });

    const bytes = zip(files);
    if (globalThis.ChopPads.debug?.keepExports) {
      globalThis.ChopPads.debug.lastExport = bytes; // test page: keep it, skip the download
      return toast(`EXPORTED ${files.length - 1} CHOPS`);
    }
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `Chop Pads - ${title}.zip`;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast(`EXPORTED ${files.length - 1} CHOPS`);
  }

  // ---------------------------------------------------------------- keyboard

  const active = () => state.settings.on && !!state.videoId;

  function consume(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onKeyDown(e) {
    if (!active() || isTyping(e) || e.ctrlKey || e.metaKey) return;
    if (state.exporting) {
      if (e.code === 'Escape') state.exporting.cancel = true;
      if (e.code === 'Escape' || padFromCode(e.code) || e.code === 'KeyB') consume(e);
      return;
    }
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
    if (e.shiftKey && !e.altKey && (e.code === 'ArrowUp' || e.code === 'ArrowDown') && state.selected != null) {
      consume(e);
      adjust('pitch', e.code === 'ArrowUp' ? 1 : -1);
      return;
    }
    if ((e.code === 'BracketLeft' || e.code === 'BracketRight') && !e.altKey && state.selected != null) {
      consume(e);
      const step = e.shiftKey ? 0.01 : 0.05;
      adjust('speed', e.code === 'BracketLeft' ? -step : step);
      return;
    }
    if (e.code === 'KeyB' && !e.shiftKey && !e.altKey) {
      consume(e);
      if (!e.repeat) toggleDrums();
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

  // Capture on window so we run before YouTube's own shortcuts.
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);

  // ---------------------------------------------------------------- UI

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; }
    .wrap {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483647;
      font: 10px/1.2 "Helvetica Neue", Helvetica, Arial, sans-serif;
      color: #3a372f; -webkit-font-smoothing: antialiased;
    }

    /* chassis */
    .unit {
      position: relative; width: 340px; padding: 12px 14px 13px;
      border-radius: 9px;
      background: linear-gradient(180deg, #d9d4c8 0%, #cdc7ba 55%, #c3bdaf 100%);
      box-shadow:
        inset 0 1px 0 rgba(255,255,255,.7),
        inset 0 -1px 0 rgba(0,0,0,.18),
        0 2px 0 #8b8578,
        0 14px 34px rgba(0,0,0,.5);
    }
    .screw {
      position: absolute; width: 7px; height: 7px; border-radius: 50%;
      background: radial-gradient(circle at 35% 30%, #f1eee7, #9d978a 70%);
      box-shadow: inset 0 0 0 .5px rgba(0,0,0,.35);
    }
    .screw::after {
      content: ""; position: absolute; left: 1px; right: 1px; top: 3px; height: 1px;
      background: rgba(60,56,48,.7); transform: rotate(35deg);
    }
    .s1 { left: 5px; top: 5px; } .s2 { right: 5px; top: 5px; }
    .s3 { left: 5px; bottom: 5px; } .s4 { right: 5px; bottom: 5px; }

    .top { display: flex; align-items: baseline; gap: 8px; margin: 0 4px 8px; }
    .brand { font-weight: 800; font-size: 12px; letter-spacing: .26em; color: #2e2b25; }
    .model { font-size: 8.5px; letter-spacing: .16em; color: #78726a; flex: 1; }

    /* LCD */
    .bezel { padding: 4px; border-radius: 4px; background: #2d2b27; box-shadow: 0 1px 0 rgba(255,255,255,.55); }
    .lcd {
      position: relative; padding: 6px 8px 5px; border-radius: 2px;
      background: #a3b17f;
      background-image:
        repeating-linear-gradient(0deg, rgba(0,0,0,.035) 0 1px, transparent 1px 3px),
        linear-gradient(180deg, #aebb8b, #97a573);
      box-shadow: inset 0 2px 5px rgba(0,0,0,.35);
      color: #1c2414;
      font: 11px/1.42 ui-monospace, "SF Mono", Menlo, Consolas, monospace;
      white-space: pre; overflow: hidden;
    }
    .lcd .row { display: flex; justify-content: space-between; }
    .lcd .dim { opacity: .38; }
    .lcd .beat { letter-spacing: 1px; }

    /* pads */
    .pads { display: grid; grid-template-columns: repeat(5, 1fr); gap: 7px; margin: 11px 0 4px; }
    .pad {
      position: relative; height: 50px; padding: 5px 6px; cursor: pointer;
      border: 0; border-radius: 5px; text-align: left;
      display: flex; flex-direction: column; justify-content: space-between;
      background: linear-gradient(180deg, #514e48, #3f3d39);
      box-shadow: inset 0 1px 0 rgba(255,255,255,.1), 0 2px 0 #24221f, 0 3px 5px rgba(0,0,0,.28);
      font: inherit; color: #bdb6a7;
      transition: transform .04s, box-shadow .04s, background .08s;
    }
    .pad:hover { background: linear-gradient(180deg, #57544e, #45433e); }
    .pad .n { font-weight: 800; font-size: 13px; line-height: 1; color: #a8a293; }
    .pad .t { font: 9px/1 ui-monospace, "SF Mono", Menlo, monospace; color: #8c8678; }
    .pad .led {
      position: absolute; top: 6px; right: 6px; width: 5px; height: 5px; border-radius: 50%;
      background: #4b3218; box-shadow: inset 0 0 1px rgba(0,0,0,.6);
    }
    .pad.set .n { color: #ece6d8; }
    .pad.set .t { color: #c9c2b2; }
    .pad.set .led { background: #ffb13d; box-shadow: 0 0 5px 1px rgba(255,170,50,.65); }
    .pad .mod { min-height: 8px; font: 8px/1 ui-monospace, Menlo, monospace; color: #ffb13d; white-space: nowrap; }
    .pad.sel { box-shadow: inset 0 0 0 1.5px #e8dcc0, 0 2px 0 #24221f, 0 3px 5px rgba(0,0,0,.28); }
    .pad.live {
      background: radial-gradient(ellipse at 50% 70%, rgba(255,176,72,.55), rgba(255,176,72,0) 72%),
                  linear-gradient(180deg, #5d564b, #4a453d);
    }
    .pad.hit { transform: translateY(2px); box-shadow: inset 0 1px 0 rgba(255,255,255,.06), 0 0 0 #24221f, 0 1px 2px rgba(0,0,0,.3); }

    /* controls */
    .sect { display: flex; align-items: center; gap: 6px; margin: 10px 2px 5px; }
    .sect span { font-size: 8px; font-weight: 700; letter-spacing: .2em; color: #6f695f; }
    .sect::after { content: ""; flex: 1; height: 1px; background: linear-gradient(90deg, rgba(0,0,0,.18), rgba(0,0,0,0)); }
    .row { display: flex; gap: 5px; align-items: flex-end; }
    .grp { display: flex; flex-direction: column; gap: 3px; align-items: center; }
    .grp > label { font-size: 7.5px; font-weight: 700; letter-spacing: .16em; color: #6f695f; }
    .pair { display: flex; gap: 2px; }
    .spacer { flex: 1; }

    .key {
      height: 21px; min-width: 24px; padding: 0 6px; cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; gap: 4px;
      border: 1px solid #958f82; border-radius: 3px;
      background: linear-gradient(180deg, #f3f0e9, #ddd8cc);
      box-shadow: 0 1px 0 #857f72, inset 0 1px 0 #fff;
      font: 700 8.5px/1 "Helvetica Neue", Helvetica, Arial, sans-serif; letter-spacing: .08em; color: #3a372f;
    }
    .key:hover { background: linear-gradient(180deg, #f7f5ef, #e3dfd4); }
    .key:active, .key.down { transform: translateY(1px); box-shadow: 0 0 0 #857f72, inset 0 1px 2px rgba(0,0,0,.15); }
    .key.dark { background: linear-gradient(180deg, #4d4a44, #3b3935); border-color: #2a2825; color: #e6e0d2; box-shadow: 0 1px 0 #1e1c1a, inset 0 1px 0 rgba(255,255,255,.12); }
    .key.dark:hover { background: linear-gradient(180deg, #57534c, #43403b); }
    .key:focus-visible, .fader:focus-visible { outline: 2px solid #c9771a; outline-offset: 1px; }
    .key .lamp { width: 5px; height: 5px; border-radius: 50%; background: #5a2a20; box-shadow: inset 0 0 1px rgba(0,0,0,.6); }
    .key .lamp.on { background: #ff4b33; box-shadow: 0 0 4px 1px rgba(255,75,51,.7); }
    .key .lamp.green.on { background: #6bff5a; box-shadow: 0 0 4px 1px rgba(90,255,80,.6); }
    .key .lamp.amber.on { background: #ffb13d; box-shadow: 0 0 4px 1px rgba(255,170,50,.65); }

    .fader { -webkit-appearance: none; appearance: none; width: 64px; height: 21px; background: transparent; cursor: pointer; }
    .fader::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: #2d2b27; box-shadow: 0 1px 0 rgba(255,255,255,.5); }
    .fader::-moz-range-track { height: 4px; border-radius: 2px; background: #2d2b27; box-shadow: 0 1px 0 rgba(255,255,255,.5); }
    .fader::-webkit-slider-thumb { -webkit-appearance: none; width: 10px; height: 18px; margin-top: -7px; border-radius: 2px; border: 1px solid #6e695f; background: linear-gradient(180deg, #f3f0e9 0 45%, #3a372f 45% 55%, #ddd8cc 55%); }
    .fader::-moz-range-thumb { width: 10px; height: 18px; border-radius: 2px; border: 1px solid #6e695f; background: linear-gradient(180deg, #f3f0e9 0 45%, #3a372f 45% 55%, #ddd8cc 55%); }

    .foot { margin-top: 9px; font-size: 8px; letter-spacing: .05em; color: #6f695f; line-height: 1.5; }
    .foot b { color: #3a372f; }

    /* off state */
    .pill {
      display: inline-flex; align-items: center; gap: 7px; padding: 7px 11px; cursor: pointer;
      border: 1px solid #958f82; border-radius: 5px;
      background: linear-gradient(180deg, #d9d4c8, #c3bdaf);
      box-shadow: inset 0 1px 0 rgba(255,255,255,.7), 0 2px 0 #8b8578, 0 6px 16px rgba(0,0,0,.4);
      font: 800 9.5px/1 "Helvetica Neue", Helvetica, Arial, sans-serif; letter-spacing: .24em; color: #2e2b25;
    }
    .pill .lamp { width: 6px; height: 6px; border-radius: 50%; background: #5a2a20; }

    .toast {
      position: absolute; right: 0; bottom: calc(100% + 8px); white-space: nowrap;
      padding: 5px 8px; border-radius: 3px; background: #2d2b27; color: #c8d6a2;
      font: 10px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: .06em;
      opacity: 0; transition: opacity .18s; pointer-events: none;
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
    for (const c of children) if (c != null) node.append(c);
    return node;
  }

  const key = (act, label, title, extra = {}) =>
    el('button', { class: `key ${extra.class || ''}`.trim(), 'data-act': act, title, type: 'button' }, [
      extra.lamp ? el('span', { class: `lamp ${extra.lamp}`, 'data-lamp': act }) : null,
      label,
    ]);

  const group = (label, children) => el('div', { class: 'grp' }, [el('div', { class: 'pair' }, children), el('label', { text: label })]);

  function buildUI() {
    host = document.createElement('chop-pads');
    root = host.attachShadow({ mode: 'open' });
    root.append(el('style', { text: CSS }));

    const pads = PADS.map((p) =>
      el('button', { class: 'pad', 'data-pad': p, type: 'button' }, [
        el('span', { class: 'n', text: p }),
        el('span', { class: 'mod', text: '' }),
        el('span', { class: 't', text: '' }),
        el('span', { class: 'led' }),
      ])
    );

    const lcd = el('div', { class: 'lcd' }, [
      el('div', { class: 'row' }, [el('span', { 'data-lcd': 'l1' }), el('span', { 'data-lcd': 'r1' })]),
      el('div', { class: 'row' }, [el('span', { 'data-lcd': 'l2' }), el('span', { 'data-lcd': 'r2' })]),
      el('div', { class: 'row' }, [el('span', { 'data-lcd': 'l3' }), el('span', { class: 'beat', 'data-lcd': 'r3' })]),
    ]);

    const vol = el('input', { class: 'fader', type: 'range', min: '0', max: '1.2', step: '0.01', title: 'Drum volume' });

    const unit = el('div', { class: 'unit' }, [
      el('span', { class: 'screw s1' }), el('span', { class: 'screw s2' }),
      el('span', { class: 'screw s3' }), el('span', { class: 'screw s4' }),
      el('div', { class: 'top' }, [
        el('span', { class: 'brand', text: 'CHOP PADS' }),
        el('span', { class: 'model', text: 'CP-10 · SAMPLE CHOPPER' }),
        key('off', 'OFF', 'Turn the pads off (YouTube keys work again)'),
      ]),
      el('div', { class: 'bezel' }, [lcd]),
      el('div', { class: 'pads' }, pads),

      el('div', { class: 'sect' }, [el('span', { text: 'CHOP' })]),
      el('div', { class: 'row' }, [
        group('SPEED', [key('spd-', '−', 'Slower  ( [ )'), key('spd+', '+', 'Faster  ( ] )')]),
        group('PITCH', [key('pit-', '−', 'Pitch down a semitone  (Shift+↓)'), key('pit+', '+', 'Pitch up a semitone  (Shift+↑)')]),
        group('RESET', [key('reset', '0', 'Reset this chop to normal speed and pitch')]),
        el('div', { class: 'spacer' }),
        group('MODE', [key('mode', 'MODE', 'One-shot → Hold → Jump')]),
        group('TAPE', [key('tape', '', 'Tape: speed also changes pitch, like a record', { lamp: 'amber' })]),
      ]),

      el('div', { class: 'sect' }, [el('span', { text: 'DRUMS' })]),
      el('div', { class: 'row' }, [
        group('PLAY', [key('drums', '', 'Start / stop the drums  (B)', { class: 'dark', lamp: 'green' })]),
        group('STYLE', [key('style-', '◀', 'Previous style'), key('style+', '▶', 'Next style')]),
        group('BPM', [key('bpm-', '−', 'Slower'), key('bpm+', '+', 'Faster'), key('tap', 'TAP', 'Tap the tempo')]),
        group('FILL', [key('fills', '', 'Drum fill every 4 bars', { lamp: 'amber' })]),
        el('div', { class: 'spacer' }),
        el('div', { class: 'grp' }, [vol, el('label', { text: 'LEVEL' })]),
      ]),

      el('div', { class: 'sect' }, [el('span', { text: 'SET' })]),
      el('div', { class: 'row' }, [
        key('copy', 'COPY LINK', 'Copy a link that loads these chops'),
        key('paste', 'PASTE', 'Load chops from a link or list'),
        key('export', 'EXPORT WAV', 'Record every chop to its own WAV file (for GarageBand etc.)', { class: 'dark' }),
        el('div', { class: 'spacer' }),
        key('clear', 'CLEAR ALL', 'Remove every chop on this video'),
      ]),
      el('div', { class: 'foot' }, [
        el('div', {}, [el('b', { text: '0–9' }), ' PLAY   ', el('b', { text: 'SHIFT+0–9' }), ' SET   ', el('b', { text: 'SHIFT+← →' }), ' NUDGE']),
        el('div', {}, [el('b', { text: 'SHIFT+↑ ↓' }), ' PITCH   ', el('b', { text: '[ ]' }), ' SPEED   ', el('b', { text: 'B' }), ' DRUMS   ', el('b', { text: 'RIGHT-CLICK' }), ' CLEAR']),
      ]),
    ]);

    const pill = el('button', { class: 'pill', 'data-act': 'on', title: 'Turn Chop Pads on', type: 'button' }, [
      el('span', { class: 'lamp' }),
      'CHOP PADS',
    ]);
    const toastEl = el('div', { class: 'toast' });
    const wrap = el('div', { class: 'wrap' }, [unit, pill, toastEl]);
    root.append(wrap);

    const lcdField = {};
    for (const n of lcd.querySelectorAll('[data-lcd]')) lcdField[n.dataset.lcd] = n;
    const lamps = {};
    for (const n of unit.querySelectorAll('[data-lamp]')) lamps[n.dataset.lamp] = n;
    ui = { wrap, unit, pill, pads, toastEl, lcd: lcdField, lamps, vol };

    for (const b of pads) {
      const pad = b.dataset.pad;
      b.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || state.exporting) return;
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

    // Keys on the panel shouldn't steal focus, or 0-9 would stop reaching us.
    unit.addEventListener('mousedown', (e) => {
      if (e.target.closest('.key')) e.preventDefault();
    });
    vol.addEventListener('input', () => setDrum('vol', parseFloat(vol.value)));
    vol.addEventListener('change', () => vol.blur());

    wrap.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act) onAction(act);
    });

    mountHost();
  }

  function onAction(act) {
    const d = state.settings.drums;
    if (state.exporting && act !== 'export') return toast('EXPORTING — ESC TO CANCEL');
    switch (act) {
      case 'off': return setOn(false);
      case 'on': return setOn(true);
      case 'spd-': return adjust('speed', -0.05);
      case 'spd+': return adjust('speed', 0.05);
      case 'pit-': return adjust('pitch', -1);
      case 'pit+': return adjust('pitch', 1);
      case 'reset': return adjust('reset');
      case 'mode': {
        state.settings.mode = MODES[(MODES.indexOf(state.settings.mode) + 1) % MODES.length];
        saveSettings();
        return render();
      }
      case 'tape': {
        state.settings.tape = !state.settings.tape;
        saveSettings();
        const video = getVideo();
        if (video) video.preservesPitch = !state.settings.tape;
        return render();
      }
      case 'drums': return toggleDrums();
      case 'style-': return cycleStyle(-1);
      case 'style+': return cycleStyle(1);
      case 'bpm-': return setDrum('bpm', clamp(d.bpm - 1, 50, 200));
      case 'bpm+': return setDrum('bpm', clamp(d.bpm + 1, 50, 200));
      case 'tap': return tapTempo();
      case 'fills': return setDrum('fills', !d.fills);
      case 'export': return exportChops();
      case 'copy':
        if (!Object.keys(state.cues).length) return toast('NO CHOPS YET');
        return copyText(shareLink());
      case 'paste': {
        const text = window.prompt('Paste a Chop Pads link or chop list (e.g. 1:12.5,2:30:1.1:-2):');
        if (text == null) return;
        const cues = decodeCues(text);
        const n = Object.keys(cues).length;
        if (!n) return toast('NO CHOPS IN THAT TEXT');
        state.cues = cues;
        saveCues();
        render();
        return toast(`LOADED ${n} CHOPS`);
      }
      case 'clear': {
        if (!Object.keys(state.cues).length) return;
        if (!window.confirm('Clear all chops for this video?')) return;
        state.cues = {};
        state.selected = null;
        state.playing = null;
        saveCues();
        return render();
      }
    }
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
    toastTimer = setTimeout(() => ui.toastEl.classList.remove('show'), 1500);
  }

  function flash(pad) {
    const b = ui?.pads[PADS.indexOf(pad)];
    if (!b) return;
    b.classList.add('hit');
    setTimeout(() => b.classList.remove('hit'), 90);
  }

  // Per-frame bits: the lit pad and the beat counter.
  let lastLive;
  let lastBeat;
  function updateLive(video) {
    if (!ui || !active()) return;
    const live = soundingPad(video);
    if (live !== lastLive) {
      lastLive = live;
      ui.pads.forEach((b) => b.classList.toggle('live', b.dataset.pad === live));
    }
    const seq = engine.seq;
    const step = seq?.playing ? seq.currentStep() : -1;
    const beatText = step < 0 ? '' : [0, 1, 2, 3].map((b) => (Math.floor(step / 4) === b ? '■' : '□')).join('');
    if (beatText !== lastBeat) {
      lastBeat = beatText;
      ui.lcd.r3.textContent = beatText;
    }
  }

  function render() {
    if (!ui) return;
    host.style.display = state.videoId ? '' : 'none';
    ui.unit.style.display = state.settings.on ? '' : 'none';
    ui.pill.style.display = state.settings.on ? 'none' : '';

    ui.pads.forEach((b) => {
      const p = b.dataset.pad;
      const c = state.cues[p];
      b.classList.toggle('set', !!c);
      b.classList.toggle('sel', p === state.selected);
      b.querySelector('.t').textContent = c ? fmt(c.t) : '';
      const mods = c ? [c.speed !== 1 ? `${c.speed}x` : '', c.pitch ? fmtPitch(c.pitch).trim() : ''].filter(Boolean).join(' ') : '';
      b.querySelector('.mod').textContent = mods;
      b.title = c
        ? `Chop ${p} at ${fmt(c.t)} — click to play, Shift+click to move, right-click to clear`
        : `Empty — press ${p} or click to chop at the current time`;
    });

    // LCD
    const sel = state.selected;
    const c = state.cues[sel];
    const L = ui.lcd;
    const ex = state.exporting;
    if (ex) {
      const filled = Math.round((ex.i / ex.n) * 12);
      L.l1.textContent = `EXPORT ${ex.i}/${ex.n}  PAD ${ex.pad ?? '-'}`;
      L.l2.textContent = `${'▓'.repeat(filled)}${'░'.repeat(12 - filled)}  ESC=STOP`;
    } else if (c) {
      L.l1.textContent = `PAD ${sel}  ${fmt(c.t)}`;
      L.l2.textContent = `SPD ${fmtSpeed(c.speed)}  PIT ${fmtPitch(c.pitch)}st`;
    } else {
      const n = Object.keys(state.cues).length;
      L.l1.textContent = n ? `${n} CHOP${n > 1 ? 'S' : ''} SET` : 'PRESS 0-9 TO CHOP';
      L.l2.textContent = n ? 'PRESS A PAD TO EDIT' : 'SHIFT+0-9 MOVES A CHOP';
    }
    L.r1.textContent = MODE_LABEL[state.settings.mode];
    L.r2.textContent = state.settings.tape ? 'TAPE' : '';
    const d = state.settings.drums;
    const playing = engine.seq?.playing;
    L.l3.textContent = state.drumsLoading
      ? 'LOADING KIT…'
      : `${playing ? '▶' : '■'} ${STYLES[d.style].name.padEnd(9)} ${String(d.bpm).padStart(3)}BPM`;
    L.l3.classList.toggle('dim', !playing && !state.drumsLoading);

    ui.lamps.tape?.classList.toggle('on', state.settings.tape);
    ui.lamps.drums?.classList.toggle('on', !!playing);
    ui.lamps.fills?.classList.toggle('on', d.fills);
    ui.vol.value = String(d.vol);
    const exportKey = ui.unit.querySelector('[data-act="export"]');
    if (exportKey) exportKey.lastChild.textContent = ex ? 'CANCEL' : 'EXPORT WAV';

    lastLive = undefined;
    lastBeat = undefined;
    renderMarkers();
  }

  // Chop markers on YouTube's progress bar.
  let markerLayer;
  function renderMarkers() {
    const bar = document.querySelector('#movie_player .ytp-progress-bar');
    const video = getVideo();
    if (!bar || !video) return;
    if (!markerLayer || !bar.contains(markerLayer)) {
      markerLayer = document.createElement('div');
      markerLayer.className = 'chop-pads-markers';
      Object.assign(markerLayer.style, { position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '40' });
      bar.append(markerLayer);
    }
    markerLayer.replaceChildren();
    const dur = video.duration;
    if (!active() || !isFinite(dur) || dur <= 0) return;
    for (const p of PADS) {
      const c = state.cues[p];
      if (!c) continue;
      const m = document.createElement('div');
      const color = p === state.selected ? '#fff2d6' : '#ffb13d';
      Object.assign(m.style, {
        position: 'absolute', left: `${(c.t / dur) * 100}%`, top: '-3px', bottom: '-3px',
        width: '2px', background: color, transform: 'translateX(-1px)', boxShadow: '0 0 2px rgba(0,0,0,.6)',
      });
      const label = document.createElement('span');
      label.textContent = p;
      Object.assign(label.style, {
        position: 'absolute', bottom: '100%', left: '50%', transform: 'translateX(-50%)',
        font: '700 10px ui-monospace, Menlo, monospace', color, textShadow: '0 0 3px #000',
      });
      m.append(label);
      markerLayer.append(m);
    }
  }

  // ---------------------------------------------------------------- state changes

  function setOn(on) {
    state.settings.on = on;
    if (!on) {
      state.playing = null;
      engine.seq?.stop();
    }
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

    // Shared link: https://www.youtube.com/watch?v=ID#chops=1:12.5,2:30:1.1:-2
    if (id && /chops=/.test(location.hash)) {
      const shared = decodeCues(location.hash);
      const n = Object.keys(shared).length;
      if (n && (!Object.keys(cues).length || window.confirm(`Load ${n} shared chops? This replaces your chops for this video.`))) {
        state.cues = shared;
        saveCues();
        toast(`LOADED ${n} SHARED CHOPS`);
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
  document.addEventListener('loadedmetadata', (e) => e.target === getVideo() && renderMarkers(), true);
  document.addEventListener(
    'pause',
    (e) => {
      if (e.target === getVideo()) state.playing = null;
    },
    true
  );
  document.addEventListener(
    'seeked',
    (e) => {
      const video = getVideo();
      if (e.target !== video || performance.now() - lastOwnSeek < 1500) return;
      state.playing = null;
      restoreNormalSound(video);
    },
    true
  );

  // Messages from the toolbar popup / keyboard command.
  api.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'toggle') setOn(!state.settings.on);
    if (msg?.type === 'toggle' || msg?.type === 'status') {
      return Promise.resolve({ on: state.settings.on, videoId: state.videoId, chops: Object.keys(state.cues).length });
    }
  });

  // Settings can change from another tab.
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) {
      const s = changes.settings.newValue;
      state.settings = { ...state.settings, ...s, drums: { ...state.settings.drums, ...(s.drums || {}) } };
      syncDrumSettings();
      render();
    }
  });

  // ---------------------------------------------------------------- start

  // Handle for the local test page (content-script globals aren't visible to YouTube).
  globalThis.ChopPads.debug = { engine, state, exportChops, render };

  (async () => {
    await loadSettings();
    buildUI();
    await onLocationChange();
    render();
    requestAnimationFrame(tick);
  })();
})();
