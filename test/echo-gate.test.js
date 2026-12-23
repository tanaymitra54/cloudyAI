'use strict';

// EchoGate: the interviewer's voice coming back through the loudspeaker must
// not be transcribed as the user's, and the user's own voice must survive.

const assert = require('assert');
const { EventEmitter } = require('events');
const { EchoGate, isEchoOf, untilHeard } = require('../src/main/audio/EchoGate');

const FRAME = 320;
const ROOM = 0.001;

let failures = 0;
let total = 0;

function run(name, fn) {
  total++;
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}
const check = (name, fn) => run(name, fn);

function randomFrom(seed) {
  let s = seed;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/** Loudness per 20 ms frame of someone talking: syllables, gaps, and pauses. */
function talk(seed, frames) {
  const random = randomFrom(seed);
  const out = [];
  while (out.length < frames) {
    const length = 4 + Math.floor(random() * 10);
    const peak = 0.05 + random() * 0.15;
    for (let i = 0; i < length; i++) out.push(peak * (0.6 + 0.4 * Math.sin((Math.PI * (i + 0.5)) / length)));
    const gap = random() < 0.15 ? 20 + random() * 30 : 1 + random() * 5;
    for (let i = 0; i < gap; i++) out.push(0);
  }
  return out.slice(0, frames);
}

const silence = (frames) => new Array(frames).fill(0);

function audio(curve, seed, room = 0) {
  const random = randomFrom(seed);
  const out = new Int16Array(curve.length * FRAME);
  for (let i = 0; i < out.length; i++) {
    out[i] = (random() * 2 - 1) * Math.sqrt(3) * Math.hypot(curve[Math.floor(i / FRAME)], room) * 32767;
  }
  return out;
}

const loudness = (pcm, f) => {
  let sum = 0;
  for (let i = f * FRAME; i < (f + 1) * FRAME; i++) sum += pcm[i] ** 2;
  return Math.sqrt(sum / FRAME) / 32768;
};

/**
 * Play both curves through one gate, frame by frame, as the two legs arrive.
 * `echo` adds the system waveform itself, `lag` frames later and quieter.
 */
function call(system, microphone, echo = null, gate = new EchoGate()) {
  const sys = audio(system, 7);
  const mic = audio(microphone, 8, ROOM);
  if (echo) {
    const end = Math.min(mic.length, (echo.until ?? Infinity) * FRAME);
    for (let i = echo.lag * FRAME; i < end; i++) {
      mic[i] = Math.max(-32768, Math.min(32767, mic[i] + sys[i - echo.lag * FRAME] * echo.gain));
    }
  }
  const out = new Int16Array(mic.length);
  const paths = [];
  for (let at = 0; at < mic.length; at += FRAME) {
    gate.reference(sys.subarray(at, at + FRAME));
    out.set(gate.process(mic.subarray(at, at + FRAME)), at);
    paths.push(gate.path);
  }
  return { gate, mic, out, paths };
}

/** Share of loud frames in a range that came out at least 12 dB quieter. */
function suppressed({ mic, out }, from, to, loud = () => true) {
  let all = 0;
  let cut = 0;
  for (let f = from; f < to; f++) {
    if (!loud(f) || loudness(mic, f) < 0.02) continue;
    all++;
    if (loudness(out, f) < loudness(mic, f) * 0.25) cut++;
  }
  assert.ok(all > 10, 'nothing loud to measure');
  return cut / all;
}

// --- Learning the echo ---------------------------------------------------

for (const [lag, gain] of [[4, 0.5], [12, 0.3], [22, 0.4]]) {
  check(`echo ${lag * 20} ms late at ${gain} is learned and turned down`, () => {
    const them = talk(1, 1000);
    const result = call(them, silence(1000), { lag, gain });
    assert.ok(result.gate.path, 'no path learned');
    assert.ok(Math.abs(result.gate.path.lag - lag) <= 1, `lag ${result.gate.path.lag}`);
    assert.ok(Math.abs(result.gate.path.gain - gain) < 0.1, `gain ${result.gate.path.gain}`);
    const share = suppressed(result, 300, 1000);
    assert.ok(share > 0.95, `only ${Math.round(share * 100)}% suppressed`);
  });
}

check('the user talking over the echo is let through', () => {
  const them = talk(1, 1000);
  const mine = silence(500).concat(silence(500).map((_, i) => (i % 25 < 20 ? 0.3 : 0)));
  const result = call(them, mine, { lag: 8, gain: 0.3 });
  assert.ok(result.paths[499], 'the echo should be learned before the user speaks');
  const share = suppressed(result, 500, 1000, (f) => mine[f] > 0);
  assert.ok(share < 0.02, `${Math.round(share * 100)}% of the user's speech was cut`);
});

check('the user talking while the other side is quiet is untouched', () => {
  const them = talk(1, 600).concat(silence(200));
  const mine = silence(640).concat(silence(160).map((_, i) => (i % 25 < 20 ? 0.05 : 0)));
  const result = call(them, mine, { lag: 8, gain: 0.3 });
  assert.ok(result.paths[599]);
  assert.deepStrictEqual(result.out.subarray(640 * FRAME), result.mic.subarray(640 * FRAME));
});

check('the path is dropped when the echo stops, and the microphone is untouched again', () => {
  const them = talk(1, 1200);
  const result = call(them, silence(1200), { lag: 8, gain: 0.4, until: 500 }); // headphones at 10 s
  assert.ok(result.paths[499], 'learned before');
  assert.strictEqual(result.gate.path, null);
  assert.deepStrictEqual(result.out.subarray(1100 * FRAME), result.mic.subarray(1100 * FRAME));
});

// --- Never inventing an echo ----------------------------------------------

check('one person talking while the other is silent never creates a path', () => {
  for (const [sys, mic] of [[silence(800), talk(2, 800)], [talk(2, 800), silence(800)]]) {
    const result = call(sys, mic);
    assert.ok(result.paths.every((p) => p === null));
    assert.deepStrictEqual(result.out, result.mic);
  }
});

check('taking turns never creates a path', () => {
  const turn = (seed, on) => silence(1200).map((_, f) => (Math.floor(f / 200) % 2 === on ? talk(seed, 1200)[f] : 0));
  const result = call(turn(3, 0), turn(4, 1));
  assert.ok(result.paths.every((p) => p === null));
});

check('a one-word reply 300 ms after a one-word question is not taken for an echo', () => {
  const word = (at) => silence(200).map((_, f) => (f >= at && f < at + 18 ? 0.1 * Math.sin((Math.PI * (f - at + 0.5)) / 18) : 0));
  const result = call(word(100), word(115));
  const first = result.paths.findIndex(Boolean);
  assert.strictEqual(first, -1, `path learned at frame ${first}: ${JSON.stringify(result.paths[first])}`);
});

check('two people talking at once for a minute never creates a path', () => {
  const learned = [];
  for (let seed = 1; seed <= 20; seed++) {
    if (call(talk(seed, 3000), talk(seed + 5000, 3000)).paths.some(Boolean)) learned.push(seed);
  }
  assert.strictEqual(learned.length, 0, `path learned in ${learned.length} of 20 calls`);
});

// --- Pass-through -----------------------------------------------------------

check('without a reference, audio passes unchanged in any chunk size', () => {
  const mic = audio(talk(5, 200), 9);
  for (const chunk of [320, 1600, 137, 4096]) {
    const gate = new EchoGate();
    const parts = [];
    for (let at = 0; at < mic.length; at += chunk) parts.push(gate.process(mic.subarray(at, at + chunk)));
    assert.deepStrictEqual(Int16Array.from(parts.flatMap((p) => [...p])), mic, `chunk ${chunk}`);
  }
});

check('digital silence passes through at full length', () => {
  const gate = new EchoGate();
  gate.reference(new Int16Array(16000));
  assert.deepStrictEqual(gate.process(new Int16Array(16000)), new Int16Array(16000));
});

// --- Same words at the same time --------------------------------------------

const asked = [{ text: 'How would you design a rate limiter?', start: 1000, end: 3000 }];
const mine = (text, start, end) => ({ text, start, end });

check('isEchoOf: the same words at the same time are an echo', () => {
  assert.strictEqual(isEchoOf(mine('how would you design a rate limiter', 1150, 3200), asked), true);
});

check('isEchoOf: a few misheard words still match', () => {
  assert.strictEqual(isEchoOf(mine('how would you sign a great limiter', 1150, 3200), asked), true);
});

check('isEchoOf: an echo spread over two of their lines matches', () => {
  const lines = [mine('How would you design', 1000, 2000), mine('a rate limiter?', 2100, 3000)];
  assert.strictEqual(isEchoOf(mine('how would you design a rate limiter', 1100, 3100), lines), true);
});

check('isEchoOf: Hindi text matches too', () => {
  assert.strictEqual(isEchoOf(mine('यह कैसे काम करता है', 100, 1100), [mine('यह कैसे काम करता है?', 0, 1000)]), true);
});

check('isEchoOf: different words at the same time are not an echo', () => {
  assert.strictEqual(isEchoOf(mine('sorry could I just finish my point', 1150, 3200), asked), false);
});

check('isEchoOf: repeating the question afterwards is not an echo', () => {
  assert.strictEqual(isEchoOf(mine('how would you design a rate limiter', 3300, 5300), asked), false);
  assert.strictEqual(isEchoOf(mine('how would you design a rate limiter', 3000, 5000), asked), false);
});

check('isEchoOf: empty text, no lines and unusable times are not an echo', () => {
  assert.strictEqual(isEchoOf(mine('', 1000, 3000), asked), false);
  assert.strictEqual(isEchoOf(mine('how would you', 1000, 3000), []), false);
  assert.strictEqual(isEchoOf(mine('how would you', 3000, 3000), asked), false);
  assert.strictEqual(isEchoOf(mine('how would you', undefined, 3000), asked), false);
});

check('isEchoOf: repeating the last words right after the question is not an echo', () => {
  // 650 ms of speech starting 40 ms after they stopped; t.end + 500 covers most of it.
  assert.strictEqual(isEchoOf(mine('a rate limiter', 3040, 3690), asked), false);
});

check('isEchoOf: speaking during a long turn is not an echo because it shares common words', () => {
  const turn = mine(
    'So the way the team works is that we have a set of services and each one of them has an owner, and what I would like ' +
      'to know about is how you think about the events that come in and the size of the queue, and do you have a question ' +
      'on that, and then we test it at the end of the week and look at the first thing that broke',
    0,
    25000
  );
  for (const line of [
    'I have a question about that',
    'What is the size of the team',
    'And how do you test it',
    'Sure so the first thing I would do is look at the events',
  ]) {
    assert.strictEqual(isEchoOf(mine(line, 10000, 12000), [turn]), false, line);
  }
  assert.strictEqual(isEchoOf(mine('we have a set of services and each one has an owner', 3000, 6000), [turn]), true);
});

check('the microphone is left alone once system audio stops arriving', () => {
  const { gate } = call(talk(1, 1000), silence(1000), { lag: 4, gain: 0.5 });
  assert.ok(gate.path, 'an echo path was learned');
  gate.sys.fill(0.3); // the feed died on a loud frame
  const own = audio(talk(9, 200), 9).map((v) => v * 0.2);
  const heard = [];
  for (let at = 0; at + 320 <= own.length; at += 320) heard.push(gate.process(own.subarray(at, at + 320)));
  assert.deepStrictEqual(heard.slice(26).flatMap((f) => [...f]), [...own.subarray(26 * 320)]);
});

check('untilHeard waits only while their overlapping sentence has no words yet', () => {
  const them = (live) => Object.assign(new EventEmitter(), { inFlight: () => live });
  assert.strictEqual(untilHeard(null, 2000), null);
  assert.strictEqual(untilHeard(them(null), 2000), null);
  assert.strictEqual(untilHeard(them({ text: 'Can you', start: 1000 }), 2000), null);
  assert.strictEqual(untilHeard(them({ text: '', start: 2500 }), 2000), null, 'they started after me');
  const silent = them({ text: '', start: 1000 });
  assert.ok(untilHeard(silent, 2000, 10) instanceof Promise);
  assert.strictEqual(silent.listenerCount('partial'), 1);
  silent.emit('partial', 'Can you explain');
  assert.strictEqual(silent.listenerCount('partial') + silent.listenerCount('final'), 0);
});

console.log(`\n${failures ? `${failures}/${total} FAILED` : 'all echo gate cases passed'}`);
process.exit(failures ? 1 : 0);
