'use strict';

const ACTIONS = [
  ['answer', 'Answer last question'],
  ['answerLastUtterance', 'Answer without question check'],
  ['screenshot', 'Screenshot the active screen'],
  ['send', 'Send text + screenshots'],
  ['toggleListening', 'Start / stop listening'],
  ['toggleOverlay', 'Show / hide overlay'],
  ['fadeOverlay', 'Make overlay more see-through'],
  ['solidOverlay', 'Make overlay more solid'],
  ['clear', 'Clear conversation'],
];

// macOS draws shortcuts as symbols; Windows and Linux spell the modifiers out.
const IS_MAC = /Mac/i.test(navigator.userAgent);

const MOD_SYMBOLS = IS_MAC
  ? [
      ['CommandOrControl', '⌘'],
      ['Command', '⌘'],
      ['Control', '⌃'],
      ['Alt', '⌥'],
      ['Shift', '⇧'],
    ]
  : [
      ['CommandOrControl', 'Ctrl'],
      ['Command', 'Ctrl'],
      ['Control', 'Ctrl'],
      ['Alt', 'Alt'],
      ['Shift', 'Shift'],
    ];

const shortcutsEl = document.getElementById('shortcuts');
const providerEl = document.getElementById('provider');
const modelEl = document.getElementById('model');
const visionModelEl = document.getElementById('visionModel');
const visionHintEl = document.getElementById('visionHint');
const apiKeyEl = document.getElementById('apiKey');
const keyHintEl = document.getElementById('keyHint');
const sttModelEl = document.getElementById('sttModel');
const sttModelRowEl = document.getElementById('sttModelRow');
const sttEngineEl = document.getElementById('sttEngine');
const sttLanguageEl = document.getElementById('sttLanguage');
const sttLanguageRowEl = document.getElementById('sttLanguageRow');
const captureSystemEl = document.getElementById('captureSystem');
const captureMicEl = document.getElementById('captureMic');
const sessionPromptEl = document.getElementById('sessionPrompt');
const jdTextEl = document.getElementById('jdText');
const resumeFileEl = document.getElementById('resumeFile');
const resumeHintEl = document.getElementById('resumeHint');
const resumePickEl = document.getElementById('resumePick');
const resumeClearEl = document.getElementById('resumeClear');
const jdFileEl = document.getElementById('jdFile');
const jdHintEl = document.getElementById('jdHint');
const jdPickEl = document.getElementById('jdPick');
const jdClearEl = document.getElementById('jdClear');
const statusEl = document.getElementById('status');

let state = { hotkeys: {}, defaults: {}, models: {}, provider: 'opencode-go', visionModel: '', session: {} };
let recording = null; // action currently capturing keys

// ------------------------------------------------------------------- panes
const tabs = [...document.querySelectorAll('[data-pane]')];
function showPane(name) {
  for (const tab of tabs) {
    const on = tab.dataset.pane === name;
    tab.toggleAttribute('aria-current', on);
    document.getElementById(tab.dataset.pane).hidden = !on;
  }
  document.querySelector('main').scrollTop = 0;
}
for (const tab of tabs) tab.addEventListener('click', () => showPane(tab.dataset.pane));

// ----------------------------------------------------------------- overlay
// These two act on the real panel while they move, so they need no Save.
const opacityEl = document.getElementById('opacity');
const textSizeEl = document.getElementById('textSize');

function paintLook({ opacity, fontSize }) {
  opacityEl.value = Math.round(opacity * 100);
  textSizeEl.value = fontSize;
  document.getElementById('opacityValue').textContent = `${opacityEl.value}%`;
  document.getElementById('textSizeValue').textContent = `${fontSize} px`;
  for (const el of [opacityEl, textSizeEl]) {
    el.style.setProperty('--fill', `${((el.value - el.min) / (el.max - el.min)) * 100}%`);
  }
  const sample = document.getElementById('sample');
  sample.style.opacity = opacity;
  sample.style.fontSize = `${fontSize}px`;
}

const chosenLook = () => ({ opacity: opacityEl.value / 100, fontSize: Number(textSizeEl.value) });
for (const el of [opacityEl, textSizeEl]) {
  el.addEventListener('input', () => {
    paintLook(chosenLook());
    window.tanaySettings.look(chosenLook(), false);
  });
  el.addEventListener('change', () => window.tanaySettings.look(chosenLook(), true));
}
// The shortcuts change opacity too, possibly while this window is open.
window.tanaySettings.onLook(paintLook);

