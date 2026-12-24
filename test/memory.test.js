'use strict';

// Long calls: older conversation becomes notes, recent rows stay word for word,
// and a failed summary never loses anything. The provider is a mock.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Module = require('module');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stackyai-memory-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
delete process.env.COMMANDCODE_API_KEY;
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => home } };
  return realLoad.call(this, request, ...rest);
};

const { CallMemory, rowsToCompact, COMPACT_AT_CHARS, NOTES_MAX_CHARS } = require('../src/main/memory');
const { conversationFor, formatHistoryRow, CONVERSATION_MAX_CHARS } = require('../src/main/pick');
const { buildUserPrompt } = require('../src/main/prompts');
const { AnswerEngine } = require('../src/main/llm');
const session = require('../src/main/session');

const cases = [];
const check = (name, fn) => cases.push({ name, fn });
const filler = (n) => 'we kept the queue small and '.repeat(Math.ceil(n / 28)).slice(0, n).trim();

/** One two-minute round: a question, its answer, and what the user said. */
function round(turns, n, said = '') {
  const q = session.addUserTurn(turns, { source: 'voice', speaker: 'them', text: `Q${n}. ${filler(250)}`, utteranceId: n });
  session.addAssistantTurn(turns, { questionId: q.questionId, text: `A${n}. ${filler(650)}` });
  session.addUserTurn(turns, { source: 'voice', speaker: 'me', text: `M${n}. ${said} ${filler(850)}`, utteranceId: 1e6 + n });
}
function longCall(rounds = 6) {
  const turns = [];
  for (let n = 1; n <= rounds; n++) round(turns, n);
  return turns;
}
const promptFor = (turns, memory) =>
  buildUserPrompt({ transcript: 'And now?', conversation: conversationFor(turns), notes: memory.notes });

check('a fact from the first minutes is still in the prompt after an hour', async () => {
  // Stands in for the model: carries forward any PAY- code it is shown.
  const memory = new CallMemory(async ({ user }) => ({ text: `- ${[...new Set(user.match(/PAY-\d+/g))].join(', ')}` }));
  const turns = [];
  for (let n = 1; n <= 30; n++) {
    round(turns, n, n === 1 ? 'I led PAY-4471.' : '');
    await memory.maybeCompact(turns);
    const open = turns.filter((r) => !r.compacted).map(formatHistoryRow).join('\n');
    assert.ok(open.length < CONVERSATION_MAX_CHARS, 'nothing may reach the cap that drops rows');
    assert.strictEqual(conversationFor(turns).join('\n'), open);
  }
  const prompt = promptFor(turns, memory);
  assert.match(prompt, /<earlier_in_call>[\s\S]*PAY-4471[\s\S]*<\/earlier_in_call>\s*<conversation>/);
  assert.ok(prompt.includes(formatHistoryRow(turns[turns.length - 1])), 'newest row must be word for word');
});

check('every row is either summarised or sent, never both', async () => {
  let sent = '';
  const memory = new CallMemory(async ({ user }) => ((sent = user), { text: '- notes' }));
  const turns = longCall();
  assert.strictEqual(await memory.maybeCompact(turns), true);
  const conversation = conversationFor(turns).join('\n');
  for (const row of turns) {
    const text = formatHistoryRow(row);
    assert.strictEqual(Number(sent.includes(text)) + Number(conversation.includes(text)), 1);
  }
});

check('a short call makes no request and adds no notes block', async () => {
  const memory = new CallMemory(() => assert.fail('must not be called'));
  const turns = longCall(2);
  assert.strictEqual(await memory.maybeCompact(turns), false);
  assert.ok(!promptFor(turns, memory).includes('earlier_in_call'));
});

check('live rows and the question being answered are never folded in', () => {
  const turns = longCall();
  assert.ok(rowsToCompact(turns).length > 4);
  assert.deepStrictEqual(rowsToCompact(turns, turns[3].questionId), turns.slice(0, 3));
  turns[2].live = true;
  assert.deepStrictEqual(rowsToCompact(turns), turns.slice(0, 2));
});

check('a failed, empty or cut-off summary changes nothing, and the next turn retries', async () => {
  const replies = [
    async () => { throw new Error('down'); },
    async () => ({ text: '  ' }),
    async () => ({ text: '- half', truncated: true }),
    async () => ({ text: '- good' }),
  ];
  const memory = new CallMemory(() => replies.shift()());
  memory.notes = '- old';
  const turns = longCall();
  const before = conversationFor(turns);
  for (let i = 0; i < 3; i++) {
    assert.strictEqual(await memory.maybeCompact(turns), false);
    assert.strictEqual(memory.notes, '- old');
    assert.deepStrictEqual(conversationFor(turns), before);
  }
  assert.strictEqual(await memory.maybeCompact(turns), true);
  assert.strictEqual(memory.notes, '- good');
});

check('over-long notes are cut at a line end', async () => {
  const memory = new CallMemory(async () => ({ text: `- ${filler(90)}\n`.repeat(60) }));
  await memory.maybeCompact(longCall());
  assert.ok(memory.notes.length <= NOTES_MAX_CHARS && memory.notes.length > NOTES_MAX_CHARS - 100);
  assert.ok(memory.notes.split('\n').every((line) => line === `- ${filler(90)}`));
});

check('clearing during a summary leaves the notes empty, and the new call can compact', async () => {
  const finish = [];
  const memory = new CallMemory(() => new Promise((resolve) => finish.push(resolve)));
  const old = memory.maybeCompact(longCall());
  memory.reset();
  const turns = longCall();
  const fresh = memory.maybeCompact(turns);
  finish[0]({ text: '- from the old call' });
  assert.strictEqual(await old, false);
  assert.strictEqual(memory.notes, '');
  assert.strictEqual(await memory.maybeCompact(turns), false, 'the new summary is still running');
  finish[1]({ text: '- new call' });
  await fresh;
  assert.strictEqual(memory.notes, '- new call');
});

check('a slow summary neither cancels nor delays a live answer', async () => {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const summary = raw.includes('running notes of a live call');
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: summary ? '- notes' : 'answer' } }] })}\n\ndata: [DONE]\n\n`);
      }, summary ? 600 : 0);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ provider: 'commandcode-api', commandCodeApi: { apiKey: 'k', baseUrl, model: 'm' }, hedge: { enabled: false } })
  );
  const shown = [];
  const engine = new AnswerEngine({ onDelta: (d) => shown.push(d), onError: (e) => shown.push(e) });
  const memory = new CallMemory((r) => engine.callProvider('commandcode-api', null, { ...r, onDelta: () => {} }));
  const summary = memory.maybeCompact(longCall());
  assert.strictEqual(engine.busy, false);
  assert.strictEqual(await engine.ask({ system: 's', user: 'u' }), 'answer');
  assert.strictEqual(memory.notes, '', 'the answer must arrive before the summary');
  assert.strictEqual(await summary, true);
  assert.deepStrictEqual(shown, ['answer'], 'notes must never reach the overlay');
  server.closeAllConnections();
  server.close();
});

(async () => {
  assert.ok(COMPACT_AT_CHARS < CONVERSATION_MAX_CHARS);
  let failures = 0;
  for (const { name, fn } of cases) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
      failures++;
      console.log(`FAIL ${name}\n     ${err.message}`);
    }
  }
  console.log(`\n${failures ? `${failures}/${cases.length} FAILED` : 'all memory cases passed'}`);
  process.exit(failures ? 1 : 0);
})();
