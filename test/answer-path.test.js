'use strict';

// From ⌘J to the first token: the backup model, skipping hidden reasoning, the
// early connection, and the prompt itself. The provider is a mock on 127.0.0.1.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const Module = require('module');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stackyai-answer-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
for (const name of ['OPENCODE_API_KEY', 'COMMANDCODE_API_KEY', 'DEEPSEEK_API_KEY']) delete process.env[name];

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => home } };
  return realLoad.call(this, request, ...rest);
};
const config = require('../src/main/config');
const { AnswerEngine } = require('../src/main/llm');
const opencodego = require('../src/main/llm/opencodego');
const deepseek = require('../src/main/llm/deepseek');
const commandcodeapi = require('../src/main/llm/commandcodeapi');
const { systemPrompt, buildUserPrompt } = require('../src/main/prompts');
const { conversationFor } = require('../src/main/pick');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cases = [];
const check = (name, fn) => cases.push({ name, fn });

// --- Mock provider ------------------------------------------------------

let base = '';
let requests = []; // { url, model, body, at }
let answer = () => {}; // (res, request) for POSTs

function say(res, ...parts) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const content of parts) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function refuse(res, status, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message } }));
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    const request = { method: req.method, url: req.url, auth: req.headers.authorization, model: body?.model, body, at: Date.now() };
    requests.push(request);
    if (req.method === 'GET') return res.end('{"data":[]}');
    return answer(res, request);
  });
});

function use(settings) {
  const section = { apiKey: 'test-key', baseUrl: base };
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      provider: 'commandcode-api',
      commandCodeApi: { ...section, model: 'main-model' },
      opencodeGo: { ...section, model: 'main-model' },
      deepseek: { ...section, model: 'main-model' },
      ...settings,
    })
  );
  config.reload();
}

function engineWithLog() {
  const log = { deltas: [], done: [], errors: [] };
  const engine = new AnswerEngine({
    onDelta: (d) => log.deltas.push(d),
    onDone: (t) => log.done.push(t),
    onError: (e) => log.errors.push(e),
  });
  return { engine, log };
}
const question = { system: 's', user: 'u' };

// --- Backup model -------------------------------------------------------

check('backup starts at once when the primary fails', async () => {
  use({ hedge: { enabled: true, delayMs: 5000, model: 'backup-model' } });
  answer = (res, r) => (r.model === 'main-model' ? refuse(res, 500, 'down') : say(res, 'from backup'));
  const { engine, log } = engineWithLog();
  const started = Date.now();
  assert.strictEqual(await engine.ask(question), 'from backup');
  assert.ok(Date.now() - started < 2000, 'must not sit out the 5 s delay');
  assert.deepStrictEqual(requests.map((r) => r.model), ['main-model', 'backup-model']);
  assert.deepStrictEqual(log, { deltas: ['from backup'], done: ['from backup'], errors: [] });
  assert.strictEqual(engine.busy, false);
});

check('backup waits for delayMs when the primary is only slow, then the first token wins', async () => {
  use({ hedge: { enabled: true, delayMs: 200, model: 'backup-model' } });
  answer = (res, r) => (r.model === 'main-model' ? setTimeout(() => say(res, 'too late'), 1000) : say(res, 'from backup'));
  const { engine, log } = engineWithLog();
  const started = Date.now();
  assert.strictEqual(await engine.ask(question), 'from backup');
  const wait = requests.find((r) => r.model === 'backup-model').at - started;
  assert.ok(wait >= 195, `backup sent after ${wait} ms`);
  assert.deepStrictEqual(log.deltas, ['from backup']);
});

check('no backup request when the primary answers in time', async () => {
  use({ hedge: { enabled: true, delayMs: 150, model: 'backup-model' } });
  answer = (res) => say(res, 'quick');
  const { engine, log } = engineWithLog();
  assert.strictEqual(await engine.ask(question), 'quick');
  assert.deepStrictEqual(requests.map((r) => r.model), ['main-model']);
  assert.deepStrictEqual(log.done, ['quick']);
});

check('a finished primary answer is not held back until delayMs', async () => {
  use({ hedge: { enabled: true, delayMs: 600, model: 'backup-model' } });
  answer = (res) => say(res, 'quick');
  const { engine } = engineWithLog();
  const started = Date.now();
  await engine.ask(question);
  const took = Date.now() - started;
  assert.ok(took < 500, `onDone and busy=false came after ${took} ms`);
});