function markUnsaved() {
  statusEl.className = 'status';
  statusEl.textContent = 'Not saved yet';
}
document.querySelector('main').addEventListener('input', (event) => {
  if (event.target !== opacityEl && event.target !== textSizeEl) markUnsaved();
});

/**
 * Show which CV / job description is loaded. A file is the source of truth, so
 * the pasted box is hidden while one is attached — otherwise it is not obvious
 * which text the model actually receives.
 */
function renderDocuments() {
  const session = state.session || {};

  const resumeName = session.resumeFile || '';
  resumeFileEl.textContent = resumeName || 'No file';
  resumeFileEl.className = `doc-file${resumeName ? '' : ' empty'}`;
  resumeClearEl.hidden = !resumeName;
  resumeHintEl.textContent = resumeName
    ? `${session.resumeChars || 0} characters read`
    : 'Answers use your real experience. PDF, .txt or .md';

  const jdName = session.jobDescriptionFile || '';
  jdFileEl.textContent = jdName || 'No file';
  jdFileEl.className = `doc-file${jdName ? '' : ' empty'}`;
  jdClearEl.hidden = !jdName;

  // A file and pasted text are alternatives; the file wins and the box is hidden.
  jdTextEl.hidden = Boolean(jdName);
  jdTextEl.value = jdName ? '' : session.jobDescriptionText || '';
  jdHintEl.textContent = jdName
    ? `${session.jobDescriptionChars || 0} characters read`
    : 'Answers are aimed at this role. PDF, .txt, .md or pasted';
}

/** Uploads apply immediately (no Save needed) and re-render the document rows. */
async function pickDocument(kind) {
  statusEl.className = 'status';
  statusEl.textContent = 'Reading file…';
  const result = await window.tanaySettings.pickDocument(kind);
  if (result.canceled) {
    statusEl.textContent = '';
    return;
  }
  if (!result.ok) {
    statusEl.className = 'status error';
    statusEl.textContent = result.error;
    return;
  }
  state.session = {
    ...(state.session || {}),
    ...(kind === 'resume'
      ? { resumeFile: result.name, resumeChars: result.chars }
      : { jobDescriptionFile: result.name, jobDescriptionChars: result.chars, jobDescriptionText: '' }),
  };
  renderDocuments();
  statusEl.className = 'status';
  statusEl.textContent = `${kind === 'resume' ? 'CV' : 'Job description'} loaded — ${result.chars} characters.`;
}

async function clearDocument(kind) {
  await window.tanaySettings.clearDocument(kind);
  state.session = {
    ...(state.session || {}),
    ...(kind === 'resume'
      ? { resumeFile: '', resumeChars: 0 }
      : { jobDescriptionFile: '', jobDescriptionChars: 0, jobDescriptionText: '' }),
  };
  renderDocuments();
  statusEl.className = 'status';
  statusEl.textContent = `${kind === 'resume' ? 'CV' : 'Job description'} removed.`;
}

resumePickEl.addEventListener('click', () => pickDocument('resume'));
resumeClearEl.addEventListener('click', () => clearDocument('resume'));
jdPickEl.addEventListener('click', () => pickDocument('job-description'));
jdClearEl.addEventListener('click', () => clearDocument('job-description'));

function pretty(accelerator) {
  if (!accelerator) return '';
  return accelerator
    .split('+')
    .map((part) => {
      const hit = MOD_SYMBOLS.find(([name]) => name.toLowerCase() === part.toLowerCase());
      return hit ? hit[1] : part.replace('Enter', '↵');
    })
    .join(IS_MAC ? '' : '+');
}

function renderShortcuts() {
  shortcutsEl.innerHTML = '';
  const [fade, solid] = [state.hotkeys.fadeOverlay, state.hotkeys.solidOverlay].map(pretty);
  document.getElementById('opacityKeys').textContent = fade && solid ? ` During a call, ${fade} and ${solid} change the opacity.` : '';
  for (const [action, label] of ACTIONS) {
    const row = document.createElement('div');
    row.className = 'shortcut-row';

    const name = document.createElement('span');
    name.textContent = label;

    const keys = document.createElement('button');
    keys.className = `keys${state.hotkeys[action] ? '' : ' empty'}`;
    keys.textContent = recording === action ? 'press keys…' : pretty(state.hotkeys[action]) || 'unset';
    if (recording === action) keys.classList.add('recording');

    keys.addEventListener('click', () => {
      recording = action;
      renderShortcuts();
    });

    row.append(name, keys);
    shortcutsEl.append(row);
  }
}

