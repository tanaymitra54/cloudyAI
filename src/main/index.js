'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { app, ipcMain, globalShortcut, systemPreferences, shell, desktopCapturer, screen, dialog, session } = require('electron');

const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';
// Windows gets system audio from Chromium's own loopback (getDisplayMedia with
// audio: 'loopback'); macOS gets it from the ScreenCaptureKit helper.
const LOOPBACK_IN_RENDERER = IS_WIN;

// ---------------------------------------------------------------- env loading
// No dotenv dependency: read KEY=VALUE lines from .env next to package.json.
function loadEnv() {
  const candidates = [
    path.join(app.getAppPath(), '.env'),
    path.join(process.cwd(), '.env'),
    path.join(app.getPath('userData'), '.env'), // survives a Finder launch
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const value = m[2].replace(/^["']|["']$/g, '');
      if (!process.env[m[1]]) process.env[m[1]] = value;
    }
  }
}

// Carry settings across the rename before anything reads them.
require('./migrate').migrateLegacyUserData();

loadEnv();

const config = require('./config');
const windows = require('./windows');
const prompts = require('./prompts');
const hotkeys = require('./hotkeys');
const { CloudyVoice } = require('./stt/CloudyVoice');
const { CloudyEar } = require('./stt/CloudyEar');
const { CloudyQwen } = require('./stt/CloudyQwen');
const speechModels = require('./stt/models');
const { CloudyAudio } = require('./audio/CloudyAudio');
const { MouseClicks } = require('./mouse/MouseClicks');
const { TopmostGuard } = require('./mouse/TopmostGuard');
const { AnswerEngine } = require('./llm');
const { EchoGate, isEchoOf, untilHeard } = require('./audio/EchoGate');
const { pickForAnswer, shouldSkipAnswer, conversationFor, CONVERSATION_MAX_CHARS } = require('./pick');
const sessionHistory = require('./session');
const { CallMemory } = require('./memory');

const binaries = require('./binaries');
const { resolveBin, resolveEarBin, resolveAudioBin, resolveQwenWorker, resolveMouseBin } = binaries;
const docs = require('./docs');

// ------------------------------------------------------------ question detection
const { stripFiller } = require('./detection');
// ------------------------------------------------------------------- app state
// Two recognisers run side by side: `them` reads the system loopback and `me`
// reads the microphone. They share one Bark model (see startListening).
let themVoice = null;
let meVoice = null;
let echoGate = new EchoGate();
let sharedEar = null;
let sharedQwen = null;
// The recogniser that most recently produced speech. ⌘J answers the newest
// utterance regardless of which side of the call it came from.
let lastActiveVoice = null;
let systemAudio = null;
let engine = null;
let listening = false;
// Unified session history: user rows (voice / typed / screenshot) followed by
// completed assistant rows, linked by questionId. See src/main/session.js.
let turns = [];
let resumeText = '';
let jobDescriptionText = '';
// The question the engine is answering right now. Cleared on error, cancel,
// supersede or session clear so only a completed current answer is recorded.
let pendingAnswer = null;
// Notes on the older part of the call. Uses callProvider, not engine.ask, which
// would cancel the answer on screen.
const memory = new CallMemory((request) =>
  engine.callProvider(config.load().provider, null, { ...request, onDelta: () => {} })
);
let lastAnswered = { text: '', at: 0, utteranceId: null, questionId: null };
let starting = false; // guards against overlapping getUserMedia requests

function overlaySend(channel, payload) {
  const win = windows.getOverlay();
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/** System audio feeds the interviewer's recogniser and the microphone's echo gate. */
function hearSystem(pcm) {
  echoGate.reference(pcm);
  themVoice?.push(pcm);
}

/** True when microphone text is the interviewer's voice off the loudspeaker. */
function isEcho(text, start, end) {
  const theirs = turns
    .filter((t) => t.speaker === 'them' && t.speechStartAt)
    .slice(-6)
    .map((t) => ({ text: t.text, start: t.speechStartAt, end: t.at }));
  const live = themVoice?.inFlight();
  return isEchoOf({ text, start, end }, live ? [...theirs, live] : theirs);
}

/** Every running recogniser, labelled by speaker. */
function allVoices() {
  return [themVoice, meVoice].filter(Boolean);
}

/** The source that spoke most recently, or null when nobody is running. */
function activeVoice() {
  let best = null;
  let bestAt = 0;
  for (const candidate of allVoices()) {
    const at = candidate.activityAt;
    if (at >= bestAt) {
      best = candidate;
      bestAt = at;
    }
  }
  return best || lastActiveVoice || null;
}

// provider id -> config section (they differ in case for opencode-go)
const SECTIONS = {
  'opencode-go': 'opencodeGo',
  'commandcode-api': 'commandCodeApi',
  deepseek: 'deepseek',
  opencode: 'opencode',
  commandcode: 'commandcode',
};

// Providers that take a key typed into Settings, mapped to their config section.
const KEY_SECTIONS = {
  'opencode-go': 'opencodeGo',
  'commandcode-api': 'commandCodeApi',
  deepseek: 'deepseek',
};

/** The configured key for an action, drawn the way this platform writes keys. */
function hotkeyLabel(action) {
  const cfg = config.load();
  return windows.toSymbols(cfg.hotkeys?.[action]) || '';
}

function metaLine() {
  const cfg = config.load();
  const section = cfg[SECTIONS[cfg.provider] || cfg.provider] || {};
  const model = section.model || cfg.provider;
  const mode = `${hotkeyLabel('answer') || 'answer'} to answer`;
  return `v${app.getVersion()} · ${cfg.provider} · ${model} · ${mode} · ${sessionHistory.countUserTurns(turns)} turns`;
}

function pushMeta() {
  overlaySend('tanay:meta', metaLine());
}

/** Fold older conversation into notes, but never while an answer is streaming. */
function compactHistory() {
  if (!engine.busy) memory.maybeCompact(turns, pendingAnswer?.questionId);
}

/** Shared by the ⌘⇧R hotkey and the tray; resets answers and transcript state. */
function clearSession() {
  sessionHistory.clearHistory(turns);
  memory.reset();
  lastAnswered = { text: '', at: 0, utteranceId: null, questionId: null };
  pendingAnswer = null;
  engine?.cancel();
  // Drop the in-flight utterance too, not just the visible text.
  for (const v of allVoices()) v.clear();
  overlaySend('tanay:caption', { text: '', speaker: 'them' });
  overlaySend('tanay:transcript-reset');
  overlaySend('tanay:answer-start');
  overlaySend('tanay:answer-end');
  pushMeta();
}

/** Change the panel's opacity or text size. A slider being dragged is shown but not saved. */
function setLook(patch, { save = true } = {}) {
  const look = config.overlayLook({ ...config.overlayLook(), ...patch });
  if (save) config.save({ overlay: look });
  windows.applyLook(look);
}

/** Read the shortcut map from config and register it. Failures are reported, never fatal. */
let lastHotkeyResult = { registered: [], failures: [] };
function applyHotkeys() {
  const cfg = config.load();
  const result = hotkeys.apply(cfg.hotkeys, {
    answer: () => answerNow(),
    answerLastUtterance: () => ask(),
    screenshot: () => screenshotHotkey(),
    send: () => sendHotkey(),
    toggleOverlay: () => windows.toggleOverlay(),
    toggleListening: () => toggleListening(),
    clear: () => clearSession(),
    fadeOverlay: () => setLook({ opacity: config.overlayLook().opacity - 0.1 }),
    solidOverlay: () => setLook({ opacity: config.overlayLook().opacity + 0.1 }),
  });
  lastHotkeyResult = result;
  console.log('[hotkeys]', result.registered.map((r) => `${r.action}=${r.accelerator}`).join(' '));
  if (result.failures.length) console.log('[hotkeys] failed', JSON.stringify(result.failures));

  if (result.failures.length) {
    const list = result.failures.map((f) => `${f.action} (${f.accelerator}) — ${f.reason}`).join('\n');
    overlaySend('tanay:error', `Shortcut not registered\n${list}`);
  }
  return result;
}

/**
 * The mouse-only fallback for summoning the panel. It only reads the pointer
 * position, so a keyboard hook cannot see or block it. Configured in
 * config.json under overlay.cornerTrigger; re-applied live like the hotkeys.
 */
function applyCornerTrigger() {
  const opts = config.load().overlay?.cornerTrigger || {};
  windows.stopCornerTrigger();
  if (!opts.enabled) return;
  windows.startCornerTrigger({
    corner: opts.corner,
    size: opts.size,
    dwellMs: opts.dwellMs,
    onTrigger: () => windows.toggleOverlay(),
  });
  console.log('[corner] toggle armed at', opts.corner || 'top-left');
}

/**
 * Keep the panel in front from a separate process. A JS timer calling
 * setAlwaysOnTop() is not enough against a fullscreen browser in kiosk mode:
 * the WS_EX_TOPMOST flag can be cleared by the shell and the call is skipped
 * when Electron already believes the window is topmost. This helper watches for
 * foreground changes and re-asserts our own window directly.
 */
let topmostGuard = null;

function applyTopmostGuard() {
  if (!IS_WIN) return;
  const overlay = windows.getOverlay();
  if (!overlay || overlay.isDestroyed()) return;

  const cfg = config.load().overlay || {};
  if (topmostGuard) {
    topmostGuard.stop();
    topmostGuard = null;
  }
  if (cfg.keepOnTopMs === 0) return; // explicitly disabled

  const bin = resolveMouseBin();
  if (!bin) return;

  let handle;
  try {
    handle = overlay.getNativeWindowHandle();
  } catch {
    return;
  }
  if (!handle || !handle.length) return;
  const hwnd = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));

  topmostGuard = new TopmostGuard({
    bin,
    intervalMs: Math.max(20, Number(cfg.keepOnTopMs) || 50),
  });
  topmostGuard.on('error', (message) => console.log('[topmost]', message));
  topmostGuard.on('ready', () => console.log('[topmost] guarding', `0x${hwnd.toString(16)}`));
  topmostGuard.start(`0x${hwnd.toString(16)}`);
}

/**
 * Three clicks anywhere summons the panel. A mouse hook is the only way to see
 * clicks that land on another app, which is why this uses a helper process.
 * Off by default; see overlay.mouseTrigger in config.json.
 */
let mouseWatcher = null;
let clickTimes = [];

