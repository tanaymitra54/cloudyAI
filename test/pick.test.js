'use strict';

// Picker tests for ⌘J: newest question wins, including during the gap between
// the live partial clearing and the final landing in `turns`.

const assert = require('assert');
const { pickQuestion, pickForAnswer, shouldSkipAnswer, conversationFor, formatHistoryRow } = require('../src/main/pick');

const now = Date.now();
const Q1 = 'What is a closure in JavaScript?';
const Q2 = 'How would you design a rate limiter?';

let failures = 0;
let total = 0;

function check(name, fn) {
  total++;
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

// --- In-flight text wins -------------------------------------------------

check('finalize gap: pending Q2 beats committed Q1', () => {
  const picked = pickQuestion({
    turns: [{ text: Q1, at: now - 3000, utteranceId: 'u1' }],
    pendingText: Q2,
    speaking: false,
    now,
  });
  assert.ok(picked, 'expected a pick');
  assert.strictEqual(picked.text, Q2);
  assert.strictEqual(picked.source, 'pending');
});

check('still speaking: partial Q2 is not glued onto Q1', () => {
  const picked = pickQuestion({
    turns: [{ text: Q1, at: now - 3000, utteranceId: 'u1' }],
    partial: Q2,
    speaking: true,
    now,
  });
  assert.ok(picked, 'expected a pick');
  assert.strictEqual(picked.text, Q2);
  assert.strictEqual(picked.source, 'partial');
  assert.ok(!picked.text.includes(Q1), 'must not contain the older question');
});

check('pending wins over partial when both are present', () => {
  const picked = pickQuestion({
    pendingText: Q2,
    partial: 'how would you design',
    speaking: true,
    now,
  });
  assert.strictEqual(picked.text, Q2);
  assert.strictEqual(picked.source, 'pending');
});

// --- Age cap and no walking back ----------------------------------------

check('old question is excluded by the age cap', () => {
  const picked = pickQuestion({
    turns: [
      { text: Q1, at: now - 120000, utteranceId: 'u1' },
      { text: 'I worked at a startup where we built payments.', at: now - 5000, utteranceId: 'u2' },
    ],
    now,
  });
  assert.ok(picked, 'expected the recent turn');
  assert.notStrictEqual(picked.text, Q1);
  assert.strictEqual(picked.utteranceId, 'u2');
});

check('every turn too old returns null', () => {
  const picked = pickQuestion({
    turns: [{ text: Q1, at: now - 120000, utteranceId: 'u1' }],
    now,
  });
  assert.strictEqual(picked, null);
});

check('short question is still the subject', () => {
  const picked = pickQuestion({
    turns: [{ text: 'Why?', at: now - 1000, utteranceId: 'u1' }],
    now,
  });
  assert.ok(picked);
  assert.strictEqual(picked.text, 'Why?');
  assert.strictEqual(picked.source, 'turn');
});

check('narration after a question is the newest subject', () => {
  const narration = 'I worked at a startup where we built a payment system.';
  const picked = pickQuestion({
    turns: [
      { text: Q1, at: now - 6000, utteranceId: 'u1' },
      { text: narration, at: now - 2000, utteranceId: 'u2' },
    ],
    now,
  });
  assert.ok(picked);
  assert.strictEqual(picked.text, narration);
  assert.strictEqual(picked.utteranceId, 'u2');
});

// --- Fragment merging ---------------------------------------------------

check('split question fragments merge', () => {
  const picked = pickQuestion({
    turns: [
      { text: 'Can you walk me through', at: now - 1500, utteranceId: 'u1' },
      { text: 'how you would design a rate limiter?', at: now, utteranceId: 'u2' },
    ],
    now,
  });
  assert.ok(picked);
  assert.strictEqual(picked.text, 'Can you walk me through how you would design a rate limiter?');
  assert.strictEqual(picked.utteranceId, 'u2');
});

check('no merge across a finished sentence', () => {
  const picked = pickQuestion({
    turns: [
      { text: 'Thanks.', at: now - 2000, utteranceId: 'u1' },
      { text: 'Can you explain indexes?', at: now - 1000, utteranceId: 'u2' },
    ],
    now,
  });
  assert.ok(picked);
  assert.strictEqual(picked.text, 'Can you explain indexes?');
});

check('no merge across a long gap', () => {
  const picked = pickQuestion({
    turns: [
      { text: 'Can you walk me through', at: now - 9000, utteranceId: 'u1' },
      { text: 'how you would design a rate limiter?', at: now, utteranceId: 'u2' },
    ],
    now,
  });
  assert.strictEqual(picked.text, 'how you would design a rate limiter?');
});

check('merge stops after three turns', () => {
  const picked = pickQuestion({
    turns: [
      { text: 'so', at: now - 3000, utteranceId: 'u1' },
      { text: 'can you tell me', at: now - 2000, utteranceId: 'u2' },
      { text: 'how indexes', at: now - 1000, utteranceId: 'u3' },
      { text: 'work in postgres?', at: now, utteranceId: 'u4' },
    ],
    now,
  });
  assert.strictEqual(picked.text, 'can you tell me how indexes work in postgres?');
});

// --- Hygiene ------------------------------------------------------------

check('empty and whitespace turns are ignored', () => {
  const picked = pickQuestion({
    turns: [
      { text: Q1, at: now - 3000, utteranceId: 'u1' },
      { text: '   ', at: now - 1000, utteranceId: 'u2' },
    ],
    now,
  });
  assert.strictEqual(picked.text, Q1);
  assert.strictEqual(picked.utteranceId, 'u1');
});

check('returned text is trimmed and capped at 2000 chars', () => {
  const long = `${'word '.repeat(600)}?`;
  const picked = pickQuestion({
    turns: [{ text: `  ${long}  `, at: now, utteranceId: 'u1' }],
    now,
  });
  assert.ok(picked.text.length <= 2000);
  assert.strictEqual(picked.text, picked.text.trim());
});

check('no input at all returns null', () => {
  assert.strictEqual(pickQuestion({}), null);
  assert.strictEqual(pickQuestion({ turns: [], partial: '', pendingText: '', now }), null);
});

check('single-word in-flight text is not enough', () => {
  const picked = pickQuestion({
    turns: [{ text: Q1, at: now - 1000, utteranceId: 'u1' }],
    partial: 'Why',
    speaking: true,
    now,
  });
  assert.strictEqual(picked.text, Q1);
  assert.strictEqual(picked.source, 'turn');
});

// --- Skip decision ------------------------------------------------------

const busySame = {
  engineBusy: true,
  lastAnswered: { text: Q1, at: now - 1000, utteranceId: 'u1' },
  picked: { text: Q1, at: now - 1000, utteranceId: 'u1' },
};

check('skip: same utterance while busy', () => {
  assert.strictEqual(shouldSkipAnswer(busySame), true);
});

check('skip: different utterance while busy', () => {
  assert.strictEqual(
    shouldSkipAnswer({ ...busySame, picked: { ...busySame.picked, utteranceId: 'u2' } }),
    false
  );
});

check('skip: not busy', () => {
  assert.strictEqual(shouldSkipAnswer({ ...busySame, engineBusy: false }), false);
});

check('skip: missing ids are never skipped', () => {
  assert.strictEqual(
    shouldSkipAnswer({ engineBusy: true, lastAnswered: { text: Q1 }, picked: { text: Q1 } }),
    false
  );
  assert.strictEqual(
    shouldSkipAnswer({ engineBusy: true, lastAnswered: null, picked: busySame.picked }),
    false
  );
  assert.strictEqual(
    shouldSkipAnswer({ engineBusy: true, lastAnswered: busySame.lastAnswered, picked: null }),
    false
  );
  assert.strictEqual(shouldSkipAnswer({}), false);
});

// --- Unified session rows ------------------------------------------------

check('typed question is eligible as the newest turn', () => {
  const picked = pickQuestion({
    turns: [
      { role: 'user', source: 'voice', text: Q1, at: now - 4000, utteranceId: 1, speaker: 'them' },
      { role: 'assistant', source: 'assistant', text: 'An answer about closures.', at: now - 3500, questionId: 'q1' },
      { role: 'user', source: 'typed', text: 'Change it to use a hash map', at: now - 1000, questionId: 'q2' },
    ],
    now,
  });
  assert.strictEqual(picked.text, 'Change it to use a hash map');
  assert.strictEqual(picked.source, 'turn');
});

check('screenshot question is eligible and assistant rows are ignored', () => {
  const picked = pickQuestion({
    turns: [
      { role: 'user', source: 'screenshot', text: 'Solve the problem on screen', at: now - 3000, questionId: 'q1', images: ['data:image/png;base64,AAA'] },
      { role: 'assistant', source: 'assistant', text: 'Use a sliding window.', at: now - 2500, questionId: 'q1' },
    ],
    now,
  });
  assert.strictEqual(picked.text, 'Solve the problem on screen');
});

check('new voice question beats an older typed or screenshot turn', () => {
  const picked = pickQuestion({
    turns: [
      { role: 'user', source: 'screenshot', text: 'Solve the problem on screen', at: now - 6000, utteranceId: null },
      { role: 'user', source: 'typed', text: 'Explain your answer', at: now - 3000, utteranceId: null },
      { role: 'user', source: 'voice', text: 'Why does that work?', at: now - 500, utteranceId: 7, speaker: 'them' },
    ],
    now,
  });
  assert.strictEqual(picked.text, 'Why does that work?');
  assert.strictEqual(picked.utteranceId, 7);
  assert.strictEqual(picked.speaker, 'them');
});

check('typed follow-up does not merge with a trailing voice fragment', () => {
  const picked = pickQuestion({
    turns: [
      { role: 'user', source: 'voice', text: 'Can you walk me through', at: now - 1000, utteranceId: 1 },
      { role: 'user', source: 'typed', text: 'Why does that work?', at: now },
    ],
    now,
  });
  assert.strictEqual(picked.text, 'Why does that work?');
});

// --- Full conversation ---------------------------------------------------

check('conversation: every turn is kept, oldest first', () => {
  const conv = conversationFor(
    [{ text: 'a' }, { text: 'b' }, { text: 'c' }],
    'd'
  );
  assert.deepStrictEqual(conv, ['a', 'b', 'c']);
});

check('conversation: the trigger line is not repeated', () => {
  const conv = conversationFor([{ text: 'a' }, { text: 'b' }], 'b');
  assert.deepStrictEqual(conv, ['a']);
});

check('conversation: newest kept when the cap is hit', () => {
  const turns = [{ text: 'old'.repeat(50) }, { text: 'newest question here' }];
  const conv = conversationFor(turns, '', 30);
  assert.deepStrictEqual(conv, ['newest question here']);
});

check('conversation: empty input is safe', () => {
  assert.deepStrictEqual(conversationFor([], ''), []);
  assert.deepStrictEqual(conversationFor(undefined, undefined), []);
});

check('conversation: roles and screenshot references are formatted explicitly', () => {
  const rows = [
    { role: 'user', source: 'screenshot', text: Q1, images: ['data:image/png;base64,AAA'], questionId: 'q1' },
    { role: 'assistant', source: 'assistant', text: 'Use a hash map.', questionId: 'q1' },
    { role: 'user', source: 'typed', text: 'Why does that work?', questionId: 'q2' },
  ];
  assert.deepStrictEqual(conversationFor(rows, 'Why does that work?', 12000, { excludeQuestionId: 'q2' }), [
    `User (screenshot): ${Q1} [1 screenshot attached]`,
    'Assistant answer: Use a hash map.',
  ]);
});

// --- Interviewer first ---------------------------------------------------

const said = (speaker, text, ago, utteranceId) => ({ role: 'user', source: 'voice', speaker, text, at: now - ago, utteranceId });

check('answer: the interviewer beats a newer line from the user', () => {
  const picked = pickForAnswer({ turns: [said('them', Q1, 8000, 1), said('me', 'Let me think about that.', 1000, 1001)], now });
  assert.strictEqual(picked.text, Q1);
  assert.strictEqual(picked.speaker, 'them');
  assert.strictEqual(picked.utteranceId, 1);
});

check('answer: the user\'s own line only after 20 s without the interviewer', () => {
  const own = said('me', 'I would start with a hash map.', 1000, 1001);
  assert.strictEqual(pickForAnswer({ turns: [said('them', Q1, 19900, 1), own], now }).speaker, 'them');
  const picked = pickForAnswer({ turns: [said('them', Q1, 60000, 1), own], now });
  assert.strictEqual(picked.text, own.text);
  assert.strictEqual(picked.speaker, 'me');
});

check('answer: a typed question counts with the interviewer', () => {
  const typed = { role: 'user', source: 'typed', text: 'Use a hash map instead', at: now - 3000 };
  const own = said('me', 'Right, so as I said.', 500, 1001);
  assert.strictEqual(pickForAnswer({ turns: [typed, own], now }).text, typed.text);
  assert.strictEqual(pickForAnswer({ turns: [said('them', Q1, 6000, 1), typed, own], now }).text, typed.text);
  assert.strictEqual(pickForAnswer({ turns: [typed, said('them', Q2, 1000, 2), own], now }).text, Q2);
});

check('answer: live text of the interviewer beats live text of the user', () => {
  const picked = pickForAnswer({
    them: { partial: Q2, speaking: true },
    me: { partial: 'yes so I think', speaking: true },
    turns: [said('them', Q1, 3000, 1)],
    now,
  });
  assert.deepStrictEqual([picked.text, picked.source, picked.speaker], [Q2, 'partial', 'them']);
});

check('answer: the interviewer\'s committed question beats live text of the user', () => {
  const picked = pickForAnswer({ me: { partial: 'yes so I think', speaking: true }, turns: [said('them', Q1, 3000, 1)], now });
  assert.deepStrictEqual([picked.text, picked.speaker], [Q1, 'them']);
});

check('answer: live or pending text of the user when there is nothing else', () => {
  for (const me of [{ partial: 'how do indexes work', speaking: true }, { pendingText: 'how do indexes work' }]) {
    const picked = pickForAnswer({ me, now });
    assert.deepStrictEqual([picked.text, picked.speaker], ['how do indexes work', 'me']);
  }
});

check('answer: the interviewer\'s sentence survives the user saying something in the middle', () => {
  const picked = pickForAnswer({
    turns: [said('them', 'Can you walk me through', 2500, 1), said('me', 'Mm.', 1500, 1001), said('them', 'how you would design a rate limiter?', 500, 2)],
    now,
  });
  assert.strictEqual(picked.text, 'Can you walk me through how you would design a rate limiter?');
});

check('answer: nothing at all returns null', () => {
  assert.strictEqual(pickForAnswer(), null);
  assert.strictEqual(pickForAnswer({ turns: null, now }), null);
  assert.strictEqual(pickForAnswer({ turns: [said('them', Q1, 60000, 1)], now }), null);
});

check('history: every kind of row has its own label', () => {
  assert.strictEqual(formatHistoryRow(said('them', 'Hi', 0)), 'Interviewer: Hi');
  assert.strictEqual(formatHistoryRow(said('me', 'Hi', 0)), 'Me: Hi');
  assert.strictEqual(formatHistoryRow({ role: 'user', source: 'typed', text: 'Hi' }), 'User: Hi');
  assert.strictEqual(formatHistoryRow({ role: 'user', source: 'screenshot', text: 'Hi' }), 'User (screenshot): Hi [screenshot question]');
  assert.strictEqual(formatHistoryRow({ role: 'assistant', source: 'assistant', text: 'Hi' }), 'Assistant answer: Hi');
});

console.log(`\n${failures === 0 ? `all ${total} pick cases passed` : `${failures}/${total} FAILED`}`);
process.exit(failures ? 1 : 0);