// Turn a keydown into an Electron accelerator. Requires a real modifier so a
// plain letter cannot be registered globally and swallow normal typing.
function acceleratorFromEvent(event) {
  const mods = [];
  if (event.metaKey) mods.push('CommandOrControl');
  if (event.ctrlKey) mods.push('Control');
  if (event.altKey) mods.push('Alt');
  if (event.shiftKey) mods.push('Shift');
  if (!mods.length) return null;

  // With Option held, macOS reports the typed character (“ for ⌥[), so read the key itself.
  const physical = { BracketLeft: '[', BracketRight: ']', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", Backslash: '\\', Backquote: '`' };
  const k = event.altKey ? physical[event.code] || event.code.replace(/^(Key|Digit)/, '') : event.key;
  let key = null;
  if (/^[a-z]$/i.test(k)) key = k.toUpperCase();
  else if (/^[0-9]$/.test(k)) key = k;
  else if (/^F\d{1,2}$/.test(k)) key = k.toUpperCase();
  else if (k === 'Enter') key = 'Enter';
  else if (k === ' ') key = 'Space';
  else if (k === 'Tab') key = 'Tab';
  else if (k === 'Backspace') key = 'Backspace';
  else if (k === 'Escape') key = 'Escape';
  else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(k)) key = k.replace('Arrow', '');
  else if (['-', '=', '[', ']', ';', "'", ',', '.', '/', '\\', '`'].includes(k)) key = k;

  if (!key) return null;
  return [...mods, key].join('+');
}

window.addEventListener('keydown', (event) => {
  if (!recording) return;
  event.preventDefault();

  if (event.key === 'Escape') {
    recording = null;
    renderShortcuts();
    return;
  }

  const accelerator = acceleratorFromEvent(event);
  if (!accelerator) {
    statusEl.className = 'status error';
    statusEl.textContent = IS_MAC
      ? 'Use at least one modifier (⌘, ⌃, ⌥).'
      : 'Use at least one modifier (Ctrl, Alt, Shift).';
    return;
  }

  state.hotkeys[recording] = accelerator;
  recording = null;
  markUnsaved();
  renderShortcuts();
});

function currentModel() {
  if (state.provider === 'opencode-go') return state.models.opencodeGo || '';
  if (state.provider === 'commandcode-api') return state.models.commandCodeApi || '';
  if (state.provider === 'deepseek') return state.models.deepseek || '';
  return '';
}

function syncKeyField() {
  const hasStored = Boolean(state.hasKey?.[state.provider]);
  const fromEnv = Boolean(state.keysFromEnv?.[state.provider]);
  apiKeyEl.value = '';
  apiKeyEl.disabled = state.provider === 'opencode' || state.provider === 'commandcode';

  if (apiKeyEl.disabled) {
    apiKeyEl.placeholder = 'not used by CLI providers';
    keyHintEl.textContent = 'opencode and commandcode use the credentials stored by their own CLI (opencode auth login).';
    return;
  }
  if (fromEnv) {
    apiKeyEl.placeholder = 'set by environment (.env)';
    keyHintEl.textContent =
      'The key comes from OPENCODE_API_KEY / COMMANDCODE_API_KEY / DEEPSEEK_API_KEY in .env; that wins over anything saved here.';
  } else if (hasStored) {
    apiKeyEl.placeholder = '•••••••• stored (leave blank to keep)';
    keyHintEl.textContent = 'A key is stored. Type a new one to replace it.';
  } else if (state.provider === 'commandcode-api') {
    apiKeyEl.placeholder = 'paste Command Code API key';
    keyHintEl.textContent =
      'Create it at commandcode.ai/settings/keys (or in Studio). This is the Provider API key, not the commandcode CLI login.';
  } else {
    apiKeyEl.placeholder = 'paste key';
    keyHintEl.textContent = 'Paste your key — it is saved to config.json with owner-only permissions.';
  }
}

