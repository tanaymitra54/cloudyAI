'use strict';

// Keeps the interviewer's voice, played by the loudspeaker and picked up by the
// microphone, from being transcribed a second time as the user's.
//
// Chromium's echo canceller only knows what Chromium itself plays, not what
// Zoom or Teams plays. The system-audio leg does have that signal, so compare
// loudness curves: echo is the system curve again, a little later and quieter.
// A match must also show in the waveform, because two people's loudness curves
// line up by chance. Once that path is confirmed, microphone frames no louder than the echo it
// predicts are turned down to room level before the VAD sees them. With
// headphones the curves never match and the microphone is left untouched.

const FRAME = 320; // 20 ms at 16 kHz
const HISTORY = 100; // frames of system level kept (2 s)
const WINDOW = 60; // frames compared (1.2 s)
const MAX_LAG = 25; // 500 ms, enough for Bluetooth speakers
const MIN_MATCH = 0.85; // correlation that counts as the same curve
const MARGIN = 2.2; // louder than the predicted echo by this much: the user is talking
const ACTIVE = 0.01;
const MIN_WAVE_MATCH = 0.3; // unrelated speech stays near 0.2, simulated rooms give 0.5 and up
const DECIMATE = 4; // waveforms are compared at 4 kHz
const PER_FRAME = FRAME / DECIMATE;

function rms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length) / 32768;
}

/** Correlation of the newest mic levels with the system levels `lag` frames earlier. */
function match(mic, sys, lag) {
  const m0 = mic.length - WINDOW;
  const s0 = sys.length - WINDOW - lag;
  if (m0 < 0 || s0 < 0) return { r: 0, gain: 0 };
  let sm = 0, ss = 0, smm = 0, sss = 0, sms = 0;
  for (let i = 0; i < WINDOW; i++) {
    const m = mic[m0 + i];
    const s = sys[s0 + i];
    sm += m; ss += s; smm += m * m; sss += s * s; sms += m * s;
  }
  const varM = smm - (sm * sm) / WINDOW;
  const varS = sss - (ss * ss) / WINDOW;
  if (varM <= 0 || varS <= 1e-6) return { r: 0, gain: 0 };
  return { r: (sms - (sm * ss) / WINDOW) / Math.sqrt(varM * varS), gain: sms / sss };
}

function decimate(frame) {
  const out = new Float32Array(PER_FRAME);
  for (let i = 0; i < PER_FRAME; i++) {
    out[i] = frame[i * 4] + frame[i * 4 + 1] + frame[i * 4 + 2] + frame[i * 4 + 3];
  }
  return out;
}

const join = (frames) => {
  const out = new Float32Array(frames.length * PER_FRAME);
  frames.forEach((f, i) => out.set(f, i * PER_FRAME));
  return out;
};

/** Best waveform correlation within two frames of `lag`. */
function waveMatch(micFrames, sysFrames, lag) {
  const n = 50; // 1 s
  const spread = 2;
  const from = sysFrames.length - n - lag - spread;
  if (from < 0 || micFrames.length < n) return 0;
  const mic = join(micFrames.slice(-n));
  const sys = join(sysFrames.slice(from, from + n + 2 * spread));
  let micPower = 0;
  let sysPower = 0;
  for (let i = 0; i < mic.length; i++) {
    micPower += mic[i] * mic[i];
    sysPower += sys[i] * sys[i];
  }
  let best = 0;
  for (let shift = 0; shift + mic.length < sys.length; shift++) {
    let dot = 0;
    for (let i = 0; i < mic.length; i++) dot += mic[i] * sys[shift + i];
    best = Math.max(best, Math.abs(dot) / (Math.sqrt(micPower * sysPower) || 1));
    sysPower += sys[shift + mic.length] ** 2 - sys[shift] ** 2;
  }
  return best;
}

class EchoGate {
  constructor() {
    this.sysWave = [];
    this.micWave = [];
    this.sysCarry = new Int16Array(0);
    this.micCarry = new Int16Array(0);
    this.sys = [];
    this.mic = [];
    this.path = null; // { lag, gain } once an echo has been confirmed
    this.candidate = null;
    this.room = 0.002; // quietest recent microphone level
    this.missing = 0;
    this.tick = 0;
    this.stale = 0; // microphone frames since system audio last arrived
  }

  /** System audio, as it is about to be transcribed. */
  reference(chunk) {
    this.stale = 0;
    this.sysCarry = this.eachFrame(this.sysCarry, chunk, (frame) => {
      this.sys.push(rms(frame));
      this.sysWave.push(decimate(frame));
      if (this.sys.length > HISTORY) {
        this.sys.shift();
        this.sysWave.shift();
      }
    });
  }

  /** Microphone audio; returns whole 20 ms frames with pure echo turned down. */
  process(chunk) {
    const out = [];
    this.micCarry = this.eachFrame(this.micCarry, chunk, (frame) => out.push(this.gate(frame)));
    const joined = new Int16Array(out.length * FRAME);
    out.forEach((frame, i) => joined.set(frame, i * FRAME));
    return joined;
  }

