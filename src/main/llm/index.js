'use strict';

const deepseek = require('./deepseek');
const opencodego = require('./opencodego');
const commandcodeapi = require('./commandcodeapi');
const cli = require('./cli');
const config = require('../config');

// Single entry point for every backend. Cancels any in-flight request before
// starting a new one, because a stale answer in a live call is worse than none.

// Models measured to actually read a screenshot on each provider. A text-only
// model still answers politely when handed an image — it just makes up what is
// on screen, which is worse than an error.
const VISION_MODELS = {
  'commandcode-api': 'google/gemini-3.8-flash',
  'opencode-go': 'gemini-4-argon',
  // deepseek: text-only, no vision endpoint.
};

function resolveVisionModel(cfg) {
  const explicit = String(cfg.visionModel || '').trim();
  return explicit || VISION_MODELS[cfg.provider] || '';
}

const PRECONNECT_EVERY_MS = 20000;

/**
 * fetch drops an idle connection after about 4 s, which is shorter than most
 * gaps between questions. Node offers no public switch without the undici
 * package, so replace the dispatcher it registers globally; if that ever
 * moves, connections just go back to the short default.
 */
async function keepConnectionsOpen() {
  try {
    await fetch('data:,'); // the dispatcher only exists after a first call
    // Electron's Node uses the first name, newer ones the second.
    const key = [1, 2].map((n) => Symbol.for(`undici.globalDispatcher.${n}`)).find((k) => globalThis[k]?.constructor.name === 'Agent');
    globalThis[key] = new globalThis[key].constructor({ keepAliveTimeout: 60000 });
  } catch {
    // Slower first token after a pause, nothing else.
  }
}
const ready = keepConnectionsOpen();

class AnswerEngine {
  constructor({ onDelta, onDone, onError }) {
    this.onDelta = onDelta;
    this.onDone = onDone;
    this.onError = onError;
    this.controller = null;
    this.seq = 0;
    this.contactAt = 0; // last time the provider was contacted
  }

  cancel() {
    this.controller?.abort();
    this.controller = null;
  }

  get busy() {
    return this.controller !== null;
  }

  /**
   * Pay the connection setup before the first real question: DNS, TLS, and the
   * provider's session routing all happen here instead of inside a live answer.
   */
  warm() {
    const cfg = config.load();
    const noop = () => {};
    const run =
      cfg.provider === 'opencode-go'
        ? () => opencodego.complete({ cfg: cfg.opencodeGo, system: 'Reply with one word.', user: 'hi', onDelta: noop, maxTokens: 1 })
        : cfg.provider === 'commandcode-api'
          ? () => commandcodeapi.complete({ cfg: cfg.commandCodeApi, system: 'Reply with one word.', user: 'hi', onDelta: noop, maxTokens: 1 })
          : cfg.provider === 'deepseek'
            ? () => deepseek.complete({ cfg: cfg.deepseek, system: 'Reply with one word.', user: 'hi', onDelta: noop, maxTokens: 1 })
            : null;
    if (!run) return;
    run().catch(() => {});
  }

  /**
   * Reopen the provider connection while someone is still speaking. After a
   * quiet minute the first request took about 0.4 s longer than a warm one.
   * Only the model list is requested: nothing from the call is sent.
   */
  preconnect() {
    const cfg = config.load();
    const section = { 'opencode-go': cfg.opencodeGo, 'commandcode-api': cfg.commandCodeApi, deepseek: cfg.deepseek }[cfg.provider];
    if (!section?.apiKey || !section.baseUrl || Date.now() - this.contactAt < PRECONNECT_EVERY_MS) return;
    this.contactAt = Date.now();
    ready
      .then(() => fetch(`${section.baseUrl.replace(/\/+$/, '')}/models`, { headers: { Authorization: `Bearer ${section.apiKey}` } }))
      .then((res) => res.arrayBuffer()) // drain it, or the connection cannot be reused
      .catch(() => {});
  }