check('both failing reports one error', async () => {
  use({ hedge: { enabled: true, delayMs: 5000, model: 'backup-model' } });
  answer = (res, r) => refuse(res, 500, `${r.model} down`);
  const { engine, log } = engineWithLog();
  assert.strictEqual(await engine.ask(question), '');
  assert.strictEqual(requests.length, 2);
  assert.strictEqual(log.errors.length, 1);
  assert.match(log.errors[0], /500.*main-model down/);
});

check('cancelling does not start the backup', async () => {
  use({ hedge: { enabled: true, delayMs: 5000, model: 'backup-model' } });
  answer = () => {}; // never answers
  const { engine, log } = engineWithLog();
  const asked = engine.ask(question);
  while (!requests.length) await sleep(5);
  engine.cancel();
  assert.strictEqual(await asked, '');
  await sleep(30);
  assert.deepStrictEqual(requests.map((r) => r.model), ['main-model']);
  assert.deepStrictEqual(log, { deltas: [], done: [], errors: [] });
});

// --- Skipping hidden reasoning ------------------------------------------

const askModel = (provider, model) =>
  provider.complete({ cfg: { apiKey: 'test-key', baseUrl: base, model }, ...question, onDelta: () => {} });

check('reasoning is switched off only for flash models on Command Code', async () => {
  answer = (res) => say(res, 'ok');
  await askModel(commandcodeapi, 'deepseek/v4-flash-test');
  await askModel(commandcodeapi, 'deepseek/v4-pro-test');
  await askModel(opencodego, 'deepseek-flash-test');
  await askModel(deepseek, 'deepseek-flash-test');
  assert.deepStrictEqual(requests.map((r) => r.body.reasoning_effort), ['off', undefined, undefined, undefined]);
  assert.ok(!('reasoning_effort' in requests[1].body));
});

check('a 400 about reasoning_effort retries once without it and is remembered for that model only', async () => {
  answer = (res, r) =>
    r.body.reasoning_effort && r.model === 'a-flash' ? refuse(res, 400, 'reasoning_effort: invalid value "off"') : say(res, 'ok');
  assert.strictEqual((await askModel(commandcodeapi, 'a-flash')).text, 'ok');
  assert.strictEqual((await askModel(commandcodeapi, 'a-flash')).text, 'ok');
  assert.strictEqual((await askModel(commandcodeapi, 'b-flash')).text, 'ok');
  assert.deepStrictEqual(requests.map((r) => [r.model, r.body.reasoning_effort]), [
    ['a-flash', 'off'],
    ['a-flash', undefined],
    ['a-flash', undefined],
    ['b-flash', 'off'],
  ]);
});

check('a second 400 after the retry is reported, not retried again', async () => {
  answer = (res) => refuse(res, 400, 'reasoning_effort is not the only problem');
  await assert.rejects(askModel(commandcodeapi, 'c-flash'), /Command Code 400: .*not the only problem/);
  assert.strictEqual(requests.length, 2);
});

check('a 400 with other wording also gets one plain retry, other statuses do not', async () => {
  answer = (res, r) => (r.model === 'd-flash' ? refuse(res, 400, 'context too long') : refuse(res, 429, 'reasoning_effort quota'));
  await assert.rejects(askModel(commandcodeapi, 'd-flash'), /Command Code 400: .*context too long/);
  await assert.rejects(askModel(commandcodeapi, 'e-flash'), /Command Code 429/);
  assert.strictEqual(requests.length, 3);
  requests = [];
  answer = (res, r) => (r.body.reasoning_effort ? refuse(res, 400, 'Invalid value: off') : say(res, 'ok'));
  assert.strictEqual((await askModel(commandcodeapi, 'f-flash')).text, 'ok');
});

// --- Early connection ---------------------------------------------------

check('preconnect asks only for /models, once per 20 s', async () => {
  const realNow = Date.now;
  for (const provider of ['commandcode-api', 'opencode-go', 'deepseek']) {
    use({ provider });
    requests = [];
    const { engine } = engineWithLog();
    let skip = 0;
    Date.now = () => realNow() + skip;
    try {
      for (let i = 0; i < 5; i++) engine.preconnect();
      while (!requests.length) await sleep(5);
      skip = 15000;
      engine.preconnect();
      await sleep(30);
      assert.deepStrictEqual(requests.map((r) => [r.method, r.url, r.auth]), [['GET', '/models', 'Bearer test-key']], provider);
      skip = 21000;
      engine.preconnect();
      while (requests.length < 2) await sleep(5);
      assert.strictEqual(requests[1].url, '/models');
    } finally {
      Date.now = realNow;
    }
  }
});

