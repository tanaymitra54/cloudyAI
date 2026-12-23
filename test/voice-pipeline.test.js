'use strict';

// CloudyVoice end to end with a fake speech model: synthetic audio goes in
// through push(), captions and finals come out. Time is virtual: 20 ms pass per
// 20 ms of audio, so nothing here depends on the speed of the machine.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CloudyVoice, completeness } = require('../src/main/stt/CloudyVoice');

const FRAME = 320;
const cfg = {
  engine: 'parakeet',
  modelPath: '/nonexistent',
  preRollMs: 200,
  silenceMs: 300,
  unsureSilenceMs: 500,
  openSilenceMs: 1000,
  earlyDecodeMs: 200,
  minSpeechMs: 250,
  maxSegmentMs: 28000,
  qwenSilenceMs: 300,
  qwenMaxSegmentMs: 20000,
  partialEveryMs: 1e9, // captions only where a case asks for them
  partialTailMs: 14500,
};

const realNow = Date.now;
let clock = 0;
const flush = () => new Promise((resolve) => setImmediate(resolve));

let seed = 1;
const random = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

/** Noise at a given loudness. Random samples, so any lost or repeated piece shows. */
function sound(ms, level) {
  const out = new Int16Array(ms * 16);
  for (let i = 0; i < out.length; i++) out[i] = Math.round((random() * 2 - 1) * Math.sqrt(3) * level * 32767);
  return out;
}
const quiet = (ms) => sound(ms, 0.0005);