  callProvider(provider, modelOverride, { system, user, images, signal, onDelta }) {
    const cfg = config.load();
    if (provider === 'deepseek') {
      const section = modelOverride ? { ...cfg.deepseek, model: modelOverride } : cfg.deepseek;
      return deepseek.complete({ cfg: section, system, user, images, signal, onDelta });
    }
    if (provider === 'opencode-go') {
      const section = modelOverride ? { ...cfg.opencodeGo, model: modelOverride } : cfg.opencodeGo;
      return opencodego.complete({ cfg: section, system, user, images, signal, onDelta });
    }
    if (provider === 'commandcode-api') {
      const section = modelOverride ? { ...cfg.commandCodeApi, model: modelOverride } : cfg.commandCodeApi;
      return commandcodeapi.complete({ cfg: section, system, user, images, signal, onDelta });
    }
    if (images?.length) {
      return Promise.reject(
        new Error('Screenshots need a vision provider.\nSwitch to opencode-go, commandcode-api, or deepseek in Settings and try again.')
      );
    }
    return cli.complete({ provider, cfg: cfg[provider] || {}, system, user, signal, onDelta });
  }

  async ask({ system, user, images = null }) {
    const cfg = config.load();
    const seq = this.seq + 1;
    this.cancel();
    this.seq = seq;
    this.contactAt = Date.now();

    // A screenshot only means something to a model that can see. Text-only
    // models answer from the prompt alone and invent screen content, so route
    // screenshot turns to the vision model instead of the configured one.
    const visionModel = images?.length ? resolveVisionModel(cfg) : '';
    if (images?.length && !visionModel) {
      this.onError?.(
        `No vision model for ${cfg.provider}.\nScreenshots need a model that can see images. Set one in Settings → Screenshot model, or switch provider.`
      );
      return '';
    }

    const main = new AbortController();
    this.controller = main;

    const attempts = [];
    let winner = null; // which attempt produced the first visible token

    const attempt = (provider, modelOverride) => {
      const own = new AbortController();
      attempts.push(own);
      const signal = AbortSignal.any ? AbortSignal.any([main.signal, own.signal]) : main.signal;

      const onDelta = (delta) => {
        if (seq !== this.seq) return;
        if (!winner) {
          winner = own;
          // First token wins: drop the slower request instead of paying for both.
          for (const other of attempts) if (other !== own) other.abort();
        }
        if (winner === own) this.onDelta?.(delta);
      };

      return this.callProvider(provider, modelOverride, { system, user, images, signal, onDelta })
        .then((r) => ({ own, text: r.text }))
        .catch((err) => ({ own, error: err }));
    };

    const hedge = cfg.hedge || {};
    const useHedge =
      !images?.length &&
      hedge.enabled &&
      (cfg.provider === 'opencode-go' || cfg.provider === 'commandcode-api' || cfg.provider === 'deepseek');

    const primary = attempt(cfg.provider, visionModel || null);
    const jobs = [primary];
    if (useHedge) {
      // Only fire the backup if the primary is slow to start, so the common case
      // costs one request rather than two.
      jobs.push(
        new Promise((resolve) => {
          let decided = false;
          const decide = () => {
            if (decided) return;
            decided = true;
            clearTimeout(timer);
            if (winner || seq !== this.seq) return resolve({ skipped: true });
            resolve(attempt(cfg.provider, hedge.model));
          };
          const timer = setTimeout(decide, hedge.delayMs ?? 700);
          // Finished or failed, the primary has nothing left to wait for.
          primary.then(decide);
        })
      );
    }

    const results = await Promise.all(jobs);
    if (seq !== this.seq) return '';

    const picked =
      (winner && results.find((r) => r.own === winner && !r.error)) ||
      results.find((r) => !r.error && !r.skipped) ||
      null;

    this.controller = null;

    if (!picked) {
      const failure = results.find((r) => r.error && r.error.name !== 'AbortError') || results.find((r) => r.error);
      const message = failure?.error?.name === 'AbortError' ? '' : failure?.error?.message || 'No provider responded';
      if (message && seq === this.seq) this.onError?.(message);
      return '';
    }

    if (seq === this.seq) this.onDone?.(picked.text);
    return picked.text;
  }
}

module.exports = { AnswerEngine };
