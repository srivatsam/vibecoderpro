// The agent loop: stream text, run tools, pause for approvals, continue.

import {
  TOOL_SCHEMAS,
  executeTool,
  needsApproval,
  permissionKind,
  buildPermissionDetail,
  truncate,
  shellName,
} from './tools.js';
import { makeTitle } from './sessions.js';
import { isAbortError } from './providers.js';
import { randomUUID } from 'node:crypto';
import { captureCheckpoint, finishCheckpoint } from './recovery.js';
import { listModels } from './models.js';
import { budgetMessages } from './context.js';
import { deploymentPromptContext, normalizeDeploymentProfile } from './deployment.js';

const MAX_ITERATIONS = 20;

class StoppedError extends Error {
  constructor() {
    super('Stopped by user');
    this.name = 'StoppedError';
  }
}

export function systemPrompt(workspace, projectName, { allowShell = true, deploymentProfile = null } = {}) {
  return [
    'You are VibeCoderPro, a concise coding agent working inside a single project folder.',
    projectName ? `Project: ${projectName}` : null,
    `Workspace root: ${workspace}`,
    deploymentProfile && (deploymentProfile.hosting !== 'none' || deploymentProfile.backend !== 'none')
      ? `Deployment preferences (project settings):\n${deploymentPromptContext(deploymentProfile)}\nKeep generated code and configuration compatible with these preferences. Keep credentials out of source and use environment-variable references. Deployment settings are guidance, not permission to upload files, create cloud resources, run database migrations, or change production. Use the user-reviewed Deploy flow for previews; ask for an explicit user action before other cloud changes.`
      : null,
    '',
    'Rules:',
    '- Use the tools to inspect the workspace before answering questions about it.',
    '- All paths are relative to the workspace root. Never touch anything outside it.',
    '- Prefer edit_file for existing files. Read the target first, paginate with offset or charOffset, and include its expectedHash. Use write_file for new files or deliberate complete replacements; the user may approve or reject.',
    allowShell
      ? `- The bash tool runs ${shellName()}. Use commands for that shell only when needed. It has host-machine access, requires explicit approval, and has a 30s timeout.`
      : '- Shell commands are unavailable in this runtime. Work using the provided file tools only.',
    // v10 — two sentences, deliberately. gemma4:cloud and friends get WORSE
    // with a paragraph here; this is the shortest form that still lands.
    '- After you create or change an HTML page, call check_page on that page.',
    '- Fix everything it reports before you say the work is done.',
    '- Keep replies short and direct. No preamble, no restating the question.',
    '- If a tool fails or is rejected, adjust your plan and explain briefly.',
  ].filter(Boolean).join('\n');
}

/**
 * A stopped turn can leave an assistant `tool_calls` message with no matching
 * tool results. Strict OpenAI-compatible providers reject that on the next
 * request, so fill the gaps with a synthetic result.
 */
export function repairHistory(history) {
  const out = [];
  for (let i = 0; i < history.length; i++) {
    const msg = history[i];
    out.push(msg);
    if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) continue;

    const answered = new Set();
    let j = i + 1;
    while (j < history.length && history[j].role === 'tool') {
      answered.add(history[j].tool_call_id);
      out.push(history[j]);
      j++;
    }
    for (const tc of msg.tool_calls) {
      if (answered.has(tc.id)) continue;
      out.push({ role: 'tool', tool_call_id: tc.id, name: tc.function?.name, content: 'Interrupted by user.' });
    }
    i = j - 1;
  }
  return out;
}