  eachFrame(carry, chunk, fn) {
    const data = new Int16Array(carry.length + chunk.length);
    data.set(carry);
    data.set(chunk, carry.length);
    let at = 0;
    for (; at + FRAME <= data.length; at += FRAME) fn(data.subarray(at, at + FRAME));
    return data.slice(at);
  }

  gate(frame) {
    const level = rms(frame);
    this.mic.push(level);
    this.micWave.push(decimate(frame));
    if (this.mic.length > WINDOW) {
      this.mic.shift();
      this.micWave.shift();
    }
    this.room = Math.max(0.0005, level < this.room ? level : this.room * 1.002);
    if (++this.tick % 5 === 0) this.learn();
    // No system audio for half a second: the last frame says nothing about now.
    if (++this.stale > 25 || !this.path) return frame;

    // The room tail and delivery jitter spread the echo over a few frames.
    const at = this.sys.length - 1 - this.path.lag;
    let loudest = 0;
    for (let i = Math.max(0, at - 6); i <= Math.min(this.sys.length - 1, at + 2); i++) {
      loudest = Math.max(loudest, this.sys[i] * (i < at - 2 ? 0.6 : 1));
    }
    const expected = loudest * this.path.gain;

    // Headphones plugged in mid-call: the predicted echo stops arriving.
    if (loudest > ACTIVE * 2) {
      this.missing = level < expected * 0.25 ? this.missing + 1 : 0;
      if (this.missing > 40) {
        this.path = null;
        this.missing = 0;
        return frame;
      }
    }
    if (loudest < ACTIVE || level > expected * MARGIN + this.room) return frame;
    const scale = Math.min(1, this.room / (level || 1));
    return frame.map((v) => v * scale);
  }

  learn() {
    if (this.sys.length < WINDOW + MAX_LAG || Math.max(...this.sys.slice(-WINDOW)) < ACTIVE * 2) return;
    let best = { r: 0 };
    for (let lag = 0; lag <= MAX_LAG; lag++) {
      const m = match(this.mic, this.sys, lag);
      if (m.r > best.r) best = { ...m, lag };
    }
    if (best.r < MIN_MATCH) {
      this.candidate = null;
      return;
    }
    const steady = this.candidate && Math.abs(this.candidate.lag - best.lag) <= 1;
    this.candidate = { lag: best.lag, seen: steady ? this.candidate.seen + 1 : 1 };
    if (this.candidate.seen < 3) return;
    if (this.path || waveMatch(this.micWave, this.sysWave, best.lag) >= MIN_WAVE_MATCH) this.path = { lag: best.lag, gain: best.gain };
  }
}

const tokens = (text) => String(text || '').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];

/**
 * Second line of defence, for echo heard before the path was learned: is this
 * microphone text what the other side was saying at that very moment? Repeating
 * a question back happens after it was asked, so it does not match.
 *
 * @param {{text: string, start: number, end: number}} mine
 * @param {Array<{text: string, start: number, end: number}>} theirs
 */
function isEchoOf(mine, theirs) {
  const said = tokens(mine.text);
  const length = mine.end - mine.start;
  if (!said.length || !(length > 0)) return false;
  let shared = 0;
  let during = 0; // without the echo's own delay: a quick repeat starts after they stop
  const pool = [];
  for (const t of theirs) {
    const ms = Math.min(mine.end, t.end + 500) - Math.max(mine.start, t.start);
    if (ms <= 0) continue;
    shared += ms;
    during += Math.max(0, Math.min(mine.end, t.end) - Math.max(mine.start, t.start));
    pool.push(...tokens(t.text));
  }
  if (shared < length * 0.7 || during < length * 0.35) return false;
  // In order and close together: a long turn holds most common words somewhere.
  const span = said.length + 2;
  for (let at = 0; at === 0 || at + span <= pool.length; at++) {
    if (inOrder(said, pool.slice(at, at + span)) / said.length >= 0.7) return true;
  }
  return false;
}

/** How many words of `a` appear in `b` in the same order. */
function inOrder(a, b) {
  let row = new Array(b.length + 1).fill(0);
  for (const word of a) {
    const next = [0];
    for (let j = 1; j <= b.length; j++) next[j] = word === b[j - 1] ? row[j - 1] + 1 : Math.max(row[j], next[j - 1]);
    row = next;
  }
  return row[b.length];
}

/**
 * A slow engine can finish a scrap of echo before it has decoded one word of
 * what the other side is saying, leaving nothing to compare. Only then, wait
 * for their first words. Returns null when there is no reason to wait.
 */
function untilHeard(them, spokenBy, limitMs = 1500) {
  const live = them?.inFlight();
  if (!live || live.text || live.start >= spokenBy) return null;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      them.removeListener('partial', done);
      them.removeListener('final', done);
      resolve();
    };
    const timer = setTimeout(done, limitMs);
    them.once('partial', done);
    them.once('final', done);
  });
}

module.exports = { EchoGate, isEchoOf, untilHeard };
