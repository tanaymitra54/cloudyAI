'use strict';

const IS_MAC = window.tanay.platform === 'darwin';
// Only macOS blurs what is behind the window, so elsewhere the panel is opaque.
document.documentElement.classList.toggle('solid', !IS_MAC);
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

const $ = (id) => document.getElementById(id);
const panelEl = $('panel');
const statusEl = $('status');
const nowEl = $('now');
const heardEl = $('heard');
const listenBtn = $('listen');
const listenText = $('listenText');
const talkBtn = $('talk');
const chatEl = $('chat');
const askedEl = $('asked');
const thinkingEl = $('thinking');
const noticeEl = $('notice');
const captionEl = $('caption');
const transcriptEl = $('transcript');
const answerEl = $('answer');
const promptEl = $('prompt');
const sendBtn = $('send');
const shotBtn = $('shot');
const shotsEl = $('shots');
const lightboxEl = $('lightbox');
const lightboxImg = $('lightboxImg');

let raw = '';
let listening = false;
let answerKey = `${MOD}J`;
let showTranscript = false; // the body shows either the answer or the transcript
let shown = null; // the question the visible answer belongs to
let pending = null; // the question being answered now, until its first token
let thinking = false; // model is working and has produced nothing yet
let streaming = false;

// Screenshots stay here until Send. The camera only queues them, so a capture
// can be reviewed (or removed) before anything reaches the model.
const MAX_SHOTS = 5;
let shots = [];

// Markdown-lite rendering and C++ colouring live in render.js, which is
// also required directly by the tests.
const { render, splitAnswer } = window.CloudyRender;

// ------------------------------------------------------------------ window
// The window is exactly as tall as the panel: a slim bar until there is
// something to read. Past the configured height the body scrolls instead.
const tallest = Number(new URLSearchParams(location.search).get('max')) || 680;
panelEl.style.maxHeight = `${Math.min(tallest, screen.availHeight - 80)}px`;
const setTextSize = (px) => document.documentElement.style.setProperty('--size', `${px}px`);
setTextSize(Number(new URLSearchParams(location.search).get('size')) || 15);
window.tanay.onTextSize(setTextSize);
new ResizeObserver(() => window.tanay.resize(Math.ceil(panelEl.getBoundingClientRect().height))).observe(panelEl);

// Scroll position is left alone here: the first sentence is what gets read, so
// an answer stays at its top while the rest arrives below.
function paint() {
  const { question, body } = splitAnswer(raw);
  answerEl.innerHTML = body ? render(body) : '';

  // A new question takes the bubble at once, over the dimmed previous answer.
  const waiting = Boolean(pending && thinking);
  const asked = waiting || !raw ? pending || shown : shown;
  // The model's own wording replaces the raw speech-to-text once it exists.
  askedEl.textContent = asked ? (!waiting && question) || asked : '';
  askedEl.hidden = !askedEl.textContent;
  thinkingEl.hidden = !(thinking || (streaming && !body));
  answerEl.classList.toggle('stale', waiting && Boolean(raw));

  chatEl.hidden = showTranscript || !(raw || thinking);
  transcriptEl.hidden = !showTranscript;
  talkBtn.setAttribute('aria-pressed', String(showTranscript));
  updateFade();
}

function updateFade() {
  for (const el of [answerEl, transcriptEl]) el.classList.toggle('more', hiddenBelow(el) > 8);
}

function hiddenBelow(el) {
  return el.scrollHeight - el.clientHeight - el.scrollTop;
}

answerEl.addEventListener('scroll', updateFade);

function setTranscript(on) {
  showTranscript = on;
  paint();
  if (on) followTranscript();
}
talkBtn.addEventListener('click', () => setTranscript(!showTranscript));

// ------------------------------------------------------------ the live line
// What is being said right now, else a status worth reading, else the last line
// heard, which is how the user knows both sides are being picked up.
function updateNow() {
  const live = !captionEl.hidden;
  const quiet = ['idle', 'listening', 'thinking…', 'answering'].includes(statusEl.textContent);
  const last = rows[rows.length - 1];
  statusEl.hidden = live || (quiet && (Boolean(last) || !listening));
  if (listening && quiet && !last) statusEl.textContent = 'listening';
  heardEl.hidden = live || !quiet || !listening || !last;
  if (last) {
    heardEl.className = `line heard ${last.speaker}`;
    heardEl.querySelector('b').textContent = WHO[last.speaker];
    heardEl.querySelector('p').textContent = last.text;
  }
  nowEl.hidden = !live && statusEl.hidden && heardEl.hidden;
}

function setStatus(text, cls) {
  statusEl.textContent = text;
  statusEl.className = `status ${cls || ''}`;
  updateNow();
}