export class AgentRun {
  /**
   * @param {object} o
   * @param {object} o.session   session record from SessionStore
   * @param {object} o.store     SessionStore
   * @param {object} o.router    ModelRouter
   * @param {() => object} o.getConfig
   * @param {(frame: object) => void} o.emit   sends a frame to clients (sessionId added here)
   * @param {string} o.modelId
   * @param {string} o.text      user message
   * @param {string} o.workspace this SESSION's project root, captured at turn start.
   *   Every path in the turn resolves against it, so switching the active
   *   project mid-turn can never redirect a read or a write.
   * @param {string} [o.projectName]
   */
  constructor({ session, store, router, getConfig, emit, modelId, text, workspace, projectName, projectId, checkPage, recoveryDataDir, allowedTools, deploymentProfile }) {
    this.session = session;
    this.recoveryDataDir = recoveryDataDir;
    this.turnId = randomUUID();
    this.projectId = projectId || '';
    // v10: the WS round-trip that borrows the user's browser as a test harness.
    // Injected so the agent loop stays testable without a socket.
    this.checkPage = typeof checkPage === 'function' ? checkPage : null;
    this.toolSchemas = Array.isArray(allowedTools)
      ? TOOL_SCHEMAS.filter(tool => allowedTools.includes(tool.function.name))
      : TOOL_SCHEMAS;
    this.allowedTools = new Set(this.toolSchemas.map(tool => tool.function.name));
    this.store = store;
    this.router = router;
    this.getConfig = getConfig;
    this.workspace = workspace || process.cwd();
    this.projectName = projectName || '';
    // Capture the session's project settings at turn start. Switching projects
    // or changing deployment settings cannot redirect a running turn.
    this.deploymentProfile = deploymentProfile ? normalizeDeploymentProfile(deploymentProfile) : null;
    this.emitRaw = emit;
    this.modelId = modelId || 'mock/mock-coder';
    this.text = text;
    this.controller = new AbortController();
    this.pending = new Map(); // callId -> {resolve, reject}
    this.stopped = false;
    // v8: "Approve all in this turn". Server-side so a browser reload cannot
    // lose it; cleared when this turn goes idle and on stop().
    this.approveAllTurn = false;
  }

  emit(frame) {
    this.emitRaw({ sessionId: this.session.id, ...frame });
  }

  /**
   * @param {string} callId
   * @param {boolean} approved
   * @param {string} [scope] "turn" ⇒ also stop asking for the rest of this turn.
   */
  approve(callId, approved, scope) {
    const waiter = this.pending.get(callId);
    if (!waiter) return false;
    if (approved && scope === 'turn') this.setApprovalScope(true);
    this.pending.delete(callId);
    waiter.resolve(!!approved);
    return true;
  }

  /** Broadcast the per-turn approval scope only when it actually changes. */
  setApprovalScope(on) {
    const next = !!on;
    if (this.approveAllTurn === next) return;
    this.approveAllTurn = next;
    this.emit({ type: 'approval_scope', active: next });
  }

  /** Frame a reconnecting client needs to redraw the turn it walked back into. */
  stateFrames() {
    return [
      { type: 'status', sessionId: this.session.id, state: 'working', model: this.modelId },
      { type: 'approval_scope', sessionId: this.session.id, active: this.approveAllTurn },
    ];
  }

  /**
   * Approve everything currently waiting for a click — used when the user flips
   * approval mode away from "ask" mid-turn, which used to strand the open card
   * forever (v8, bug 2). Clients get a `permission_resolved` per card.
   */
  autoResolvePending(reason = 'auto') {
    const ids = [...this.pending.keys()];
    let resolved = 0;
    for (const callId of ids) {
      const waiter = this.pending.get(callId);
      if (needsApproval(waiter.name, 'auto')) continue;
      this.pending.delete(callId);
      this.emit({ type: 'permission_resolved', callId, approved: true, reason });
      waiter.resolve(true);
      resolved++;
    }
    return resolved;
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.setApprovalScope(false);
    for (const waiter of this.pending.values()) waiter.reject(new StoppedError());
    this.pending.clear();
    this.controller.abort();
  }

  waitForApproval(callId, name) {
    return new Promise((resolve, reject) => {
      if (this.stopped) return reject(new StoppedError());
      this.pending.set(callId, { resolve, reject, name });
    });
  }

  emitUsage() {
    const u = this.session.usage;
    this.emit({ type: 'usage', tokensIn: u.tokensIn, tokensOut: u.tokensOut, switches: u.switches });
  }