function applyMouseTrigger() {
  const opts = config.load().overlay?.mouseTrigger || {};
  if (mouseWatcher) {
    mouseWatcher.stop();
    mouseWatcher = null;
  }
  clickTimes = [];

  if (!IS_WIN || !opts.enabled) return;

  const bin = resolveMouseBin();
  if (!bin) {
    overlaySend(
      'tanay:error',
      'The click trigger is on, but CloudyMouse.exe is missing from this build.\nReinstall, or use the corner trigger / the panel buttons.'
    );
    return;
  }

  const needed = Math.min(5, Math.max(2, Number(opts.clicks) || 3));
  const windowMs = Math.min(4000, Math.max(300, Number(opts.windowMs) || 1200));

  mouseWatcher = new MouseClicks({ bin });
  mouseWatcher.on('error', (message) => console.log('[mouse]', message));
  mouseWatcher.on('click', () => {
    // The click itself is the moment the kiosk app just took the foreground.
    windows.nudgeOnTop();
    const now = Date.now();
    clickTimes.push(now);
    while (clickTimes.length && now - clickTimes[0] > windowMs) clickTimes.shift();
    if (clickTimes.length >= needed) {
      clickTimes = [];
      windows.toggleOverlay();
    }
  });
  if (mouseWatcher.start()) console.log(`[mouse] ${needed} clicks within ${windowMs}ms toggles the panel`);
}

// Editing config.json while the app runs re-applies shortcuts immediately.
let configWatchTimer = null;
function watchConfig() {
  try {
    const dir = path.dirname(config.file());
    fs.watch(dir, (_event, filename) => {
      if (filename && filename !== 'config.json') return;
      clearTimeout(configWatchTimer);
      configWatchTimer = setTimeout(() => {
        try {
          config.reload();
          applyHotkeys();
          windows.applyLook(config.overlayLook());
          applyCornerTrigger();
          applyMouseTrigger();
          windows.startTopWatchdog(windows.getOverlay(), config.load().overlay?.keepOnTopMs);
          applyTopmostGuard();
          loadContextDocs({ quiet: true }).catch(() => {});
          overlaySend('tanay:meta', metaLine());
          windows.refreshTray(trayState());
        } catch (err) {
          overlaySend('tanay:error', `config.json could not be applied: ${err.message}`);
        }
      }, 250);
    });
  } catch {
    // Watching is a convenience; losing it must not stop the app.
  }
}

/**
 * Read the session documents once and keep the text in memory. A CV or job
 * description is large, so this is async and re-run only when settings change.
 */
async function loadContextDocs({ quiet = false } = {}) {
  const cfg = config.load();
  const problems = [];
  try {
    resumeText = await docs.loadText(cfg.resumePath, 'CV');
  } catch (err) {
    resumeText = '';
    problems.push(err.message);
  }
  try {
    const pasted = String(cfg.jobDescription || '').trim();
    jobDescriptionText = pasted || (await docs.loadText(cfg.jobDescriptionPath, 'job description'));
  } catch (err) {
    jobDescriptionText = '';
    problems.push(err.message);
  }
  if (!quiet) for (const message of problems) overlaySend('tanay:error', message);
  return problems;
}

// ---------------------------------------------------------------- answer flow
/** Legacy/plain rows (probe fixtures) promoted into full session rows. */
function normalizeLegacyRow(row) {
  if (!row.role) row.role = 'user';
  if (!row.source) row.source = 'voice';
  if (!row.questionId) row.questionId = sessionHistory.nextQuestionId(row.at || Date.now());
  if (!Array.isArray(row.images)) row.images = [];
  return row;
}

/**
 * The user row a voice question belongs to. A live partial / pending final has
 * no row yet, so one is created now and later updated in place by the final
 * transcript. A committed turn (including merged speech fragments) reuses its
 * existing row instead of adding a duplicate question.
 */
function voiceRowForQuestion(picked, question, speaker) {
  const utteranceId = picked?.utteranceId ?? null;
  let row = sessionHistory.findVoiceTurn(turns, { utteranceId, speaker });
  if (row) {
    if (row.text !== question) {
      // Fragments merged by pickQuestion: fold this speaker's earlier rows into
      // one question row so the current question appears exactly once. The
      // other side saying "mm" in between does not break the sentence.
      const fragments = [];
      let joined = row.text;
      for (let i = turns.indexOf(row) - 1; i >= 0 && joined !== question; i--) {
        const prev = turns[i];
        if (!sessionHistory.isUserTurn(prev) || (prev.source || 'voice') !== 'voice') break;
        if (prev.speaker !== row.speaker) continue;
        const candidate = `${prev.text} ${joined}`.trim();
        if (!question.endsWith(candidate)) break;
        joined = candidate;
        fragments.push(prev);
      }
      if (joined === question) {
        for (const fragment of fragments) turns.splice(turns.indexOf(fragment), 1);
      }
      row.text = question;
    }
    return row;
  }

  // Probe fixtures / hand-built turns may have no role metadata yet.
  for (let i = turns.length - 1; i >= 0; i--) {
    const candidate = turns[i];
    if ((candidate.role && candidate.role !== 'user') || (candidate.source && candidate.source !== 'voice')) continue;
    if (candidate.text !== question) continue;
    if (candidate.utteranceId != null && utteranceId != null && candidate.utteranceId !== utteranceId) continue;
    return normalizeLegacyRow(candidate);
  }

  // Live partial or pending final being answered before its final lands.
  return sessionHistory.addUserTurn(turns, {
    text: question,
    source: 'voice',
    speaker,
    utteranceId,
    at: picked?.at || Date.now(),
    live: true,
    finalized: false,
  });
}

/**
 * The single answer path for voice, typed and screenshot questions. History is
 * formatted once, the current user row is excluded by questionId, and the
 * prompt receives only the current question plus the chronological history.
 */
async function ask(
  triggerText,
  { images = null, utteranceId = null, speaker = null, source = 'voice', picked = null, userRow = null, force = false } = {}
) {
  // ⌘⇧J / answerLastUtterance asks for a forced answer to the latest question.
  if (!triggerText) return answerNow({ force: true });

  const cfg = config.load();
  const transcript = String(triggerText).trim();
  if (!transcript) return '';

  let row = userRow;
  if (!row) {
    if (source === 'voice') {
      row = voiceRowForQuestion(picked, transcript, picked?.speaker || speaker || activeVoice()?.speaker || 'them');
    } else {
      row = sessionHistory.addUserTurn(turns, {
        text: transcript,
        source,
        images,
        at: Date.now(),
      });
    }
  } else if (!row.questionId) {
    row = normalizeLegacyRow(row);
  }

  const questionId = row.questionId;
  const conversation = conversationFor(turns, transcript, CONVERSATION_MAX_CHARS, {
    excludeQuestionId: questionId,
  });
  // Current screenshots first, then the most recent earlier screenshot turn
  // within a small limit. The model never receives every historical image.
  const imagePlan = sessionHistory.collectPromptImages(turns, questionId, {
    maxImages: 3,
    recentUserTurns: 2,
  });
  const hasCurrentImages = imagePlan.currentCount > 0;

  lastAnswered = { text: transcript, at: Date.now(), utteranceId, questionId };
  pendingAnswer = { questionId, userRow: row, startedAt: Date.now() };
  overlaySend('tanay:answer-start', { question: transcript, speaker: source === 'voice' ? row.speaker || 'them' : null, source });

  return engine.ask({
    system: prompts.systemPrompt(cfg.profile, {
      screenshot: hasCurrentImages,
      sessionPrompt: cfg.sessionPrompt,
    }),
    user: prompts.buildUserPrompt({
      transcript,
      conversation,
      notes: memory.notes,
      resume: resumeText,
      jobDescription: jobDescriptionText,
      profile: cfg.profile,
      screenshot: hasCurrentImages,
      currentImages: imagePlan.currentCount,
      historyImages: imagePlan.historyCount,
    }),
    images: imagePlan.images.length ? imagePlan.images : null,
  });
}

// What the model is asked when the user sends screenshots with an empty box.
const SCREENSHOT_DEFAULT_PROMPT =
  'Answer based on what is on this screen. If there is a question or task, answer it; if not, say what is on the screen and what I can do next.';

// Screenshots are held in the renderer until Send is pressed, so a stray
// capture costs nothing. Cap the batch so one request stays small.
const MAX_SCREENSHOTS = 5;

/**
 * Typed and screenshot questions are first-class user turns. They join the
 * same history as voice finals, so the next spoken, typed or screenshot
 * follow-up can refer back to them and to the answer they received.
 */
function askTyped(text, { images = null } = {}) {
  let typed = String(text || '').trim();
  const imageList = Array.isArray(images)
    ? images.filter((image) => typeof image === 'string' && image.trim()).slice(0, MAX_SCREENSHOTS)
    : [];
  const hasImages = imageList.length > 0;
  if (!typed && !hasImages) return;
  if (!typed) typed = SCREENSHOT_DEFAULT_PROMPT;

  const source = hasImages ? 'screenshot' : 'typed';
  const userRow = sessionHistory.addUserTurn(turns, {
    text: typed,
    source,
    images: imageList,
    at: Date.now(),
  });
  pushMeta();
  return ask(typed, {
    images: imageList,
    utteranceId: null,
    source,
    userRow,
  });
}

/**
 * Capture the display the pointer is on and attach it to the question.
 * The overlay sets content protection, so it never appears in the image.
 */
async function captureScreen() {
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') === 'denied') {
    throw new Error(
      'Screen Recording is off for StackyAI.\nSystem Settings → Privacy & Security → Screen Recording → enable StackyAI, then try again.'
    );
  }

  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || screen.getPrimaryDisplay();
  const scale = display.scaleFactor || 1;
  // 1600 px wide is plenty for text the model has to read, and keeps the
  // base64 payload (and therefore the request) small.
  const width = Math.min(Math.round(display.size.width * scale), 1600);
  const height = Math.round((width * display.size.height) / display.size.width);

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
  });
  const source = sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) {
    throw new Error(
      IS_MAC
        ? 'Could not read the screen.\nGrant Screen Recording to StackyAI in System Settings → Privacy & Security.'
        : 'Could not read the screen.\nClose any app that may be blocking screen capture and try again.'
    );
  }
  return source.thumbnail.toDataURL();
}

/**
 * Capture the display the pointer is on and hand the image back to the
 * overlay. Nothing is sent to the model here — the user collects one or more
 * shots, previews them, and presses Send.
 * The overlay sets content protection, so it never appears in the image.
 */
