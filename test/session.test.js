'use strict';

// Session-history tests: one chronological record of voice, typed and
// screenshot user turns plus completed assistant answers, and the prompts
// built from it for follow-up questions.

const assert = require('assert');
const session = require('../src/main/session');
const { pickQuestion, conversationFor, CONVERSATION_MAX_CHARS } = require('../src/main/pick');
const { buildUserPrompt } = require('../src/main/prompts');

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

const now = Date.now();
const IMG_A = 'data:image/png;base64,AAA';
const IMG_B = 'data:image/png;base64,BBB';

function askPair(history, { text, source = 'typed', images = null, at, answer, speaker = null, utteranceId = null }) {
  const user = session.addUserTurn(history, {
    text,
    source,
    images,
    at,
    speaker,
    utteranceId,
  });
  if (answer !== undefined) {
    session.addAssistantTurn(history, { questionId: user.questionId, text: answer, at: at + 1000 });
  }
  return user;
}

check('typed question becomes the newest turn', () => {
  const history = [];
  askPair(history, { text: 'What is a closure?', at: now - 5000, answer: 'A closure captures its scope.' });
  const typed = askPair(history, { text: 'Change it to use a hash map', at: now - 1000 });
  const picked = pickQuestion({ turns: history, now });
  assert.strictEqual(picked.text, 'Change it to use a hash map');
  assert.strictEqual(picked.utteranceId, null);
  assert.strictEqual(typed.role, 'user');
  assert.strictEqual(typed.source, 'typed');
});

check('screenshot question becomes the newest turn and a newer voice turn wins again', () => {
  const history = [];
  askPair(history, {
    text: 'Solve the coding problem on screen',
    source: 'screenshot',
    images: [IMG_A],
    at: now - 4000,
    answer: 'Use a sliding window.',
  });
  let picked = pickQuestion({ turns: history, now });
  assert.strictEqual(picked.text, 'Solve the coding problem on screen');

  // A new typed follow-up is newer than the screenshot question.
  askPair(history, { text: 'Explain your answer', at: now - 2000 });
  picked = pickQuestion({ turns: history, now });
  assert.strictEqual(picked.text, 'Explain your answer');

  // A new voice question is newer still and wins.
  const voice = session.addUserTurn(history, {
    text: 'What is the time complexity of that?',
    source: 'voice',
    speaker: 'them',
    utteranceId: 9,
    at: now - 500,
  });
  picked = pickQuestion({ turns: history, now });
  assert.strictEqual(picked.text, 'What is the time complexity of that?');
  assert.strictEqual(picked.utteranceId, 9);
  assert.strictEqual(picked.speaker, 'them');
  assert.strictEqual(voice.role, 'user');
});

check('assistant answers are ignored by the question picker', () => {
  const history = [];
  askPair(history, { text: 'Why does that work?', at: now - 1000, answer: 'Because lookup is O(1).' });
  const picked = pickQuestion({ turns: history, now });
  assert.strictEqual(picked.text, 'Why does that work?');
  assert.ok(!picked.text.includes('Assistant'));
});

check('an explicit typed question is not merged with an unfinished voice fragment', () => {
  const history = [];
  session.addUserTurn(history, {
    text: 'Can you walk me through',
    source: 'voice',
    speaker: 'them',
    utteranceId: 1,
    at: now - 1000,
  });
  session.addUserTurn(history, { text: 'Why does that work?', source: 'typed', at: now });
  const picked = pickQuestion({ turns: history, now });
  assert.strictEqual(picked.text, 'Why does that work?');
});