/** The model list for the active provider, shared by both pickers. */
function providerModelList() {
  const value = currentModel();
  if (state.provider === 'deepseek') {
    return [
      { id: 'deepseek-chat', name: 'deepseek-chat' },
      { id: 'deepseek-reasoner', name: 'deepseek-reasoner' },
    ];
  }
  if (state.provider === 'commandcode-api') {
    return state.commandCodeModels?.length ? state.commandCodeModels : [{ id: value, name: value || 'no models found' }];
  }
  if (state.answerModels?.length) return state.answerModels;
  return [{ id: value, name: value || 'no models found' }];
}

// Kept in sync with VISION_MODELS in src/main/llm/index.js, for the label.
const AUTO_VISION = {
  'commandcode-api': 'google/gemini-3.8-flash',
  'opencode-go': 'gemini-4-argon',
};

// Each row only applies to its own engine: Whisper's GGML picker for
// whisper.cpp, the language hint for Qwen. Hide the rest.
function syncSttModelRow() {
  sttModelRowEl.hidden = sttEngineEl.value !== 'whisper';
  sttLanguageRowEl.hidden = sttEngineEl.value !== 'qwen';
}

function syncVisionField() {
  const cli = state.provider === 'opencode' || state.provider === 'commandcode';
  visionModelEl.disabled = cli;

  if (cli) {
    visionModelEl.innerHTML = '<option value="">not available for CLI providers</option>';
    visionHintEl.textContent =
      'The CLI providers cannot receive images. Switch to opencode-go or commandcode API to use the screenshot button.';
    return;
  }

  const list = providerModelList();
  const auto = AUTO_VISION[state.provider];
  const autoLabel = auto ? `Auto (${auto})` : 'Auto (none — pick a vision model)';
  visionModelEl.innerHTML = [
    `<option value="">${autoLabel}</option>`,
    ...list.map((m) => `<option value="${m.id}">${m.name}</option>`),
  ].join('');

  const chosen = String(state.visionModel || '');
  if (chosen && !list.some((m) => m.id === chosen)) {
    const opt = document.createElement('option');
    opt.value = chosen;
    opt.textContent = `${chosen} (current)`;
    visionModelEl.append(opt);
  }
  visionModelEl.value = chosen;

  visionHintEl.textContent = auto
    ? 'Must be able to read images'
    : 'This provider has no vision model. Screenshots will ask you to switch provider or set one here.';
}

function syncModelField() {
  const value = currentModel();
  modelEl.disabled = state.provider === 'opencode' || state.provider === 'commandcode';

  // CLI providers take the model in config.json, not here.
  if (modelEl.disabled) {
    modelEl.innerHTML = '<option>set in config.json</option>';
    return;
  }

  const list = providerModelList();

  modelEl.innerHTML = list.map((m) => `<option value="${m.id}">${m.name}</option>`).join('');

  // Keep an unknown current value selectable instead of silently changing it.
  if (value && !list.some((m) => m.id === value)) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = `${value} (current)`;
    modelEl.prepend(opt);
  }
  if (value) modelEl.value = value;
}

providerEl.addEventListener('change', () => {
  state.provider = providerEl.value;
  syncModelField();
  syncVisionField();
  syncKeyField();
});

sttEngineEl.addEventListener('change', syncSttModelRow);

document.getElementById('reset').addEventListener('click', () => {
  state.hotkeys = { ...state.defaults };
  renderShortcuts();
  statusEl.className = 'status';
  statusEl.textContent = 'Defaults restored. Save to apply them.';
});

document.getElementById('config').addEventListener('click', () => window.tanaySettings.openConfig());
document.getElementById('close').addEventListener('click', () => window.tanaySettings.close());