  async run() {
    const session = this.session;
    const config = this.getConfig();

    session.history = repairHistory(session.history);
    session.messages.push({ role: 'user', content: this.text });
    session.history.push({ role: 'user', content: this.text });
    if (!session.title || session.title === 'New session') session.title = makeTitle(this.text);
    await this.store.save(session);

    this.emit({ type: 'status', state: 'working', model: this.modelId });

    try {
      const models = await listModels();
      const modelLimits = new Map(models.map(m => [m.id, m.contextLength]));
      const modelAvailability = new Map(models.map(m => [m.id, m.available !== false]));
      for (let iteration = 0; iteration < MAX_ITERATIONS; iteration++) {
        if (this.stopped) break;

        const messages = [
          { role: 'system', content: systemPrompt(this.workspace, this.projectName, { allowShell: this.allowedTools.has('bash'), deploymentProfile: this.deploymentProfile }) },
          ...session.history,
        ];
        let sawText = false;

        const result = await this.router.complete({
          modelId: this.modelId,
          modelAvailability,
          messages,
          tools: this.toolSchemas,
          prepareMessages: (input, modelId) => budgetMessages(input, this.toolSchemas, modelLimits.get(modelId)),
          onReset: () => { sawText = false; this.emit({ type: 'text_reset' }); },
          signal: this.controller.signal,
          onText: (delta) => {
            sawText = true;
            this.emit({ type: 'text_delta', delta });
          },
          onSwitch: ({ from, to, reason, message }) => {
            this.modelId = to;
            session.usage.switches += 1;
            session.messages.push({ role: 'system_note', noteType: 'model_switched', from, to, reason, message });
            this.emit({ type: 'model_switched', from, to, reason, message });
            this.emit({ type: 'status', state: 'working', model: to });
          },
        });

        this.modelId = result.modelId || this.modelId;
        session.usage.tokensIn += result.usage?.tokensIn || 0;
        session.usage.tokensOut += result.usage?.tokensOut || 0;
        this.emitUsage();

        if (sawText) this.emit({ type: 'text_done' });

        const content = result.content || '';
        // Provider IDs may repeat across turns (especially local/mock models).
        // Give each call a stable, unique UI/history identity for approvals and undo.
        const toolCalls = (result.toolCalls || []).map(call => ({
          ...call, id: `call_${randomUUID().replaceAll('-', '')}`,
        }));

        if (content.trim()) session.messages.push({ role: 'assistant', content });

        const assistantHistory = { role: 'assistant', content };
        if (toolCalls.length) {
          assistantHistory.tool_calls = toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments || '{}' },
          }));
        }
        session.history.push(assistantHistory);
        await this.store.save(session);

        if (!toolCalls.length) break;

        for (const call of toolCalls) {
          if (this.stopped) throw new StoppedError();
          await this.runToolCall(call);
        }
        await this.store.save(session);
        if (iteration === MAX_ITERATIONS - 1) {
          const notice = 'Paused after 20 steps. This task is not complete. Send “continue” to resume from the saved results.';
          session.messages.push({ role: 'assistant', content: notice });
          this.emit({ type: 'text_delta', delta: notice });
          this.emit({ type: 'text_done' });
          this.emit({ type: 'turn_incomplete', reason: 'step_limit' });
        }
      }
    } catch (err) {
      if (err instanceof StoppedError || isAbortError(err) || this.stopped) {
        // Clean abort — no error frame.
      } else {
        this.emit({ type: 'error', message: err?.message || String(err) });
        session.messages.push({ role: 'assistant', content: `⚠️ ${err?.message || String(err)}` });
      }
    } finally {
      for (const waiter of this.pending.values()) waiter.reject(new StoppedError());
      this.pending.clear();
      // "Approve all in this turn" ends WITH the turn — the configured mode is
      // back in charge before the next message (v8, item 3).
      this.setApprovalScope(false);
      session.history = repairHistory(session.history);
      await this.store.save(session).catch(err => {
        if (!this.store.deleted?.has(session.id)) this.emit({ type: 'error', message: `Could not save this session: ${err.message}` });
      });
      this.emit({ type: 'status', state: 'idle', model: this.modelId });
    }
  }

  async runToolCall(call) {
    const session = this.session;
    const callId = call.id;
    const name = call.name;

    let args = {};
    let parseError = null;
    try {
      args = call.arguments ? JSON.parse(call.arguments) : {};
    } catch (err) {
      parseError = `Invalid JSON arguments for ${name}: ${err.message}`;
    }

    this.emit({ type: 'tool_start', callId, name, args });

    if (!this.allowedTools.has(name)) {
      return this.finishToolCall(callId, name, args, { output: `Tool ${name} is unavailable in this runtime.`, isError: true });
    }

    if (parseError) {
      return this.finishToolCall(callId, name, args, { output: parseError, isError: true });
    }

    let expectedHash;
    const approvalMode = this.getConfig().approvalMode || 'ask';
    if (needsApproval(name, approvalMode) && !this.approveAllTurn) {
      const kind = permissionKind(name);
      let detail;
      try {
        detail = await buildPermissionDetail(name, args, this.workspace);
      } catch (err) {
        return this.finishToolCall(callId, name, args, { output: `Error: ${err.message}`, isError: true });
      }

      expectedHash = detail.baseHash;
      const card = { role: 'diff_card', callId, kind, detail, resolution: null };
      session.messages.push(card);

      // Arm the waiter BEFORE announcing, so an instant reply can't be missed.
      const decision = this.waitForApproval(callId, name); // rejects with StoppedError on stop
      decision.catch(() => {}); // keep a stop during the save below from looking unhandled
      this.emit({ type: 'permission_request', callId, kind, detail });
      await this.store.save(session);

      const approved = await decision;
      card.resolution = approved ? 'approved' : 'rejected';
      await this.store.save(session);

      if (!approved) {
        return this.finishToolCall(callId, name, args, { output: 'User rejected this action.', isError: true });
      }
    }

    if (this.stopped) throw new StoppedError();
    let checkpoint;
    if (this.recoveryDataDir && (name === 'write_file' || name === 'edit_file')) {
      try {
        checkpoint = await captureCheckpoint({
          sessionId: session.id, turnId: this.turnId, workspace: this.workspace,
          path: args.path, expectedHash: expectedHash || args.expectedHash, dataDir: this.recoveryDataDir,
        });
        expectedHash = checkpoint.originalHash;
      } catch (err) {
        return this.finishToolCall(callId, name, args, { output: `Edit refused: ${err.message}`, isError: true });
      }
    }
    if (this.stopped) throw new StoppedError();
    const result = await executeTool(name, args, {
      expectedHash,
      workspace: this.workspace,
      signal: this.controller.signal,
      // Always scoped to THIS turn's project, never "whatever is active now".
      checkPage: this.checkPage
        ? (req) => this.checkPage({ ...req, projectId: this.projectId })
        : null,
    });
    if (checkpoint && !result.isError && result.fileChange) {
      try {
        await finishCheckpoint({ id: checkpoint.id, dataDir: this.recoveryDataDir,
          workspace: this.workspace, sessionId: session.id, expectedResultHash: result.fileChange.resultingHash });
        result.fileChange.recoveryId = checkpoint.id;
      } catch (err) {
        result.output += `\nThe edit landed, but its restore point could not be finalized: ${err.message}`;
      }
    }
    return this.finishToolCall(callId, name, args, result);
  }

  finishToolCall(callId, name, args, { output, isError, fileChange }) {
    const text = truncate(output);
    const card = { role: 'tool_card', callId, name, args, output: text, isError: !!isError };
    // v8: a write reports what it changed on the RESULT, in every approval mode.
    // Persisting it too means "Files touched" survives a reload of the session.
    if (fileChange) card.fileChange = fileChange;
    this.session.messages.push(card);
    this.session.history.push({ role: 'tool', tool_call_id: callId, name, content: text });
    const frame = { type: 'tool_result', callId, output: text, isError: !!isError };
    if (fileChange) frame.fileChange = fileChange;
    this.emit(frame);
  }
}
