// Zero-asset Web Audio synthesizer for the pack-opening ceremony.
//
// - AudioContext is created lazily on the first play*/unlock() call (which the UI
//   triggers from a user gesture) and resumed if the browser left it suspended.
// - Every public method is a safe no-op when Web Audio is missing (Node, old
//   browsers) or autoplay is blocked: nothing here ever throws.

const MUTE_KEY = 'acg-pixel-cards-muted';

/** Rarity -> index (N..UR). Unknown values fall back to N. */
export function rarityIndex(rarity) {
  const i = ['N', 'R', 'SR', 'SSR', 'UR'].indexOf(rarity);
  return i < 0 ? 0 : i;
}

/** MIDI-ish helper: semitone offset from A4 -> Hz. */
export function noteHz(semitonesFromA4) {
  return 440 * Math.pow(2, semitonesFromA4 / 12);
}

// Pentatonic-ish note tables (semitones from A4).
const C5 = 3;
const SCALE_MAJOR = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21, 24];

function defaultStoredMute() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(MUTE_KEY) === '1';
  } catch {
    return false;
  }
}

function defaultPersistMute(muted) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
  } catch {
    /* storage blocked: keep in-memory state only */
  }
}

/**
 * Build a sound engine.
 *
 * @param {object} [options]
 * @param {boolean} [options.muted] initial mute state
 * @param {(muted: boolean) => void} [options.onMuteChange] persistence callback
 * @param {Function|null} [options.AudioContextClass] injectable (tests); defaults to window.AudioContext
 */
