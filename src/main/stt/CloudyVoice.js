'use strict';

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeWav, concatInt16, tail } = require('./wav');
const { CloudyEar } = require('./CloudyEar');
const { CloudyQwen } = require('./CloudyQwen');

const SAMPLE_RATE = 16000; // the renderer resamples to this before sending
const MS_PER_SAMPLE = 1000 / SAMPLE_RATE;

// Sources deliver different chunk sizes (20 ms from the system helper, whatever
// the renderer sends for the microphone). The VAD always sees 20 ms frames, so
// both sides of the call are segmented by the same rules.
const FRAME_SAMPLES = 320;
const FRAME_MS = 20;
const FLOOR_WINDOW_FRAMES = 150; // 3 s
const TAIL_MS = 150; // pause kept after the last word so the decoder can finish it

// Words nobody ends a question on: the speaker paused, they are not done.
const DANGLING =
  /\b(a|an|the|and|or|but|so|because|if|when|while|where|which|that|who|whose|than|then|as|at|by|for|from|in|into|of|on|to|with|about|between|versus|is|are|was|were|would|could|should|can|will|your|our|my|their|its|like|say|um|uh)[\s.,…-]*$/i;

// Whisper hallucinates on silence and on clipped audio. These are the usual
// artifacts; treat them as "nothing was said".
const NOISE = /^(\[?\(?(blank_?audio|silence|music|inaudible|no speech)\)?\]?|thank you\.?|thanks for watching!?\.?|you\.?)$/i;

function rms(chunk) {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < chunk.length; i += 4) {
    const v = chunk[i] / 32768;
    sum += v * v;
    n++;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

function cleanup(text) {
  let t = (text || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:[^)]*(?:silence|music|inaudible|applause)[^)]*)\)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || NOISE.test(t)) return '';
  return t;
}

/** How finished the utterance sounds: 'open' mid-phrase, 'done' at a sentence end. */
function completeness(text) {
  if (DANGLING.test(text) || /[,;:…-]\s*$/.test(text)) return 'open';
  return /[.?!।]\s*$/.test(text) ? 'done' : 'unsure';
}

/**
 * CloudyVoice — on-device streaming transcription.
 *
 * Audio arrives as 16 kHz Int16 chunks. An adaptive energy VAD segments speech
 * into utterances. While someone is still talking, the tail of the utterance is
 * transcribed periodically so the overlay can show a live caption.
 *
 * An utterance ends in two stages when a helper keeps the model loaded (Bark,
 * Qwen). A short pause triggers the accurate decode, and its text is readable at
 * once. If speech resumes, that decode is discarded and the question stays
 * whole; if not, the same text is committed, sooner when it reads as a finished
 * sentence. whisper.cpp starts a process per decode, so it only gets one stage.
 *
 * Events: 'partial' (text), 'final' (text, meta), 'status', 'error'
 *
 * One instance watches one audio source. StackyAI runs two side by side: the
 * system loopback ("them") and the microphone ("me"). Each instance keeps its
 * own VAD so the two conversations never get spliced into one sentence, and
 * every event carries `speaker` so the overlay can lay the transcript out like
 * a chat.
 */