function join(...parts) {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Syllables with short gaps, which is what lets the noise floor see the room. */
function speech(ms, level = 0.1) {
  const out = sound(ms, level);
  for (let i = 0; i < out.length; i++) if (i % 4800 >= 3840 && i < out.length - 1600) out[i] = Math.round(out[i] * 0.02);
  return out;
}

/** Where `part` sits inside `whole`, in samples; -1 when it is not one contiguous piece. */
function find(whole, part) {
  return Buffer.from(whole.buffer, whole.byteOffset, whole.byteLength)
    .indexOf(Buffer.from(part.buffer, part.byteOffset, part.byteLength)) / 2;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

/** `reply(audio, n)` answers the nth accurate decode, `caption(audio)` a live one. */
function helper(reply, caption = () => '') {
  const jobs = [];
  return {
    jobs,
    check: () => null,
    warm() {},
    shutdown() {},
    transcribe(audio, { captionOf = null } = {}) {
      if (captionOf) return Promise.resolve(caption(audio));
      jobs.push(audio);
      return Promise.resolve(reply(audio, jobs.length));
    },
  };
}

function qwenHelper(reply) {
  const calls = [];
  return {
    calls,
    check: () => null,
    warm() {},
    shutdown() {},
    startStream(id, _language, onPartial) {
      this.onPartial = onPartial;
      calls.push(['start', id]);
    },
    pushStream() {},
    cancelStream: (id) => calls.push(['cancel', id]),
    endStream(id) {
      calls.push(['end', id]);
      return Promise.resolve('');
    },
    syncStream: () => Promise.resolve(''),
    transcribe(audio, language, context) {
      calls.push(['transcribe', language, context]);
      return Promise.resolve(reply(audio));
    },
  };
}

function listen(options) {
  clock = 1e12;
  const voice = new CloudyVoice({ ...cfg, ...options });
  voice.tmpDir = tmp;
  voice.finals = [];
  voice.partials = [];
  voice.dropped = [];
  voice.closedAt = [];
  voice.on('final', (text, meta) => voice.finals.push({ text, ...meta }));
  voice.on('partial', (text) => voice.partials.push(text));
  voice.on('dropped', (d) => voice.dropped.push(d));
  voice.on('error', (message) => assert.fail(`unexpected error event: ${message}`));
  voice.running = true; // start() without the engine check
  return voice;
}

async function feed(voice, audio, chunk = FRAME) {
  for (let at = 0; at < audio.length; at += chunk) {
    const piece = audio.slice(at, at + chunk);
    clock += piece.length / 16;
    voice.push(piece);
    await flush();
  }
}

/** Feed silence until the utterance closes; how long the pause lasted. */
async function pauseUntilClosed(voice) {
  for (let ms = 20; ms <= 3000; ms += 20) {
    await feed(voice, quiet(20));
    if (!voice.speaking) return ms;
  }
  return assert.fail('utterance never closed');
}

const cases = [];
const check = (name, fn) => cases.push({ name, fn });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-pipeline-'));

// --- What counts as speech ----------------------------------------------

check('a 300 ms word is transcribed', async () => {
  const voice = listen({ ear: helper(() => 'Why?') });
  await feed(voice, join(quiet(600), sound(300, 0.1), quiet(1200)));
  assert.deepStrictEqual(voice.finals.map((f) => f.text), ['Why?']);
  assert.strictEqual(voice.dropped.length, 0);
});

check('a 60 ms click is dropped as too short and never decoded', async () => {
  const ear = helper(() => 'click');
  const voice = listen({ ear });
  await feed(voice, join(quiet(600), sound(60, 0.1), quiet(1200)));
  assert.strictEqual(voice.finals.length, 0);
  assert.strictEqual(ear.jobs.length, 0);
  assert.deepStrictEqual(voice.dropped.map((d) => d.reason), ['too-short']);
});

check('chunk size does not change the utterances', async () => {
  const audio = join(quiet(500), speech(900), quiet(700), sound(60, 0.1), quiet(700), speech(1400), quiet(1200));
  const runs = [];
  for (const chunk of [320, 1600, 137, 501]) {
    const ear = helper((_a, n) => `Sentence ${n}.`);
    const voice = listen({ ear });
    await feed(voice, audio, chunk);
    runs.push({ finals: voice.finals.map((f) => [f.text, f.utteranceId]), dropped: voice.dropped.length, audio: ear.jobs });
  }
  assert.strictEqual(runs[0].finals.length, 2);
  for (const run of runs.slice(1)) assert.deepStrictEqual(run, runs[0]);
});

check('the start of the first word is kept', async () => {
  const ear = helper(() => 'Why?');
  const voice = listen({ ear });
  const word = sound(300, 0.1);
  await feed(voice, join(quiet(600), word, quiet(600)));
  assert.ok(find(ear.jobs[0], word) >= 0, 'decoded audio must contain the whole word');
});

// --- Two-stage end of utterance -----------------------------------------

check('the first pause makes the accurate text readable before the utterance closes', async () => {
  const voice = listen({ ear: helper(() => 'What is a closure?') });
  await feed(voice, join(quiet(500), speech(900), quiet(220)));
  assert.strictEqual(voice.speaking, true);
  assert.strictEqual(voice.partialText, 'What is a closure?');
  assert.strictEqual(voice.finals.length, 0);
});

check('the early text is committed without a second decode', async () => {
  const ear = helper(() => 'What is a closure?');
  const voice = listen({ ear });
  await feed(voice, join(quiet(500), speech(900), quiet(1200)));
  assert.deepStrictEqual(voice.finals.map((f) => f.text), ['What is a closure?']);
  assert.strictEqual(ear.jobs.length, 1);
});

check('speech that resumes gives one final holding all of the audio', async () => {
  const ear = helper((_a, n) => (n === 1 ? 'How would you scale' : 'How would you scale a database?'));
  const voice = listen({ ear });
  const spoken = join(speech(900), quiet(260), speech(900));
  await feed(voice, join(quiet(500), spoken, quiet(1200)));
  assert.deepStrictEqual(voice.finals.map((f) => f.text), ['How would you scale a database?']);
  assert.strictEqual(ear.jobs.length, 2);
  assert.ok(find(ear.jobs[1], spoken) >= 0, 'the final decode must hold both halves and the pause');
});

check('an early decode that lands after speech resumed changes nothing', async () => {
  const slow = deferred();
  const voice = listen({ ear: helper((_a, n) => (n === 1 ? slow.promise : 'The whole question?')) });
  await feed(voice, join(quiet(500), speech(900), quiet(240), speech(300)));
  slow.resolve('Half a question');
  await flush();
  assert.strictEqual(voice.partialText, '');
  await feed(voice, join(speech(300), quiet(1200)));
  assert.deepStrictEqual(voice.finals.map((f) => f.text), ['The whole question?']);
});

check('the closing pause is short, longer or longest depending on the text', async () => {
  const pauses = {};
  for (const text of ['How does it work?', 'How does it work', 'Tell me about a time when']) {
    const voice = listen({ ear: helper(() => text) });
    await feed(voice, join(quiet(500), speech(900)));
    pauses[text] = await pauseUntilClosed(voice);
  }
  assert.deepStrictEqual(Object.values(pauses), [cfg.silenceMs, cfg.unsureSilenceMs, cfg.openSilenceMs]);
});

check('completeness: done, unsure and open endings', () => {
  for (const t of ['What is a closure?', 'That is all.', 'Stop!', 'यह कैसे काम करता है।', 'What is it for?']) assert.strictEqual(completeness(t), 'done', t);
  for (const t of ['What is a closure', 'explain indexes', '']) assert.strictEqual(completeness(t), 'unsure', t);
  for (const t of ['Tell me about a time when', 'Tell me about a time when...', 'Explain the', 'First,', 'So, um', 'the cache -']) {
    assert.strictEqual(completeness(t), 'open', t);
  }
});

check('a caption shown before the pause is replaced by the accurate text', async () => {
  const voice = listen({ ear: helper(() => 'Explain Kubernetes.', () => 'explain cooper netties'), partialEveryMs: 350 });
  await feed(voice, join(quiet(500), speech(900), quiet(240)));
  assert.strictEqual(voice.partialText, 'Explain Kubernetes.');
  assert.ok(voice.partials.includes('explain cooper netties'));
});

check('a slow caption does not overwrite the accurate early text', async () => {
  const slow = deferred(); // the helper serves the final first, so this order is the normal one
  const voice = listen({ ear: helper(() => 'Explain Kubernetes.', () => slow.promise), partialEveryMs: 350 });
  await feed(voice, join(quiet(500), speech(900), quiet(240)));
  assert.strictEqual(voice.partialText, 'Explain Kubernetes.');
  slow.resolve('explain cooper');
  await flush();
  assert.strictEqual(voice.partialText, 'Explain Kubernetes.');
});

// --- Background noise ---------------------------------------------------

async function sentencesOverNoise(...lead) {
  const ear = helper((_a, n) => `Sentence ${n}.`);
  const voice = listen({ ear });
  const audio = join(...lead, speech(1200, 0.2), quiet(700), speech(1200, 0.2), quiet(700), speech(1200, 0.2), quiet(1500));
  const noise = sound(audio.length / 16, 0.02);
  await feed(voice, audio.map((v, i) => v + noise[i]));
  // The noise alone may be decoded once before the floor has settled.
  const loud = ear.jobs.filter((a) => a.some((v) => Math.abs(v) > 6000));
  return loud.map((a) => Math.round(a.length / 16));
}

check('steady noise that starts loud does not merge separate sentences', async () => {
  const lengths = await sentencesOverNoise(quiet(4000));
  assert.strictEqual(lengths.length, 3, `decoded ${lengths} ms`);
});

// The first 10 level values are still ramping up from zero. trackFloor skips
// them until it holds 140 values, then counts them, so at 2.8 s the floor drops
// to a third of the room noise and the noise counts as speech for ~0.2 s.
check('a pause 2.8 s after the start is still a pause in steady noise', async () => {
  const lengths = await sentencesOverNoise(quiet(1400));
  assert.strictEqual(lengths.length, 3, `decoded ${lengths} ms`);
});

// --- Very long speech ---------------------------------------------------

check('over-long speech is cut at the quiet spot without losing or repeating audio', async () => {
  const ear = helper((_a, n) => `Part ${n}.`);
  const voice = listen({ ear, maxSegmentMs: 5000 });
  // The only gap long enough to fill the 100 ms the cut looks for is at 3.6 s.
  const spoken = join(speech(3600), quiet(140), speech(3000));
  await feed(voice, join(quiet(500), spoken, quiet(1200)));

  assert.deepStrictEqual(voice.finals.map((f) => f.text), ['Part 1.', 'Part 2.']);
  assert.deepStrictEqual(voice.finals.map((f) => f.utteranceId), [1, 2]);
  const whole = join(...ear.jobs);
  assert.ok(find(whole, spoken) >= 0, 'the two parts joined must be the original audio');
  const cut = ear.jobs[0].length - find(whole, spoken);
  assert.ok(cut >= 3600 * 16 && cut <= 3740 * 16, `cut at ${cut / 16} ms, not in the gap`);
});

check('a short last word after the cut is not lost', async () => {
  const ear = helper((_a, n) => `Part ${n}.`);
  const voice = listen({ ear, maxSegmentMs: 5000 });
  const word = sound(140, 0.1);
  // Pre-roll fills 160-200 ms, so the limit falls inside the last word.
  await feed(voice, join(quiet(500), speech(4600), quiet(100), word, quiet(1200)));
  assert.ok(find(join(...ear.jobs), word) >= 0, `dropped: ${JSON.stringify(voice.dropped)}`);
});

check('silence left over after the cut is not decoded as speech', async () => {
  const ear = helper((_a, n) => (n === 1 ? 'Tell me about a time when' : 'x'));
  const voice = listen({ ear, maxSegmentMs: 5000 });
  await feed(voice, join(quiet(500), speech(4100), quiet(2000)));
  const silent = ear.jobs.filter((a) => !a.some((v) => Math.abs(v) > 1000));
  assert.strictEqual(silent.length, 0, `${silent.length} silent decode(s)`);
});

// --- Finals waiting -----------------------------------------------------

check('helpers: waiting finals stay separate, in order, with their own ids', async () => {
  const jobs = [];
  const voice = listen({ ear: helper(() => { const d = deferred(); jobs.push(d); return d.promise; }), utteranceBase: 1000 });
  for (let i = 0; i < 3; i++) await feed(voice, join(quiet(400), speech(700), quiet(1100)));
  assert.strictEqual(jobs.length, 3);
  assert.strictEqual(voice.finals.length, 0);
  assert.strictEqual(voice.finalizing, true);
  for (const [i, job] of jobs.entries()) job.resolve(`Question ${i + 1}?`);
  await flush();
  assert.deepStrictEqual(voice.finals.map((f) => [f.text, f.utteranceId]), [['Question 1?', 1001], ['Question 2?', 1002], ['Question 3?', 1003]]);
  assert.strictEqual(voice.finalizing, false);
});

check('an older final does not wipe the text of the utterance that closed after it', async () => {
  const jobs = [];
  const voice = listen({ ear: helper(() => { const d = deferred(); jobs.push(d); return d.promise; }, () => 'live caption text'), partialEveryMs: 350 });
  for (let i = 0; i < 2; i++) await feed(voice, join(quiet(400), speech(700), quiet(1100)));
  assert.strictEqual(voice.pendingText, 'live caption text');
  jobs[0].resolve('First question?');
  await flush();
  assert.strictEqual(voice.finals.length, 1);
  assert.strictEqual(voice.pendingText, 'live caption text');
  jobs[1].resolve('Second question?');
  await flush();
  assert.strictEqual(voice.pendingText, '');
});

check('an utterance that decodes to nothing does not leave pending text behind', async () => {
  const voice = listen({ ear: helper(() => '', () => 'phantom caption'), partialEveryMs: 350 });
  await feed(voice, join(quiet(400), speech(700), quiet(3000)));
  assert.strictEqual(voice.finals.length, 0);
  assert.strictEqual(voice.pendingText, '');
});

check('whisper: one process at a time, finals queued apart and in order, no early decode', async () => {
  // Stands in for whisper-cli: reports how much audio it was given.
  const bin = path.join(tmp, 'whisper-cli');
  fs.writeFileSync(bin, '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in -f) f="$2";; -of) o="$2";; esac; shift; done\necho "$(($(wc -c < "$f")))" > "$o.txt"\n', { mode: 0o755 });
  const voice = listen({ engine: 'whisper', bin });
  const decodes = [];
  let running = 0;
  const transcribe = voice.transcribe.bind(voice);
  voice.transcribe = (audio, kind) => {
    decodes.push({ kind, silenceMs: voice.silenceMs, bytes: audio.length * 2 + 44 });
    assert.strictEqual(++running, 1, 'two whisper processes at once');
    return transcribe(audio, kind).then((text) => {
      running -= 1;
      return text;
    });
  };
  const landed = new Promise((resolve) => voice.on('final', () => voice.finals.length === 3 && resolve()));
  // Three utterances in one burst, before the first process can finish.
  const audio = join(...[500, 800, 1100].map((ms) => join(quiet(400), speech(ms), quiet(600))));
  for (let at = 0; at < audio.length; at += FRAME) {
    clock += 20;
    voice.push(audio.slice(at, at + FRAME));
  }
  assert.strictEqual(decodes.length, 1, 'the others must wait');
  assert.strictEqual(voice.finalQueue.length, 2);
  await landed;
  await flush();
  assert.deepStrictEqual(decodes.map((d) => d.kind), ['final', 'final', 'final']);
  assert.deepStrictEqual(voice.finals.map((f) => f.utteranceId), [1, 2, 3]);
  assert.deepStrictEqual(voice.finals.map((f) => Number(f.text)), decodes.map((d) => d.bytes));
  assert.strictEqual(voice.finalizing, false);
});

check('whisper: a pause alone starts no decode', async () => {
  const voice = listen({ engine: 'whisper' });
  let decodes = 0;
  voice.transcribe = () => Promise.resolve(`Text ${++decodes}.`);
  await feed(voice, join(quiet(500), speech(900), quiet(280)));
  assert.strictEqual(voice.speaking, true);
  assert.strictEqual(decodes, 0);
  await feed(voice, quiet(40));
  assert.strictEqual(decodes, 1);
});

// --- Reset --------------------------------------------------------------

for (const how of ['reset', 'clear']) {
  check(`${how}() drops a final and an early decode still in flight`, async () => {
    for (const pause of [240, 1200]) { // still open, then already closed
      const slow = deferred();
      const voice = listen({ ear: helper((_a, n) => (n === 1 ? slow.promise : 'New question?')) });
      await feed(voice, join(quiet(500), speech(900), quiet(pause)));
      assert.strictEqual(voice.speaking, pause === 240);
      voice[how]();
      slow.resolve('Old question?');
      await flush();
      assert.deepStrictEqual([voice.finals, voice.partials, voice.partialText, voice.pendingText], [[], [], '', '']);
      await feed(voice, join(speech(900), quiet(1200)));
      assert.deepStrictEqual(voice.finals.map((f) => f.text), ['New question?']);
      assert.strictEqual(voice.finalizing, false);
    }
  });
}

// --- Qwen ---------------------------------------------------------------

check('qwen: the live stream is cancelled, not ended, and the context is passed on', async () => {
  const qwen = qwenHelper(() => 'What is Redis?');
  const voice = listen({ qwen, qwenLanguage: 'hi', qwenContext: 'Redis, Postgres' });
  await feed(voice, join(quiet(500), speech(900), quiet(1200)));
  const id = qwen.calls[0][1];
  assert.deepStrictEqual(qwen.calls, [['start', id], ['transcribe', 'hi', 'Redis, Postgres'], ['cancel', id]]);
  assert.deepStrictEqual(voice.finals.map((f) => f.text), ['What is Redis?']);
});

check('qwen: a late live update does not overwrite the accurate early text', async () => {
  const qwen = qwenHelper(() => 'What is Redis?');
  const voice = listen({ qwen });
  await feed(voice, join(quiet(500), speech(900), quiet(240)));
  assert.strictEqual(voice.partialText, 'What is Redis?');
  qwen.onPartial('what is ready');
  assert.strictEqual(voice.partialText, 'What is Redis?');
});

// --- flushLive ----------------------------------------------------------

check('flushLive in a pause waits for the early decode instead of starting another', async () => {
  const slow = deferred();
  const ear = helper(() => slow.promise);
  const voice = listen({ ear });
  await feed(voice, join(quiet(500), speech(900), quiet(240)));
  const flushed = voice.flushLive(2000);
  slow.resolve('What is a closure?');
  assert.strictEqual(await flushed, 'What is a closure?');
  assert.strictEqual(ear.jobs.length, 1);
});

check('flushLive gives up on a stuck early decode at its timeout', async () => {
  const voice = listen({ ear: helper(() => new Promise(() => {})) });
  await feed(voice, join(quiet(500), speech(900), quiet(240)));
  const started = process.hrtime.bigint();
  assert.strictEqual(await voice.flushLive(60), '');
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms >= 50 && ms < 1000, `took ${ms} ms`);
});

check('qwen: flushLive in a pause waits for the early decode', async () => {
  const slow = deferred();
  const voice = listen({ qwen: qwenHelper(() => slow.promise) });
  await feed(voice, join(quiet(500), speech(900), quiet(240)));
  const flushed = voice.flushLive(2000);
  setTimeout(() => slow.resolve('What is Redis?'), 20);
  assert.strictEqual(await flushed, 'What is Redis?');
});

(async () => {
  Date.now = () => clock;
  let failures = 0;
  for (const { name, fn } of cases) {
    seed = 1;
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
    failures += 1;
      console.log(`FAIL ${name}\n     ${err.message}`);
    }
  }
  Date.now = realNow;
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${failures ? `${failures} FAILED` : 'all voice pipeline cases passed'}`);
  process.exit(failures ? 1 : 0);
})();
