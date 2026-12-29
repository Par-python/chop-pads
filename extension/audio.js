/*
 * Chop Pads — audio: pitch shifter for the video, sampled drum kit, sequencer.
 *
 * Nothing here touches the page's audio until it's first needed (a pitched chop
 * or the drums), and only from a key press or click, so autoplay rules are met.
 */
(() => {
  'use strict';
  const NS = (globalThis.ChopPads = globalThis.ChopPads || {});

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const rand = (spread) => (Math.random() * 2 - 1) * spread;

  function bufferFrom(ctx, channels) {
    const buf = ctx.createBuffer(channels.length, channels[0].length, ctx.sampleRate);
    channels.forEach((data, i) => buf.copyToChannel(data, i));
    return buf;
  }

  // ------------------------------------------------------------ pitch shifter
  /*
   * Two delay lines whose delay time sweeps steadily (a sawtooth), offset by
   * half a cycle and crossfaded with sin²/cos² windows. A delay that shrinks
   * plays faster (pitch up), one that grows plays slower (pitch down), and the
   * crossfade hides each line's jump back. Built only from native nodes, so it
   * runs off the main thread with ~window/2 of latency.
   */
  class PitchShifter {
    constructor(ctx, windowSec = 0.07) {
      this.ctx = ctx;
      this.W = windowSec;
      this.input = ctx.createGain();
      this.output = ctx.createGain();
      const len = ctx.sampleRate; // one second per cycle at playbackRate 1
      const ramp = new Float32Array(len);
      const fade = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        const p = i / len;
        ramp[i] = p;
        fade[i] = Math.sin(Math.PI * p) ** 2;
      }
      const rampBuf = bufferFrom(ctx, [ramp]);
      const fadeBuf = bufferFrom(ctx, [fade]);
      const start = ctx.currentTime + 0.02;
      this.lines = [0, 0.5].map((phase) => {
        const delay = ctx.createDelay(windowSec + 0.02);
        const vca = ctx.createGain();
        vca.gain.value = 0;
        const depth = ctx.createGain();
        const rampSrc = ctx.createBufferSource();
        rampSrc.buffer = rampBuf;
        rampSrc.loop = true;
        const fadeSrc = ctx.createBufferSource();
        fadeSrc.buffer = fadeBuf;
        fadeSrc.loop = true;
        rampSrc.connect(depth).connect(delay.delayTime);
        fadeSrc.connect(vca.gain);
        this.input.connect(delay).connect(vca).connect(this.output);
        rampSrc.start(start, phase);
        fadeSrc.start(start, phase);
        return { delay, depth, rampSrc, fadeSrc };
      });
      this.setPitch(0);
    }

    setPitch(semitones, when = this.ctx.currentTime) {
      const ratio = 2 ** (semitones / 12);
      const slope = 1 - ratio; // how fast the delay must grow (s per s)
      const rate = Math.max(1e-4, Math.abs(slope) / this.W);
      for (const l of this.lines) {
        l.rampSrc.playbackRate.setValueAtTime(rate, when);
        l.fadeSrc.playbackRate.setValueAtTime(rate, when);
        // Pitch down: delay grows 0 → W. Pitch up: delay shrinks W → 0.
        l.depth.gain.setValueAtTime(slope > 0 ? this.W : -this.W, when);
        l.delay.delayTime.setValueAtTime(slope > 0 ? 0 : this.W, when);
      }
    }
  }

  // ------------------------------------------------------------ drum kit
  const VOICES = {
    kick: { gain: 1.0, pan: 0 },
    snare: { gain: 0.8, pan: 0.04 },
    stick: { gain: 0.7, pan: 0.04 },
    hat: { gain: 0.42, pan: -0.28 },
    hatopen: { gain: 0.36, pan: -0.28 },
    ride: { gain: 0.4, pan: 0.32 },
    crash: { gain: 0.42, pan: -0.22 },
    tom1: { gain: 0.7, pan: -0.12 },
    tom2: { gain: 0.72, pan: 0.12 },
    tom3: { gain: 0.8, pan: 0.3 },
  };
  const LAYERS = 5; // velocity layers per voice, 1 = softest

  class DrumKit {
    constructor(ctx, out, urlFor) {
      this.ctx = ctx;
      this.out = out;
      this.urlFor = urlFor;
      this.buffers = {};
      this.ready = null;
      this.openHat = null;
    }

    load() {
      if (this.ready) return this.ready;
      const jobs = [];
      for (const voice of Object.keys(VOICES)) {
        this.buffers[voice] = new Array(LAYERS);
        for (let i = 1; i <= LAYERS; i++) {
          jobs.push(
            fetch(this.urlFor(`drums/${voice}-${i}.ogg`))
              .then((r) => r.arrayBuffer())
              .then((ab) => this.ctx.decodeAudioData(ab))
              .then((buf) => (this.buffers[voice][i - 1] = buf))
          );
        }
      }
      this.ready = Promise.all(jobs).catch((err) => {
        this.ready = null;
        throw err;
      });
      return this.ready;
    }

    hit(voice, vel, time) {
      const layers = this.buffers[voice];
      const spec = VOICES[voice];
      if (!layers || !spec) return;
      // Pick the velocity layer, sometimes borrowing a neighbour so repeats differ.
      const idx = clamp(Math.round(vel * (LAYERS - 1) + rand(0.65)), 0, LAYERS - 1);
      const buffer = layers[idx] || layers.find(Boolean);
      if (!buffer) return;
      const ctx = this.ctx;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = 2 ** (rand(0.08) / 12); // ±8 cents, like a real drum's tuning wobble
      const g = ctx.createGain();
      g.gain.value = spec.gain * (0.6 + 0.4 * vel);
      const pan = ctx.createStereoPanner();
      pan.pan.value = spec.pan;
      src.connect(g).connect(pan).connect(this.out);
      const t = Math.max(time, ctx.currentTime);
      src.start(t);
      // A closed hat (or another open one) chokes a ringing open hat.
      if ((voice === 'hat' || voice === 'hatopen') && this.openHat) {
        this.openHat.gain.setTargetAtTime(0, t, 0.018);
        this.openHat = null;
      }
      if (voice === 'hatopen') this.openHat = g;
    }
  }

  // ------------------------------------------------------------ sequencer
  class Sequencer {
    constructor(engine) {
      this.engine = engine;
      this.style = 'boombap';
      this.bpm = 90;
      this.fills = true;
      this.playing = false;
      this.timer = null;
      this.marks = []; // [{ time, step }] so the UI can show the beat
      this.fillCache = new Map();
    }

    get ctx() {
      return this.engine.ctx;
    }

    start() {
      if (this.playing) return;
      this.playing = true;
      this.step = 0;
      this.bar = 0;
      this.crashNext = true;
      this.fillCache.clear();
      this.nextTime = this.ctx.currentTime + 0.08;
      this.pump();
      this.timer = setInterval(() => this.pump(), 25);
    }

    stop() {
      this.playing = false;
      clearInterval(this.timer);
      this.timer = null;
      this.marks = [];
    }

    barPattern(bar) {
      const style = NS.patterns.STYLES[this.style];
      const groove = style.bars[bar % style.bars.length];
      if (!this.fills || bar % 4 !== 3) return groove;
      if (!this.fillCache.has(bar)) {
        this.fillCache.clear();
        this.fillCache.set(bar, NS.patterns.makeFill(groove, Math.random() < 0.55 ? 0 : 1));
      }
      return this.fillCache.get(bar);
    }

    pump() {
      if (!this.playing) return;
      const horizon = this.ctx.currentTime + 0.14;
      while (this.nextTime < horizon) {
        this.scheduleStep(this.step, this.bar, this.nextTime);
        this.nextTime += 60 / this.bpm / 4;
        this.step = (this.step + 1) % 16;
        if (this.step === 0) this.bar++;
      }
      const now = this.ctx.currentTime;
      while (this.marks.length > 1 && this.marks[1].time <= now) this.marks.shift();
    }

    scheduleStep(step, bar, t) {
      const style = NS.patterns.STYLES[this.style];
      const { VELOCITY } = NS.patterns;
      const sixteenth = 60 / this.bpm / 4;
      let swing = 0;
      const amount = ((style.swing - 50) / 50) * (style.swingGrid === 8 ? 2 * sixteenth : sixteenth);
      if (style.swingGrid === 8 ? step % 4 === 2 : step % 2 === 1) swing = amount;
      const at = t + swing;
      const pattern = this.barPattern(bar);
      const kit = this.engine.kit;

      if (step === 0 && this.crashNext) {
        kit.hit('crash', 0.85 + rand(0.08), at + rand(0.002));
        this.crashNext = false;
      }
      if (step === 0 && this.fills && bar % 4 === 0 && bar > 0) {
        kit.hit('crash', 0.8 + rand(0.1), at + rand(0.002));
      }
      for (const [voice, row] of Object.entries(pattern)) {
        const vel = VELOCITY[row[step]];
        if (!vel) continue;
        // Humanise: small timing drift (tighter on kick) and velocity wobble.
        const drift = voice === 'kick' ? rand(0.003) : rand(0.007);
        const late = voice === 'snare' || voice === 'stick' ? style.late / 1000 : 0;
        kit.hit(voice, clamp(vel + rand(0.07), 0.05, 1), at + drift + late);
      }
      this.marks.push({ time: t, step });
    }

    /** Step (0-15) that is sounding right now, or -1. */
    currentStep() {
      const now = this.ctx.currentTime;
      let cur = -1;
      for (const m of this.marks) if (m.time <= now) cur = m.step;
      return cur;
    }
  }

  // ------------------------------------------------------------ engine
  class Engine {
    constructor(urlFor) {
      this.urlFor = urlFor;
      this.ctx = null;
      this.routed = null; // the <video> currently running through the pitch shifter
      this.pitch = 0;
    }

    ensure() {
      if (!this.ctx) {
        const ctx = new AudioContext({ latencyHint: 'interactive' });
        this.ctx = ctx;
        this.master = ctx.createGain();
        this.master.connect(ctx.destination);

        // Drums: bus → gentle glue compressor → master, plus a small room.
        this.drumBus = ctx.createGain();
        this.drumBus.gain.value = 0.8;
        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -16;
        comp.ratio.value = 3;
        comp.attack.value = 0.006;
        comp.release.value = 0.14;
        comp.knee.value = 8;
        const kitIn = ctx.createGain();
        kitIn.connect(comp).connect(this.drumBus).connect(this.master);
        const room = ctx.createConvolver();
        room.buffer = this.makeRoom(0.7);
        const roomSend = ctx.createGain();
        roomSend.gain.value = 0.16;
        kitIn.connect(roomSend).connect(room).connect(this.drumBus);
        this.kit = new DrumKit(ctx, kitIn, this.urlFor);
        this.seq = new Sequencer(this);
      }
      if (this.ctx.state === 'suspended') this.ctx.resume();
      return this.ctx;
    }

    makeRoom(seconds) {
      const ctx = this.ctx;
      const len = Math.round(ctx.sampleRate * seconds);
      const chans = [new Float32Array(len), new Float32Array(len)];
      for (const ch of chans) {
        let lp = 0;
        for (let i = 0; i < len; i++) {
          const t = i / ctx.sampleRate;
          lp += 0.35 * (Math.random() * 2 - 1 - lp); // darken the noise a little
          ch[i] = lp * Math.exp(-t / (seconds / 5)) * (i < 60 ? i / 60 : 1);
        }
      }
      return bufferFrom(ctx, chans);
    }

    /** Sends the video's sound through the pitch shifter (once per element). */
    routeVideo(video) {
      if (this.routed === video) return true;
      this.ensure();
      const ctx = this.ctx;
      if (!this.shifter) {
        this.shifter = new PitchShifter(ctx);
        this.dry = ctx.createGain();
        this.wet = ctx.createGain();
        this.wet.gain.value = 0;
        this.dry.connect(this.master);
        this.shifter.output.connect(this.wet).connect(this.master);
      }
      const source = ctx.createMediaElementSource(video);
      source.connect(this.dry);
      source.connect(this.shifter.input);
      this.source = source;
      this.routed = video;
      if (this.tap) source.connect(this.tap);
      return true;
    }

    /** Mute / unmute what reaches the speakers (exports record silently). */
    setMonitor(on) {
      this.master.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.01);
    }

    /*
     * Recording the raw video sound (before pitch shifting). Each block also
     * stores the video's clock, so a recording can be lined up with media time.
     */
    startCapture(video) {
      this.routeVideo(video);
      const ctx = this.ctx;
      if (!this.tap) {
        const tap = ctx.createScriptProcessor(4096, 2, 2);
        tap.channelCount = 2;
        tap.channelCountMode = 'explicit';
        const sink = ctx.createGain();
        sink.gain.value = 0;
        tap.connect(sink).connect(ctx.destination);
        tap.onaudioprocess = (e) => {
          const cap = this.capture;
          if (!cap) return;
          const ib = e.inputBuffer;
          cap.left.push(ib.getChannelData(0).slice());
          cap.right.push((ib.numberOfChannels > 1 ? ib.getChannelData(1) : ib.getChannelData(0)).slice());
          cap.samples += ib.length;
          const v = this.routed;
          if (v && !v.paused && !v.seeking) cap.marks.push([cap.samples, v.currentTime]);
        };
        this.source.connect(tap);
        this.tap = tap;
      }
      this.capture = { left: [], right: [], marks: [], samples: 0 };
    }

    stopCapture() {
      const cap = this.capture;
      this.capture = null;
      if (!cap) return null;
      const join = (chunks) => {
        const out = new Float32Array(cap.samples);
        let o = 0;
        for (const c of chunks) {
          out.set(c, o);
          o += c.length;
        }
        return out;
      };
      return { left: join(cap.left), right: join(cap.right), marks: cap.marks, sampleRate: this.ctx.sampleRate };
    }

    setVideoPitch(semitones) {
      if (!this.routed) return;
      const t = this.ctx.currentTime;
      this.pitch = semitones;
      if (semitones !== 0) this.shifter.setPitch(semitones, t);
      this.dry.gain.setTargetAtTime(semitones === 0 ? 1 : 0, t, 0.004);
      this.wet.gain.setTargetAtTime(semitones === 0 ? 0 : 1, t, 0.004);
    }
  }

  NS.audio = { Engine, PitchShifter, DrumKit, Sequencer, VOICES };
})();
