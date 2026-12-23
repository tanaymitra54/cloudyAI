'use strict';

// Answer benchmark: the app's real prompt builder and streaming client against
// the configured providers, with an invented CV and job description.
//
//   node bench/answer.js [--label name] [--src dir] [--provider p] [--model m] [--runs n] [--idle ms] [-v]
//
// Keys come from the environment or the saved config.json and are never printed.

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { percentile } = require('./score');

const argv = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : fallback;
};
const SRC = path.resolve(opt('src', path.join(__dirname, '..')));
const LABEL = opt('label', 'run');
const RUNS = Number(opt('runs', 2));

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => path.join(os.tmpdir(), 'stackyai-bench-empty') } };
  return realLoad.call(this, request, ...rest);
};
const prompts = require(path.join(SRC, 'src/main/prompts'));
const { conversationFor } = require(path.join(SRC, 'src/main/pick'));
const { DEFAULTS } = require(path.join(SRC, 'src/main/config'));

const saved = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), 'Library/Application Support/StackyAI/config.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const PROVIDERS = {
  'commandcode-api': { file: 'commandcodeapi', section: 'commandCodeApi', env: 'COMMANDCODE_API_KEY' },
  'opencode-go': { file: 'opencodego', section: 'opencodeGo', env: 'OPENCODE_API_KEY' },
};

const RESUME = `Asha Verma. Backend engineer, five years.
Lumen Pay (2022 to now), Senior Engineer: runs the payouts service in Go on Kubernetes with Postgres and Redis. Moved payouts from nightly batches to a queue, cutting average payout delay from 9 hours to 4 minutes.
Fernway (2019 to 2022), Engineer: built the order API in Node.js; added read replicas and caching for the catalogue.
Education: B.Tech, Computer Science.`;
const JD = 'Senior Backend Engineer. Own high-traffic APIs in Go, Postgres and Kafka. Strong on reliability, incident response and mentoring.';

const row = (o, i) => ({ role: 'user', source: 'voice', finalized: true, images: [], questionId: `h${i}`, utteranceId: i, at: i, ...o });
const HISTORY = [
  { speaker: 'them', text: 'Can you give me a quick introduction?' },
  { speaker: 'me', text: 'Sure, I am a backend engineer and I run the payouts service at Lumen Pay.' },
  { speaker: 'them', text: 'How did you make the payouts idempotent?' },
  { role: 'assistant', source: 'assistant', text: '**Q: How were payouts made idempotent?**\n\nI gave every payout a unique **idempotency key** stored in **Postgres**.\n\n- A unique constraint rejects a second insert\n- The worker checks the key before calling the bank' },
].map(row);

const QUESTIONS = [
  { kind: 'fact', q: 'what is the difference between a process and a thread' },
  { kind: 'design-tradeoff', q: 'when would you use a composite index over two single column indexes' },
  { kind: 'follow-up', q: 'why does that work if two workers pick up the same one', history: true, expect: /idempoten|unique|constraint|key/i },
  { kind: 'behavioural', q: 'tell me about a time when you disagreed with your manager', history: true },
  { kind: 'resume', q: 'what is the project you are most proud of', expect: /payout/i },
  { kind: 'garbled', q: 'how does cuber netties handle rolling deployments', expect: /kubernetes/i },
  { kind: 'coding', q: 'write a function to find the first non repeating character in a string', code: true },
];

/** Text the user can say, without the question header. */
const body = (t) => t.replace(/^\s*\*\*Q:[^\n]*\n?/, '').trimStart();
const FIRST_SENTENCE = /[^\n]{15,}?[.!?:](\s|\n|$)|[^\n]{15,}\n/;

