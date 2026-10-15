// Agent/context regression tests. Run with: node test-agent.js
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { budgetMessages } from './server/context.js';
import { AgentRun, systemPrompt } from './server/agent.js';
import { listModels } from './server/models.js';

process.env.OLLAMA_URL = 'http://127.0.0.1:1';
process.env.OPENROUTER_BASE_URL = 'http://127.0.0.1:1';
process.env.OPENROUTER_API_KEY = '';

const tools = [{ type: 'function', function: { name: 'list_dir', parameters: {} } }];

// Context trimming keeps complete tool-call groups, preserves the current
// turn, and does not mutate the caller's history.
const history = [
  { role: 'system', content: 'system' },
  { role: 'user', content: 'old request ' + 'x'.repeat(6000) },
  { role: 'assistant', content: 'old answer', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
  { role: 'tool', tool_call_id: 'c1', content: 'old result ' + 'x'.repeat(800) },
  { role: 'user', content: 'current request ' + 'y'.repeat(800) },
];
const original = structuredClone(history);
const budgeted = budgetMessages(history, tools, 2048);
assert.deepEqual(history, original);
assert.ok(!budgeted.some(m => m.role === 'user' && m.content.startsWith('old request')), 'older turn is actually trimmed');
assert.equal(budgeted.at(-1).content, history.at(-1).content);
const assistantIndex = budgeted.findIndex((m) => m.role === 'assistant');
if (assistantIndex !== -1) {
  assert.equal(budgeted[assistantIndex + 1].role, 'tool');
  assert.equal(budgeted[assistantIndex + 1].tool_call_id, 'c1');
}
assert.throws(() => budgetMessages([
  { role: 'system', content: 'system' },
  { role: 'user', content: 'current ' + 'z'.repeat(20_000) },
], tools, 1024), /exceeds the model context budget/);

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-agent-'));
const makeSession = () => ({
  id: 's_test', title: 'New session', history: [], messages: [],
  usage: { tokensIn: 0, tokensOut: 0, switches: 0 },
});
const makeStore = () => ({ save: async () => {} });
const config = () => ({ approvalMode: 'ask' });
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Deployment context contains public preferences, never connection secrets or
// free-form build commands. A running turn keeps its original project profile.
{
  const profile = { hosting: 'vercel', backend: 'supabase', framework: 'vite', requiredEnv: ['PUBLIC_API_URL'], buildCommand: 'echo private-build-value', token: 'private-platform-token' };
  const run = new AgentRun({ session: makeSession(), store: makeStore(), getConfig: config, workspace: root, emit() {}, router: {}, deploymentProfile: profile });
  profile.hosting = 'railway'; profile.requiredEnv.push('ANOTHER_PROJECT_KEY');
  const prompt = systemPrompt(root, 'Project A', { deploymentProfile: run.deploymentProfile });
  assert.match(prompt, /Hosting target: vercel/);
  assert.match(prompt, /Backend: supabase/);
  assert.match(prompt, /PUBLIC_API_URL/);
  assert.doesNotMatch(prompt, /private-platform-token|private-build-value|ANOTHER_PROJECT_KEY/);
  assert.match(prompt, /not permission to upload files/);
}

// A deterministic 20-tool run emits an explicit incomplete outcome.
{
  const frames = [];
  const run = new AgentRun({
    session: makeSession(), store: makeStore(), getConfig: config,
    workspace: root, modelId: 'mock/mock-coder', text: 'loop', emit: (f) => frames.push(f),
    router: { async complete({ onText }) { onText?.('x'); return { content: 'x', toolCalls: [{ id: 'c', name: 'list_dir', arguments: '{"path":"."}' }], usage: {} }; } },
  });
  await run.run();
  assert.equal(frames.filter((f) => f.type === 'tool_result').length, 20);
  assert.equal(new Set(frames.filter(f => f.type === 'tool_result').map(f => f.callId)).size, 20, 'reused provider IDs cannot alias approval or undo cards');
  assert.ok(frames.some((f) => f.type === 'turn_incomplete' && f.reason === 'step_limit'));
}

// A provider retry resets the visible partial answer before replacement text.
{
  const frames = [];
  const run = new AgentRun({
    session: makeSession(), store: makeStore(), getConfig: config,
    workspace: root, modelId: 'mock/mock-coder', text: 'reset', emit: (f) => frames.push(f),
    router: { async complete({ onText, onReset }) { onText?.('old'); onReset?.(); onText?.('new'); return { content: 'new', toolCalls: [], usage: {} }; } },
  });
  await run.run();
  assert.ok(frames.findIndex((f) => f.type === 'text_reset') < frames.findIndex((f) => f.type === 'text_done'));
}

// Legacy saved turn budgets are ignored and never pause tool execution.
{
  const frames = [];
  let calls = 0;
  const run = new AgentRun({
    session: makeSession(), store: makeStore(),
    getConfig: () => ({ approvalMode: 'ask', turnTokenBudget: 1, turnCostBudgetUsd: 0.000001 }),
    workspace: root, modelId: 'mock/mock-coder', text: 'keep going', emit: (f) => frames.push(f),
    router: { async complete() {
      return ++calls === 1
        ? { content: 'working', toolCalls: [{ id: 'legacy-budget', name: 'list_dir', arguments: '{"path":"."}' }], usage: { tokensIn: 50_000, tokensOut: 2_000 } }
        : { content: 'done', toolCalls: [], usage: { tokensIn: 50_000, tokensOut: 2_000 } };
    } },
  });
  await run.run();
  assert.ok(frames.some((f) => f.type === 'tool_result' && !f.isError));
  assert.equal(frames.some((f) => f.type === 'turn_incomplete' && /budget$/.test(f.reason || '')), false);
}

// Stopping an approval wait prevents the write from executing.
{
  const frames = [];
  const run = new AgentRun({
    session: makeSession(), store: makeStore(), getConfig: config,
    workspace: root, modelId: 'mock/mock-coder', text: 'write', emit: (f) => {
      frames.push(f);
      if (f.type === 'permission_request') run.stop();
    },
    router: { async complete() { return { content: 'write', toolCalls: [{ id: 'w', name: 'write_file', arguments: JSON.stringify({ path: 'cancelled.txt', content: 'should not land' }) }], usage: {} }; } },
  });
  await run.run();
  await wait(10);
  assert.equal(frames.some((f) => f.type === 'tool_result' && !f.isError), false);
  await assert.rejects(fs.access(path.join(root, 'cancelled.txt')));
}

// An approval is bound to the contents displayed in its diff.
{
  const target = path.join(root, 'conflict.txt');
  await fs.writeFile(target, 'original');
  const frames = [];
  let calls = 0;
  const run = new AgentRun({
    session: makeSession(), store: makeStore(), getConfig: config,
    workspace: root, modelId: 'mock/mock-coder', text: 'write', emit: (f) => {
      frames.push(f);
      if (f.type === 'permission_request') {
        fs.writeFile(target, 'user changed it').then(() => run.approve(f.callId, true));
      }
    },
    router: { async complete() {
      return ++calls === 1
        ? { content: '', toolCalls: [{ id: 'conflict', name: 'write_file', arguments: JSON.stringify({ path: 'conflict.txt', content: 'model overwrite' }) }], usage: {} }
        : { content: 'conflict handled', toolCalls: [], usage: {} };
    } },
  });
  await run.run();
  assert.equal(await fs.readFile(target, 'utf8'), 'user changed it');
  assert.ok(frames.some(f => f.type === 'tool_result' && f.isError));
}

// Switching to auto mode cannot silently approve a waiting shell command.
{
  const run = new AgentRun({ session: makeSession(), store: makeStore(), getConfig: config,
    workspace: root, emit: () => {}, router: {} });
  const waiting = run.waitForApproval('shell', 'bash');
  assert.equal(run.autoResolvePending(), 0);
  assert.equal(run.pending.has('shell'), true);
  assert.equal(run.approve('unknown', true, 'turn'), false);
  assert.equal(run.approveAllTurn, false);
  run.approve('shell', false);
  assert.equal(await waiting, false);
}

// Hosted adapters cannot execute tools they did not advertise, even if a model asks.
{
  const frames = [];
  let calls = 0;
  const run = new AgentRun({
    session: makeSession(), store: makeStore(), getConfig: () => ({ approvalMode: 'auto' }),
    allowedTools: ['read_file', 'write_file'], workspace: root, text: 'restricted', emit: f => frames.push(f),
    router: { async complete({ tools, messages }) {
      assert.deepEqual(tools.map(t => t.function.name), ['read_file', 'write_file']);
      assert.match(messages[0].content, /Shell commands are unavailable/);
      return ++calls === 1
        ? { content: '', toolCalls: [{ id: 'blocked-shell', name: 'bash', arguments: JSON.stringify({ command: 'touch forbidden-shell-output' }) }], usage: {} }
        : { content: 'blocked safely', toolCalls: [], usage: {} };
    } },
  });
  await run.run();
  assert.ok(frames.some(f => f.type === 'tool_result' && f.isError && /unavailable/.test(f.output)));
  assert.equal(frames.some(f => f.type === 'permission_request'), false);
  await assert.rejects(fs.access(path.join(root, 'forbidden-shell-output')));
}

// Offline discovery remains bounded and returns a usable catalog shape.
process.env.OLLAMA_URL = 'http://127.0.0.1:1';
process.env.OPENROUTER_BASE_URL = 'http://127.0.0.1:1';
const models = await listModels();
assert.ok(Array.isArray(models) && models.every((m) => typeof m.id === 'string' && 'available' in m));

await fs.rm(root, { recursive: true, force: true });
console.log('agent tests passed');