async function captureScreenshot() {
  overlaySend('tanay:status', 'capturing');
  try {
    const dataUrl = await captureScreen();

    // Debug aid: CLOUDY_SHOT_DUMP=/tmp/shot.png keeps the exact image captured.
    if (process.env.CLOUDY_SHOT_DUMP) {
      try {
        const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
        fs.writeFileSync(process.env.CLOUDY_SHOT_DUMP, Buffer.from(base64, 'base64'));
        console.log('[shot] saved', process.env.CLOUDY_SHOT_DUMP);
      } catch (err) {
        console.log('[shot] could not save image:', err.message);
      }
    }

    return { ok: true, dataUrl };
  } catch (err) {
    overlaySend('tanay:error', err.message);
    overlaySend('tanay:status', 'error');
    return { ok: false, error: err.message };
  }
}

/**
 * Global shortcut: capture a screenshot and put it in the composer's queue.
 * It stays a preview until Send (⌘↵) — the same rule as the camera button, so
 * a stray shortcut costs nothing and is never sent to the model by accident.
 */
async function screenshotHotkey() {
  const win = windows.getOverlay();
  if (win && !win.isDestroyed() && !win.isVisible()) {
    win.showInactive();
    windows.pinOnTop(win);
  }
  const result = await captureScreenshot();
  if (result.ok) overlaySend('tanay:shot', { dataUrl: result.dataUrl });
}

/** Global shortcut: send whatever is in the composer (text + screenshots). */
function sendHotkey() {
  const win = windows.getOverlay();
  if (win && !win.isDestroyed() && !win.isVisible()) {
    win.showInactive();
    windows.pinOnTop(win);
  }
  overlaySend('tanay:send');
}

function onFinalTranscript(text, meta = {}) {
  const speaker = meta.speaker === 'me' ? 'me' : 'them';
  // Updates a row already created for a live-answered utterance, otherwise
  // appends one new voice turn. Never duplicates the utterance.
  const row = sessionHistory.recordVoiceFinal(turns, {
    text,
    at: meta.speechEndAt || Date.now(),
    utteranceId: meta.utteranceId ?? null,
    speaker,
  });
  if (row) row.speechStartAt = meta.speechStartAt;

  // The live line is now committed as a chat bubble below.
  overlaySend('tanay:caption', { text: '', speaker });
  overlaySend('tanay:transcript', { text, speaker });
  pushMeta();
  compactHistory();
}

/**
 * The newest question ⌘J should answer, including text that is still in
 * flight. `pick.js` never walks back past the newest utterance to find a
 * better-scoring older one.
 */
function currentPick() {
  // Each side is read on its own; "them" and "me" are never spliced together.
  const live = (v) => ({
    partial: (v?.partialText || '').trim(),
    pendingText: (v?.pendingText || '').trim(),
    speaking: Boolean(v?.speaking),
  });
  const picked = pickForAnswer({ turns, them: live(themVoice), me: live(meVoice) });
  // In-flight text has no id in the picker; attach the live utterance so the
  // duplicate-answer guard can see it. While speaking, the live utterance is
  // the next id, not the one that just closed.
  if (picked && picked.source !== 'turn') {
    const v = picked.speaker === 'me' ? meVoice : themVoice;
    // `pendingText` belongs to the utterance that closed, even mid-speech.
    const next = v?.speaking && picked.source !== 'pending';
    const liveId = next ? (v.utteranceId || 0) + 1 : v?.utteranceId;
    if (liveId) picked.utteranceId = liveId;
  }
  return picked;
}

/** Wait for the decode that is already running, but never longer than timeoutMs. */
function waitForFinal(timeoutMs) {
  const waiting = allVoices().filter((v) => v.finalizing);
  if (!waiting.length) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const listeners = [];
    const timer = setTimeout(finish, timeoutMs);
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [v, fn] of listeners) v.removeListener('final', fn);
      resolve();
    }
    for (const v of waiting) {
      const onFinal = () => finish();
      listeners.push([v, onFinal]);
      v.once('final', onFinal);
    }
  });
}

/** Hotkey path: no debounce, no waiting for the utterance to close. */
async function answerNow({ force = false } = {}) {
  // Get the interviewer's freshest live text before picking a question, so ⌘J
  // never answers a caption that is a beat stale.
  if (themVoice?.speaking) await themVoice.flushLive(250);
  let picked = currentPick();
  if ((!picked || picked.speaker === 'me') && meVoice?.speaking) {
    await meVoice.flushLive(250);
    picked = currentPick();
  }

  // The utterance just closed and its final decode is in flight. Wait briefly
  // for it rather than falling back to the previous question.
  if (!picked?.text && allVoices().some((v) => v.finalizing)) {
    await waitForFinal(300);
    picked = currentPick();
  }

  const pickedText = String(picked?.text || '').trim();
  // A line that is only filler ("right, so, um") carries no question, but the
  // conversation still does. Fall back to the newest real USER line (never an
  // assistant answer) instead of spending nothing and showing an error.
  let question = pickedText && stripFiller(pickedText) ? pickedText : '';
  if (!question) {
    const lines = turns.filter((row) => {
      const text = String(row.text || '').trim();
      return sessionHistory.isUserTurn(row) && text && text !== pickedText;
    });
    const row = lines.filter((l) => l.speaker !== 'me').pop() || lines.pop();
    question = row ? String(row.text).trim() : '';
  }

  if (!question) {
    overlaySend('tanay:error', `Nothing heard yet — start listening first (${hotkeyLabel('toggleListening')}).`);
    overlaySend('tanay:status', listening ? 'listening' : 'idle');
    return;
  }

  // Only block when this exact utterance is already being answered. A new but
  // similar-sounding question must still go through. The forced shortcut
  // (answerLastUtterance) deliberately bypasses this check.
  if (!force && shouldSkipAnswer({ engineBusy: engine.busy, lastAnswered, picked })) {
    overlaySend('tanay:status', 'answering');
    overlaySend('tanay:error', `Already answering this question.\nPress ${hotkeyLabel('answerLastUtterance')} to force a new answer.`);
    return;
  }

  return ask(question, {
    utteranceId: picked?.utteranceId ?? null,
    speaker: picked?.speaker ?? null,
    source: 'voice',
    picked,
    force,
  });
}