let since = 0;
function tick() {
  const s = Math.floor((Date.now() - since) / 1000);
  const two = (n) => String(n).padStart(2, '0');
  listenText.textContent = `${s >= 3600 ? `${Math.floor(s / 3600)}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}
let clock = null;

function setListening(on) {
  if (on !== listening) {
    clearInterval(clock);
    if (on) {
      since = Date.now();
      clock = setInterval(tick, 1000);
      tick();
    } else listenText.textContent = 'Listen';
  }
  listening = on;
  listenBtn.classList.toggle('on', on);
  listenBtn.setAttribute('aria-label', on ? 'Stop listening' : 'Listen');
  updatePlaceholder();
  updateNow();
}

function updatePlaceholder() {
  promptEl.placeholder = listening ? `Ask anything, or ${answerKey} to answer their question` : 'Ask anything';
}

// ------------------------------------------------------------------ composer
// The textarea grows with its content up to a cap, so a one-line question does
// not take panel space away from the answer.
function updateSendState() {
  // Send stays live for a screenshot-only turn: no text is needed when an
  // image is attached.
  sendBtn.disabled = !promptEl.value.trim() && shots.length === 0;
}

function growPrompt() {
  promptEl.style.height = 'auto';
  promptEl.style.height = `${Math.min(promptEl.scrollHeight, 112)}px`;
  updateSendState();
}

function clearShots() {
  shots = [];
  closeLightbox();
  renderShots();
}

// --------------------------------------------------------------- previews
// Each captured image gets a thumbnail. Click the thumbnail for a full-size
// look, or the cross to drop it. Nothing leaves the panel until Send.
function renderShots() {
  shotsEl.hidden = shots.length === 0;
  shotsEl.textContent = '';
  shots.forEach((shot, index) => {
    const wrap = document.createElement('div');
    wrap.className = 'shot';

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'shot-open';
    open.title = `Preview screenshot ${index + 1}`;
    const img = document.createElement('img');
    img.src = shot.dataUrl;
    img.alt = `Screenshot ${index + 1}`;
    open.appendChild(img);
    open.addEventListener('click', () => openLightbox(shot.id));

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'shot-x';
    remove.title = 'Remove screenshot';
    remove.setAttribute('aria-label', `Remove screenshot ${index + 1}`);
    remove.innerHTML = '<svg aria-hidden="true"><use href="#i-x" /></svg>';
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      shots = shots.filter((item) => item.id !== shot.id);
      if (lightboxShotId === shot.id) closeLightbox();
      renderShots();
    });

    wrap.append(open, remove);
    shotsEl.appendChild(wrap);
  });
  updateSendState();
}

let lightboxShotId = null;

function openLightbox(id) {
  const shot = shots.find((item) => item.id === id);
  if (!shot) return;
  lightboxShotId = id;
  lightboxImg.src = shot.dataUrl;
  panelEl.classList.add('previewing'); // the slim bar is too short for a picture
  if (!lightboxEl.open) lightboxEl.showModal();
}

function closeLightbox() {
  lightboxEl.close();
}

// <dialog> handles Esc, keeps focus inside and gives it back on close.
lightboxEl.addEventListener('close', () => {
  lightboxShotId = null;
  panelEl.classList.remove('previewing');
  lightboxImg.removeAttribute('src');
});
lightboxEl.addEventListener('click', (event) => {
  if (event.target === lightboxEl || event.target.closest('#lightboxClose')) closeLightbox();
});

let lastTyped = '';

function sendPrompt() {
  const typed = promptEl.value.trim();
  const images = shots.map((shot) => shot.dataUrl);
  if (!typed && !images.length) return;
  lastTyped = typed;
  promptEl.value = '';
  growPrompt();
  clearShots();
  window.tanay.askText(typed, images);
}

promptEl.addEventListener('input', growPrompt);
promptEl.addEventListener('keydown', (event) => {
  // Enter sends; Shift+Enter keeps the newline. IME composition must not send.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendPrompt();
  }
});
sendBtn.addEventListener('click', sendPrompt);

let capturing = false;

/** Queue one captured image as a preview. Nothing is sent until Send. */
function queueShot(dataUrl) {
  if (!dataUrl) return false;
  if (shots.length >= MAX_SHOTS) {
    setStatus(`only ${MAX_SHOTS} screenshots per question`, 'error');
    return false;
  }
  shots.push({
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    dataUrl,
  });
  renderShots();
  // Take the status line back from "capturing screen…".
  setStatus(listening ? 'listening' : 'idle', listening ? 'live' : '');
  return true;
}

shotBtn.addEventListener('click', async () => {
  if (capturing) return;
  if (shots.length >= MAX_SHOTS) {
    setStatus(`only ${MAX_SHOTS} screenshots per question`, 'error');
    return;
  }
  capturing = true;
  shotBtn.disabled = true;
  try {
    const result = await window.tanay.capture();
    if (result && result.ok) {
      queueShot(result.dataUrl);
    } else {
      setStatus('error', 'error'); // onError already spelled out the fix
    }
  } finally {
    capturing = false;
    shotBtn.disabled = false;
  }
});