check('a connection idle for longer than the 4 s default is reused', async () => {
  let opened = 0;
  const idle = http.createServer({ keepAliveTimeout: 0 }, (_req, res) => res.end('{}'));
  idle.on('connection', () => opened++);
  await new Promise((resolve) => idle.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${idle.address().port}`;
  await (await fetch(url)).text();
  await sleep(5200);
  await (await fetch(url)).text();
  idle.close();
  idle.closeAllConnections();
  assert.strictEqual(opened, 1);
});

check('preconnect right after a question does nothing: the connection is warm', async () => {
  use({});
  answer = (res) => say(res, 'ok');
  const { engine } = engineWithLog();
  await engine.ask(question);
  engine.preconnect();
  await sleep(30);
  assert.deepStrictEqual(requests.map((r) => r.method), ['POST']);
});

check('preconnect does nothing without a key or for a CLI provider', async () => {
  use({ commandCodeApi: { apiKey: '', baseUrl: base } });
  engineWithLog().engine.preconnect();
  use({ provider: 'opencode' });
  engineWithLog().engine.preconnect();
  await sleep(40);
  assert.strictEqual(requests.length, 0);
});

// --- Prompts ------------------------------------------------------------

const everyPrompt = ['interview', 'sales', 'generic'].flatMap((profile) =>
  [false, true].map((screenshot) => ({ profile, screenshot, text: systemPrompt(profile, { screenshot }) }))
);

check('no prompt asks for a placeholder number', () => {
  for (const { text } of everyPrompt) assert.doesNotMatch(text, /quantify this/i);
  assert.match(systemPrompt('interview'), /never leave a placeholder/i);
});

check('no prompt asks for two code blocks', () => {
  for (const { text } of everyPrompt) {
    assert.doesNotMatch(text, /then the optimal|each gets a short plan|straightforward approach first/i);
    assert.match(text, /whole solution in one fenced block/);
    assert.match(text, /never a second block/);
  }
});

check('the conversation labels are explained', () => {
  for (const { text } of everyPrompt.filter((p) => !p.screenshot)) {
    for (const label of ['"Interviewer:"', '"Me:"', '"User:"']) assert.ok(text.includes(label), label);
  }
});

check('the conversation labels are explained for screenshot questions too', () => {
  for (const { profile, text } of everyPrompt.filter((p) => p.screenshot)) {
    for (const label of ['"Interviewer:"', '"Me:"']) assert.ok(text.includes(label), `${label} missing (${profile})`);
  }
});

check('the question appears exactly once, with the labelled history before it', () => {
  const asked = 'How would you shard this table?';
  const turns = [
    { role: 'user', source: 'voice', speaker: 'them', text: 'Tell me about Postgres.', questionId: 'q1' },
    { role: 'assistant', source: 'assistant', text: 'It is relational.', questionId: 'q1' },
    { role: 'user', source: 'voice', speaker: 'me', text: 'I ran it at work.', questionId: 'q2' },
    { role: 'user', source: 'voice', speaker: 'them', text: asked, questionId: 'q3' },
  ];
  const conversation = conversationFor(turns, asked, undefined, { excludeQuestionId: 'q3' });
  for (const screenshot of [false, true]) {
    const prompt = buildUserPrompt({ transcript: asked, conversation, screenshot });
    assert.strictEqual(prompt.split(asked).length - 1, 1);
    assert.ok(prompt.includes(`<latest_question>\n${asked}\n</latest_question>`));
    assert.ok(prompt.includes('Interviewer: Tell me about Postgres.\nAssistant answer: It is relational.\nMe: I ran it at work.'));
  }
});

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  let failures = 0;
  for (const { name, fn } of cases) {
    requests = [];
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (err) {
    failures++;
      console.log(`FAIL ${name}\n     ${err.message}`);
    }
  }
  console.log(`\n${failures ? `${failures}/${cases.length} FAILED` : 'all answer path cases passed'}`);
  process.exit(failures ? 1 : 0);
})();