export function createSoundEngine(options = {}) {
  let muted = Boolean(options.muted);
  const onMuteChange = typeof options.onMuteChange === 'function' ? options.onMuteChange : null;
  const injected = 'AudioContextClass' in options ? options.AudioContextClass : undefined;

  let ctx = null;
  let master = null;
  let noiseBuffer = null;
  let failed = false;

  function getCtor() {
    if (injected !== undefined) return injected;
    if (typeof globalThis === 'undefined') return null;
    return globalThis.AudioContext || globalThis.webkitAudioContext || null;
  }

  /** Lazily create/resume the context. Returns it, or null when unavailable. */
  function ensure() {
    if (failed) return null;
    try {
      if (!ctx) {
        const Ctor = getCtor();
        if (!Ctor) {
          failed = true;
          return null;
        }
        ctx = new Ctor();
        master = ctx.createGain();
        master.gain.value = 0.55;
        master.connect(ctx.destination);
      }
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const r = ctx.resume();
        if (r && typeof r.catch === 'function') r.catch(() => {});
      }
      return ctx;
    } catch {
      failed = true;
      ctx = null;
      return null;
    }
  }

  /** Returns a ready context only when audible output is allowed. */
  function ready() {
    if (muted) return null;
    return ensure();
  }

  function getNoise(c) {
    if (noiseBuffer) return noiseBuffer;
    const len = Math.floor(c.sampleRate * 1.2);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const data = buf.getChannelData(0);
    // deterministic LCG noise keeps output reproducible and avoids Math.random in audio path
    let s = 12345;
    for (let i = 0; i < len; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      data[i] = (s / 4294967296) * 2 - 1;
    }
    noiseBuffer = buf;
    return buf;
  }

  /** Single enveloped oscillator. */
  function tone(c, { freq, at = 0, dur = 0.15, type = 'square', gain = 0.2, slideTo = null, attack = 0.005, detune = 0 }) {
    const t0 = c.currentTime + at;
    const osc = c.createOscillator();
    const g = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(1, slideTo), t0 + dur);
    if (detune) osc.detune.value = detune;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  /** Filtered noise burst with a swept filter. */
  function noise(c, { at = 0, dur = 0.2, gain = 0.2, type = 'bandpass', from = 2000, to = 6000, q = 1 }) {
    const t0 = c.currentTime + at;
    const src = c.createBufferSource();
    src.buffer = getNoise(c);
    const filter = c.createBiquadFilter();
    filter.type = type;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(from, t0);
    filter.frequency.exponentialRampToValueAtTime(Math.max(20, to), t0 + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + Math.min(0.02, dur / 4));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(filter);
    filter.connect(g);
    g.connect(master);
    src.start(t0, 0);
    src.stop(t0 + dur + 0.05);
  }

  /** Run a synth routine only if audible, swallowing any runtime error. */
  function play(fn) {
    const c = ready();
    if (!c) return false;
    try {
      fn(c);
      return true;
    } catch {
      return false;
    }
  }

  const engine = {
    /** Create/resume the AudioContext from a user gesture. Safe anywhere. */
    unlock() {
      return ensure() != null;
    },
    /** True when Web Audio is present and not known-broken. */
    isSupported() {
      return !failed && (ctx != null || Boolean(getCtor()));
    },
    setMuted(value) {
      const next = Boolean(value);
      const changed = next !== muted;
      muted = next;
      if (changed && onMuteChange) {
        try {
          onMuteChange(muted);
        } catch {
          /* ignore listener errors */
        }
      }
      return muted;
    },
    isMuted() {
      return muted;
    },
    toggleMuted() {
      return engine.setMuted(!muted);
    },

    /** Filtered noise sweep + crisp tear snap. */
    playFoilRip() {
      return play((c) => {
        noise(c, { at: 0, dur: 0.38, gain: 0.26, type: 'bandpass', from: 1200, to: 7200, q: 0.9 });
        noise(c, { at: 0.04, dur: 0.3, gain: 0.12, type: 'highpass', from: 3000, to: 9000, q: 0.5 });
        // crisp tear snap
        noise(c, { at: 0.36, dur: 0.06, gain: 0.3, type: 'highpass', from: 5000, to: 8000, q: 0.7 });
        tone(c, { freq: 1500, at: 0.36, dur: 0.05, type: 'square', gain: 0.1, slideTo: 400 });
      });
    },

    /** Soft paper flick, pitch scales with rarity. */
    playCardFlip(rarity) {
      const k = rarityIndex(rarity);
      return play((c) => {
        noise(c, { at: 0, dur: 0.09, gain: 0.14 + k * 0.01, type: 'bandpass', from: 1800 + k * 300, to: 4200 + k * 500, q: 1.2 });
        tone(c, { freq: noteHz(C5 + k * 2), at: 0.02, dur: 0.09, type: 'triangle', gain: 0.1, slideTo: noteHz(C5 + k * 2 + 5) });
      });
    },

    /** Escalating reveal stinger: N click -> R chime -> SR arpeggio -> SSR fanfare -> UR shimmer. */
    playReveal(rarity) {
      const k = rarityIndex(rarity);
      return play((c) => {
        if (k === 0) {
          tone(c, { freq: noteHz(C5 + 4), dur: 0.05, type: 'square', gain: 0.07 });
          return;
        }
        if (k === 1) {
          tone(c, { freq: noteHz(C5), at: 0, dur: 0.28, type: 'triangle', gain: 0.16 });
          tone(c, { freq: noteHz(C5 + 7), at: 0.11, dur: 0.4, type: 'triangle', gain: 0.16 });
          return;
        }
        if (k === 2) {
          [0, 4, 7, 12, 16].forEach((s, i) => {
            tone(c, { freq: noteHz(C5 + s), at: i * 0.075, dur: 0.22, type: 'square', gain: 0.1 });
            tone(c, { freq: noteHz(C5 + s + 12), at: i * 0.075 + 0.01, dur: 0.3, type: 'triangle', gain: 0.07 });
          });
          return;
        }
        if (k === 3) {
          // brass-like saw stabs + bell fanfare
          const chord = [[0, 4, 7], [0, 4, 7, 12], [2, 5, 9, 14], [0, 4, 7, 12, 16]];
          chord.forEach((notes, i) => {
            notes.forEach((s) => {
              tone(c, { freq: noteHz(C5 + s - 12), at: i * 0.16, dur: 0.34, type: 'sawtooth', gain: 0.055, attack: 0.02 });
            });
          });
          [12, 16, 19, 24].forEach((s, i) => {
            tone(c, { freq: noteHz(C5 + s + 12), at: 0.5 + i * 0.07, dur: 0.9, type: 'sine', gain: 0.1 });
            tone(c, { freq: noteHz(C5 + s + 24) * 1.003, at: 0.5 + i * 0.07, dur: 0.6, type: 'sine', gain: 0.04 });
          });
          noise(c, { at: 0.5, dur: 0.5, gain: 0.05, type: 'highpass', from: 6000, to: 9000 });
          return;
        }
        // UR: ethereal shimmering rainbow chord cascade
        SCALE_MAJOR.forEach((s, i) => {
          const at = i * 0.07;
          tone(c, { freq: noteHz(C5 + s), at, dur: 1.4, type: 'sine', gain: 0.1, attack: 0.02 });
          tone(c, { freq: noteHz(C5 + s + 12) * 1.004, at: at + 0.02, dur: 1.2, type: 'triangle', gain: 0.05 });
          tone(c, { freq: noteHz(C5 + s + 24), at: at + 0.05, dur: 0.5, type: 'sine', gain: 0.04 });
        });
        [0, 4, 7, 12].forEach((s) => {
          tone(c, { freq: noteHz(C5 + s - 12), at: 0.8, dur: 1.6, type: 'sawtooth', gain: 0.045, attack: 0.08 });
          tone(c, { freq: noteHz(C5 + s), at: 0.8, dur: 1.8, type: 'sine', gain: 0.09, attack: 0.08 });
        });
        noise(c, { at: 0, dur: 1.1, gain: 0.05, type: 'bandpass', from: 4000, to: 11000, q: 2 });
      });
    },

    /** Bright dual-tone pixel coin clink. */
    playCoin() {
      return play((c) => {
        tone(c, { freq: noteHz(C5 + 11), at: 0, dur: 0.07, type: 'square', gain: 0.12 });
        tone(c, { freq: noteHz(C5 + 16), at: 0.07, dur: 0.32, type: 'square', gain: 0.12 });
        tone(c, { freq: noteHz(C5 + 28), at: 0.07, dur: 0.2, type: 'sine', gain: 0.04 });
      });
    },

    /** Triumphant 4-note pixel fanfare. */
    playLevelUp() {
      return play((c) => {
        [0, 4, 7, 12].forEach((s, i) => {
          const last = i === 3;
          tone(c, { freq: noteHz(C5 + s), at: i * 0.11, dur: last ? 0.55 : 0.14, type: 'square', gain: 0.12 });
          tone(c, { freq: noteHz(C5 + s - 12), at: i * 0.11, dur: last ? 0.55 : 0.14, type: 'triangle', gain: 0.1 });
        });
      });
    },

    /** Crisp subtle UI tick. */
    playClick() {
      return play((c) => {
        tone(c, { freq: 1100, dur: 0.035, type: 'square', gain: 0.06, slideTo: 700 });
      });
    },
  };

  // Interface-contract aliases (Task 5 brief): playRip / playFlip / playChest.
  engine.playRip = engine.playFoilRip;
  engine.playFlip = (rarity = 'N') => {
    const flipped = engine.playCardFlip(rarity);
    const revealed = engine.playReveal(rarity);
    return flipped || revealed;
  };
  engine.playChest = () => {
    // chest pop: rising pop + short sparkle, then level-up style fanfare
    const ok = play((c) => {
      tone(c, { freq: 220, dur: 0.12, type: 'square', gain: 0.14, slideTo: 880 });
      noise(c, { at: 0.08, dur: 0.18, gain: 0.1, type: 'highpass', from: 4000, to: 9000 });
    });
    engine.playLevelUp();
    return ok;
  };

  return engine;
}

/** Shared app-wide engine. Mute persists in localStorage when available. */
export const soundEngine = createSoundEngine({
  muted: defaultStoredMute(),
  onMuteChange: defaultPersistMute,
});

export default soundEngine;