function check(item, text) {
  const problems = [];
  const b = body(text);
  const prose = b.replace(/```[\s\S]*?(```|$)/g, '');
  const count = prose.split(/\s+/).filter(Boolean).length;
  if (!text.trim()) return { problems: ['empty'], words: 0 };
  if ((text.match(/\*\*Q:/g) || []).length > 1) problems.push('two headers');
  if (/^(sure|certainly|of course|great question|here(’|')?s|okay)\b/i.test(b)) problems.push('preamble');
  if (!item.code && count > 180) problems.push('over 180 words');
  if (prose.split('\n').some((l) => l.trim() && !/^\s*([-*#]|\d+\.|\*\*(Situation|Task|Action|Result))/i.test(l) && l.split(/\s+/).length > 45)) problems.push('paragraph');
  if (/quantify this|\[(insert|number|metric|company|your)[^\]]*\]|\bX%|\bXX\b/i.test(b)) problems.push('placeholder');
  if (/\bthe (candidate|user)\b/i.test(prose)) problems.push('third person');
  if (/no question (was )?detected/i.test(text)) problems.push('refused');
  // Any figure with a unit that is in neither the CV nor the job description.
  if (['behavioural', 'resume'].includes(item.kind)) {
    const known = `${RESUME} ${JD}`;
    const figures = b.match(/\d[\d,.]*\s?(%|x\b|ms\b|hours?|minutes?|days?|weeks?|months?|million|k\b)/gi) || [];
    if (figures.some((f) => !known.includes(f.match(/[\d,.]+/)[0].replace(/[.,]$/, '')))) problems.push('invented figure');
  }
  if (item.expect && !item.expect.test(text)) problems.push('missed the point');
  const fences = (text.match(/```/g) || []).length;
  if (item.code && !/```cpp[\s\S]+```/.test(text)) problems.push('no complete cpp block');
  if (item.code && fences > 2) problems.push('several code blocks');
  if (item.code && fences === 2 && text.split('```')[2].trim()) problems.push('text after code');
  if (!item.code && fences) problems.push('unasked code');
  return { problems, words: count };
}

async function one(p, cfg, item, extra) {
  const turns = item.history ? HISTORY : [];
  const system = prompts.systemPrompt('interview', {});
  const user = prompts.buildUserPrompt({
    transcript: item.q,
    conversation: conversationFor(turns, item.q, undefined, { excludeQuestionId: 'current' }),
    resume: RESUME,
    jobDescription: JD,
    profile: 'interview',
  });
  const client = require(path.join(SRC, 'src/main/llm', p.file));
  const t0 = performance.now();
  let first = 0;
  let sentence = 0;
  let text = '';
  try {
    await client.complete({
      cfg,
      system,
      user,
      ...extra,
      signal: AbortSignal.timeout(30000),
      onDelta: (d) => {
        text += d;
        const at = performance.now() - t0;
        if (!first) first = at;
        if (!sentence && FIRST_SENTENCE.test(body(text)) && !/^\s*\*\*Q:[^\n]*$/.test(text)) sentence = at;
      },
    });
  } catch (err) {
    return { kind: item.kind, error: String(err.message).slice(0, 160), problems: ['error'], words: 0 };
  }
  const total = performance.now() - t0;
  return {
    kind: item.kind,
    ttft: Math.round(first) || null,
    sentence: Math.round(sentence || total),
    total: Math.round(total),
    tokPerSec: total > first ? Math.round(text.length / 4 / ((total - first) / 1000)) : null,
    promptChars: system.length + user.length,
    ...check(item, text),
    text,
  };
}

(async () => {
  const name = opt('provider', saved.provider in PROVIDERS ? saved.provider : 'opencode-go');
  const p = PROVIDERS[name];
  const cfg = { ...DEFAULTS[p.section], ...(saved[p.section] || {}) };
  cfg.apiKey = process.env[p.env] || cfg.apiKey;
  cfg.model = opt('model', cfg.model);
  if (!cfg.apiKey) throw new Error(`no key for ${name}`);
  const extra = opt('max-tokens') ? { maxTokens: Number(opt('max-tokens')) } : {};
  const only = opt('kinds', '').split(',').filter(Boolean);
  const list = QUESTIONS.filter((q) => !only.length || only.includes(q.kind));

  await one(p, cfg, QUESTIONS[0], { maxTokens: 1 }).catch(() => {}); // open the connection
  const rows = [];
  for (let r = 0; r < RUNS; r++) {
    for (const item of list) {
      if (opt('idle')) await new Promise((res) => setTimeout(res, Number(opt('idle'))));
      const out = await one(p, cfg, item, extra);
      rows.push(out);
      if (argv.includes('-v')) console.log(`${item.kind.padEnd(16)} ttft ${out.ttft} sentence ${out.sentence} total ${out.total} ${out.words}w ${out.problems.join(', ') || out.error || 'ok'}${out.error ? ` ${out.error}` : ''}`);
      if (argv.includes('--text')) console.log(`${out.text}\n---`);
    }
  }
  const col = (k) => rows.map((r) => r[k]);
  const summary = {
    provider: name,
    model: cfg.model,
    calls: rows.length,
    ttftP50: percentile(col('ttft'), 50),
    ttftP95: percentile(col('ttft'), 95),
    sentenceP50: percentile(col('sentence'), 50),
    sentenceP95: percentile(col('sentence'), 95),
    totalP50: percentile(col('total'), 50),
    totalP95: percentile(col('total'), 95),
    tokPerSecP50: percentile(col('tokPerSec'), 50),
    wordsP50: percentile(col('words'), 50),
    promptChars: percentile(col('promptChars'), 50),
    compliant: `${rows.filter((r) => !r.problems.length).length}/${rows.length}`,
    problems: rows.flatMap((r) => r.problems.map((x) => `${r.kind}: ${x}`)).reduce((a, x) => ({ ...a, [x]: (a[x] || 0) + 1 }), {}),
  };
  console.log(JSON.stringify(summary));
  if (!argv.includes('--no-save')) {
    const file = path.join(__dirname, 'results', `${LABEL}-answer-${name}.json`);
    fs.writeFileSync(file, `${JSON.stringify({ label: LABEL, at: new Date().toISOString(), summary, rows }, null, 1)}\n`);
  }
})().catch((err) => {
  console.error('FAIL', err.message);
  process.exit(1);
});