document.getElementById('save').addEventListener('click', async () => {
  const models = { ...state.models };
  if (state.provider === 'opencode-go') models.opencodeGo = modelEl.value.trim();
  if (state.provider === 'commandcode-api') models.commandCodeApi = modelEl.value.trim();
  if (state.provider === 'deepseek') models.deepseek = modelEl.value.trim();

  const payload = {
    hotkeys: state.hotkeys,
    provider: state.provider,
    models,
    visionModel: visionModelEl.value,
    transcription: {
      engine: sttEngineEl.value,
      captureSystem: captureSystemEl.checked,
      captureMic: captureMicEl.checked,
      modelPath: sttModelEl.value,
      qwenLanguage: sttLanguageEl.value,
    },
    sessionPrompt: sessionPromptEl.value,
    jobDescriptionText: jdTextEl.value,
    // An attached file is never overwritten by the (hidden) paste box.
    keepJobDescriptionFile: Boolean(state.session?.jobDescriptionFile),
  };
  if (apiKeyEl.value.trim()) payload.apiKey = apiKeyEl.value.trim();

  const result = await window.tanaySettings.save(payload);

  if (result.failures && result.failures.length) {
    statusEl.className = 'status error';
    statusEl.textContent = `Saved, but some shortcuts are not active\n${result.failures
      .map((f) => `${(ACTIONS.find(([id]) => id === f.action) || [])[1] || f.action} (${pretty(f.accelerator)}): ${f.reason}`)
      .join('\n')}`;
  } else {
    statusEl.className = 'status';
    statusEl.textContent = 'Saved';
  }
  if (result.models) state.models = { ...state.models, ...result.models };
  if (result.hasKey) state.hasKey = result.hasKey;
  state.visionModel = visionModelEl.value;
  // A newly saved key can unlock the live model list, and the session summary
  // reflects the job description that was just saved.
  try {
    const refreshed = await window.tanaySettings.get();
    Object.assign(state, await window.tanaySettings.models());
    if (refreshed.session) state.session = refreshed.session;
  } catch {
    /* keep the list we already have */
  }
  syncModelField();
  syncVisionField();
  syncKeyField();
  renderDocuments();
});

(async () => {
  const loaded = await window.tanaySettings.get();
  state = { ...state, ...loaded, hotkeys: { ...loaded.hotkeys } };
  if (loaded.look) paintLook(loaded.look);
  providerEl.value = loaded.provider;
  sessionPromptEl.value = loaded.session?.prompt || '';
  renderDocuments();

  // Populate the recogniser list from the helpers actually present on disk.
  // Bark and Qwen are macOS/Apple Silicon engines, so they are not offered elsewhere.
  if (!IS_MAC) {
    sttEngineEl.querySelector('option[value="parakeet"]')?.remove();
    sttEngineEl.querySelector('option[value="qwen"]')?.remove();
    sttEngineEl.value = 'whisper';
  } else {
    const engine = loaded.transcription?.engine;
    sttEngineEl.value = ['whisper', 'qwen', 'parakeet'].includes(engine) ? engine : 'parakeet';
    if (!loaded.transcription?.qwenAvailable) {
      const opt = sttEngineEl.querySelector('option[value="qwen"]');
      if (opt) opt.textContent = 'Qwen3-ASR 0.6B — not installed (run npm run setup:qwen)';
      if (!loaded.transcription?.qwenReady && sttEngineEl.value === 'qwen') {
        // Keep the saved choice visible; the app reports the setup command if
        // the model is missing when listening starts.
      }
    }
  }
  sttLanguageEl.value = loaded.transcription?.qwenLanguage || 'auto';
  captureSystemEl.checked = loaded.transcription?.captureSystem !== false;
  captureMicEl.checked = loaded.transcription?.captureMic !== false;
  syncSttModelRow();
  const models = loaded.transcription?.available || [];
  sttModelEl.innerHTML = models
    .map((m) => `<option value="${m.file}">${m.name.replace(/^ggml-|\.bin$/g, '')}</option>`)
    .join('');
  if (loaded.transcription?.modelPath) {
    sttModelEl.value = loaded.transcription.modelPath;
    if (!sttModelEl.value) {
      // Current model lives outside the scanned folders; show it explicitly.
      const opt = document.createElement('option');
      opt.value = loaded.transcription.modelPath;
      opt.textContent = loaded.transcription.modelPath.split('/').pop();
      sttModelEl.append(opt);
      sttModelEl.value = loaded.transcription.modelPath;
    }
  }

  renderShortcuts();
  syncModelField();
  syncVisionField();
  syncKeyField();
  // Saving a page that has not loaded would overwrite the real settings.
  document.getElementById('save').disabled = false;

  // Until these arrive, each list offers the model already in use.
  Object.assign(state, await window.tanaySettings.models());
  syncModelField();
  syncVisionField();
})();