check('follow-up prompt receives the previous assistant answer with explicit roles', () => {
  const history = [];
  askPair(history, {
    text: 'How do you find the first non-repeating character?',
    source: 'screenshot',
    images: [IMG_A],
    at: now - 5000,
    answer: 'Use a hash map of character counts, then return the first count of one. It runs in O(n).',
  });
  const follow = askPair(history, { text: 'Why does that work?', at: now - 1000 });

  const conversation = conversationFor(history, follow.text, CONVERSATION_MAX_CHARS, {
    excludeQuestionId: follow.questionId,
  });
  assert.deepStrictEqual(conversation, [
    `User (screenshot): How do you find the first non-repeating character? [1 screenshot attached]`,
    'Assistant answer: Use a hash map of character counts, then return the first count of one. It runs in O(n).',
  ]);

  const prompt = buildUserPrompt({
    transcript: follow.text,
    conversation,
    profile: 'interview',
    screenshot: false,
    historyImages: 1,
    currentImages: 0,
  });
  assert.ok(prompt.includes('<conversation>'));
  assert.ok(prompt.includes('Assistant answer: Use a hash map of character counts'));
  assert.ok(prompt.includes('<latest_question>\nWhy does that work?\n</latest_question>'));
  assert.ok(prompt.includes('<earlier_screenshot>'));
  assert.ok(/follow-up/i.test(prompt));
  // Current question appears once, only inside <latest_question>.
  const matches = prompt.match(/Why does that work\?/g) || [];
  assert.strictEqual(matches.length, 1);
  assert.ok(!/<conversation>[\s\S]*Why does that work\?[\s\S]*<\/conversation>/.test(prompt));
});

check('screenshot turn remains usable on the next question', () => {
  const history = [];
  const shot = askPair(history, {
    text: 'Solve this coding problem on screen',
    source: 'screenshot',
    images: [IMG_A, IMG_B],
    at: now - 4000,
    answer: 'Use two pointers.',
  });
  const follow = askPair(history, { text: 'Change it to use a hash map', at: now - 1000 });

  const plan = session.collectPromptImages(history, follow.questionId, { maxImages: 3, recentUserTurns: 2 });
  assert.strictEqual(plan.currentCount, 0);
  assert.strictEqual(plan.historyCount, 2);
  assert.deepStrictEqual(plan.images, [IMG_A, IMG_B]);
  assert.strictEqual(plan.historyTurns[0].questionId, shot.questionId);

  const conversation = conversationFor(history, follow.text, CONVERSATION_MAX_CHARS, {
    excludeQuestionId: follow.questionId,
  });
  assert.ok(conversation[0].includes('[2 screenshots attached]'));
  assert.ok(conversation[1].startsWith('Assistant answer: Use two pointers.'));
});

check('prompt image limit is bounded and old screenshots are dropped', () => {
  const history = [];
  askPair(history, {
    text: 'First screenshot',
    source: 'screenshot',
    images: Array.from({ length: 5 }, (_, i) => `data:image/png;base64,${i}`),
    at: now - 9000,
    answer: 'First answer',
  });
  askPair(history, { text: 'Second question', source: 'typed', at: now - 7000, answer: 'Second answer' });
  askPair(history, { text: 'Third question', source: 'typed', at: now - 5000, answer: 'Third answer' });
  const follow = askPair(history, { text: 'Fourth question', source: 'typed', at: now - 1000 });

  const recent = session.collectPromptImages(history, follow.questionId, { maxImages: 3, recentUserTurns: 2 });
  // First screenshot is three user turns back, outside recentUserTurns: no images.
  assert.strictEqual(recent.images.length, 0);
  assert.strictEqual(recent.historyCount, 0);

  // A turn with five current images only sends at most maxImages.
  const many = session.addUserTurn(history, {
    text: 'Fresh screenshot',
    source: 'screenshot',
    images: Array.from({ length: 5 }, (_, i) => `data:image/png;base64,new${i}`),
    at: now,
  });
  const capped = session.collectPromptImages(history, many.questionId, { maxImages: 3 });
  assert.strictEqual(capped.currentCount, 3);
  assert.strictEqual(capped.images.length, 3);
});

