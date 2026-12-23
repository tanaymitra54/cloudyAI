'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

// Bark runs on the Apple Neural Engine through a Swift helper, so it is
// macOS-only. Every other platform drives whisper.cpp, which is bundled with
// the Windows installer and found on PATH elsewhere.
const IS_MAC = process.platform === 'darwin';

const DEFAULTS = {
  provider: 'opencode-go', // opencode-go | commandcode-api | deepseek | opencode | commandcode
  opencodeGo: {
    // Prefer OPENCODE_API_KEY in .env over storing it here.
    apiKey: '',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    // claude-haiku-5-5: fastest reliable model measured (median ~1.1 s to first
    // token). deepseek-v4.1-flash is close but is a reasoning model that
    // sometimes spends the whole budget thinking and returns nothing.
    model: 'claude-haiku-5-5',
  },
  commandCodeApi: {
    // Command Code's Provider API (https://commandcode.ai/docs/provider). This
    // is the direct HTTPS endpoint: it uses a Command Code API key you own, not
    // the credentials the commandcode CLI stores. Prefer COMMANDCODE_API_KEY in
    // .env over storing the key here.
    apiKey: '',
    baseUrl: 'https://api.commandcode.ai/provider/v1',
    // Ultrafast tier of DeepSeek V4.1 Flash on Command Code's Provider API;
    // many more chat models appear in the picker once a key is set (GET /models).
    model: 'deepseek/deepseek-v4.1-flash-ultrafast',
  },
  deepseek: {
    // Prefer the DEEPSEEK_API_KEY env var / .env over storing it here.
    apiKey: '',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  },
  opencode: {
    bin: 'opencode',
    model: '', // e.g. deepseek/deepseek-chat
    timeoutMs: 90000,
  },
  commandcode: {
    bin: 'commandcode',
    // {prompt} is replaced with the prompt; keep the prompt as ONE argv entry.
    args: ['-p', '{prompt}'],
    timeoutMs: 90000,
  },
  cloudyvoice: {
    // 'parakeet': the on-device CoreML helper (Underdog Bark 3.0 Clean through
    // FluidAudio). English only, encoder on the Neural Engine, model stays in
    // memory. Bark 3.0 Clean is Bark 3.0 Plus post-trained to drop fillers,
    // false starts and repeated words. First use downloads ~0.45 GB once.
    // 'qwen': Qwen3-ASR 0.6B 8-bit MLX (macOS, Apple Silicon) for Hindi,
    // Hinglish and English. Runs through the Python/MLX worker; model ~836 MB.
    // 'whisper': the previous whisper.cpp CLI path. On Windows this is the
    // only engine and its binary ships inside the installer.
    engine: IS_MAC ? 'parakeet' : 'whisper',
    // Both sides of the call are transcribed at the same time, each with its
    // own VAD and its own speaker label. Turn either off if you only need one.
    //   captureSystem: the other participant, via the system-audio helper
    //                  (needs Screen & System Audio Recording permission)
    //   captureMic:    your own voice, via the microphone
    captureSystem: true,
    captureMic: true,
    // Legacy single-source switch, kept so an old config.json still loads.
    source: 'system',
    parakeetBin: '', // empty = bundled helper, or native/CloudyEar/.build/release/CloudyEar in dev
    parakeetModelsDir: '', // empty = ~/Library/Application Support/FluidAudio/Models
    // Qwen3-ASR (Hindi/Hinglish). Empty paths = the runtime/model provisioned
    // by `npm run setup:qwen` under ~/Library/Application Support/StackyAI/qwen.
    qwenPython: '',
    qwenWorker: '',
    qwenModelPath: '',
    // 'auto' lets Qwen detect per utterance (also handles mixed Hinglish);
    // 'hi' forces Hindi, 'en' forces English.
    qwenLanguage: 'auto',
    // Words Qwen should expect. Without them it writes English technical terms
    // inside Hindi speech as similar-sounding Hindi words.
    qwenContext:
      'JavaScript, TypeScript, Python, SQL, API, REST, GraphQL, Kubernetes, Docker, microservices, latency, throughput, caching, Redis, Postgres, database, index, server, crash, recursion, load balancer, CI/CD, AWS',
    // Finals are decoded ahead of live audio, so a long question can stay whole.
    qwenSilenceMs: 300,
    qwenMaxSegmentMs: 20000,
    audioBin: '', // empty = bundled cloudy-audio, or native/CloudyAudio/.build/release in dev
    bin: 'whisper-cli',
    modelPath: '', // empty = <userData>/models/ggml-base.en.bin
    language: 'en',
    threads: 4,
    beamSize: 5, // beam search on finals only
    preRollMs: 200, // audio kept before speech onset so the first word is not clipped
    // Pause that ends an utterance. Bark and Qwen decode at the first pause
    // (earlyDecodeMs), so ⌘J has the text long before the utterance is closed,
    // and the pause then depends on how finished that text sounds:
    silenceMs: 300, // a complete sentence (whisper.cpp: every utterance)
    unsureSilenceMs: 500, // no closing punctuation
    openSilenceMs: 1000, // stops on a word like "when" or "the"
    earlyDecodeMs: 200,
    minSpeechMs: 250, // loud time, without pre-roll or pauses; "Why?" is ~300 ms
    // Long interviewer questions must not be chopped. Beyond this the cut is
    // made at the quietest recent moment.
    maxSegmentMs: 28000,
    partialEveryMs: 350, // live-caption cadence while speaking
    // Live caption window. The models pad every decode to a fixed window (15 s
    // for Bark), so a shorter tail saves nothing and loses the question's start.
    partialTailMs: 14500,
    // Biases decoding toward the vocabulary of technical interviews.
    initialPrompt:
      'Job interview conversation. Technical vocabulary: JavaScript, TypeScript, Python, SQL, API, REST, GraphQL, Kubernetes, Docker, microservices, latency, throughput, caching, Redis, Postgres, index, hash map, recursion, dynamic programming, time complexity, Big O, system design, load balancer, CI/CD, AWS.',
  },
  overlay: {
    width: 690,
    height: 680, // the tallest it grows; it is only as tall as its content
    opacity: 1, // 0.3 to 1; the panel is already translucent, less lets text behind show through sharp
    fontSize: 15, // answer text, 12 to 24 px; the rest of the answer scales with it
    // Windows re-applies the topmost band this often while the panel is visible.
    // A kiosk app that keeps re-asserting itself would otherwise sit in front,
    // so this is deliberately short: it is a z-order race and the faster timer
    // holds the front. 0 turns the watchdog off.
    keepOnTopMs: 150,
    // Mouse-only way to summon the panel when global hotkeys are being swallowed
    // (kiosk apps, lockdown software). Resting the pointer in a screen corner for
    // dwellMs toggles the panel. No hook, no permission, no elevation.
    cornerTrigger: {
      enabled: false,
      corner: 'top-left', // top-left | top-right | bottom-left | bottom-right
      size: 4, // px from the edge, measured inside the work area
      dwellMs: 400,
    },
    // Windows: N clicks anywhere toggle the panel. Needs the CloudyMouse helper
    // (a low-level mouse hook), so it cannot see clicks aimed at an elevated
    // window. Enabled by default because it is the trigger that survives a
    // kiosk that swallows the keyboard.
    mouseTrigger: {
      enabled: process.platform === 'win32',
      clicks: 3,
      windowMs: 1200, // all N clicks must land inside this window
      bin: '', // empty = bundled resources/mouse/CloudyMouse.exe
    },
  },
  profile: 'interview',
  resumePath: '',
  // Session-only context: a free-form instruction block appended to the system
  // prompt, plus a job description either pasted here or read from a file.
  sessionPrompt: '',
  jobDescription: '',
  jobDescriptionPath: '',
  hotkeys: {
    answer: 'CommandOrControl+J', // answer the last question
    answerLastUtterance: 'CommandOrControl+Shift+Enter', // answer whatever was said last
    screenshot: 'CommandOrControl+Shift+S', // queue a screenshot of the active screen
    send: 'CommandOrControl+Enter', // send the typed question + queued screenshots
    toggleOverlay: 'CommandOrControl+Shift+A',
    toggleListening: 'CommandOrControl+Shift+L',
    clear: 'CommandOrControl+Shift+R',
    fadeOverlay: 'CommandOrControl+Alt+[', // 10% more see-through
    solidOverlay: 'CommandOrControl+Alt+]', // 10% less
  },
  hedge: {
    // Race a second model when the first is slow to produce a token. Cuts tail
    // latency (provider queues swing 1.4-9 s) at the cost of a second request
    // whenever the primary takes longer than delayMs. Off by default: it spends
    // your plan's budget to buy speed.
    enabled: false,
    delayMs: 700,
    model: 'claude-haiku-5-5',
  },
  // Model used for screenshot questions. Empty = pick the provider's measured
  // vision model (see VISION_MODELS in llm/index.js). Screenshots are routed
  // here even when the configured text model cannot see images, because a blind
  // model invents screen content instead of failing.
  visionModel: '',
};

