'use strict';

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');

const models = require('./models');

// Keep at most ~15 s of unprocessed audio per stream; older audio is already
// reflected in the live text and is not worth delaying the final over.
const MAX_PENDING_BYTES = 15 * 16000 * 2;

/**
 * CloudyQwen — long-lived child process running Qwen3-ASR 0.6B (8-bit MLX)
 * through the mlx-qwen3-asr Python runtime.
 *
 * Finals: one whole-utterance request (most accurate), served before live audio.
 * Live text: per-source streaming sessions fed 16 kHz Int16 PCM; the worker
 * re-decodes a sliding window and emits partials. Audio is coalesced so a
 * slow decode never leaves a backlog of stale chunks.
 *
 * Events: 'loading', 'ready', 'error' (message)
 */
class CloudyQwen extends EventEmitter {
  constructor({ python, worker, modelPath } = {}) {
    super();
    this.python = python || '';
    this.worker = worker || '';
    this.modelPath = modelPath || '';
    this.child = null;
    this.ready = false;
    this.starting = null;
    this.pending = new Map();
    this.streams = new Map();
    this.nextId = 1;
    this.stderrTail = '';
    this.startTimeoutMs = 5 * 60 * 1000;
    this.transcribeTimeoutMs = 120000;
  }

  check() {
    if (!this.python || !fs.existsSync(this.python)) {
      return 'Qwen runtime not found. Run: npm run setup:qwen';
    }
    if (!this.worker || !fs.existsSync(this.worker)) {
      return 'Qwen worker script is missing from this build.';
    }
    if (!models.qwenModelReady(this.modelPath)) {
      return `Qwen3-ASR model missing at ${this.modelPath}. Run: npm run setup:qwen`;
    }
    return null;
  }