check('context cap keeps the newest turns and stays bounded', () => {
  const history = [];
  for (let i = 0; i < 39; i++) {
    askPair(history, {
      text: `Question number ${i} ${'detail '.repeat(8)}`,
      at: now - (40 - i) * 1000,
      answer: `Answer number ${i} ${'explanation '.repeat(8)}`,
    });
  }
  // The newest question has no answer yet; its row is excluded from history.
  const latest = askPair(history, {
    text: `Question number 39 ${'detail '.repeat(8)}`,
    at: now,
  });
  const conversation = conversationFor(history, latest.text, 500, {
    excludeQuestionId: latest.questionId,
  });
  const joined = conversation.join('\n');
  assert.ok(joined.length <= 500, `expected <= 500 chars, got ${joined.length}`);
  assert.ok(conversation[conversation.length - 1].startsWith('Assistant answer: Answer number 38'));
  assert.ok(!joined.includes('Question number 0 '));
  assert.ok(!joined.includes('Question number 39'));
  const full = conversationFor(history, latest.text, CONVERSATION_MAX_CHARS, {
    excludeQuestionId: latest.questionId,
  });
  assert.ok(full.join('\n').length <= CONVERSATION_MAX_CHARS);
});

check('voice live row is updated by its final, never duplicated', () => {
  const history = [];
  const live = session.addUserTurn(history, {
    text: 'what is the time',
    source: 'voice',
    speaker: 'them',
    utteranceId: 42,
    at: now - 1000,
    live: true,
    finalized: false,
  });
  session.addAssistantTurn(history, { questionId: live.questionId, text: 'O(1) average.' });
  session.recordVoiceFinal(history, {
    text: 'What is the time complexity?',
    speaker: 'them',
    utteranceId: 42,
    at: now,
  });
  assert.strictEqual(history.filter((row) => row.role === 'user').length, 1);
  assert.strictEqual(history[0].text, 'What is the time complexity?');
  assert.strictEqual(history[0].finalized, true);
  assert.strictEqual(history[0].questionId, live.questionId);
  assert.strictEqual(history[1].text, 'O(1) average.');
});

check('the same answer is recorded exactly once per question', () => {
  const history = [];
  const user = askPair(history, { text: 'Question', at: now, answer: 'First answer' });
  session.addAssistantTurn(history, { questionId: user.questionId, text: 'Duplicate answer' });
  assert.strictEqual(history.filter((row) => row.role === 'assistant').length, 1);
  assert.strictEqual(history[1].text, 'First answer');
});

check('failed/empty answers are never added', () => {
  const history = [];
  const user = askPair(history, { text: 'Question', at: now });
  assert.strictEqual(session.addAssistantTurn(history, { questionId: user.questionId, text: '' }), null);
  assert.strictEqual(session.addAssistantTurn(history, { questionId: null, text: 'orphan' }), null);
  assert.strictEqual(history.length, 1);
});

check('clearHistory empties every row', () => {
  const history = [];
  askPair(history, { text: 'Question', at: now, answer: 'Answer' });
  assert.strictEqual(history.length, 2);
  session.clearHistory(history);
  assert.strictEqual(history.length, 0);
  assert.strictEqual(pickQuestion({ turns: history, now }), null);
});

check('conversation cap keeps an oversized newest row instead of returning nothing', () => {
  const history = [];
  askPair(history, {
    text: 'previous question',
    at: now - 3000,
    answer: `long ${'x'.repeat(400)}`,
  });
  // Current question is excluded; the long newest assistant row must survive.
  const user = askPair(history, { text: 'tiny follow-up', at: now });
  const conv = conversationFor(history, '', 80, { excludeQuestionId: user.questionId });
  assert.strictEqual(conv.length, 1);
  assert.ok(conv[0].startsWith('Assistant answer: long'));
  assert.ok(conv[0].length <= 80);
});

console.log(`\n${failures === 0 ? `all ${total} session cases passed` : `${failures}/${total} FAILED`}`);
process.exit(failures ? 1 : 0);
