// ModelRouter: requested model first, then the fallback chain.
// Rate limits (429 / insufficient_quota / rate_limit_exceeded) put a model on a
// 60s cooldown and replay the SAME messages against the next model in the chain.

import {
  getProvider,
  parseModelId,
  isRateLimitError,
  isUnreachableError,
  isModelUnavailable,
  isAbortError,
  ProviderError,
  modelDisplayName,
} from './providers.js';

import { mockEnabled } from './config.js';

const COOLDOWN_MS = 60_000;

export class ModelRouter {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.cooldowns = new Map(); // modelId -> epoch ms when usable again
  }

  isCoolingDown(modelId) {
    const until = this.cooldowns.get(modelId) || 0;
    if (until <= Date.now()) {
      this.cooldowns.delete(modelId);
      return false;
    }
    return true;
  }

  cooldown(modelId) {
    this.cooldowns.set(modelId, Date.now() + COOLDOWN_MS);
  }

  formatSwitchMessage(from, to, reason) {
    return `**${modelDisplayName(from)}** (${reason}) → switched to **${modelDisplayName(to)}**. Context replayed, task resumed.`;
  }

  buildChain(requestedId, modelAvailability) {
    const config = this.getConfig() || {};
    const fallback = Array.isArray(config.fallbackChain) ? config.fallbackChain : [];
    const ordered = [requestedId, ...fallback.filter((id) => id && id !== requestedId)].filter(Boolean);

    const seen = new Set();
    const usable = [];
    for (const id of ordered) {
      if (seen.has(id)) continue;
      seen.add(id);
      const { provider } = parseModelId(id);
      const impl = getProvider(provider);
      if (!impl || !impl.available()) continue; // skip unavailable providers
      if (modelAvailability?.get(id) === false) continue; // exact model absent/offline
      if (this.isCoolingDown(id)) continue;
      usable.push(id);
    }
    return usable;
  }

  /**
   * @returns {Promise<{content, toolCalls, usage, modelId}>}
   */
  async complete({ modelId, modelAvailability, messages, tools, signal, onText, onSwitch, onReset, prepareMessages }) {
    const chain = this.buildChain(modelId, modelAvailability);
    if (!chain.length) {
      throw new ProviderError(
        mockEnabled() ? `No available model for "${modelId}". Set OPENROUTER_API_KEY, start Ollama, or pick mock/mock-coder.` : 'No AI model is connected. Sign in to your managed account or start a local Ollama model.',
      );
    }

    let lastError = null;
    let pendingSwitch = null;
    for (let i = 0; i < chain.length; i++) {
      const id = chain[i];
      const { provider, model } = parseModelId(id);
      const impl = getProvider(provider);
      let announced = i === 0;
      try {
        const attemptMessages = prepareMessages
          ? await prepareMessages(structuredClone(messages), id)
          : structuredClone(messages);
        const announce = () => {
          if (announced) return;
          announced = true;
          const transition = pendingSwitch;
          onSwitch?.(transition);
        };
        const attemptOnText = (delta) => { announce(); onText?.(delta); };
        const result = await impl.complete({ model, messages: attemptMessages, tools, signal, onText: attemptOnText });
        if (i > 0) announce();
        return { ...result, modelId: id };
      } catch (err) {
        if (isAbortError(err) || signal?.aborted) throw err;
        lastError = err;

        const rateLimited = isRateLimitError(err);
        const unreachable = isUnreachableError(err);
        const unavailable = isModelUnavailable(err);
        if (!rateLimited && !unreachable && !unavailable) throw err; // hard failure -> error frame

        if (rateLimited) this.cooldown(id);
        const next = chain[i + 1];
        if (!next) break;
        const reason = rateLimited
          ? 'Rate limited or out of quota'
          : unavailable ? 'Model unavailable' : `Provider unreachable (${provider})`;
        const from = announced ? id : (pendingSwitch?.from || id);
        const switchReason = announced ? reason : (pendingSwitch?.reason || reason);
        const transition = {
          from,
          to: next,
          reason: switchReason,
          message: this.formatSwitchMessage(from, next, switchReason),
        };
        onReset?.(transition);
        pendingSwitch = transition;
      }
    }

    throw lastError || new ProviderError('All models in the fallback chain failed.');
  }
}