  write(message) {
    if (!this.child) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  start() {
    if (this.ready && this.child) return Promise.resolve();
    if (this.starting) return this.starting;

    const problem = this.check();
    if (problem) return Promise.reject(new Error(problem));

    this.starting = new Promise((resolve, reject) => {
      const child = spawn(this.python, [this.worker, '--model', this.modelPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONUNBUFFERED: '1', TOKENIZERS_PARALLELISM: 'false' },
      });
      this.child = child;

      let settled = false;
      let buffer = '';
      const timer = setTimeout(
        () => fail(new Error('Qwen speech model did not load in 5 minutes')),
        this.startTimeoutMs
      );

      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.starting = null;
        this.ready = false;
        reject(error);
      };

      const succeed = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.starting = null;
        this.ready = true;
        resolve();
      };

      child.on('error', (err) => {
        this.emit('error', `Qwen helper could not start: ${err.message}`);
        fail(err);
      });

      child.stdin.on('error', () => {});

      child.stderr.on('data', (chunk) => {
        this.stderrTail = (this.stderrTail + chunk.toString()).slice(-4000);
      });

      child.stdout.on('data', (chunk) => {
        buffer += chunk.toString();
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index).trim();
          buffer = buffer.slice(index + 1);
          if (!line.startsWith('{')) continue;
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          this.onMessage(message, { succeed, fail });
        }
      });

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        this.child = null;
        this.ready = false;
        this.starting = null;

        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error('Qwen speech helper stopped'));
        }
        this.pending.clear();
        this.failStreams('Qwen speech helper stopped');

        const tail = this.stderrTail.trim().split('\n').slice(-2).join(' ').slice(-300);
        const reason = `${signal || code}${tail ? `: ${tail}` : ''}`;
        if (!settled) fail(new Error(`Qwen speech helper exited (${reason})`));
        else this.emit('error', `Qwen speech helper exited (${reason})`);
      });
    });

    return this.starting;
  }

  failStreams(reason) {
    for (const stream of this.streams.values()) {
      if (stream.endTimer) clearTimeout(stream.endTimer);
      stream.endResolve?.(stream.text || '');
    }
    this.streams.clear();
  }

  onMessage(message, { succeed, fail }) {
    if (message.event === 'loading') {
      this.emit('loading');
      return;
    }
    if (message.event === 'ready') {
      this.emit('ready');
      succeed();
      return;
    }
    if (message.event === 'error') {
      const text = message.error || 'Qwen speech model failed to load';
      this.emit('error', text);
      fail(new Error(text));
      return;
    }

    const stream = message.event ? this.streams.get(String(message.id)) : null;
    if (message.event === 'stream_ack') {
      if (!stream) return;
      stream.inFlight = false;
      if (stream.closing) {
        if (stream.endInner) stream.endInner();
      } else {
        this.flushStream(stream);
      }
      return;
    }
    if (message.event === 'partial') {
      if (!stream || stream.closing) return;
      const text = String(message.text || '').trim();
      if (!text || text === stream.text) return;
      stream.text = text;
      stream.onPartial?.(text);
      return;
    }
    if (message.event === 'stream_final') {
      if (!stream) return;
      if (stream.endTimer) clearTimeout(stream.endTimer);
      stream.finishing = false;
      stream.endResolve?.(String(message.text || stream.text || ''));
      this.streams.delete(stream.id);
      return;
    }
    if (message.event === 'stream_error') {
      if (stream) {
        // A broken partial stream must not kill the final transcribe path.
        stream.text = stream.text || '';
      }
      return;
    }

    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(String(message.text || ''));
  }

  // ------------------------------------------------------------ live streams
  startStream(id, language = 'auto', onPartial = null, context = '') {
    const key = String(id);
    const previous = this.streams.get(key);
    if (previous) {
      if (previous.endTimer) clearTimeout(previous.endTimer);
      previous.endResolve?.(previous.text || '');
    }

    let endResolve = () => {};
    const endPromise = new Promise((resolve) => {
      endResolve = resolve;
    });
    const stream = {
      id: key,
      language,
      onPartial,
      text: '',
      pending: Buffer.alloc(0),
      inFlight: false,
      started: false,
      closing: false,
      endedSent: false,
      finishing: false,
      endInner: null,
      endResolve,
      endPromise,
      endTimer: null,
    };
    this.streams.set(key, stream);

    this.start()
      .then(() => {
        if (this.streams.get(key) !== stream) return;
        stream.started = true;
        this.write({ type: 'stream_start', id: key, language, context });
        if (stream.closing) {
          if (stream.endInner) stream.endInner();
        } else {
          this.flushStream(stream);
        }
      })
      .catch(() => {
        if (this.streams.get(key) !== stream) return;
        if (stream.endTimer) clearTimeout(stream.endTimer);
        stream.endResolve(stream.text || '');
        this.streams.delete(key);
      });

    return stream;
  }

  flushStream(stream) {
    if (!stream.started || stream.inFlight || stream.closing || !stream.pending.length) return;
    const pcm = stream.pending;
    stream.pending = Buffer.alloc(0);
    stream.inFlight = true;
    if (!this.write({ type: 'stream_audio', id: stream.id, pcm: pcm.toString('base64') })) {
      stream.inFlight = false;
    }
  }

  /** Feed one Int16Array chunk of 16 kHz mono audio to an active stream. */
  pushStream(id, chunk) {
    const stream = this.streams.get(String(id));
    if (!stream || stream.closing) return;
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    stream.pending = stream.pending.length
      ? Buffer.concat([stream.pending, bytes])
      : Buffer.from(bytes);
    if (stream.pending.length > MAX_PENDING_BYTES) {
      stream.pending = stream.pending.subarray(stream.pending.length - MAX_PENDING_BYTES);
    }
    this.flushStream(stream);
  }

  /** Close the live stream and resolve with its last text once the worker drains it. */
  endStream(id) {
    const stream = this.streams.get(String(id));
    if (!stream) return Promise.resolve('');
    if (stream.closing) return stream.endPromise;
    stream.closing = true;
    // Drop unsent audio: the offline final decodes the complete utterance.
    stream.pending = Buffer.alloc(0);

    stream.endInner = () => {
      if (stream.endedSent) return;
      stream.endedSent = true;
      stream.finishing = true;
      stream.inFlight = false;
      this.write({ type: 'stream_end', id: stream.id });
      stream.endTimer = setTimeout(() => {
        stream.endResolve?.(stream.text || '');
        if (this.streams.get(stream.id) === stream) this.streams.delete(stream.id);
      }, 4000);
    };

    if (!stream.started) {
      // start() will send stream_end as soon as it is ready.
      stream.endTimer = setTimeout(() => {
        stream.endResolve?.(stream.text || '');
        if (this.streams.get(stream.id) === stream) this.streams.delete(stream.id);
      }, 6000);
    } else if (!stream.inFlight) {
      stream.endInner();
    }
    return stream.endPromise;
  }

  /** Drop a live stream without its last decode; the final covers that audio. */
  cancelStream(id) {
    const stream = this.streams.get(String(id));
    if (!stream) return;
    if (stream.endTimer) clearTimeout(stream.endTimer);
    this.streams.delete(stream.id);
    stream.endResolve?.(stream.text || '');
    if (stream.started) this.write({ type: 'stream_cancel', id: stream.id });
  }

  /** Wait briefly for already-sent audio to be reflected in the live text. */
  syncStream(id, timeoutMs = 250) {
    const stream = this.streams.get(String(id));
    if (!stream) return Promise.resolve('');
    if (!stream.inFlight && !stream.pending.length) return Promise.resolve(stream.text || '');
    const started = Date.now();
    return new Promise((resolve) => {
      const poll = setInterval(() => {
        const current = this.streams.get(String(id));
        if (!current || (!current.inFlight && (!current.pending.length || current.closing))) {
          clearInterval(poll);
          resolve(current?.text || '');
        } else if (Date.now() - started >= timeoutMs) {
          clearInterval(poll);
          resolve(current.text || '');
        }
      }, 20);
    });
  }

  // ---------------------------------------------------------- offline finals
  async transcribe(int16, language = 'auto', context = '') {
    await this.start();
    if (!this.child) throw new Error('Qwen speech helper is not running');

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Qwen transcription timed out'));
      }, this.transcribeTimeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      const pcm = Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength).toString('base64');
      this.write({ id, pcm, language, context });
    });
  }

  warm() {
    this.start().catch(() => {});
  }

  shutdown() {
    for (const stream of this.streams.values()) {
      if (stream.endTimer) clearTimeout(stream.endTimer);
      stream.endResolve?.(stream.text || '');
    }
    this.streams.clear();
    if (this.child) {
      try {
        this.child.stdin.end();
        this.child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    }
    this.child = null;
    this.ready = false;
  }
}

module.exports = { CloudyQwen };
