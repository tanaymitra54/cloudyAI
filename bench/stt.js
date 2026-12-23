'use strict';

// Speech benchmark: known two-track call audio through the app's real
// recognisers, at real-time speed.
//
//   node bench/stt.js --engine bark|qwen|whisper [--label name] [--only a,b] [--src dir] [--set key=value]
//
// --src points at another checkout (a git worktree of an older commit), so the
// same benchmark can score old and new code. --set overrides one cloudyvoice
// setting, for sweeps.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const fixtures = require('./fixtures');
const { errors, wer, containment, percentile, normalize } = require('./score');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SRC = path.resolve(opt('src', path.join(__dirname, '..')));
const ENGINE = opt('engine', 'bark');
const LABEL = opt('label', 'run');
const ONLY = opt('only', '').split(',').filter(Boolean);

// config.js asks electron for paths; point it at an empty folder so the
// benchmark scores the shipped defaults, never this machine's settings.
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') return { app: { getPath: (n) => (n === 'home' ? os.homedir() : path.join(os.tmpdir(), 'stackyai-bench-empty')) } };
  return realLoad.call(this, request, ...rest);
};

const { CloudyVoice } = require(path.join(SRC, 'src/main/stt/CloudyVoice'));
const { CloudyEar } = require(path.join(SRC, 'src/main/stt/CloudyEar'));
const { CloudyQwen } = require(path.join(SRC, 'src/main/stt/CloudyQwen'));
const { pickQuestion } = require(path.join(SRC, 'src/main/pick'));
const { DEFAULTS, resolveModelPath } = require(path.join(SRC, 'src/main/config'));
const speechModels = require(path.join(SRC, 'src/main/stt/models'));
const gateFile = path.join(SRC, 'src/main/audio/EchoGate.js');
const { EchoGate = null, isEchoOf = null, untilHeard = null } = fs.existsSync(gateFile) ? require(gateFile) : {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The microphone leg as the app captures it: the real worklet, at the sample
 * rate capture.js asks the AudioContext for. A context at the target rate means
 * the browser resamples first, which ffmpeg stands in for.
 */
function captureMic(pcm48) {
  const capture = fs.readFileSync(path.join(SRC, 'src/renderer/capture/capture.js'), 'utf8');
  const rateArg = /new AudioContext\(\{\s*sampleRate:\s*(\w+)/.exec(capture)[1];
  const rate = rateArg === 'TARGET_RATE' ? 16000 : Number(rateArg);
  const input = rate === 48000 ? pcm48 : fixtures.resample16(pcm48);

  let Processor;
  const chunks = [];
  const worklet = fs.readFileSync(path.join(SRC, 'src/renderer/capture/pcm-worklet.js'), 'utf8');
  class Base {
    constructor() {
      this.port = { postMessage: (buffer) => chunks.push(new Int16Array(buffer)) };
    }
  }
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', worklet)(Base, (_n, c) => (Processor = c), rate);
  const node = new Processor();
  for (let i = 0; i + 128 <= input.length; i += 128) node.process([[input.subarray(i, i + 128)]]);
  return chunks;
}

/** The system leg: the macOS helper resamples properly and delivers ~20 ms buffers. */
function captureSystem(pcm48) {
  const x = fixtures.resample16(pcm48);
  const chunks = [];
  for (let i = 0; i + 320 <= x.length; i += 320) {
    chunks.push(Int16Array.from(x.subarray(i, i + 320), (v) => Math.max(-1, Math.min(1, v)) * 32767));
  }
  return chunks;
}

const overlapMs = (a0, a1, b0, b1) => Math.min(a1, b1) - Math.max(a0, b0);

async function runScenario(fx, voiceCfg, shared) {
  const sides = {};
  const gate = EchoGate ? new EchoGate() : null;
  // As src/main/index.js does: committed lines plus the one still being spoken.
  const heardFromThem = () => {
    const { v, finals } = sides.them;
    const lines = finals.map((f) => ({ text: f.text, start: f.start + t0, end: f.end + t0 }));
    const live = v.inFlight?.();
    return live ? [...lines, live] : lines;
  };
  let t0 = 0;
  const now = () => Date.now() - t0;
  let lastPick = {};

  for (const speaker of ['them', 'me']) {
    const v = new CloudyVoice({ ...voiceCfg, ...shared, speaker, utteranceBase: speaker === 'me' ? 1000000 : 0 });
    const side = { v, turns: [], finals: [], captions: [], reads: [], dropped: 0 };
    v.on('error', (m) => console.error(`  [${speaker}] ${m}`));
    v.on('dropped', () => (side.dropped += 1));
    v.on('partial', (text) => side.captions.push({ at: now(), text }));
    v.on('final', async (text, meta) => {
      const wait = untilHeard && speaker === 'me' && untilHeard(sides.them.v, meta.speechEndAt);
      if (wait) await wait;
      if (isEchoOf && speaker === 'me' && isEchoOf({ text, start: meta.speechStartAt, end: meta.speechEndAt }, heardFromThem())) return;
      side.finals.push({ at: now(), text, start: meta.speechStartAt - t0, end: meta.speechEndAt - t0, decodeMs: meta.decodeMs });
      side.turns.push({ role: 'user', source: 'voice', text, at: meta.speechEndAt, utteranceId: meta.utteranceId, speaker });
    });
    if (!v.start()) process.exit(1);
    sides[speaker] = side;
  }

  const feeds = [
    { side: sides.them, chunks: captureSystem(fx.them), i: 0, pos: 0, sys: true },
    { side: sides.me, chunks: captureMic(fx.me), i: 0, pos: 0 },
  ];
  t0 = Date.now();
  while (feeds.some((f) => f.i < f.chunks.length)) {
    for (const f of feeds) {
      while (f.i < f.chunks.length && f.pos + f.chunks[f.i].length <= now() * 16) {
        let chunk = f.chunks[f.i];
        f.pos += chunk.length;
        f.i += 1;
        if (gate && f.sys) gate.reference(chunk);
        else if (gate) chunk = gate.process(chunk);
        f.side.v.push(chunk);
      }
    }
    // What ⌘J would answer for each side right now.
    for (const [name, side] of Object.entries(sides)) {
      const text = pickQuestion({
        turns: side.turns,
        partial: side.v.partialText,
        pendingText: side.v.pendingText,
        speaking: side.v.speaking,
      })?.text || '';
      if (text !== lastPick[name]) side.reads.push({ at: now(), text });
      lastPick[name] = text;
    }
    await sleep(5);
  }
  await sleep(ENGINE === 'qwen' ? 4000 : 1500);
  for (const side of Object.values(sides)) side.v.stop();
  return score(fx, sides);
}

function score(fx, sides) {
  const rows = fx.refs.map((r) => ({ ...r, scenario: fx.name, hyps: [] }));
  let spurious = 0;
  let echoes = 0;
  const strays = [];

  for (const speaker of ['them', 'me']) {
    for (const f of sides[speaker].finals) {
      const own = rows.filter((r) => r.speaker === speaker);
      let best = null;
      let bestMs = 0;
      for (const r of own) {
        const ms = overlapMs(f.start, f.end, r.startMs, r.endMs);
        if (ms > bestMs) [best, bestMs] = [r, ms];
      }
      // Text that belongs to the other person speaking at that moment.
      const other = rows.find(
        (r) =>
          r.speaker !== speaker &&
          overlapMs(f.start, f.end, r.startMs, r.endMs + 400) > 0 &&
          containment(f.text, r.text) >= 0.6 &&
          containment(f.text, r.text) > (best ? containment(f.text, best.text) : 0)
      );
      if (other) {
        echoes += 1;
        strays.push(`${speaker}<-${other.speaker}: ${f.text}`);
      } else if (best) best.hyps.push(f);
      else {
        spurious += 1;
        strays.push(`${speaker} spurious: ${f.text}`);
      }
    }
  }

  for (const r of rows) {
    const side = sides[r.speaker];
    r.hyp = r.hyps.map((h) => h.text).join(' ');
    Object.assign(r, errors(r.text, r.hyp));
    r.splits = Math.max(0, r.hyps.length - 1);
    r.finalMs = r.hyps.length ? Math.round(r.hyps[r.hyps.length - 1].at - r.endMs) : null;
    // First moment after speech ended when ⌘J would read (nearly) the whole line.
    const next = rows.filter((x) => x.speaker === r.speaker && x.startMs > r.startMs)[0];
    const until = next ? next.startMs : Infinity;
    const before = side.reads.filter((x) => x.at <= r.endMs).pop();
    const candidates = [before && { ...before, at: r.endMs }, ...side.reads.filter((x) => x.at > r.endMs && x.at < until)];
    const usable = candidates.find((x) => x && wer(r.text, x.text) <= 0.15);
    r.usableMs = usable ? Math.round(usable.at - r.endMs) : null;
    if (r.terms) r.termHits = r.terms.filter((t) => normalize(r.hyp).split(' ').includes(t)).length;

    // Caption lag: how old the last word shown is, assuming an even speaking pace.
    const n = r.words;
    r.captionLag = side.captions
      .filter((c) => c.at > r.startMs && c.at < r.endMs)
      .map((c) => {
        const spoken = r.startMs + (Math.min(n, normalize(c.text).split(' ').length) / n) * (r.endMs - r.startMs);
        return Math.max(0, c.at - spoken);
      });
    const first = side.captions.find((c) => c.at > r.startMs && c.at < until);
    r.firstCaptionMs = first ? Math.round(first.at - r.startMs) : null;
    const stamps = [r.startMs, ...side.captions.filter((c) => c.at > r.startMs && c.at < r.endMs).map((c) => c.at), r.endMs];
    r.maxStaleMs = Math.round(Math.max(...stamps.slice(1).map((s, i) => s - stamps[i])));
    delete r.hyps;
  }
  return { rows, spurious, echoes, strays };
}

function summarize(rows, extra = {}) {
  const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
  const pct = (a, b) => (b ? +((100 * a) / b).toFixed(1) : null);
  const pick = (k) => rows.map((r) => r[k]).filter((v) => v !== null);
  const terms = rows.filter((r) => r.terms);
  return {
    lines: rows.length,
    wer: pct(sum('wordErrors'), sum('words')),
    cer: pct(sum('charErrors'), sum('chars')),
    termRecall: terms.length ? pct(terms.reduce((a, r) => a + r.termHits, 0), terms.reduce((a, r) => a + r.terms.length, 0)) : undefined,
    missed: rows.filter((r) => !r.hyp).length,
    splits: sum('splits'),
    usableP50: percentile(pick('usableMs'), 50),
    usableP95: percentile(pick('usableMs'), 95),
    usableNever: rows.filter((r) => r.usableMs === null).length,
    finalP50: percentile(pick('finalMs'), 50),
    finalP95: percentile(pick('finalMs'), 95),
    captionLagP50: percentile(rows.flatMap((r) => r.captionLag), 50),
    captionLagP95: percentile(rows.flatMap((r) => r.captionLag), 95),
    maxStaleP95: percentile(rows.map((r) => r.maxStaleMs), 95),
    ...extra,
  };
}

(async () => {
  const voiceCfg = JSON.parse(JSON.stringify(DEFAULTS.cloudyvoice));
  voiceCfg.engine = ENGINE === 'bark' ? 'parakeet' : ENGINE;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--set') continue;
    const [k, v] = argv[i + 1].split('=');
    voiceCfg[k] = Number.isNaN(Number(v)) ? v : Number(v);
  }

  // Native helpers are built artefacts, not checked in: an old worktree has none.
  const shared = { ear: null, qwen: null };
  if (ENGINE === 'bark') {
    shared.ear = new CloudyEar({ bin: opt('ear', path.join(SRC, 'native/CloudyEar/.build/release/CloudyEar')) });
    await shared.ear.start();
  } else if (ENGINE === 'qwen') {
    const q = speechModels.resolveQwen({});
    shared.qwen = new CloudyQwen({ python: q.python, modelPath: q.modelPath, worker: path.join(SRC, 'native/qwen/worker.py') });
    await shared.qwen.start();
  } else {
    voiceCfg.bin = '/opt/homebrew/bin/whisper-cli';
    voiceCfg.modelPath = voiceCfg.partialModelPath = resolveModelPath();
  }

  const all = [];
  const scenarios = {};
  let spurious = 0;
  let echoes = 0;
  for (const name of ONLY.length ? ONLY : fixtures.names) {
    const fx = fixtures.build(name);
    if (fx.qwenOnly && ENGINE !== 'qwen') continue;
    const r = await runScenario(fx, voiceCfg, shared);
    spurious += r.spurious;
    echoes += r.echoes;
    all.push(...r.rows);
    scenarios[name] = summarize(r.rows, { spurious: r.spurious, echoes: r.echoes, strays: r.strays });
    const s = scenarios[name];
    console.log(
      `${name.padEnd(9)} WER ${String(s.wer).padStart(5)}  CER ${String(s.cer).padStart(5)}  missed ${s.missed}  splits ${s.splits}  echo ${s.echoes}  spurious ${s.spurious}  usable ${s.usableP50}/${s.usableP95} (never ${s.usableNever})  final ${s.finalP50}/${s.finalP95}  lag ${s.captionLagP50}`
    );
    if (argv.includes('-v')) {
      for (const row of r.rows) console.log(`    ${row.speaker.padEnd(4)} ${row.wordErrors}/${row.words} use ${row.usableMs} fin ${row.finalMs} | ${row.hyp}`);
      for (const x of r.strays) console.log(`    !! ${x}`);
    }
  }

  const english = all.filter((r) => !['hindi', 'hinglish'].includes(r.scenario));
  const result = {
    label: LABEL,
    engine: ENGINE,
    at: new Date().toISOString(),
    settings: { silenceMs: voiceCfg.silenceMs, qwenSilenceMs: voiceCfg.qwenSilenceMs, overrides: argv.filter((_, i) => argv[i - 1] === '--set') },
    overall: summarize(all, { spurious, echoes }),
    them: summarize(all.filter((r) => r.speaker === 'them')),
    me: summarize(all.filter((r) => r.speaker === 'me')),
    english: summarize(english),
    scenarios,
    rows: all.map(({ captionLag, ...r }) => ({ ...r, startMs: Math.round(r.startMs), endMs: Math.round(r.endMs) })),
  };
  console.log('OVERALL', JSON.stringify(result.overall));
  console.log('THEM   ', JSON.stringify(result.them));
  console.log('ME     ', JSON.stringify(result.me));
  if (!argv.includes('--no-save')) {
    const file = path.join(__dirname, 'results', `${LABEL}-${ENGINE}.json`);
    fs.writeFileSync(file, `${JSON.stringify(result, null, 1)}\n`);
    console.log('saved', path.relative(process.cwd(), file));
  }
  shared.ear?.shutdown();
  shared.qwen?.shutdown();
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