// Registered before any window exists: a renderer can call these the moment
// it finishes loading, which is earlier than the end of app startup.
function registerIpcHandlers() {
  ipcMain.on('tanay:audio', (event, buffer) => {
    if (event.sender !== windows.getCapture()?.webContents) return; // only the capture window
    if (!listening) return;
    meVoice?.push(echoGate.process(new Int16Array(buffer)));
  });

  // Windows system audio: the hidden loopback window feeds the "them" recogniser.
  ipcMain.on('tanay:system-audio', (event, buffer) => {
    if (event.sender !== windows.getSystemCapture()?.webContents) return;
    if (!listening) return;
    hearSystem(new Int16Array(buffer));
  });

  ipcMain.on('tanay:system-ready', (event) => {
    if (event.sender !== windows.getSystemCapture()?.webContents) return;
    windows.markSystemReady();
  });

  ipcMain.on('tanay:system-error', (event, message) => {
    if (event.sender !== windows.getSystemCapture()?.webContents) return;
    // Loopback failed, but the microphone leg is independent and keeps running.
    themVoice?.stop();
    themVoice = null;
    overlaySend('tanay:error', `System audio unavailable: ${message}\nYour microphone is still being transcribed.`);
    overlaySend('tanay:status', listening ? 'listening' : 'error');
    windows.refreshTray(trayState());
  });

  // The renderer is where getUserMedia actually fails (denied permission,
  // no input device), so surface its error in the overlay instead of silently idling.
  ipcMain.on('tanay:capture-ready', (event) => {
    if (event.sender !== windows.getCapture()?.webContents) return;
    windows.markCaptureReady();
  });

  ipcMain.on('tanay:capture-error', (event, message) => {
    if (event.sender !== windows.getCapture()?.webContents) return;
    // Only the microphone leg failed. System audio may still be running, so the
    // session keeps going and the other participant is still transcribed.
    meVoice?.stop();
    meVoice = null;
    // Not every capture failure is a permission problem; do not claim it is.
    const permissionProblem = /notallowed|permission|denied/i.test(message);
    overlaySend(
      'tanay:error',
      permissionProblem
        ? `Microphone unavailable: ${message}\nYour voice will not be transcribed; the other side still is.`
        : `Microphone capture failed: ${message}`
    );
    overlaySend('tanay:status', listening ? 'listening' : 'error');
    windows.refreshTray(trayState());
    // If it was a permission problem, wait for the switch to flip and resume.
    if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('microphone') !== 'granted') {
      watchMicrophonePermission();
    }
  });

  ipcMain.on('tanay:open-mic-settings', () => {
    shell.openExternal(
      IS_MAC ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone' : 'ms-settings:privacy-microphone'
    );
  });

  ipcMain.on('tanay:open-screen-settings', () => {
    shell.openExternal(
      IS_MAC
        ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
        : 'ms-settings:privacy-screenshots'
    );
  });

  ipcMain.on('tanay:listen-toggle', () => {
    toggleListening();
    pushMeta();
  });

  ipcMain.on('tanay:clear', () => clearSession());

  // Typed questions and screenshot questions come from the overlay composer.
  // Images are collected in the overlay and only arrive here on Send.
  ipcMain.on('tanay:ask-text', (_event, text, images) =>
    askTyped(text, {
      images: Array.isArray(images) ? images.filter((img) => typeof img === 'string').slice(0, MAX_SCREENSHOTS) : null,
    })
  );
  ipcMain.handle('tanay:capture', () => captureScreenshot());

  ipcMain.on('tanay:overlay-hide', () => windows.hideOverlay());
  ipcMain.on('tanay:overlay-resize', (_e, height) => windows.resizeOverlay(height));
  ipcMain.on('tanay:answer', () => answerNow());
  ipcMain.on('tanay:settings', () => windows.createSettings());

  // ------------------------------------------------------------------ settings
  ipcMain.on('settings:close', () => windows.getSettings()?.close());
  ipcMain.on('settings:look', (_e, patch, save) => setLook(patch || {}, { save: Boolean(save) }));
  ipcMain.on('settings:open-config', () => shell.openPath(config.file()));

  // Separate from settings:get: these wait for the network, the settings must not.
  ipcMain.handle('settings:models', async () => {
    const cfg = config.load();
    const opencodego = require('./llm/opencodego');
    const commandcodeapi = require('./llm/commandcodeapi');
    const [answerModels, commandCodeModels] = await Promise.all([
      opencodego.listModels(cfg.opencodeGo).catch(() => []),
      commandcodeapi.listModels(cfg.commandCodeApi).catch(() => []),
    ]);
    return { answerModels, commandCodeModels };
  });

  ipcMain.handle('settings:get', () => {
    const cfg = config.load();
    return {
      look: config.overlayLook(),
      hotkeys: cfg.hotkeys,
      defaults: config.DEFAULTS.hotkeys,
      provider: cfg.provider,
      visionModel: cfg.visionModel || '',
      session: {
        prompt: cfg.sessionPrompt || '',
        jobDescriptionText: cfg.jobDescription || '',
        jobDescriptionFile: cfg.jobDescriptionPath ? path.basename(cfg.jobDescriptionPath) : '',
        jobDescriptionChars: jobDescriptionText.length,
        resumeFile: cfg.resumePath ? path.basename(cfg.resumePath) : '',
        resumeChars: resumeText.length,
      },
      models: {
        opencodeGo: cfg.opencodeGo.model,
        commandCodeApi: cfg.commandCodeApi.model,
        deepseek: cfg.deepseek.model,
      },
      hasKey: {
        'opencode-go': Boolean(cfg.opencodeGo.apiKey),
        'commandcode-api': Boolean(cfg.commandCodeApi.apiKey),
        deepseek: Boolean(cfg.deepseek.apiKey),
      },
      keysFromEnv: {
        'opencode-go': Boolean(process.env.OPENCODE_API_KEY),
        'commandcode-api': Boolean(process.env.COMMANDCODE_API_KEY),
        deepseek: Boolean(process.env.DEEPSEEK_API_KEY),
      },
      transcription: {
        engine: cfg.cloudyvoice.engine,
        source: cfg.cloudyvoice.source,
        captureSystem: cfg.cloudyvoice.captureSystem !== false,
        captureMic: cfg.cloudyvoice.captureMic !== false,
        parakeetAvailable: Boolean(resolveEarBin()),
        parakeetReady: speechModels.barkModelReady(),
        qwenAvailable: Boolean(resolveQwenWorker()),
        qwenReady: speechModels.resolveQwen(cfg.cloudyvoice).ready,
        qwenLanguage: cfg.cloudyvoice.qwenLanguage || 'auto',
        audioAvailable: Boolean(resolveAudioBin()),
        modelPath: config.resolveModelPath(),
        available: config.listModels(),
      },
      configPath: config.file(),
    };
  });

  ipcMain.handle('settings:reset-shortcuts', () => config.DEFAULTS.hotkeys);

  // Upload a CV / job description: picked, copied into <userData>/context,
  // text extracted here, and the config updated in one step.
  ipcMain.handle('settings:pick-document', async (_event, kind) => {
    const isResume = kind === 'resume';
    const picked = await dialog.showOpenDialog(windows.getSettings(), {
      title: isResume ? 'Choose your CV' : 'Choose the job description',
      buttonLabel: 'Use this file',
      properties: ['openFile'],
      filters: [{ name: 'Documents', extensions: ['pdf', 'txt', 'md', 'markdown'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { canceled: true };

    const source = picked.filePaths[0];
    try {
      const info = await docs.importDocument(isResume ? 'resume' : 'job-description', source);
      if (isResume) {
        config.save({ resumePath: info.path });
      } else {
        // A file replaces pasted text; only one source of truth.
        config.save({ jobDescriptionPath: info.path, jobDescription: '' });
      }
      await loadContextDocs({ quiet: true });
      pushMeta();
      return { ok: true, ...info };
    } catch (err) {
      return { canceled: false, ok: false, error: err.message };
    }
  });

  ipcMain.handle('settings:clear-document', async (_event, kind) => {
    const isResume = kind === 'resume';
    docs.removeDocument(isResume ? 'resume' : 'job-description');
    config.save(isResume ? { resumePath: '' } : { jobDescriptionPath: '', jobDescription: '' });
    await loadContextDocs({ quiet: true });
    pushMeta();
    return { ok: true };
  });

  ipcMain.handle('settings:save', async (_event, payload = {}) => {
    const patch = {};
    if (payload.hotkeys) patch.hotkeys = payload.hotkeys;

    if (payload.provider) patch.provider = payload.provider;
    if (typeof payload.visionModel === 'string') patch.visionModel = payload.visionModel.trim();
    if (typeof payload.sessionPrompt === 'string') {
      patch.sessionPrompt = payload.sessionPrompt.trim().slice(0, 4000);
    }
    // Pasted job description. Skipped while an uploaded file is attached, so
    // Save cannot silently erase the file by sending an empty box.
    if (typeof payload.jobDescriptionText === 'string' && !payload.keepJobDescriptionFile) {
      const text = payload.jobDescriptionText.trim().slice(0, docs.MAX_CHARS);
      patch.jobDescription = text;
      if (text) patch.jobDescriptionPath = '';
    }

    if (payload.models) {
      patch.opencodeGo = {};
      patch.commandCodeApi = {};
      patch.deepseek = {};
      if (typeof payload.models.opencodeGo === 'string' && payload.models.opencodeGo)
        patch.opencodeGo.model = payload.models.opencodeGo;
      if (typeof payload.models.commandCodeApi === 'string' && payload.models.commandCodeApi)
        patch.commandCodeApi.model = payload.models.commandCodeApi;
      if (typeof payload.models.deepseek === 'string' && payload.models.deepseek)
        patch.deepseek.model = payload.models.deepseek;
    }

    // An empty key field means "keep what is stored"; a typed one replaces it.
    if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) {
      const section = KEY_SECTIONS[payload.provider];
      if (section) patch[section] = { ...(patch[section] || {}), apiKey: payload.apiKey.trim() };
    }

    if (payload.transcription && typeof payload.transcription.modelPath === 'string') {
      patch.cloudyvoice = { modelPath: payload.transcription.modelPath };
      if (['whisper', 'parakeet', 'qwen'].includes(payload.transcription.engine)) {
        patch.cloudyvoice.engine = payload.transcription.engine;
      }
      if (typeof payload.transcription.qwenLanguage === 'string') {
        const lang = payload.transcription.qwenLanguage;
        patch.cloudyvoice.qwenLanguage = ['auto', 'hi', 'en'].includes(lang) ? lang : 'auto';
      }
      if (typeof payload.transcription.captureSystem === 'boolean') {
        patch.cloudyvoice.captureSystem = payload.transcription.captureSystem;
      }
      if (typeof payload.transcription.captureMic === 'boolean') {
        patch.cloudyvoice.captureMic = payload.transcription.captureMic;
      }
      // A source change (old single-source control) maps onto the two flags.
      if (payload.transcription.source === 'system') patch.cloudyvoice.captureSystem = true;
      if (payload.transcription.source === 'mic') patch.cloudyvoice.captureMic = true;
    }

    config.save(patch);
    const result = applyHotkeys();
    // Keep the in-memory CV / job description in step with the saved file.
    await loadContextDocs({ quiet: true });

    // Any recogniser change has to reach the running pipeline, not just the file.
    if (themVoice || meVoice) {
      const wasListening = listening;
      const current = (themVoice || meVoice)?.cfg || {};
      const engineChanged =
        (patch.cloudyvoice?.engine && patch.cloudyvoice.engine !== current.engine) ||
        (patch.cloudyvoice?.qwenLanguage && patch.cloudyvoice.qwenLanguage !== current.qwenLanguage);
      if (wasListening) stopListening();
      if (engineChanged) shutdownVoices();
      if (wasListening) startListening();
    }

    windows.refreshTray(trayState());
    pushMeta();

    const cfg = config.load();
    return {
      ok: result.failures.length === 0,
      failures: result.failures,
      registered: result.registered,
      models: {
        opencodeGo: cfg.opencodeGo.model,
        commandCodeApi: cfg.commandCodeApi.model,
        deepseek: cfg.deepseek.model,
      },
      hasKey: {
        'opencode-go': Boolean(cfg.opencodeGo.apiKey),
        'commandcode-api': Boolean(cfg.commandCodeApi.apiKey),
        deepseek: Boolean(cfg.deepseek.apiKey),
      },
    };
  });

  ipcMain.handle('tanay:open-config', () => shell.openPath(path.dirname(config.file())));
}

// ------------------------------------------------------------- listening toggle
async function startListening() {
  if (listening || starting) return;
  starting = true;

  try {
    const cfg = config.load();
    const captureSystem = cfg.cloudyvoice.captureSystem !== false;
    const captureMic = cfg.cloudyvoice.captureMic !== false;

    if (!captureSystem && !captureMic) {
      overlaySend(
        'tanay:error',
        'Both audio sources are off.\nOpen Settings (⚙) and enable system audio, the microphone, or both.'
      );
      overlaySend('tanay:status', 'error');
      return;
    }

    // A source that was turned off in Settings must not linger from the
    // previous session.
    if (!captureSystem) {
      themVoice?.stop();
      themVoice = null;
      systemAudio?.stop();
      systemAudio = null;
    }
    if (!captureMic && meVoice) {
      meVoice.stop();
      meVoice = null;
    }

    echoGate = new EchoGate();

    // Shared recogniser configuration for both sources.
    cfg.cloudyvoice.modelPath = config.resolveModelPath();
    cfg.cloudyvoice.partialModelPath = config.resolvePartialModelPath();
    cfg.cloudyvoice.bin = resolveBin(cfg.cloudyvoice.bin);

    // One Bark model, kept in memory, shared by both sources. Loading it
    // twice would double memory for no gain.
    if (cfg.cloudyvoice.engine === 'parakeet') {
      const earBin = resolveEarBin();
      if (earBin) {
        cfg.cloudyvoice.parakeetBin = earBin;
        if (!sharedEar) {
          sharedEar = new CloudyEar({ bin: earBin, modelsDir: cfg.cloudyvoice.parakeetModelsDir });
          sharedEar.on('loading', () => overlaySend('tanay:status', 'loading'));

          // FluidAudio reports fractionCompleted per file, and Bark ships four
          // components (preprocessor, encoder, decoder, joint). Passing that
          // straight through counted 0-100 four times and left the panel reading
          // "50%" for the whole 402 MB encoder download, which looks frozen.
          // Report the stage instead of a percentage that lies.
          sharedEar.on('progress', () => overlaySend('tanay:status', 'downloading speech model…'));

          // A real stall (no network, full disk, killed helper) should surface a
          // remedy rather than leave the panel on a status string forever.
          const loadWatchdog = setTimeout(() => {
            overlaySend(
              'tanay:error',
              'The speech model is taking too long to load.\n' +
                'It downloads about 440 MB on first run. Check your connection, then restart StackyAI.'
            );
          }, 10 * 60 * 1000);

          sharedEar.on('ready', () => {
            clearTimeout(loadWatchdog);
            overlaySend('tanay:status', listening ? 'listening' : 'idle');
          });
          sharedEar.on('error', (message) => {
            clearTimeout(loadWatchdog);
            overlaySend('tanay:error', `Speech model: ${message}`);
          });
        }
      } else {
        cfg.cloudyvoice.engine = 'whisper';
        overlaySend(
          'tanay:error',
          'Speech helper is not built — using whisper for now.\nRun: npm run build:ear, then restart StackyAI.'
        );
      }
    }

    // One Qwen3-ASR model (Hindi/Hinglish), also shared by both sources.
    if (cfg.cloudyvoice.engine === 'qwen') {
      const worker = resolveQwenWorker();
      const qwen = speechModels.resolveQwen(cfg.cloudyvoice);
      cfg.cloudyvoice.qwenWorker = worker;
      cfg.cloudyvoice.qwenPython = qwen.python;
      cfg.cloudyvoice.qwenModelPath = qwen.modelPath;

      if (!worker || !qwen.ready) {
        overlaySend(
          'tanay:error',
          !worker
            ? 'Qwen worker script is missing from this build.'
            : qwen.problem || 'Qwen3-ASR is not installed. Run: npm run setup:qwen'
        );
        overlaySend('tanay:status', 'error');
        return;
      }

      if (!sharedQwen) {
        sharedQwen = new CloudyQwen({
          python: qwen.python,
          worker,
          modelPath: qwen.modelPath,
        });
        sharedQwen.on('loading', () => overlaySend('tanay:status', 'loading'));

        const loadWatchdog = setTimeout(() => {
          overlaySend(
            'tanay:error',
            'Qwen3-ASR is taking too long to load.\nCheck that the model is complete, then restart StackyAI.'
          );
        }, 2 * 60 * 1000);

        sharedQwen.on('ready', () => {
          clearTimeout(loadWatchdog);
          overlaySend('tanay:status', listening ? 'listening' : 'idle');
        });
        sharedQwen.on('error', (message) => {
          clearTimeout(loadWatchdog);
          overlaySend('tanay:error', `Speech model: ${message}`);
        });
      }
    }

    let systemReady = false;
    let micReady = false;

    // ---------------------------------------------------- the other side (them)
    if (captureSystem) {
      if (LOOPBACK_IN_RENDERER) {
        // Windows: Chromium's own WASAPI loopback, no helper binary involved.
        themVoice = ensureVoice('them', cfg.cloudyvoice);
        if (themVoice.start()) {
          systemReady = windows.sendToSystem('start') !== false;
        }
      } else if (!IS_MAC) {
        cfg.cloudyvoice.captureSystem = false;
        overlaySend(
          'tanay:error',
          'System audio capture is not supported on this platform.\nOnly your microphone will be transcribed.'
        );
      } else {
        const audioBin = resolveAudioBin();
        if (!audioBin) {
          overlaySend(
            'tanay:error',
            'System audio helper is not built.\nRun: npm run build:audio, then restart StackyAI.'
          );
        } else {
          cfg.cloudyvoice.audioBin = audioBin;
          themVoice = ensureVoice('them', cfg.cloudyvoice);
          if (themVoice.start()) {
            if (!systemAudio) {
              systemAudio = new CloudyAudio({ bin: audioBin, logPath: path.join(app.getPath('logs'), 'cloudy-audio.log') });
              systemAudio.on('audio', (pcm) => {
                if (listening) hearSystem(pcm);
              });
              systemAudio.on('error', (message, info = {}) => {
                overlaySend(
                  'tanay:error',
                  info.fatal
                    ? `Screen & System Audio Recording is off for StackyAI.\nSystem Settings → Privacy & Security → Screen & System Audio Recording → enable StackyAI, then press ${hotkeyLabel('toggleListening')} (or relaunch).`
                    : message
                );
                if (info.fatal) {
                  themVoice?.stop();
                  themVoice = null;
                  // The microphone leg can keep running; only the system side died.
                  if (!meVoice) listening = false;
                  overlaySend('tanay:status', listening ? 'listening' : 'error');
                  watchScreenPermission();
                  windows.refreshTray(trayState());
                }
              });
            }
            systemReady = systemAudio.start();
          }
        }
      }
    }

    // ---------------------------------------------------------- my voice (me)
    if (captureMic) {
      let allowed = true;
      if (process.platform === 'darwin') {
        // Check the OS grant first. Asking here (rather than letting
        // getUserMedia surprise us) means a denied prompt produces a real
        // instruction instead of a bare "Microphone unavailable".
        const status = systemPreferences.getMediaAccessStatus('microphone');
        if (status !== 'granted') {
          allowed = await systemPreferences.askForMediaAccess('microphone');
        }
      }
      if (!allowed) {
        overlaySend(
          'tanay:error',
          IS_MAC
            ? 'Microphone is off for StackyAI, so your own voice will not be transcribed.\n' +
                `System Settings → Privacy & Security → Microphone → enable StackyAI, then press ${hotkeyLabel('toggleListening')}.\n` +
                'The other participant is still being recorded.'
            : 'Microphone access was refused, so your own voice will not be transcribed.\n' +
                'Settings → Privacy → Microphone → let desktop apps use the microphone, then restart StackyAI.\n' +
                'The other participant is still being recorded.'
        );
        watchMicrophonePermission();
      } else {
        meVoice = ensureVoice('me', cfg.cloudyvoice);
        if (meVoice.start()) {
          windows.sendToCapture('start');
          micReady = true;
        }
      }
    }

    listening = systemReady || micReady;
    overlaySend('tanay:status', listening ? 'listening' : 'error');

    if (!listening) {
      overlaySend(
        'tanay:error',
        IS_MAC
          ? 'No audio source started.\nEnable System & Screen Audio Recording and the Microphone for StackyAI in System Settings → Privacy & Security.'
          : 'No audio source started.\nCheck that the microphone is plugged in and allowed, and that the speech model is installed (Settings → Transcription).'
      );
      return;
    }

    if (systemReady && micReady) {
      overlaySend('tanay:status', 'listening');
    }
  } finally {
    starting = false;
  }
}

/**
 * Build or re-configure one recogniser. Both sources share the Bark model;
 * each keeps its own VAD, speech buffer and utterance counter.
 */
function ensureVoice(speaker, baseCfg) {
  const existing = speaker === 'them' ? themVoice : meVoice;
  const cfg = {
    ...baseCfg,
    speaker,
    utteranceBase: speaker === 'me' ? 1000000 : 0,
    ear: baseCfg.engine === 'parakeet' ? sharedEar : null,
    qwen: baseCfg.engine === 'qwen' ? sharedQwen : null,
  };

  if (existing) {
    existing.cfg = cfg;
    existing.speaker = speaker;
    return existing;
  }

  const v = new CloudyVoice(cfg);
  // Reopen the connection while they are still talking, so ⌘J does not pay for it.
  v.on('speech', () => engine.preconnect());
  v.on('partial', (text) => {
    engine.preconnect();
    const line = v.inFlight();
    if (speaker === 'me' && line && isEcho(text, line.start, line.end)) return;
    lastActiveVoice = v;
    overlaySend('tanay:caption', { text, speaker });
  });
  v.on('final', async (text, meta = {}) => {
    const wait = speaker === 'me' && untilHeard(themVoice, meta.speechEndAt);
    if (wait) {
      const session = v._session;
      await wait;
      if (session !== v._session) return; // cleared or stopped meanwhile
    }
    if (speaker === 'me' && isEcho(text, meta.speechStartAt, meta.speechEndAt)) {
      overlaySend('tanay:caption', { text: '', speaker });
      return;
    }
    lastActiveVoice = v;
    onFinalTranscript(text, { ...meta, speaker });
  });
  v.on('error', (message) => {
    overlaySend('tanay:error', `${speaker === 'me' ? 'Microphone' : 'System audio'}: ${message}`);
    overlaySend('tanay:status', 'error');
  });
  if (speaker === 'them') themVoice = v;
  else meVoice = v;
  return v;
}

/** Tear down both recognisers (engine change, or app quit). */
function shutdownVoices() {
  for (const v of allVoices()) v.shutdown();
  themVoice = null;
  meVoice = null;
  lastActiveVoice = null;
  sharedEar?.shutdown();
  sharedEar = null;
  sharedQwen?.shutdown();
  sharedQwen = null;
}

// After a denial, keep watching: the user usually flips the switch in System
// Settings a few seconds later, and the app should resume on its own.
let permissionTimer = null;
function watchMicrophonePermission() {
  if (permissionTimer || process.platform !== 'darwin') return;
  let tries = 0;
  permissionTimer = setInterval(() => {
    tries += 1;
    if (systemPreferences.getMediaAccessStatus('microphone') === 'granted') {
      clearInterval(permissionTimer);
      permissionTimer = null;
      startListening();
    } else if (tries >= 60) {
      clearInterval(permissionTimer);
      permissionTimer = null;
    }
  }, 2000);
}

let screenPermissionTimer = null;
function watchScreenPermission() {
  if (screenPermissionTimer || process.platform !== 'darwin') return;
  let tries = 0;
  screenPermissionTimer = setInterval(() => {
    tries += 1;
    if (systemPreferences.getMediaAccessStatus('screen') === 'granted') {
      clearInterval(screenPermissionTimer);
      screenPermissionTimer = null;
      startListening();
    } else if (tries >= 90) {
      clearInterval(screenPermissionTimer);
      screenPermissionTimer = null;
    }
  }, 2000);
}

function stopListening() {
  systemAudio?.stop();
  systemAudio = null;
  if (LOOPBACK_IN_RENDERER) windows.sendToSystem('stop');
  if (!listening) return;
  for (const v of allVoices()) v.stop();
  windows.sendToCapture('stop');
  listening = false;
  overlaySend('tanay:status', 'idle');
}

function toggleListening() {
  listening ? stopListening() : startListening();
  windows.refreshTray(trayState());
}

function trayState() {
  const cfg = config.load();
  return {
    isListening: listening,
    provider: cfg.provider,
    hotkeyAnswer: windows.toSymbols(cfg.hotkeys?.answer) || (IS_MAC ? '⌘J' : 'Ctrl+J'),
    onToggle: () => windows.toggleOverlay(),
    onListen: toggleListening,
    onAnswer: answerNow,
    onEditShortcuts: () => windows.createSettings(),
    onSettings: () => windows.createSettings(),
    onProvider: (p) => {
      config.save({ provider: p });
      pushMeta();
      windows.refreshTray(trayState());
    },
    onQuit: () => {
      stopListening();
      app.quit();
    },
  };
}

// ----------------------------------------------------------------------- wiring
app.setActivationPolicy?.('accessory'); // tray-only: no Dock icon, no app switcher entry

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = windows.getOverlay();
    if (win) {
      win.showInactive();
      windows.pinOnTop(win);
    }
  });

  app.whenReady().then(async () => {
    await loadContextDocs({ quiet: true });

    engine = new AnswerEngine({
      onDelta: (d) => overlaySend('tanay:answer-delta', d),
      onDone: (text) => {
        const pending = pendingAnswer;
        pendingAnswer = null;
        if (pending && String(text || '').trim()) {
          sessionHistory.addAssistantTurn(turns, {
            questionId: pending.questionId,
            text,
            at: Date.now(),
          });
          pushMeta();
        }
        overlaySend('tanay:answer-end');
        compactHistory();
      },
      onError: (msg) => {
        // A failed answer is not part of the session history.
        pendingAnswer = null;
        overlaySend('tanay:error', msg);
        overlaySend('tanay:status', 'error');
      },
    });

    app.dock?.hide();

    if (LOOPBACK_IN_RENDERER) {
      // getDisplayMedia is called by a hidden window, so there is nobody to show
      // a picker to. Grant the primary screen plus its own audio (loopback):
      // Chromium supplies the WASAPI loopback internally on Windows.
      session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({ types: ['screen'] });
          const primary = sources[0];
          if (!primary) return callback({});
          callback({ video: primary, audio: 'loopback' });
        } catch (err) {
          console.log('[system-audio] loopback source failed:', err.message);
          callback({});
        }
      });
    }

    windows.createOverlay();
    applyTopmostGuard();
    windows.createCapture();
    if (LOOPBACK_IN_RENDERER) windows.createSystemCapture();
    windows.buildTray(trayState());
    registerIpcHandlers();
    engine.warm();

    await runDiagnosticModes();
    const cfg = config.load();
    applyHotkeys();
    applyCornerTrigger();
    applyMouseTrigger();
    watchConfig();

    if (cfg.autoStart !== false && !process.env.CLOUDY_NO_AUTOSTART) startListening();


    pushMeta();
  });
}