// Global shortcut (⌘⇧S): main captured the screen and handed the image back.
window.tanay.onShot((payload) => {
  if (payload && payload.dataUrl) queueShot(payload.dataUrl);
});

// Global shortcut (⌘↵): send the composer exactly as the Send button would.
window.tanay.onSendRequest(() => sendPrompt());

// The conversation: one row per finished utterance, appended once and never
// rebuilt. "them" = system audio, "me" = microphone.
const WHO = { them: 'Them', me: 'You' };
let rows = []; // { text, speaker, el }
let spokenQuestion = null; // the voice question being answered
let pinned = true; // follow the newest line until the user scrolls up

function followTranscript() {
  if (pinned) transcriptEl.scrollTop = transcriptEl.scrollHeight;
  updateFade();
}

// Only an upward move unpins. A live line appearing also leaves a gap at the
// bottom, and that must not count as the user scrolling away.
let lastTop = 0;
transcriptEl.addEventListener('scroll', () => {
  const top = transcriptEl.scrollTop;
  if (hiddenBelow(transcriptEl) < 24) pinned = true;
  else if (top < lastTop) pinned = false;
  lastTop = top;
  updateFade();
});
new ResizeObserver(followTranscript).observe(transcriptEl);
new ResizeObserver(updateFade).observe(answerEl);

/** Tint the lines the current answer responds to. */
function markAsked(row) {
  const asked =
    spokenQuestion !== null &&
    row.speaker === spokenQuestion.speaker &&
    row.text.length > 8 &&
    spokenQuestion.text.includes(row.text);
  row.el.classList.toggle('asked', asked);
}

function addRow({ text, speaker }) {
  const el = document.createElement('div');
  el.className = `turn ${speaker}`;
  const who = document.createElement('span');
  who.className = 'who';
  who.textContent = WHO[speaker];
  const line = document.createElement('p');
  line.textContent = text;
  el.append(who, line);
  const row = { text, speaker, el };
  markAsked(row);
  rows.push(row);
  transcriptEl.appendChild(el);
  updateNow();
  followTranscript();
}

function clearConversation() {
  rows = [];
  spokenQuestion = null;
  pinned = true;
  transcriptEl.textContent = '';
  setCaption('them', '');
  setCaption('me', '');
  followTranscript();
}

function normaliseTurn(payload) {
  if (typeof payload === 'string') return { text: payload, speaker: 'them' };
  if (!payload) return null;
  return { text: String(payload.text || ''), speaker: payload.speaker === 'me' ? 'me' : 'them' };
}

// Live captions: one provisional line per speaker. Empty text clears only that
// speaker, so one side finishing never wipes the other mid-sentence.
const capEls = { them: $('capThem'), me: $('capMe') };

function setCaption(speaker, text) {
  const el = capEls[speaker];
  const line = el.querySelector('p');
  line.textContent = text;
  el.hidden = !text;
  captionEl.hidden = capEls.them.hidden && capEls.me.hidden;
  updateNow();
  // Long lines keep their newest words in view. Both, because the second one
  // to appear halves the room of the first.
  for (const p of captionEl.querySelectorAll('p')) p.scrollLeft = p.scrollWidth;
}

window.tanay.onCaption((payload) => {
  const turn = normaliseTurn(payload);
  if (turn) setCaption(turn.speaker, turn.text);
});

window.tanay.onTranscript((payload) => {
  const turn = normaliseTurn(payload);
  if (turn && turn.text) addRow(turn);
});

window.tanay.onTranscriptReset(clearConversation);

function describeQuestion({ question, source }) {
  // A bare screenshot is sent with a stock instruction nobody typed.
  return source === 'screenshot' ? lastTyped || 'Screenshot' : question;
}

function resetAnswer() {
  raw = '';
  shown = null;
  pending = null;
  thinking = false;
  streaming = false;
  answerEl.scrollTop = 0;
}

window.tanay.onAnswerStart((asked) => {
  hideNotice();
  shotBtn.disabled = false;
  if (asked) {
    pending = describeQuestion(asked);
    spokenQuestion = asked.source === 'voice' ? { text: asked.question, speaker: asked.speaker || 'them' } : null;
    rows.forEach(markAsked);
  } else {
    // Main sends a bare start, then an end, when the conversation is cleared.
    resetAnswer();
  }
  // An answer already on screen stays readable, dimmed, until the new one has
  // tokens; otherwise the panel blanks mid-read.
  thinking = Boolean(asked);
  showTranscript = false;
  // Hold the height while the answer is swapped, so the panel resizes once.
  if (raw) chatEl.style.minHeight = `${chatEl.offsetHeight}px`;
  paint();
  setStatus('thinking…', 'busy');
});

