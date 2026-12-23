'use strict';

// Keeps the interviewer's voice, played by the loudspeaker and picked up by the
// microphone, from being transcribed a second time as the user's.
//
// Chromium's echo canceller only knows what Chromium itself plays, not what
// Zoom or Teams plays. The system-audio leg does have that signal, so compare
// loudness curves: echo is the system curve again, a little later and quieter.
// Once that path is confirmed, microphone frames no louder than the echo it
// predicts are turned down to room level before the VAD sees them. With
// headphones the curves never match and the microphone is left untouched.

const FRAME = 320; // 20 ms at 16 kHz
const HISTORY = 100; // frames of system level kept (2 s)
const WINDOW = 60; // frames compared (1.2 s)
const MAX_LAG = 25; // 500 ms, enough for Bluetooth speakers
const MIN_MATCH = 0.85; // correlation that counts as the same curve
const MARGIN = 2.2; // louder than the predicted echo by this much: the user is talking
const ACTIVE = 0.01;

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

class EchoGate {
  constructor() {
    this.sysCarry = new Int16Array(0);
    this.micCarry = new Int16Array(0);
    this.sys = [];
    this.mic = [];
    this.path = null; // { lag, gain } once an echo has been confirmed
    this.candidate = null;
    this.room = 0.002; // quietest recent microphone level
    this.missing = 0;
    this.tick = 0;
  }

  /** System audio, as it is about to be transcribed. */
  reference(chunk) {
    this.sysCarry = this.eachFrame(this.sysCarry, chunk, (frame) => {
      this.sys.push(rms(frame));
      if (this.sys.length > HISTORY) this.sys.shift();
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
    if (this.mic.length > WINDOW) this.mic.shift();
    this.room = Math.max(0.0005, level < this.room ? level : this.room * 1.002);
    if (++this.tick % 5 === 0) this.learn();
    if (!this.path) return frame;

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
    // Two people's speech can line up once by chance, but not at one steady delay.
    const steady = this.candidate && Math.abs(this.candidate.lag - best.lag) <= 1;
    this.candidate = { lag: best.lag, seen: steady ? this.candidate.seen + 1 : 1 };
    if (this.candidate.seen >= 3) this.path = { lag: best.lag, gain: best.gain };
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
  const pool = [];
  for (const t of theirs) {
    const ms = Math.min(mine.end, t.end + 500) - Math.max(mine.start, t.start);
    if (ms <= 0) continue;
    shared += ms;
    pool.push(...tokens(t.text));
  }
  if (shared < length * 0.7) return false;
  let hit = 0;
  for (const word of said) {
    const i = pool.indexOf(word);
    if (i < 0) continue;
    pool.splice(i, 1);
    hit += 1;
  }
  return hit / said.length >= 0.6;
}

module.exports = { EchoGate, isEchoOf };
