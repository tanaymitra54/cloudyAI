'use strict';

// Builds two-track call audio (system + microphone) from bench/scenarios.js.
//
// Lines are synthesized with macOS `say`, trimmed to the actual speech, and
// placed on one timeline, so the true start and end of every utterance is known
// to within a few milliseconds. Output is cached in bench/.cache.

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const scenarios = require('./scenarios');

const CACHE = path.join(__dirname, '.cache');
const RATE = 48000; // what a real microphone delivers

const strip = (t) => t.replace(/\s*\[\[slnc \d+\]\]\s*/g, ' ').trim();

/** One spoken line as 48 kHz Float32, trimmed to where the voice starts and ends. */
function speak(voice, text) {
  const key = crypto.createHash('sha1').update(`${voice}|${text}`).digest('hex').slice(0, 16);
  const raw = path.join(CACHE, `${key}.f32`);
  if (!fs.existsSync(raw)) {
    const aiff = path.join(CACHE, `${key}.aiff`);
    execFileSync('say', ['-v', voice, '-o', aiff, text]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', aiff, '-ac', '1', '-ar', String(RATE), '-f', 'f32le', raw]);
    fs.rmSync(aiff);
  }
  const b = fs.readFileSync(raw);
  const pcm = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
  if (!pcm.length) throw new Error(`voice "${voice}" produced no audio`);
  let a = 0;
  let z = pcm.length - 1;
  while (a < z && Math.abs(pcm[a]) < 0.004) a += 1;
  while (z > a && Math.abs(pcm[z]) < 0.004) z -= 1;
  return pcm.subarray(a, z + 1);
}

/** Small seeded generator: the same noise on every run and every machine. */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 31 - 1;
  };
}

function rmsOf(x) {
  let sum = 0;
  let n = 0;
  for (const v of x) if (v) { sum += v * v; n += 1; }
  return n ? Math.sqrt(sum / n) : 0;
}

/** Room noise: broadband hiss plus low-frequency rumble, like a fan. */
function addNoise(track, level, seed) {
  const r = rng(seed);
  let low = 0;
  for (let i = 0; i < track.length; i++) {
    const w = r();
    low = low * 0.98 + w * 0.02;
    track[i] += level * (w * 0.9 + low * 6);
  }
}

/** Loudspeaker to microphone: delay, attenuation and a short decaying room tail. */
function addEcho(mic, sys, db) {
  const gain = 10 ** (db / 20);
  const r = rng(7);
  const taps = [[Math.round(0.06 * RATE), 1]];
  for (let i = 1; i < 24; i++) taps.push([Math.round((0.06 + i * 0.006) * RATE), 0.45 * r() * Math.exp(-i / 8)]);
  for (const [delay, g] of taps) {
    for (let i = delay; i < mic.length; i++) mic[i] += sys[i - delay] * g * gain;
  }
}

function build(name) {
  const spec = scenarios[name];
  const placed = [];
  let cursor = 0;
  for (const line of spec.lines) {
    const pcm = speak(line.v, line.t);
    const start = Math.max(0, cursor + Math.round((line.gap / 1000) * RATE));
    placed.push({ line, pcm, start });
    cursor = start + pcm.length;
  }
  const total = Math.max(...placed.map((p) => p.start + p.pcm.length)) + 3 * RATE;
  const them = new Float32Array(total);
  const me = new Float32Array(total);
  const refs = placed.map(({ line, pcm, start }) => {
    const track = line.s === 'me' ? me : them;
    for (let i = 0; i < pcm.length; i++) track[start + i] += pcm[i];
    return {
      speaker: line.s,
      text: strip(line.t),
      terms: line.terms || null,
      startMs: (start / RATE) * 1000,
      endMs: ((start + pcm.length) / RATE) * 1000,
    };
  });
  const speech = rmsOf(placed[0].pcm);
  if (spec.echoDb) addEcho(me, them, spec.echoDb);
  if (spec.snr) {
    const level = speech / 10 ** (spec.snr / 20);
    addNoise(me, level, 11);
    if (!spec.echoDb) addNoise(them, level, 23);
  }
  return { name, rate: RATE, them, me, refs, durationMs: (total / RATE) * 1000, qwenOnly: Boolean(spec.qwenOnly) };
}

/** Band-limited 48 to 16 kHz conversion, as a proper resampler does it. */
function resample16(pcm48) {
  const input = Buffer.from(pcm48.buffer, pcm48.byteOffset, pcm48.byteLength);
  const out = execFileSync(
    'ffmpeg',
    ['-v', 'error', '-f', 'f32le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0', '-ar', '16000', '-f', 'f32le', 'pipe:1'],
    { input, maxBuffer: 1 << 30 }
  );
  return new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength));
}

fs.mkdirSync(CACHE, { recursive: true });
module.exports = { build, resample16, names: Object.keys(scenarios), CACHE };

if (require.main === module) {
  for (const name of module.exports.names) {
    const f = build(name);
    console.log(name.padEnd(10), `${(f.durationMs / 1000).toFixed(1)} s`, `${f.refs.length} lines`);
  }
}
