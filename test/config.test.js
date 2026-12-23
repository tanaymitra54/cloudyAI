'use strict';

// Loading an existing config.json: retuned defaults move, everything the user
// chose stays. Runs against a temporary folder, never the real settings.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stackyai-config-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
for (const name of ['OPENCODE_API_KEY', 'COMMANDCODE_API_KEY', 'DEEPSEEK_API_KEY']) delete process.env[name];

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === 'electron') return { app: { getPath: () => home } };
  return realLoad.call(this, request, ...rest);
};
const config = require('../src/main/config');
const defaults = JSON.parse(JSON.stringify(config.DEFAULTS));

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

const file = path.join(home, 'config.json');
function loadFrom(saved) {
  fs.writeFileSync(file, JSON.stringify(saved));
  return JSON.parse(JSON.stringify(config.reload()));
}

check('the config file lives in the temporary folder', () => {
  assert.strictEqual(config.file(), file);
});

for (const [key, old] of [
  ['silenceMs', 500],
  ['partialTailMs', 4500],
  ['partialTailMs', 9000],
  ['maxSegmentMs', 15000],
  ['qwenMaxSegmentMs', 8000],
  ['minSpeechMs', 400],
  ['partialEveryMs', 900],
]) {
  check(`old default ${key} ${old} moves to the current one`, () => {
    assert.notStrictEqual(defaults.cloudyvoice[key], old);
    assert.strictEqual(loadFrom({ cloudyvoice: { [key]: old } }).cloudyvoice[key], defaults.cloudyvoice[key]);
  });
}

check('hand-picked speech values stay', () => {
  const custom = { silenceMs: 450, partialTailMs: 6000, maxSegmentMs: 20000, qwenMaxSegmentMs: 12000, minSpeechMs: 180, partialEveryMs: 700, language: 'de' };
  const { cloudyvoice } = loadFrom({ cloudyvoice: custom });
  for (const [key, value] of Object.entries(custom)) assert.strictEqual(cloudyvoice[key], value, key);
});

check('provider, models, keys and engine are untouched by the migration', () => {
  const saved = {
    provider: 'deepseek',
    opencodeGo: { apiKey: 'fake-a', model: 'kimi-k3' },
    commandCodeApi: { apiKey: 'fake-b', model: 'xai/grok-4.7' },
    deepseek: { apiKey: 'fake-c', model: 'deepseek-reasoner' },
    visionModel: 'some-vision-model',
    cloudyvoice: { engine: 'whisper', silenceMs: 500 },
  };
  const loaded = loadFrom(saved);
  assert.strictEqual(loaded.provider, 'deepseek');
  assert.strictEqual(loaded.visionModel, 'some-vision-model');
  assert.strictEqual(loaded.cloudyvoice.engine, 'whisper');
  for (const section of ['opencodeGo', 'commandCodeApi', 'deepseek']) {
    assert.deepStrictEqual(loaded[section], { ...defaults[section], ...saved[section] });
  }
});

check('a tanayvoice config still loads, and its old defaults move too', () => {
  const { cloudyvoice, tanayvoice } = loadFrom({
    tanayvoice: { silenceMs: 500, language: 'fr', modelPath: path.join(home, '.cache', 'tanayvoice', 'ggml-small.en.bin') },
  });
  assert.strictEqual(tanayvoice, undefined);
  assert.strictEqual(cloudyvoice.language, 'fr');
  assert.strictEqual(cloudyvoice.silenceMs, defaults.cloudyvoice.silenceMs);
  assert.strictEqual(cloudyvoice.modelPath, path.join(home, '.cache', 'cloudyvoice', 'ggml-small.en.bin'));
});

check('the old wide overlay defaults move, hand-picked ones stay', () => {
  const moved = loadFrom({ overlay: { width: 1020, height: 680, opacity: 0.96 } }).overlay;
  assert.deepStrictEqual([moved.width, moved.opacity], [690, 1]);
  const kept = loadFrom({ overlay: { width: 800, opacity: 0.8 } }).overlay;
  assert.deepStrictEqual([kept.width, kept.opacity], [800, 0.8]);
});

check('load, save, load gives the same settings', () => {
  for (const saved of [
    {},
    { provider: 'deepseek', deepseek: { apiKey: 'fake-c' }, cloudyvoice: { silenceMs: 500, partialTailMs: 6000 } },
    { tanayvoice: { silenceMs: 500, language: 'fr' }, overlay: { hotkeyToggle: 'Alt+Space' } },
  ]) {
    const first = loadFrom(saved);
    config.save({});
    assert.deepStrictEqual(JSON.parse(JSON.stringify(config.reload())), first);
  }
});

check('a key from the environment wins but is not written to disk', () => {
  process.env.DEEPSEEK_API_KEY = 'fake-env';
  try {
    assert.strictEqual(loadFrom({ deepseek: { apiKey: 'fake-disk' } }).deepseek.apiKey, 'fake-env');
    config.save({ provider: 'deepseek' });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).deepseek.apiKey, 'fake-disk');
  } finally {
    delete process.env.DEEPSEEK_API_KEY;
  }
});

check('opacity and text size stay in a readable range', () => {
  const look = (overlay) => { loadFrom({ overlay }); return config.overlayLook(); };
  assert.deepStrictEqual(look({}), { opacity: 1, fontSize: 15 });
  assert.deepStrictEqual(look({ opacity: 0.7, fontSize: 20 }), { opacity: 0.7, fontSize: 20 });
  assert.deepStrictEqual(look({ opacity: 0, fontSize: 90 }), { opacity: 0.3, fontSize: 24 });
  assert.deepStrictEqual(look({ opacity: 'x', fontSize: null }), { opacity: 1, fontSize: 12 });
  // Ten presses of the shortcut do not drift: 0.1 + 0.2 style leftovers are rounded off.
  let opacity = 1;
  for (let i = 0; i < 3; i++) opacity = config.overlayLook({ opacity: opacity - 0.1, fontSize: 15 }).opacity;
  assert.strictEqual(opacity, 0.7);
});

check('a config from before the opacity shortcuts gets them and keeps its own keys', () => {
  const { hotkeys } = loadFrom({ hotkeys: { answer: 'Alt+X' } });
  assert.strictEqual(hotkeys.answer, 'Alt+X');
  assert.strictEqual(hotkeys.fadeOverlay, defaults.hotkeys.fadeOverlay);
  assert.strictEqual(hotkeys.solidOverlay, defaults.hotkeys.solidOverlay);
});

check('a missing or broken file gives the defaults', () => {
  fs.rmSync(file);
  assert.strictEqual(config.reload().cloudyvoice.silenceMs, defaults.cloudyvoice.silenceMs);
  fs.writeFileSync(file, '{ not json');
  assert.strictEqual(config.reload().provider, defaults.provider);
});

console.log(`\n${failures ? `${failures}/${total} FAILED` : `all ${total} config cases passed`}`);
process.exitCode = failures ? 1 : 0;