class CloudyVoice extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    // 'them' (system audio) or 'me' (microphone).
    this.speaker = cfg.speaker === 'me' ? 'me' : 'them';
    // Generous offset so utterance ids from the two instances never collide.
    this.idBase = Number.isFinite(cfg.utteranceBase) ? cfg.utteranceBase : 0;
    this.seg = [];
    this.segMs = 0;
    this.silenceMs = 0;
    this.speaking = false;
    this.floor = 0.004;
    this.levels = []; // smoothed frame levels, newest last; their minimum is the noise floor
    this.level = 0;
    this.framesHeard = 0;
    this.hot = 0; // consecutive loud frames while not speaking
    this.carry = new Int16Array(0);
    this.lastPartialAt = 0;
    this.running = false;
    this.busy = false;
    this.finalQueue = []; // whisper.cpp only: utterances waiting for the running process
    this.openFinals = 0;
    this.earlySeen = 0; // accurate early texts shown so far; older captions are stale
    this.early = null; // decode started at the first pause: { text, promise }
    this.tmpDir = path.join(os.tmpdir(), 'cloudyvoice');
    this.lastFinal = { text: '', at: 0 };
    this.partialText = '';
    // The text of the utterance that just closed. It stays readable while the
    // final decode runs, so ⌘J cannot fall back to an older question.
    this.pendingText = '';
    this.pendingAt = 0;
    // Absolute utterance id: starts at this source's base so the two sources
    // never collide.
    this.utteranceId = this.idBase;
    this.segStartAt = 0;
    this.finalizing = false;
    this._seq = 0;
    // Bumped whenever an utterance closes or the session resets; a caption that
    // resolves afterwards is stale and must be dropped.
    this._epoch = 0;
    // Bumped on reset only: a final from before a clear must not reappear.
    this._session = 0;
    // Pre-roll: keep the last few chunks of "silence" so the first syllable of a
    // question is not clipped when the VAD fires late.
    this.pre = [];
    this.preMsAdded = 0;
    // Qwen live stream for the utterance currently being spoken.
    this.qwenStreamId = null;

    // engine: 'parakeet' (Bark, English), 'qwen' (Qwen3-ASR, Hindi/Hinglish)
    // or 'whisper' (whisper.cpp). A shared helper is injected when two sources
    // run at once, so the speech model is loaded and kept in memory once.
    this.ear = null;
    this.qwen = null;
    if (cfg.ear) {
      this.ear = cfg.ear;
    } else if (cfg.qwen) {
      this.qwen = cfg.qwen;
    } else if (cfg.engine === 'parakeet') {
      this.ear = new CloudyEar({ bin: cfg.parakeetBin, modelsDir: cfg.parakeetModelsDir });
      this.ear.on('loading', () => this.emit('loading'));
      this.ear.on('ready', () => this.emit('ready'));
      this.ear.on('progress', (percent) => this.emit('progress', percent));
      this.ear.on('error', (message) => this.emit('error', `CloudyEar: ${message}`));
    } else if (cfg.engine === 'qwen') {
      this.qwen = new CloudyQwen({
        python: cfg.qwenPython,
        worker: cfg.qwenWorker,
        modelPath: cfg.qwenModelPath,
      });
      this.qwen.on('loading', () => this.emit('loading'));
      this.qwen.on('ready', () => this.emit('ready'));
      this.qwen.on('error', (message) => this.emit('error', `CloudyQwen: ${message}`));
    }
    // Timestamp of the newest live caption, used to decide which source is the
    // one currently talking.
    this.partialAt = 0;
  }

  get modelPath() {
    return this.cfg.modelPath;
  }

  /**
   * When this source was last active. Used to pick the source that is actually
   * talking right now, so ⌘J answers the newest utterance and not the other
   * participant's older one.
   */
  get activityAt() {
    const now = Date.now();
    return Math.max(
      this.speaking ? now : 0,
      this.partialAt || 0,
      this.pendingAt || 0,
      this.lastFinal?.at || 0
    );
  }

  /** The line not committed yet, with when it was spoken; null when there is none. */
  inFlight() {
    if (this.speaking) return { text: this.partialText, start: this.segStartAt, end: Date.now() };
    if (this.pendingText) return { text: this.pendingText, start: this.lastStartAt, end: this.pendingAt };
    return null;
  }

  /** Captions can run the smaller model; finals get the accurate one. */
  modelFor(kind) {
    if (kind === 'partial' && this.cfg.partialModelPath) return this.cfg.partialModelPath;
    return this.modelPath;
  }

  check() {
    if (this.qwen) return this.qwen.check();
    if (this.ear) return this.ear.check();
    if (!fs.existsSync(this.cfg.bin)) {
      return process.platform === 'darwin'
        ? `whisper.cpp CLI not found at "${this.cfg.bin}". Run: brew install whisper-cpp`
        : `whisper.cpp CLI not found at "${this.cfg.bin}". Reinstall StackyAI, or set cloudyvoice.bin in config.json to whisper-cli.exe.`;
    }
    if (!fs.existsSync(this.modelPath)) {
      return process.platform === 'darwin'
        ? `CloudyVoice model missing: ${this.modelPath}\nRun: npm run get-model (or download ggml-base.en.bin from huggingface.co/ggerganov/whisper.cpp)`
        : `CloudyVoice model missing: ${this.modelPath}\nRun: npm run get-model to download ggml-base.en.bin.`;
    }
    if (this.cfg.partialModelPath && !fs.existsSync(this.cfg.partialModelPath)) {
      return `CloudyVoice caption model missing: ${this.cfg.partialModelPath}`;
    }
    return null;
  }

  start() {
    const problem = this.check();
    if (problem) {
      this.emit('error', problem);
      return false;
    }
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.running = true;
    this.reset();
    // Load the selected model once, now, rather than on the first question.
    this.ear?.warm();
    this.qwen?.warm();
    this.emit('status', 'listening');
    return true;
  }

  stop() {
    this.running = false;
    this.reset();
    this.emit('status', 'idle');
  }

  /** Release the helper process (app quit). */
  shutdown() {
    this.stop();
    this.qwen?.shutdown();
    this.ear?.shutdown();
  }

  reset() {
    this._epoch += 1;
    this._session += 1;
    if (this.qwenStreamId) this.qwen?.cancelStream(this.qwenStreamId);
    this.qwenStreamId = null;
    this.seg = [];
    this.segMs = 0;
    this.silenceMs = 0;
    this.speaking = false;
    this.partialText = '';
    this.pendingText = '';
    this.pendingAt = 0;
    this.finalQueue = [];
    this.openFinals = 0;
    this.early = null;
    this.hot = 0;
    this.carry = new Int16Array(0);
    this.lastPartialAt = 0;
    this.partialAt = 0;
    this.segStartAt = 0;
    this.finalizing = false;
    this.pre = [];
    this.preMsAdded = 0;
    this.lastFinal = { text: '', at: 0 };
  }

  /** Clear the session without stopping the recogniser (⌘⇧R). */
  clear() {
    this.reset();
    this.emit('cleared');
  }

  /** Start Qwen's live sliding-window stream for this utterance. */
  beginQwenStream() {
    if (!this.qwen) return;
    const id = `${this.speaker}-${this.utteranceId + 1}-${Date.now()}`;
    this.qwenStreamId = id;
    const epoch = this._epoch;
    this.qwen.startStream(id, this.cfg.qwenLanguage || 'auto', (text) => {
      if (epoch !== this._epoch || !this.running || this.qwenStreamId !== id) return;
      if (this.early?.text) return; // the accurate decode already covers this audio
      const clean = cleanup(text);
      if (!clean || clean === this.partialText) return;
      this.partialText = clean;
      this.partialAt = Date.now();
      this.emit('partial', clean, { speaker: this.speaker });
    }, this.cfg.qwenContext);
  }

  /** Feed 16 kHz mono Int16 PCM, in chunks of any size. */
  push(chunk) {
    if (!this.running) return;
    const data = this.carry.length ? concatInt16([this.carry, chunk]) : chunk;
    let at = 0;
    for (; at + FRAME_SAMPLES <= data.length; at += FRAME_SAMPLES) {
      this.pushFrame(data.slice(at, at + FRAME_SAMPLES));
    }
    this.carry = data.slice(at);
  }

  /**
   * Track the room noise as the quietest smoothed level of the last 3 s. It
   * keeps adapting during speech, because words have gaps. A floor that froze
   * while "speaking" never recovered once steady noise crossed the threshold.
   */
  trackFloor(level) {
    this.level += (level - this.level) * 0.3;
    if (this.framesHeard < 10) {
      this.framesHeard += 1; // still ramping up from zero
      return;
    }
    this.levels.push(this.level);
    if (this.levels.length > FLOOR_WINDOW_FRAMES) this.levels.shift();
    if (this.levels.length < 5) return;
    this.floor = Math.min(0.05, Math.max(0.001, Math.min(...this.levels)));
  }

  pushFrame(frame) {
    const level = rms(frame);
    this.trackFloor(level);
    const threshold = Math.max(0.01, this.floor * 2.2);

    if (!this.speaking) {
      this.pre.push(frame);
      this.hot = level > threshold ? this.hot + 1 : 0;
      if (this.hot >= 2) this.beginUtterance();
      else if (this.pre.length > Math.ceil((this.cfg.preRollMs ?? 200) / FRAME_MS) + 2) this.pre.shift();
      return;
    }

    this.seg.push(frame);
    this.qwen?.pushStream(this.qwenStreamId, frame);
    // Softer to continue than to start: word endings are quiet.
    if (level > threshold * 0.7) {
      this.silenceMs = 0;
      this.segMs += FRAME_MS;
      this.early = null; // they were not finished after all
    } else {
      this.silenceMs += FRAME_MS;
    }
    this.advance();
  }

  /** Open an utterance with the buffered pre-roll, which ends in the loud frames. */
  beginUtterance() {
    this.seg = this.pre;
    this.pre = [];
    this.preMsAdded = (this.seg.length - this.hot) * FRAME_MS;
    this.segMs = this.seg.length * FRAME_MS;
    this.hot = 0;
    this.openSegment();
  }

  openSegment() {
    this.speaking = true;
    this.continued = false;
    this.silenceMs = 0;
    this.early = null;
    this.segStartAt = Date.now() - this.seg.length * FRAME_MS;
    // A new utterance makes the previous pending text stale.
    this.pendingText = '';
    this.pendingAt = 0;
    this.emit('speech');
    this.beginQwenStream();
    for (const frame of this.seg) this.qwen?.pushStream(this.qwenStreamId, frame);
  }

  /** Decide, once per frame, whether to caption, decode early or close. */
  advance() {
    const staged = Boolean(this.ear || this.qwen);
    if (staged && !this.early && this.silenceMs >= (this.cfg.earlyDecodeMs ?? 200) && this.isSpeech()) {
      this.decodeEarly();
    }
    if (this.silenceMs >= this.silenceTarget()) {
      this.finalize();
      return;
    }
    const maxSegment = this.qwen ? (this.cfg.qwenMaxSegmentMs ?? 20000) : (this.cfg.maxSegmentMs ?? 28000);
    if (this.seg.length * FRAME_MS >= maxSegment) {
      this.splitLongUtterance();
      return;
    }
    const now = Date.now();
    if (
      !this.qwen &&
      !this.busy &&
      !this.finalQueue.length &&
      // Do not start a caption once the utterance is clearly ending: the
      // accurate decode is about to run on the same audio.
      this.silenceMs < 100 &&
      now - this.lastPartialAt >= this.cfg.partialEveryMs
    ) {
      this.lastPartialAt = now;
      this.emitPartial();
    }
  }

  /** Loud for long enough to be a word; shorter is a door or a key press. */
  isSpeech() {
    // What follows a cut in over-long speech is the same sentence: keep any word.
    const least = this.continued ? FRAME_MS * 2 : this.cfg.minSpeechMs ?? 250;
    return this.segMs - this.preMsAdded >= least;
  }

  /** Pause length that closes the utterance, given what was said so far. */
  silenceTarget() {
    const base = this.qwen ? (this.cfg.qwenSilenceMs ?? 300) : (this.cfg.silenceMs ?? 300);
    if (!this.early) return base;
    const open = Math.max(base, this.cfg.openSilenceMs ?? 1000);
    if (this.early.text === null) return open; // still decoding
    const kind = completeness(this.early.text);
    if (kind === 'open') return open;
    return kind === 'done' || !this.early.text ? base : Math.max(base, this.cfg.unsureSilenceMs ?? 500);
  }

  /** The utterance so far, with all but a short tail of the current pause removed. */
  utteranceAudio() {
    const drop = Math.max(0, Math.floor((this.silenceMs - TAIL_MS) / FRAME_MS));
    return concatInt16(this.seg.slice(0, Math.max(1, this.seg.length - drop)));
  }

  decodeEarly() {
    const early = { text: null, promise: null };
    this.early = early;
    early.promise = this.transcribe(this.utteranceAudio(), 'final').then((text) => {
      early.text = text;
      // Superseded by more speech, or already committed.
      if (this.early !== early || !text || !this.running) return text;
      this.earlySeen += 1;
      if (text !== this.partialText) {
        this.partialText = text;
        this.partialAt = Date.now();
        this.emit('partial', text, { speaker: this.speaker });
      }
      return text;
    });
  }

  /** Cut over-long speech at its quietest recent moment, not in mid-word. */
  splitLongUtterance() {
    const levels = this.seg.map(rms);
    const loud = Math.max(0.01, this.floor * 2.2) * 0.7;
    const from = Math.max(1, this.seg.length - 3000 / FRAME_MS);
    let cut = this.seg.length;
    let quietest = Infinity;
    for (let i = from; i + 5 <= this.seg.length; i++) {
      const level = levels[i] + levels[i + 1] + levels[i + 2] + levels[i + 3] + levels[i + 4];
      if (level < quietest) [quietest, cut] = [level, i + 2];
    }
    const rest = this.seg.splice(cut);
    this.silenceMs = 0;
    this.early = null;
    this.finalize();
    this.seg = rest;
    this.segMs = levels.slice(cut).filter((level) => level > loud).length * FRAME_MS;
    const pause = levels.slice(cut).reverse().findIndex((level) => level > loud);
    const pendingText = this.pendingText;
    this.openSegment();
    this.continued = true;
    this.silenceMs = (pause < 0 ? rest.length : pause) * FRAME_MS;
    this.pendingText = pendingText; // same speaker, same breath: still the newest text
    this.pendingAt = Date.now();
  }

  emitPartial() {
    if (this.qwen) return Promise.resolve(this.partialText);
    const epoch = this._epoch;
    const earlySeen = this.earlySeen;
    const audio = tail(this.seg, Math.round((this.cfg.partialTailMs / 1000) * SAMPLE_RATE));
    if (audio.length < SAMPLE_RATE * 0.3) return Promise.resolve(this.partialText);
    return this.transcribe(audio, 'partial').then((text) => {
      // The utterance may have closed while this decode was running.
      if (epoch !== this._epoch || !text || !this.running) return this.partialText || '';
      // Or an accurate decode of more audio may have landed first.
      if (earlySeen !== this.earlySeen) return this.partialText;
      // Ignore a caption that only repeats the previous one.
      if (text === this.partialText) return this.partialText;
      this.partialText = text;
      this.partialAt = Date.now();
      this.emit('partial', text, { speaker: this.speaker });
      return text;
    });
  }

  /**
   * Force a fresh live transcript for ⌘J. Bark waits at most briefly for a
   * decode already in flight, then requests one now. Qwen's stream is already
   * live; this waits up to timeoutMs for the audio it has received to land.
   */
  async flushLive(timeoutMs = 250) {
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    if (!this.running || !this.speaking) return this.partialText || '';
    // The accurate decode of everything said so far is done or on its way.
    if (this.early) {
      await Promise.race([this.early.promise, delay(timeoutMs)]);
      return this.partialText || this.pendingText || '';
    }
    if (this.qwen) {
      if (this.qwenStreamId) await this.qwen.syncStream(this.qwenStreamId, timeoutMs);
      return this.partialText || '';
    }

    const started = Date.now();
    const wasBusy = this.busy;
    while (this.busy && Date.now() - started < timeoutMs) await delay(20);
    // A partial already running will update partialText when it lands; do not
    // spend a second decode on top of it.
    if (wasBusy) return this.partialText || '';
    if (!this.speaking || this.busy || this.finalQueue.length) return this.partialText || '';
    this.lastPartialAt = Date.now();
    const pending = this.emitPartial();
    await Promise.race([pending, delay(Math.max(40, timeoutMs - (Date.now() - started)))]);
    return this.partialText || '';
  }

  finalize() {
    const wasSpeaking = this.speaking;
    const isSpeech = this.isSpeech();
    const speechEndAt = Date.now() - this.silenceMs;
    const speechStartAt = this.segStartAt || speechEndAt - this.segMs;
    const utteranceId = this.utteranceId + 1;
    const early = this.early;

    // Keep the caption text available through the decode window. ⌘J is pressed
    // exactly here, and an empty picker used to send it back to the last turn.
    this.pendingText = this.partialText;
    this.pendingAt = Date.now();
    this.lastStartAt = speechStartAt;
    this.utteranceId = utteranceId;

    const audio = this.utteranceAudio();
    const qwenStreamId = this.qwenStreamId;
    this.qwenStreamId = null;
    this._epoch += 1;
    // The pause that closed this utterance is the pre-roll of the next one.
    const keep = Math.min(this.silenceMs, this.cfg.preRollMs ?? 200) / FRAME_MS;
    this.pre = keep >= 1 ? this.seg.slice(-Math.floor(keep)) : [];
    this.seg = [];
    this.segMs = 0;
    this.silenceMs = 0;
    this.speaking = false;
    this.partialText = '';
    this.preMsAdded = 0;
    this.segStartAt = 0;
    this.early = null;

    if (!wasSpeaking) return;
    if (qwenStreamId) this.qwen?.cancelStream(qwenStreamId);

    if (!isSpeech) {
      this.emit('dropped', {
        reason: 'too-short',
        text: this.pendingText,
        utteranceId,
        speaker: this.speaker,
      });
      this.pendingText = '';
      this.pendingAt = 0;
      return;
    }

    this.enqueueFinal(audio, { utteranceId, speechStartAt, speechEndAt }, early?.promise);
  }

  /**
   * Helpers queue finals themselves, ahead of captions. whisper.cpp runs one
   * process at a time, so its finals wait here, each as its own utterance.
   */
  enqueueFinal(audio, meta = {}, decoded = null) {
    this.finalizing = true;
    if (this.busy && !this.ear && !this.qwen) {
      this.finalQueue.push({ audio, meta });
      return;
    }
    this.runFinal(audio, meta, decoded);
  }

  runFinal(audio, meta = {}, decoded = null) {
    const startedAt = Date.now();
    const session = this._session;
    this.openFinals += 1;
    this.finalizing = true;
    (decoded || this.transcribe(audio, 'final')).then((text) => {
      if (session !== this._session) {
        this.drain();
        return;
      }
      const now = Date.now();
      const decodeMs = now - startedAt;
      // Only a genuine duplicate decode is dropped. The old code compared
      // against every previous final for the whole session, so a repeated
      // question (or one after ⌘⇧R) disappeared.
      const duplicate = text && this.lastFinal.text === text && now - this.lastFinal.at < 1500;
      // The decode is over, even when it found no words. A newer utterance may
      // already be pending; its text stays readable.
      if (meta.utteranceId === undefined || meta.utteranceId === this.utteranceId) {
        this.pendingText = '';
        this.pendingAt = 0;
      }
      if (this.running && text && !duplicate) {
        this.lastFinal = { text, at: now };
        this.emit('final', text, { ...meta, speaker: this.speaker, decodeMs });
      }
      this.openFinals -= 1;
      this.finalizing = this.openFinals > 0 || this.finalQueue.length > 0;
      this.drain();
    });
  }

  /** A queued final must start even when the job that was holding the lock was a partial. */
  drain() {
    if (this.busy || !this.finalQueue.length) return;
    const next = this.finalQueue.shift();
    this.runFinal(next.audio, next.meta);
  }

  /** Bark and Qwen keep the model loaded: samples go straight over the pipe. */
  transcribeWithHelper(int16, kind) {
    const caption = kind === 'partial';
    if (caption) this.busy = true; // one caption in flight; finals never wait for it
    // Bark refuses clips under 300 ms, which the tail of a split can be.
    if (!this.qwen && int16.length < 4800) {
      const padded = new Int16Array(4800);
      padded.set(int16);
      int16 = padded;
    }
    const job = this.qwen
      ? this.qwen.transcribe(int16, this.cfg.qwenLanguage || 'auto', this.cfg.qwenContext)
      : this.ear.transcribe(int16, { captionOf: caption ? this.speaker : null });
    return job
      .then(cleanup, (err) => {
        if (!caption) this.emit('error', `${this.qwen ? 'CloudyQwen' : 'CloudyEar'} failed: ${err.message}`);
        return '';
      })
      .then((text) => {
        if (caption) this.busy = false;
        return text;
      });
  }

  transcribe(int16, kind) {
    // Qwen's live partials come from the streaming worker, not from
    // re-decodes. This path is only its final whole-utterance pass.
    if (this.qwen && kind === 'partial') return Promise.resolve('');
    if (this.ear || this.qwen) return this.transcribeWithHelper(int16, kind);
    const seq = ++this._seq;
    const id = `${this.speaker}-${kind}-${Date.now()}-${seq}`;
    const wav = path.join(this.tmpDir, `${id}.wav`);
    const outBase = path.join(this.tmpDir, id);

    try {
      writeWav(wav, int16, SAMPLE_RATE);
    } catch (err) {
      this.emit('error', `CloudyVoice could not write audio: ${err.message}`);
      return Promise.resolve('');
    }

    this.busy = true;

    const finish = (text) => {
      this.busy = false;
      fs.rm(wav, { force: true }, () => {});
      // Finals release their lock in runFinal, after emitting; draining here
      // would start the next final before this one has cleared `finalizing`.
      if (kind !== 'final') this.drain();
      return text;
    };

    const model = this.modelFor(kind);
    const args = [
      '-m', model,
      '-f', wav,
      '-l', this.cfg.language || 'en',
      '-t', String(this.cfg.threads || 4),
      '-nt',   // no timestamps
      '-np',   // no prints except results
      '-sns',  // suppress non-speech tokens like [music], (applause)
      '-otxt', // write <outBase>.txt
      '-of', outBase,
    ];

    // A domain prompt biases decoding toward the words interviews actually use.
    if (this.cfg.initialPrompt) args.push('--prompt', this.cfg.initialPrompt);

    // Finals get the full beam; live captions stay greedy so they never queue
    // behind a slower decode than the speech itself.
    if (kind === 'final') args.push('-bs', String(this.cfg.beamSize || 5));

    return new Promise((resolve) => {
      let stderr = '';
      let settled = false;
      const child = spawn(this.cfg.bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });

      const done = (text) => {
        if (settled) return; // 'error' and 'close' can both fire
        settled = true;
        fs.rm(`${outBase}.txt`, { force: true }, () => {});
        resolve(finish(text));
      };

      child.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      child.on('error', (err) => {
        this.emit('error', `CloudyVoice could not start whisper-cli: ${err.message}`);
        done('');
      });
      child.on('close', (code) => {
        if (code !== 0) {
          const hint = /metal|ggml|model/i.test(stderr) ? stderr.trim().slice(0, 300) : `exit ${code}`;
          if (kind === 'final') this.emit('error', `CloudyVoice failed (${hint})`);
          return done('');
        }
        fs.readFile(`${outBase}.txt`, 'utf8', (err, text) => {
          if (err) return done('');
          done(cleanup(text));
        });
      });
    });
  }
}

module.exports = { CloudyVoice, SAMPLE_RATE, completeness };