app.on('window-all-closed', () => {
  // Subscribing at all stops Electron's default quit; a tray app keeps running.
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  mouseWatcher?.stop();
  topmostGuard?.stop();
  windows.stopCornerTrigger();
  stopListening();
  shutdownVoices();
});

app.on('before-quit', () => stopListening());

// ---------------------------------------------------------------- diagnostics
// Every `--flag` mode lives here: one-shot probes that boot the real app, poke
// one subsystem, print a JSON line and quit. They run inside whenReady before
// normal startup, so they share the same module-scope state as the live app.
// Adding a probe means adding a block below, not touching app bootstrap.
async function runDiagnosticModes() {
    // `electron . --settings-test` checks the settings window reflects stored
    // credentials and models without exposing the key itself.
    if (process.argv.includes('--settings-test')) {
      (async () => {
        const win = windows.createSettings();
        win.webContents.on('console-message', (_e, level, message) => {
          console.log(`[settings-console ${level}]`, message);
        });
        win.webContents.on('preload-error', (_e, path, error) => {
          console.log('[settings-preload-error]', path, error.message);
        });
        if (win.webContents.isLoading()) {
          await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
        }
        await new Promise((r) => setTimeout(r, 600));
        const probe = await win.webContents.executeJavaScript(
          `(async () => {
             const out = { bridge: typeof window.tanaySettings, rows: document.querySelectorAll('.row').length };
             try { const r = await window.tanaySettings.get(); out.ok = true; out.keys = r ? Object.keys(r) : null; }
             catch (e) { out.ok = false; out.err = String(e && e.message ? e.message : e); }
             return out;
           })()`
        );
        console.log('[settings-probe]', JSON.stringify(probe));

        const state = await win.webContents.executeJavaScript(`({
          provider: document.getElementById('provider').value,
          model: document.getElementById('model').value,
          modelOptions: document.getElementById('model').options.length,
          reasoningTagged: Array.from(document.getElementById('model').options).filter(o => /reasoning/.test(o.textContent)).length,
          keyPlaceholder: document.getElementById('apiKey').placeholder,
          keyType: document.getElementById('apiKey').type,
          keyHint: document.getElementById('keyHint').textContent,
          sttOptions: document.getElementById('sttModel').options.length,
          shortcuts: document.querySelectorAll('.shortcut-row').length
        })`);
        console.log('[settings-test]', JSON.stringify(state));
        app.quit();
      })();
    }

    // `electron . --thinking-test` checks the yellow blinker is on screen while
    // the model has produced nothing, and gone once tokens arrive.
    if (process.argv.includes('--thinking-test')) {
      (async () => {
        const overlay = windows.getOverlay();
        if (overlay.webContents.isLoading()) {
          await new Promise((resolve) => overlay.webContents.once('did-finish-load', resolve));
        }
        await new Promise((r) => setTimeout(r, 200));

        overlay.webContents.send('tanay:answer-start', { question: 'test', speaker: 'them', source: 'voice' });
        await new Promise((r) => setTimeout(r, 250));
        const during = await overlay.webContents.executeJavaScript(`(() => {
          const dot = document.getElementById('thinking');
          if (dot.hidden) return { shown: false };
          const style = getComputedStyle(dot);
          return { shown: true, color: style.color, animation: style.animationName, iteration: style.animationIterationCount };
        })()`);

        overlay.webContents.send('tanay:answer-delta', '**Q: test**\n\nanswer text');
        await new Promise((r) => setTimeout(r, 200));
        const after = await overlay.webContents.executeJavaScript(`({ shown: Boolean(document.getElementById('thinking').offsetParent) })`);

        console.log('[thinking-test]', JSON.stringify({ during, after }));
        app.quit();
      })();
    }

    // `electron . --transcript-test` checks the panel renders the whole
    // transcript (scrollable, not clipped) instead of a single trimmed line.
    if (process.argv.includes('--transcript-test')) {
      (async () => {
        const overlay = windows.getOverlay();
        if (overlay.webContents.isLoading()) {
          await new Promise((resolve) => overlay.webContents.once('did-finish-load', resolve));
        }
        await new Promise((r) => setTimeout(r, 200));

        const long =
          'Can you walk me through how you would design a rate limiter for a public API that receives ten thousand requests per second, and what tradeoffs would you consider between a token bucket and a sliding window, and how would you handle bursts from a single tenant?';
        overlay.webContents.send('tanay:transcript', 'Okay so let me ask you something about distributed systems.');
        overlay.webContents.send('tanay:transcript', long);
        // Push enough text that the region must scroll rather than clip.
        for (let i = 0; i < 4; i++) overlay.webContents.send('tanay:transcript', `${long} (${i + 1})`);
        overlay.webContents.send('tanay:caption', 'And how would you monitor it in production');
        await new Promise((r) => setTimeout(r, 400));

        const state = await overlay.webContents.executeJavaScript(
          `(() => {
             document.getElementById('talk').click();
             const t = document.getElementById('transcript');
             const live = document.getElementById('caption');
             return {
               paragraphs: t.querySelectorAll('p').length,
               chars: t.textContent.length,
               scrollHeight: t.scrollHeight,
               clientHeight: t.clientHeight,
               overflowing: t.scrollHeight > t.clientHeight,
               scrolledToBottom: Math.abs(t.scrollHeight - t.clientHeight - t.scrollTop) < 4,
               live: live.textContent,
               panelHeight: document.body.clientHeight
             };
           })()`
        );
        console.log('[transcript-test]', JSON.stringify(state));
        app.quit();
      })();
    }

    // `electron . --pick-test` proves the hotkey grabs the whole question even
    // when the VAD split it, instead of only the newest fragment.
    if (process.argv.includes('--pick-test')) {
      const now = Date.now();
      turns.push(
        { text: 'Okay so let me ask you something.', at: now - 12000 },
        { text: 'Can you walk me through how you would design a rate limiter', at: now - 6000 },
        { text: 'for a public API with ten thousand requests per second,', at: now - 4000 },
        { text: 'and what tradeoffs would you consider between token bucket and sliding window?', at: now - 2000 }
      );
      const picked = currentPick();
      console.log('[pick-test]', JSON.stringify(picked));
      console.log('[pick-test] words:', (picked?.text || '').split(/\s+/).filter(Boolean).length);
      app.quit();
    }

    // `electron . --listen-test` runs the whole new path: system audio ->
    // VAD -> Bark -> transcript, with a generated question played into the
    // system output. No microphone involved.
    if (process.argv.includes('--listen-test')) {
      (async () => {
        config.load().cloudyvoice.captureSystem = true;
        config.load().cloudyvoice.captureMic = false;
        await startListening();
        if (!themVoice) {
          console.log('[listen-test] no recogniser');
          app.quit();
          return;
        }

        const clip = path.join(app.getPath('temp'), 'cloudy-listen-test.aiff');
        themVoice.on('final', (text, meta = {}) => {
          console.log(
            '[listen-test] final',
            JSON.stringify({
              text,
              decodeMs: meta.decodeMs,
              sinceSpeechEndMs: meta.speechEndAt ? Date.now() - meta.speechEndAt : null,
            })
          );
        });
        const make = spawn('say', [
          '-o',
          clip,
          'Can you explain how database indexes work and when would you use a composite index over a single column index?',
        ]);
        make.on('close', () => {
          setTimeout(() => spawn('afplay', [clip]), 2200);
        });

        setTimeout(() => {
          console.log(
            '[listen-test]',
            JSON.stringify({ listening, turns: turns.map((t) => t.text) })
          );
          stopListening();
          app.quit();
        }, 15000);
      })();
    }

    // `electron . --duplex-test` plays CLOUDY_DUPLEX_CLIP through the speakers
    // while the microphone leg listens, then prints who said what. Before the ".", add
    //   --no-sandbox --use-fake-device-for-media-stream --use-file-for-fake-audio-capture=<wav>%noloop
    // to feed the user's side from a file instead of the real microphone.
    if (process.argv.includes('--duplex-test')) {
      (async () => {
        const started = Date.now();
        windows.getCapture()?.webContents.on('console-message', (_e, _level, message) => console.log('[duplex-test]', message));
        await startListening();
        const heard = {};
        for (const v of allVoices()) {
          const stats = (heard[v.speaker] = { seconds: 0, peak: 0 });
          const push = v.push;
          v.push = (pcm) => {
            stats.seconds += pcm.length / 16000;
            for (const s of pcm) stats.peak = Math.max(stats.peak, Math.abs(s));
            push.call(v, pcm);
          };
          v.on('final', (text, meta) =>
            console.log(
              '[duplex-test]',
              JSON.stringify({ at: Date.now() - started, heard: v.speaker, lagMs: Date.now() - meta.speechEndAt, text })
            )
          );
        }
        const player = spawn('afplay', [process.env.CLOUDY_DUPLEX_CLIP || '']);
        const finish = () => setTimeout(() => {
          console.log(
            '[duplex-test] history',
            JSON.stringify(turns.map((t) => ({ speaker: t.speaker, text: t.text })), null, 1)
          );
          console.log('[duplex-test] audio', JSON.stringify(heard));
          console.log('[duplex-test] echo path', JSON.stringify(echoGate.path), 'answers', JSON.stringify(currentPick()?.text));
          stopListening();
          app.quit();
        }, 3000);
        player.on('close', finish);
        player.on('error', finish);
      })();
    }

    // `electron . --sysaudio-test` captures system audio for five seconds while
    // a built-in macOS sound plays, and reports frames + RMS. Proves the
    // helper, the frame protocol and the permission in one run.
    if (process.argv.includes('--sysaudio-test')) {
      (async () => {
        const bin = resolveAudioBin();
        if (!bin) {
          console.log('[sysaudio-test] helper not built');
          app.quit();
          return;
        }
        const capture = new CloudyAudio({ bin, logPath: path.join(app.getPath('logs'), 'cloudy-audio.log') });
        let frames = 0;
        let samples = 0;
        let sumSq = 0;
        let peak = 0;
        capture.on('audio', (pcm) => {
          frames += 1;
          samples += pcm.length;
          for (let i = 0; i < pcm.length; i++) {
            const v = pcm[i];
            sumSq += v * v;
            if (Math.abs(v) > peak) peak = Math.abs(v);
          }
        });
        capture.on('error', (message) => console.log('[sysaudio-test] error', message));
        capture.start();

        // Generate a known clip and play it after the stream has warmed up, so
        // the test cannot pass or fail on SCK startup timing.
        const clip = path.join(app.getPath('temp'), 'cloudy-sysaudio-test.aiff');
        const make = spawn('say', [
          '-o',
          clip,
          'Can you explain how database indexes work and when would you use a composite index over a single column index?',
        ]);
        make.on('close', () => {
          setTimeout(() => {
            spawn('afplay', [clip]);
          }, 2200);
        });

        setTimeout(() => {
          capture.stop();
          const rms = samples ? Math.sqrt(sumSq / samples) : 0;
          console.log(
            '[sysaudio-test]',
            JSON.stringify({ frames, samples, seconds: +(samples / 16000).toFixed(2), peak, rms: Math.round(rms) })
          );
          app.quit();
        }, 10000);
      })();
    }

    // `electron . --capture-test` drives the REAL capture path (IPC command ->
    // capture.js -> worklet) and reports where it fails. Unlike --mic-test this
    // does not bypass our own code. It is the microphone path, so force it.
    if (process.argv.includes('--capture-test')) {
      config.load().cloudyvoice.captureSystem = false;
      config.load().cloudyvoice.captureMic = true;
      const cap = windows.getCapture();
      if (cap.webContents.isLoading()) {
        await new Promise((resolve) => cap.webContents.once('did-finish-load', resolve));
      }
      const lines = [];
      cap.webContents.on('console-message', (_e, level, message) => {
        lines.push(`capture console[${level}] ${message}`);
        console.log('[capture-test]', message);
      });

      let chunks = 0;
      const origHandler = ipcMain.listeners('tanay:audio')[0];
      if (origHandler) ipcMain.removeListener('tanay:audio', origHandler);
      ipcMain.on('tanay:audio', (event, buffer) => {
        chunks += 1;
        if (event.sender !== cap.webContents) return;
        if (listening && meVoice) meVoice.push(echoGate.process(new Int16Array(buffer)));
      });

      await startListening();
      await new Promise((r) => setTimeout(r, 4000));

      const probe = await cap.webContents.executeJavaScript(
        `({
           bridge: typeof window.tanay,
           onCommand: window.tanay ? typeof window.tanay.onCommand : 'missing',
           state: document.getElementById('state') ? document.getElementById('state').textContent : null,
           log: window.__capLog || null
         })`
      );
      console.log('[capture-test] probe', JSON.stringify(probe, null, 1));
      console.log('[capture-test]', JSON.stringify({ listening, audioChunks: chunks }));
      app.quit();
    }

    // `electron . --mic-error-test` pushes the exact failure the user saw and
    // checks the overlay offers a remedy instead of just an error string.
    if (process.argv.includes('--mic-error-test')) {
      (async () => {
        const overlay = windows.getOverlay();
        if (overlay.webContents.isLoading()) {
          await new Promise((resolve) => overlay.webContents.once('did-finish-load', resolve));
        }
        await new Promise((r) => setTimeout(r, 200)); // let the preload bridge attach
        overlay.webContents.send('tanay:error', 'Microphone unavailable: The user aborted a request.');
        await new Promise((r) => setTimeout(r, 400));
        const state = await overlay.webContents.executeJavaScript(
          `({ hidden: document.getElementById('actions').hidden, label: document.getElementById('micSettings').textContent })`
        );
        console.log('[mic-error]', JSON.stringify(state));
        app.quit();
      })();
    }

    // `electron . --shot-test` captures the real screen (the overlay must be
    // absent from it), saves the PNG, and has the configured model answer
    // from that image alone.
    if (process.argv.includes('--shot-test')) {
      (async () => {
        const overlay = windows.getOverlay();
        if (overlay.webContents.isLoading()) {
          await new Promise((resolve) => overlay.webContents.once('did-finish-load', resolve));
        }
        await new Promise((r) => setTimeout(r, 600));

        const dataUrl = await captureScreen();
        const png = process.env.CLOUDY_SHOT_DUMP || path.join(app.getPath('temp'), 'cloudy-shot.png');
        fs.writeFileSync(png, Buffer.from(dataUrl.split(',')[1], 'base64'));
        console.log('[shot-test] image', png, `${Math.round(dataUrl.length / 1024)} KB`);

        const cfg = config.load();
        const probe = new AnswerEngine({
          onDelta: () => {},
          onDone: (text) => {
            console.log('[shot-test] answer', JSON.stringify(text.slice(0, 400)));
            app.quit();
          },
          onError: (message) => {
            console.log('[shot-test] error', message);
            app.quit();
          },
        });
        probe.ask({
          system: prompts.systemPrompt(cfg.profile, { screenshot: true }),
          user: prompts.buildUserPrompt({
            transcript:
              'Answer based on what is on this screen. If there is a question or task, answer it; if not, say what is on the screen and what I can do next.',
            profile: cfg.profile,
            screenshot: true,
          }),
          images: [dataUrl],
        });
      })();
    }

    // `electron . --composer-test` checks the composer: Enter sends typed text,
    // the camera adds a preview instead of sending, two captures collect into a
    // batch, and Send ships every image with the prompt.
    if (process.argv.includes('--composer-test')) {
      (async () => {
        const overlay = windows.getOverlay();
        if (overlay.webContents.isLoading()) {
          await new Promise((resolve) => overlay.webContents.once('did-finish-load', resolve));
        }
        await new Promise((r) => setTimeout(r, 200)); // let the preload bridge attach

        const dom = await overlay.webContents.executeJavaScript(`({
          prompt: Boolean(document.getElementById('prompt')),
          send: Boolean(document.getElementById('send')),
          shot: Boolean(document.getElementById('shot')),
          shots: Boolean(document.getElementById('shots')),
          bridge: typeof window.tanay.askText === 'function' && typeof window.tanay.capture === 'function',
          placeholder: document.getElementById('prompt') ? document.getElementById('prompt').placeholder : ''
        })`);
        console.log('[composer-test] dom', JSON.stringify(dom));

        // Swap the answer call for a recorder: the wiring is what matters here,
        // not the provider. CLOUDY_LIVE_SHOT=1 restores the real call.
        const live = process.env.CLOUDY_LIVE_SHOT === '1';
        const realAsk = engine.ask;
        let captured = null;
        engine.ask = (args) => { captured = args; };

        const typed = 'Explain database indexes in one line.';
        await overlay.webContents.executeJavaScript(`(() => {
          const p = document.getElementById('prompt');
          p.value = ${JSON.stringify(typed)};
          p.dispatchEvent(new Event('input'));
          p.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        })()`);
        await new Promise((r) => setTimeout(r, 250));
        const typedState = await overlay.webContents.executeJavaScript(`({
          cleared: document.getElementById('prompt').value === '',
          enabled: !document.getElementById('send').disabled
        })`);
        console.log(
          '[composer-test] typed',
          JSON.stringify({
            sent: Boolean(captured && captured.user.includes(typed)),
            ...typedState,
          })
        );

        // Capture twice: the camera must only queue previews, never send.
        captured = null;
        if (live) engine.ask = realAsk;
        await overlay.webContents.executeJavaScript(`document.getElementById('shot').click()`);
        await new Promise((r) => setTimeout(r, 1200));
        await overlay.webContents.executeJavaScript(`document.getElementById('shot').click()`);
        await new Promise((r) => setTimeout(r, 1200));

        const pending = await overlay.webContents.executeJavaScript(`({
          previews: document.querySelectorAll('#shots .shot').length,
          stripHidden: document.getElementById('shots').hidden,
          status: document.getElementById('status').textContent,
          answer: document.getElementById('answer').textContent.slice(0, 120),
          sendEnabled: !document.getElementById('send').disabled
        })`);
        console.log(
          '[composer-test] queued',
          JSON.stringify({
            live,
            screenAccess: process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'n/a',
            sentBeforeSend: Boolean(captured && captured.images && captured.images.length),
            ...pending,
          })
        );

        // Press Send with an empty box: the default screenshot prompt goes out.
        if (live) engine.ask = realAsk;
        await overlay.webContents.executeJavaScript(`document.getElementById('send').click()`);
        await new Promise((r) => setTimeout(r, 400));

        if (live) {
          const deadline = Date.now() + 25000;
          while (Date.now() < deadline) {
            const status = await overlay.webContents.executeJavaScript(
              `document.getElementById('status').textContent`
            );
            if (/listening|idle|error/.test(status)) break;
            await new Promise((r) => setTimeout(r, 500));
          }
        }

        const sentState = await overlay.webContents.executeJavaScript(`({
          previews: document.querySelectorAll('#shots .shot').length,
          stripHidden: document.getElementById('shots').hidden,
          status: document.getElementById('status').textContent
        })`);
        console.log(
          '[composer-test] sent',
          JSON.stringify({
            live,
            images: captured && captured.images ? captured.images.length : 0,
            png: Boolean(captured && captured.images && captured.images[0].startsWith('data:image/png')),
            defaultPrompt: Boolean(
              captured && captured.user.includes('Answer based on what is on this screen.')
            ),
            screenshotTag: Boolean(captured && captured.user.includes('<screenshot>')),
            ...sentState,
          })
        );

        app.quit();
      })();
    }


    // `electron . --session-test` exercises the real screenshot -> answer ->
    // follow-up path through the live app and configured provider.
    if (process.argv.includes('--session-test')) {
      (async () => {
        const { BrowserWindow } = require('electron');
        const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const resultPath = path.join(app.getPath('temp'), 'stackyai-session-test.json');
        const status = (stage, extra = {}) =>
          fs.writeFileSync(resultPath, JSON.stringify({ stage, ...extra }, null, 2));

        status('starting');
        const problem = new BrowserWindow({
          width: 980,
          height: 680,
          show: false,
          title: 'StackyAI session test problem',
          webPreferences: { sandbox: true, backgroundThrottling: false },
        });
        const html = `<!doctype html><html><body style="margin:0;padding:44px;font:26px/1.5 -apple-system,sans-serif;background:#fff;color:#111">
          <h1 style="font-size:38px;margin:0 0 24px">Coding problem</h1>
          <p><b>Longest substring without repeating characters</b></p>
          <p>Given a string <code>s</code>, find the length of the longest substring without repeating characters.</p>
          <p><b>Example:</b> Input: <code>s = "abcabcbb"</code> &nbsp; Output: <code>3</code></p>
          <p><b>Example:</b> Input: <code>s = "pwwkew"</code> &nbsp; Output: <code>3</code></p>
        </body></html>`;
        await problem.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        let image = await problem.webContents.capturePage();
        if (image.isEmpty()) {
          problem.showInactive();
          await delay(400);
          image = await problem.webContents.capturePage();
        }
        const shot = image.toDataURL();
        problem.destroy();
        status('captured', { imageChars: shot.length });

        const realAsk = engine.ask.bind(engine);
        let lastAsk = null;
        engine.ask = (args) => {
          lastAsk = args;
          return realAsk(args);
        };

        status('asking-first');
        const first = await askTyped(
          'Solve the coding problem shown on the screenshot. Give the C++ code and a brief explanation.',
          { images: [shot] }
        );
        status('first-done', { chars: first.length });

        const second = await askTyped(
          'Now explain your answer and change it to use a hash map.'
        );
        const users = turns.filter((row) => sessionHistory.isUserTurn(row));
        const assistants = turns.filter((row) => row.role === 'assistant');
        const firstAnswer = assistants[0]?.text || first || '';
        const followUpPrompt = lastAsk?.user || '';
        const summary = {
          userTurns: users.map((row) => ({
            source: row.source,
            text: row.text,
            images: row.images?.length || 0,
            hasQuestionId: Boolean(row.questionId),
          })),
          assistantTurns: assistants.map((row) => ({
            questionId: row.questionId,
            chars: row.text.length,
            text: row.text.slice(0, 100),
          })),
          firstAnswerChars: first.length,
          secondAnswerChars: second.length,
          followUpHasFirstAnswer: followUpPrompt.includes(firstAnswer.slice(0, 60)),
          followUpHasAssistantLabel: followUpPrompt.includes('Assistant answer:'),
          followUpHasScreenshotImage: (lastAsk?.images?.length || 0) > 0,
          followUpHasEarlierScreenshotTag: followUpPrompt.includes('<earlier_screenshot>'),
          followUpPrompt,
        };
        fs.writeFileSync(resultPath, JSON.stringify(summary, null, 2));
        console.log('[session-test]', JSON.stringify(summary));
        app.quit();
      })().catch((err) => {
        try {
          fs.writeFileSync(
            path.join(app.getPath('temp'), 'stackyai-session-test.json'),
            JSON.stringify({ error: err.message, stack: err.stack }, null, 2)
          );
        } catch {
          /* ignore */
        }
        console.log('[session-test] error:', err.message);
        app.quit();
      });
    }

    // `electron . --mic-test` reports the real permission state and the exact
    // getUserMedia error, instead of guessing from the overlay message.
    if (process.argv.includes('--mic-test')) {
      (async () => {
        const before = systemPreferences.getMediaAccessStatus('microphone');
        console.log('[mic] status before:', before);
        if (before !== 'granted') {
          const asked = await systemPreferences.askForMediaAccess('microphone');
          console.log('[mic] askForMediaAccess ->', asked);
        }
        console.log('[mic] status after:', systemPreferences.getMediaAccessStatus('microphone'));

        const win = windows.getCapture();
        try {
          const result = await win.webContents.executeJavaScript(
            `(async () => {
               try {
                 const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
                 const track = stream.getAudioTracks()[0];
                 const info = track ? { label: track.label, state: track.readyState } : null;
                 stream.getTracks().forEach(t => t.stop());
                 return { ok: true, track: info };
               } catch (err) { return { ok: false, name: err.name, message: err.message }; }
             })()`
          );
          console.log('[mic] getUserMedia:', JSON.stringify(result));
        } catch (err) {
          console.log('[mic] executeJavaScript failed:', err.message);
        }
        app.quit();
      })();
    }

    // `electron . --answer-now` exercises the ⌘J path: pick the last question
    // out of the transcript and answer it, with no capture running.
    if (process.argv.includes('--answer-now')) {
      const t0 = Date.now();
      let firstAt = 0;
      const now = Date.now();
      turns.push(
        { text: 'Okay so tell me about your last project.', at: now - 4000, utteranceId: 1 },
        { text: 'Can you explain how indexing works in Postgres?', at: now - 1000, utteranceId: 2 }
      );
      engine.onDelta = () => {
        if (!firstAt) firstAt = Date.now() - t0;
      };
      engine.onDone = (text) => {
        console.log(
          '[answer-now]',
          JSON.stringify({
            picked: currentPick(),
            firstTokenMs: firstAt,
            totalMs: Date.now() - t0,
            chars: text.length,
          })
        );
        console.log(text.slice(0, 140));
        app.quit();
      };
      engine.onError = (message) => {
        console.log('[answer-now] error:', message);
        app.quit();
      };
      answerNow();
    }

    // `electron . --ask` runs one real answer through the configured provider
    // and prints latency. It is the only honest way to measure the whole path.
    if (process.argv.includes('--ask')) {
      const t0 = Date.now();
      let firstAt = 0;
      const probe = new AnswerEngine({
        onDelta: () => {
          if (!firstAt) firstAt = Date.now() - t0;
        },
        onDone: (text) => {
          console.log(
            '[ask]',
            JSON.stringify({
              provider: config.load().provider,
              model: config.load().opencodeGo?.model,
              firstTokenMs: firstAt,
              totalMs: Date.now() - t0,
              chars: text.length,
            })
          );
          console.log(text.slice(0, 160));
          app.quit();
        },
        onError: (message) => {
          console.log('[ask] error:', message);
          app.quit();
        },
      });
      probe.ask({
        system: prompts.systemPrompt('interview'),
        user: prompts.buildUserPrompt({ transcript: 'What is a hash map and why is lookup O(1)?', profile: 'interview' }),
      });
    }

    // `electron . --smoke` boots headlessly-ish, reports window state, and exits.
    // Keeps CI/verification honest without a human looking at the screen.
    if (process.argv.includes('--smoke') && !process.argv.includes('--ask')) {
      const log = [];
      for (const [name, win] of [
        ['overlay', windows.getOverlay()],
        ['capture', windows.getCapture()],
      ]) {
        win.webContents.on('did-fail-load', (_e, code, desc) => log.push(`${name} load failed ${code} ${desc}`));
        win.webContents.on('console-message', (_e, level, message) => {
          if (level >= 2) log.push(`${name} console[${level}] ${message}`); // warnings and errors only
        });
        win.webContents.on('render-process-gone', (_e, d) => log.push(`${name} renderer gone: ${d.reason}`));
      }

      // Also load the settings window so its renderer/IPC bridge is exercised.
      const settingsWin = windows.createSettings();
      settingsWin.webContents.on('console-message', (_e, level, message) => log.push(`settings console[${level}] ${message}`));
      settingsWin.webContents.on('did-fail-load', (_e, code, desc) => log.push(`settings load failed ${code} ${desc}`));
      setTimeout(() => {
        const o = windows.getOverlay();
        const c = windows.getCapture();
        const report = {
          overlay: !!o,
          overlayVisible: o?.isVisible() ?? null,
          overlayLoading: o?.webContents.isLoading() ?? null,
          contentProtected: o?.isContentProtected?.() ?? null,
          capture: !!c,
          captureLoading: c?.webContents.isLoading() ?? null,
          settings: !!windows.getSettings(),
          settingsLoading: windows.getSettings()?.webContents.isLoading() ?? null,
          listening,
          shortcuts: lastHotkeyResult.registered.map((r) => `${r.action}=${r.accelerator}`),
          shortcutFailures: lastHotkeyResult.failures,
          problems: log,
        };
        console.log('[smoke]', JSON.stringify(report, null, 2));
        app.quit();
      }, 4500);
    }

}