window.tanay.onAnswerDelta((delta) => {
  if (pending) {
    raw = '';
    shown = pending;
    pending = null;
    answerEl.scrollTop = 0;
  }
  thinking = false;
  streaming = true;
  raw += delta;
  paint();
  setStatus('answering', 'busy');
});

window.tanay.onAnswerEnd(() => {
  pending = null;
  thinking = false;
  streaming = false;
  chatEl.style.minHeight = '';
  if (!raw) shown = null;
  paint();
  setStatus(listening ? 'listening' : 'idle', listening ? 'live' : '');
});

window.tanay.onStatus((s) => {
  shotBtn.disabled = s === 'capturing';
  if (s === 'listening') {
    setListening(true);
    setStatus('listening', 'live');
  } else if (s === 'idle') {
    setListening(false);
    setStatus('idle', '');
  } else if (s === 'capturing') {
    setStatus('capturing screen…', 'busy');
  } else if (s === 'loading') {
    setStatus('loading speech model…', 'busy');
  } else if (s.startsWith && (s.startsWith('loading speech model') || s.startsWith('downloading speech model'))) {
    // 'downloading' is the first-run 440 MB fetch; 'loading' is the cached warm
    // start. Both are busy states, neither shows a percentage (FluidAudio
    // reports per-file progress, which reads as stuck).
    setStatus(s, 'busy');
  } else if (s === 'thinking') {
    setStatus('thinking…', 'busy');
  } else if (s === 'error') {
    // The answer may have died here. Give the previous one back undimmed; a
    // late token still swaps it out, because `pending` is kept.
    thinking = false;
    chatEl.style.minHeight = '';
    paint();
    setStatus('error', 'error');
  }
});

function hideNotice() {
  noticeEl.hidden = true;
}

// Problems get their own box above the answer, so one never erases text the
// user is reading aloud.
window.tanay.onError((message) => {
  shotBtn.disabled = false;
  const [title, ...detail] = String(message).split('\n');
  $('noticeTitle').textContent = title;
  $('noticeDetail').textContent = detail.join('\n').trim();
  setStatus('error', 'error');
  // A permission problem has a fix the user can click; anything else is just text.
  const micIssue = /microphone/i.test(message);
  const screenIssue = /screen|system audio|recording/i.test(message);
  $('actions').hidden = !(micIssue || screenIssue);
  $('micSettings').hidden = !micIssue;
  $('screenSettings').hidden = !screenIssue;
  noticeEl.hidden = false;
});
$('noticeClose').addEventListener('click', hideNotice);

// "v1 · provider · model · ⌘J to answer · 3 turns": the hotkey goes on the
// Answer button; the rest is for checking, not for reading mid-call.
window.tanay.onMeta((meta) => {
  const text = String(meta);
  const key = text.split(' · ').find((part) => / to answer$/.test(part));
  if (key) answerKey = key.replace(/ to answer$/, '');
  $('mark').title = text;
  paintKeys();
  updatePlaceholder();
});

function paintKeys() {
  const caps = answerKey.includes('+') ? answerKey.split('+') : answerKey.match(/[⌘⇧⌥⌃]|[^⌘⇧⌥⌃]+/g) || [];
  $('keys').replaceChildren(
    ...caps.map((cap) => {
      const el = document.createElement('kbd');
      el.textContent = cap;
      return el;
    })
  );
}

// The buttons carry macOS symbols in index.html. On Windows and Linux, spell
// the same shortcuts out instead.
if (!IS_MAC) {
  const swap = (s) =>
    String(s)
      .replace(/⌘⇧/g, 'Ctrl+Shift+')
      .replace(/⌘↵/g, 'Ctrl+Enter')
      .replace(/⏎/g, 'Enter')
      .replace(/⌘/g, 'Ctrl+');
  for (const el of document.querySelectorAll('[title]')) el.title = swap(el.title);
}

listenBtn.addEventListener('click', () => {
  hideNotice(); // a retry reports its own problems
  window.tanay.listen();
});
$('clear').addEventListener('click', () => {
  hideNotice();
  resetAnswer();
  clearConversation();
  promptEl.value = '';
  growPrompt();
  clearShots();
  paint();
  window.tanay.clear();
});
$('answerNow').addEventListener('click', () => window.tanay.answer());
$('hide').addEventListener('click', () => window.tanay.close());
$('settings').addEventListener('click', () => window.tanay.settings());
$('micSettings').addEventListener('click', () => window.tanay.openMicSettings());
$('screenSettings').addEventListener('click', () => window.tanay.openScreenSettings());

growPrompt();
paintKeys();
updateNow();
paint();