let cache = null;
let rawDisk = {};
let configPath = null;

function deepMerge(base, override) {
  if (override === null || typeof override !== 'object' || Array.isArray(override)) {
    return override === undefined ? base : override;
  }
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = k in out ? deepMerge(out[k], v) : v;
  }
  return out;
}

function file() {
  if (!configPath) configPath = path.join(app.getPath('userData'), 'config.json');
  return configPath;
}

// Provider API keys can come from the environment; env always wins and is
// never written back to disk.
const KEY_SOURCES = [
  ['opencodeGo', 'OPENCODE_API_KEY'],
  ['commandCodeApi', 'COMMANDCODE_API_KEY'],
  ['deepseek', 'DEEPSEEK_API_KEY'],
];

function applyEnv(cfg) {
  for (const [section, envName] of KEY_SOURCES) {
    const value = process.env[envName];
    if (value) cfg[section].apiKey = value;
  }
  return cfg;
}

function load() {
  if (cache) return cache;
  let onDisk = {};
  try {
    onDisk = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    onDisk = {};
  }

  // Migrate shortcuts from the old overlay.* location so an existing config
  // keeps working after the hotkeys map was introduced.
  if (onDisk.overlay?.hotkeyToggle || onDisk.overlay?.hotkeyClear) {
    onDisk.hotkeys = {
      toggleOverlay: onDisk.overlay.hotkeyToggle,
      clear: onDisk.overlay.hotkeyClear,
      ...(onDisk.hotkeys || {}),
    };
  }

  // The overlay used to be a wide two-column window. Its old default width would
  // stretch the single-column panel; a hand-picked width stays.
  if (onDisk.overlay?.width === 1020) onDisk.overlay.width = DEFAULTS.overlay.width;
  if (onDisk.overlay?.opacity === 0.96) onDisk.overlay.opacity = DEFAULTS.overlay.opacity;

  // Migrate the old "tanayvoice" section and its model cache path so a config
  // written before the CloudyAI rename keeps working untouched.
  if (onDisk.tanayvoice && !onDisk.cloudyvoice) {
    onDisk.cloudyvoice = onDisk.tanayvoice;
    delete onDisk.tanayvoice;
  }
  const oldCache = path.join(app.getPath('home'), '.cache', 'tanayvoice');
  const newCache = path.join(app.getPath('home'), '.cache', 'cloudyvoice');
  for (const key of ['modelPath', 'partialModelPath']) {
    const value = onDisk.cloudyvoice?.[key];
    if (typeof value === 'string' && value.startsWith(oldCache)) {
      onDisk.cloudyvoice[key] = value.replace(oldCache, newCache);
    }
  }

  // Move speech settings saved with the old, slower defaults to the current
  // live-caption tuning. Without this, an existing config keeps 500 ms
  // endpointing and a 900 ms caption cadence forever.
  // save() writes every default to disk, so each retuned default needs a line
  // here. Only the exact old default moves; a hand-picked value stays.
  const savedVoice = onDisk.cloudyvoice;
  if (savedVoice) {
    if (savedVoice.silenceMs === 500) savedVoice.silenceMs = DEFAULTS.cloudyvoice.silenceMs;
    if (savedVoice.minSpeechMs === 400) savedVoice.minSpeechMs = DEFAULTS.cloudyvoice.minSpeechMs;
    if (savedVoice.maxSegmentMs === 15000) savedVoice.maxSegmentMs = DEFAULTS.cloudyvoice.maxSegmentMs;
    if (savedVoice.qwenMaxSegmentMs === 8000) savedVoice.qwenMaxSegmentMs = DEFAULTS.cloudyvoice.qwenMaxSegmentMs;
    if (savedVoice.partialEveryMs === 900) savedVoice.partialEveryMs = DEFAULTS.cloudyvoice.partialEveryMs;
    if ([4500, 9000].includes(savedVoice.partialTailMs)) savedVoice.partialTailMs = DEFAULTS.cloudyvoice.partialTailMs;
  }

  rawDisk = onDisk;
  cache = applyEnv(deepMerge(DEFAULTS, onDisk));
  // A config.json copied over from a Mac still says "parakeet". That helper
  // does not exist here, so fall back quietly instead of erroring on every start.
  if (!IS_MAC && cache.cloudyvoice.engine === 'parakeet') cache.cloudyvoice.engine = 'whisper';
  return cache;
}

/** Drop the cache so the next load() re-reads the file (used by the watcher). */
function reload() {
  cache = null;
  return load();
}

function save(patch) {
  cache = applyEnv(deepMerge(load(), patch || {}));

  const toWrite = JSON.parse(JSON.stringify(cache));

  // A key that came from the environment is not persisted, but a key already
  // stored on disk must not be erased just because env happened to override it
  // for this session (that would break the next launch from Finder).
  for (const [section, envName] of KEY_SOURCES) {
    if (!process.env[envName]) continue;
    const stored = rawDisk?.[section]?.apiKey;
    toWrite[section].apiKey = stored || '';
  }

  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(toWrite, null, 2), { encoding: 'utf8', mode: 0o600 });
  rawDisk = toWrite;
  return cache;
}

/** Opacity and text size, kept inside the range where the panel can be read and found. */
function overlayLook(overlay = load().overlay) {
  const within = (value, min, max, fallback) =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  return {
    opacity: within(Math.round(overlay.opacity * 100) / 100, 0.3, 1, DEFAULTS.overlay.opacity),
    fontSize: within(Math.round(overlay.fontSize), 12, 24, DEFAULTS.overlay.fontSize),
  };
}

function get(keyPath) {
  return keyPath.split('.').reduce((o, k) => (o == null ? o : o[k]), load());
}

function findModel(fileName) {
  const local = path.join(app.getPath('userData'), 'models', fileName);
  const cache = path.join(app.getPath('home'), '.cache', 'cloudyvoice', fileName);
  if (fs.existsSync(local)) return local;
  if (fs.existsSync(cache)) return cache;
  // The model shipped inside the installer (Windows) or the .app bundle.
  if (process.resourcesPath) {
    const bundled = path.join(process.resourcesPath, 'models', fileName);
    if (fs.existsSync(bundled)) return bundled;
  }
  return local;
}

/**
 * Finals default to base.en: with the domain prompt it matched small.en on
 * clean and noisy interview audio, and it is ~2x faster. Point `modelPath` at
 * ggml-small.en.bin (or medium) if your recording conditions are worse.
 */
function resolveModelPath() {
  const cfg = load().cloudyvoice;
  if (cfg.modelPath && fs.existsSync(cfg.modelPath)) return cfg.modelPath;
  return findModel('ggml-base.en.bin');
}

/** Live captions can run the faster model; they only need to keep up with speech. */
function resolvePartialModelPath() {
  const cfg = load().cloudyvoice;
  if (cfg.partialModelPath && fs.existsSync(cfg.partialModelPath)) return cfg.partialModelPath;
  return findModel('ggml-base.en.bin');
}

/** Every GGML model available on this machine, newest locations first. */
function listModels() {
  const dirs = [
    path.join(app.getPath('userData'), 'models'),
    path.join(app.getPath('home'), '.cache', 'cloudyvoice'),
    process.resourcesPath ? path.join(process.resourcesPath, 'models') : '',
  ].filter(Boolean);
  const seen = new Map();
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/^ggml-.*\.bin$/.test(name)) continue;
        if (!seen.has(name)) seen.set(name, path.join(dir, name));
      }
    } catch {
      /* directory may not exist */
    }
  }
  return [...seen.entries()].map(([name, file]) => ({ name, file }));
}

module.exports = {
  DEFAULTS,
  load,
  reload,
  save,
  overlayLook,
  get,
  file,
  resolveModelPath,
  resolvePartialModelPath,
  findModel,
  listModels,
};
