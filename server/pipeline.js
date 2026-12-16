// Orchestration engine. Every unit of work is a Task made of Steps:
//   cmd   – a shell command in the arm (e.g. `graphify install --project`)
//   agent – a coding-agent session (may pause for human input and resume)
//   fn    – an internal harness function (commit, diff, parse, evaluate, …)
// Tasks persist in experiment.json, stream logs over SSE and survive restarts as "interrupted".
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { get, update, touch, newId, expDir, logFile, create, list } from './store.js';
import { emit } from './events.js';
import { getAdapter } from './agents/index.js';
import { runCmd } from './proc.js';
import { ROSETTA_DIR, graphifyCommand, graphifyExe, ensureGraphifyShims, withPathPrepended } from './prereqs.js';
import { createArmWorkspace, commitAll, diffStats, diffText, headSha, resetWorkingTree, git } from './workspace.js';
import {
  DEFAULT_PROMPTS, HARNESS_SYSTEM_PROMPT, GATE_START, extractBlock, render,
  specPrompt, testsPrompt, judgePrompt,
} from './prompts.js';
import { parseSuite, runCommandCase } from './testsuite.js';
import { toolStats } from './toolstats.js';

export const ARMS = {
  baseline: { key: 'baseline', label: 'Baseline', rosetta: false, graphify: false },
  rosetta: { key: 'rosetta', label: 'Rosetta', rosetta: true, graphify: false },
  graphify: { key: 'graphify', label: 'Graphify', rosetta: false, graphify: true },
  both: { key: 'both', label: 'Rosetta + Graphify', rosetta: true, graphify: true },
};
const REFERENCE = '_reference';
const READ_ONLY_SYSTEM = 'You are running inside AgentBench, a headless benchmarking harness, as a neutral helper. Do not modify any files. Do not ask questions; make reasonable assumptions and state them.';
const now = () => new Date().toISOString();

export const armPath = (expId, arm) => path.join(expDir(expId), 'arms', arm || REFERENCE);
const zeroTotals = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, credits: 0, premiumRequests: 0, durationMs: 0, turns: 0, segments: 0 });

/** Rosetta ships one plugin build per agent; each adapter names the folder it loads. */
/** USD per 1M tokens, entered by the user for agents that report no price (Gemini CLI). */
export function cleanPrices(p) {
  if (!p) return null;
  const n = (v) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));
  const out = { input: n(p.input), cachedInput: n(p.cachedInput), output: n(p.output) };
  return out.input === null && out.output === null ? null : out;
}
export function priceUsage(u, prices) {
  if (!prices || !u) return 0;
  const pin = prices.input || 0;
  const pcached = prices.cachedInput ?? pin;
  return ((u.input + (u.cacheWrite || 0)) * pin + u.cacheRead * pcached + u.output * (prices.output || 0)) / 1e6;
}
const rosettaPluginDir = (adapter) => path.join(ROSETTA_DIR, 'plugins', adapter.rosettaPlugin || 'rosetta-claude');

const controllers = new Map(); // taskId -> AbortController
function controller(taskId) {
  let c = controllers.get(taskId);
  if (!c || c.signal.aborted) { c = new AbortController(); controllers.set(taskId, c); }
  return c;
}

// ---------- logging ----------
function appendLog(expId, taskId, entries) {
  const ts = Date.now();
  const stamped = entries.map((e) => ({ ts, ...e }));
  const file = logFile(expId, taskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, stamped.map((e) => JSON.stringify(e)).join('\n') + '\n');
  emit('log', { expId, taskId, entries: stamped });
}
/** Task kinds whose logs are summarized into Graphify lookups versus file reads. */
const STATS_KINDS = new Set(['init', 'implement']);

/** Adds tool stats to finished tasks recorded before they were collected. Runs once at startup. */
export function backfillToolStats() {
  for (const exp of list()) {
    const missing = Object.values(exp.tasks || {}).filter((t) => t.status === 'done' && STATS_KINDS.has(t.kind) && !t.toolStats);
    if (!missing.length) continue;
    const stats = Object.fromEntries(missing.map((t) => [t.id, toolStats(readLog(exp.id, t.id))]));
    update(exp.id, (e) => { for (const [id, s] of Object.entries(stats)) e.tasks[id].toolStats = s; });
  }
}

export function readLog(expId, taskId) {
  const file = logFile(expId, taskId);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// ---------- task lifecycle ----------
function createTask(expId, { kind, arm = null, featureId = null, label, steps }) {
  const id = newId('t_');
  update(expId, (exp) => {
    exp.tasks[id] = {
      id, kind, arm, featureId, label,
      status: 'queued',
      steps: steps.map((s, i) => ({ id: s.id || `s${i}`, status: 'pending', ...s })),
      stepIndex: 0,
      segments: [],
      totals: zeroTotals(),
      live: null,
      question: null,
      gates: 0,
      humanWaitMs: 0,
      createdAt: now(), startedAt: null, endedAt: null, error: null,
    };
  });
  return id;
}

export function startTask(expId, def) {
  const id = createTask(expId, def);
  advance(expId, id);
  return id;
}

function fail(expId, taskId, err) {
  update(expId, (exp) => {
    const t = exp.tasks[taskId];
    if (!t || t.status === 'cancelled') return;
    t.status = 'failed';
    t.error = String(err?.message || err);
    t.endedAt = now();
    t.live = null;
    const s = t.steps[t.stepIndex];
    if (s) s.status = 'failed';
  });
  appendLog(expId, taskId, [{ t: 'error', text: String(err?.message || err) }]);
}

async function advance(expId, taskId) {
  try {
    for (;;) {
      const exp = get(expId);
      const task = exp?.tasks[taskId];
      if (!task || task.status === 'cancelled') return;
      if (task.stepIndex >= task.steps.length) {
        const stats = STATS_KINDS.has(task.kind) ? toolStats(readLog(expId, taskId)) : null;
        update(expId, (e) => {
          const t = e.tasks[taskId];
          t.status = 'done'; t.endedAt = now(); t.live = null;
          if (stats) t.toolStats = stats;
        });
        return;
      }
      const step = task.steps[task.stepIndex];
      update(expId, (e) => {
        const t = e.tasks[taskId];
        t.status = 'running';
        t.startedAt ??= now();
        t.error = null;
        t.steps[t.stepIndex].status = 'running';
        t.steps[t.stepIndex].startedAt = now();
      });
      appendLog(expId, taskId, [{ t: 'step', text: step.label }]);

      if (step.type === 'cmd') await runCmdStep(expId, taskId, step);
      else if (step.type === 'fn') await FNS[step.fn](ctx(expId, taskId, step));
      else if (step.type === 'agent') {
        const res = await runAgentStep(expId, taskId, step, step.prompt, null);
        if (afterAgent(expId, taskId, res) !== 'continue') return;
      }
      if (get(expId).tasks[taskId].status === 'cancelled') return;
      completeStep(expId, taskId);
    }
  } catch (e) {
    fail(expId, taskId, e);
  }
}

function completeStep(expId, taskId) {
  update(expId, (e) => {
    const t = e.tasks[taskId];
    const s = t.steps[t.stepIndex];
    s.status = 'done';
    s.endedAt = now();
    t.stepIndex++;
  });
}

function ctx(expId, taskId, step) {
  const exp = get(expId);
  const task = exp.tasks[taskId];
  const cwd = armPath(expId, step.arm ?? task.arm);
  return { expId, taskId, step, exp, task, cwd, log: (text) => appendLog(expId, taskId, [{ t: 'cmd', text }]) };
}

async function runCmdStep(expId, taskId, step) {
  const exp = get(expId);
  const task = exp.tasks[taskId];
  const cwd = armPath(expId, step.arm ?? task.arm);
  let command = step.command;
  if (command.includes('{{graphify}}')) {
    const g = await graphifyExe();
    if (!g) throw new Error('graphify is not installed. Install it from the Setup page.');
    command = command.replaceAll('{{graphify}}', g);
  }
  appendLog(expId, taskId, [{ t: 'cmd', text: `$ ${command}` }]);
  const shims = await ensureGraphifyShims().catch(() => null);
  const r = await runCmd(command, [], {
    cwd, shell: true, env: shims ? withPathPrepended(process.env, shims) : process.env, timeoutMs: (step.timeoutSec || 1800) * 1000, signal: controller(taskId).signal,
    onLine: (l, s) => appendLog(expId, taskId, [{ t: s === 'err' ? 'cmd-err' : 'cmd', text: l.slice(0, 600) }]),
  });
  update(expId, (e) => {
    const s = e.tasks[taskId].steps.find((x) => x.id === step.id);
    s.exitCode = r.code;
    s.durationMs = r.durationMs;
  });
  if (r.code !== 0 && !step.allowFail) {
    throw new Error(`${step.label}: command exited with ${r.code}${r.timedOut ? ' (timed out)' : ''}. ${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' ')}`);
  }
}

async function runAgentStep(expId, taskId, step, prompt, resume) {
  const exp = get(expId);
  const task = exp.tasks[taskId];
  const adapter = getAdapter(exp.agent);
  const cwd = armPath(expId, step.arm ?? task.arm);
  const segId = newId('g_');
  update(expId, (e) => {
    const t = e.tasks[taskId];
    t.status = 'running';
    t.question = null;
    t.live = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    t.segments.push({ id: segId, stepId: step.id, prompt, resumed: !!resume, startedAt: now() });
  });
  appendLog(expId, taskId, [{ t: 'prompt', text: prompt.length > 1500 ? prompt.slice(0, 1500) + ' …' : prompt }]);

  const shims = await ensureGraphifyShims().catch(() => null);
  const res = await adapter.run({
    cwd,
    env: shims ? withPathPrepended(process.env, shims) : undefined,
    prompt,
    resume,
    model: exp.model,
    pluginDirs: step.rosetta ? [rosettaPluginDir(adapter)] : [],
    readOnly: !!step.readOnly,
    appendSystemPrompt: step.readOnly ? READ_ONLY_SYSTEM : HARNESS_SYSTEM_PROMPT,
    disallowedTools: step.readOnly ? ['Edit', 'Write', 'NotebookEdit', 'Bash', 'AskUserQuestion'] : ['AskUserQuestion'],
    maxBudgetUsd: exp.maxBudgetUsd || undefined,
    signal: controller(taskId).signal,
    onEvent: (ev) => {
      const t = get(expId)?.tasks[taskId];
      if (!t) return;
      if (ev.kind === 'log') appendLog(expId, taskId, ev.entries);
      else if (ev.kind === 'usage') { t.live = ev.usage; touch(expId); }
      else if (ev.kind === 'session') {
        const s = t.steps.find((x) => x.id === step.id);
        if (s) s.sessionId = ev.sessionId;
      }
    },
  });

  if (adapter.userPriced) res.costUsd = priceUsage(res.usage, get(expId).prices);
  update(expId, (e) => {
    const t = e.tasks[taskId];
    const seg = t.segments.find((s) => s.id === segId);
    Object.assign(seg, {
      endedAt: now(), sessionId: res.sessionId, usage: res.usage, costUsd: res.costUsd,
      credits: res.credits || 0, premiumRequests: res.premiumRequests || 0,
      turns: res.turns, durationMs: res.durationMs, isError: res.isError, error: res.error,
      models: res.models, resultText: (res.resultText || '').slice(-20000),
    });
    const tt = t.totals;
    tt.input += res.usage.input; tt.output += res.usage.output;
    tt.cacheRead += res.usage.cacheRead; tt.cacheWrite += res.usage.cacheWrite;
    tt.costUsd += res.costUsd || 0; tt.credits = (tt.credits || 0) + (res.credits || 0);
    tt.premiumRequests = (tt.premiumRequests || 0) + (res.premiumRequests || 0);
    tt.durationMs += res.durationMs; tt.turns += res.turns || 0; tt.segments++;
    t.live = null;
    const s = t.steps.find((x) => x.id === step.id);
    if (s && res.sessionId) s.sessionId = res.sessionId;
  });
  return res;
}

function afterAgent(expId, taskId, res) {
  if (res.aborted || get(expId).tasks[taskId].status === 'cancelled') {
    update(expId, (e) => { const t = e.tasks[taskId]; t.status = 'cancelled'; t.endedAt = now(); t.live = null; });
    return 'stop';
  }
  if (res.resultText && res.resultText.includes(GATE_START)) {
    const q = extractBlock(res.resultText, GATE_START) || res.resultText;
    update(expId, (e) => {
      const t = e.tasks[taskId];
      t.status = 'awaiting_input';
      t.question = q;
      t.awaitingSince = now();
      t.gates++;
    });
    appendLog(expId, taskId, [{ t: 'gate', text: q }]);
    return 'stop';
  }
  if (res.isError) throw new Error(res.error || 'Agent run failed');
  return 'continue';
}

/** Send the operator's answer to a paused agent and continue the task. */
export function reply(expId, taskId, message) {
  const task = get(expId)?.tasks[taskId];
  if (!task) throw new Error('Task not found');
  const step = task.steps[task.stepIndex];
  if (!['awaiting_input', 'interrupted', 'failed'].includes(task.status) || step?.type !== 'agent' || !step.sessionId) {
    throw new Error('This task is not waiting for input.');
  }
  update(expId, (e) => {
    const t = e.tasks[taskId];
    if (t.awaitingSince) t.humanWaitMs += Date.now() - Date.parse(t.awaitingSince);
    t.awaitingSince = null;
    t.question = null;
    t.endedAt = null;
  });
  appendLog(expId, taskId, [{ t: 'reply', text: message }]);
  (async () => {
    try {
      const res = await runAgentStep(expId, taskId, step, message, step.sessionId);
      if (afterAgent(expId, taskId, res) !== 'continue') return;
      completeStep(expId, taskId);
      advance(expId, taskId);
    } catch (e) {
      fail(expId, taskId, e);
    }
  })();
}

export function cancel(expId, taskId) {
  update(expId, (e) => {
    const t = e.tasks[taskId];
    if (!t || ['done', 'cancelled'].includes(t.status)) return;
    t.status = 'cancelled'; t.endedAt = now(); t.live = null;
  });
  controllers.get(taskId)?.abort();
}

/** Restart a failed/cancelled/interrupted task from its current step with a fresh agent session. */
export function retry(expId, taskId) {
  const task = get(expId)?.tasks[taskId];
  if (!task || !['failed', 'cancelled', 'interrupted'].includes(task.status)) throw new Error('Only failed, cancelled or interrupted tasks can be retried.');
  update(expId, (e) => {
    const t = e.tasks[taskId];
    // Implementation retries restart from a clean tree (step 0 resets to the pre-implementation commit).
    if (t.kind === 'implement') t.stepIndex = 0;
    for (let i = t.stepIndex; i < t.steps.length; i++) { t.steps[i].status = 'pending'; t.steps[i].sessionId = null; }
    t.status = 'queued'; t.error = null; t.endedAt = null; t.question = null;
  });
  advance(expId, taskId);
}

export function waitForTask(expId, taskId) {
  return new Promise((resolve) => {
    const iv = setInterval(() => {
      const t = get(expId)?.tasks[taskId];
      if (!t || ['done', 'failed', 'cancelled', 'interrupted'].includes(t.status)) { clearInterval(iv); resolve(t?.status); }
    }, 1000);
  });
}

// ---------- internal step functions ----------
const findFeature = (exp, fid) => {
  const f = exp.features.find((x) => x.id === fid);
  if (!f) throw new Error(`Feature ${fid} not found`);
  return f;
};
const lastResult = (task, stepId) => [...task.segments].reverse().find((s) => s.stepId === stepId)?.resultText || '';
const stripFences = (s) => s.replace(/^\s*```[a-z]*\s*\n/i, '').replace(/\n```\s*$/i, '');

const FNS = {
  async prepareWorkspaces({ expId, exp, log }) {
    for (const arm of [...exp.arms, REFERENCE]) {
      log(`Preparing ${arm === REFERENCE ? 'neutral reference copy (spec + test authoring)' : ARMS[arm].label} workspace`);
      const sha = await createArmWorkspace(exp.sourcePath, armPath(expId, arm), log);
      update(expId, (e) => {
        e.armState[arm] = { ...(e.armState[arm] || {}), path: armPath(expId, arm), baseCommit: sha };
      });
    }
  },

  /**
   * Shared Rosetta setup for the Both arm: wait for the Rosetta arm's initialization, then make
   * this workspace an exact copy of it (its init commit, plus git-ignored files Rosetta wrote).
   * Rosetta's tokens stay on the Rosetta arm's task; this task only measures what Graphify adds.
   */
  async adoptRosettaInit({ expId, taskId, cwd, log }) {
    let said = false;
    for (;;) {
      const e = get(expId);
      if (e.tasks[taskId]?.status === 'cancelled' || controller(taskId).signal.aborted) throw new Error('Cancelled.');
      const rs = e.armState.rosetta;
      const rt = e.tasks[rs?.initTaskId];
      if (rs?.initialized && rs.initCommit && rt?.status === 'done') break;
      if (!['queued', 'running', 'awaiting_input'].includes(rt?.status)) {
        throw new Error('The Rosetta arm is not initialized. Rosetta + Graphify reuses its setup, so initialize Rosetta first, then retry.');
      }
      if (!said) { log("Waiting for the Rosetta arm's initialization to finish…"); said = true; }
      await new Promise((r) => setTimeout(r, 2000));
    }
    const rs = get(expId).armState.rosetta;
    const from = armPath(expId, 'rosetta');
    log(`Copying the Rosetta arm's initialized workspace (commit ${rs.initCommit.slice(0, 8)})`);
    await git(cwd, ['fetch', '--quiet', '--no-tags', from, rs.initCommit]);
    await git(cwd, ['reset', '--hard', '--quiet', rs.initCommit]);
    await resetWorkingTree(cwd);
    // Files Rosetta generated that the repo's .gitignore excludes are not in the commit; copy them too.
    const ignored = await runCmd('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: from });
    let copied = 0;
    for (const rel of ignored.stdout.split('\0').filter(Boolean)) {
      const clean = rel.replace(/[\\/]+$/, '');
      if (clean.split(/[\\/]/).some((p) => ['node_modules', '.venv', 'venv', '__pycache__', 'graphify-out'].includes(p))) continue;
      const dest = path.join(cwd, clean);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.cpSync(path.join(from, clean), dest, { recursive: true });
      copied++;
    }
    if (copied) log(`Copied ${copied} git-ignored file(s) or folder(s) from the Rosetta arm.`);
    update(expId, (e) => { e.armState.both.sharedFrom = { arm: 'rosetta', commit: rs.initCommit, taskId: rs.initTaskId }; });
  },

  async moveCopilotSkill({ cwd, log }) {
    const from = path.join(cwd, '.copilot', 'skills', 'graphify');
    const to = path.join(cwd, '.github', 'skills', 'graphify');
    if (!fs.existsSync(path.join(from, 'SKILL.md'))) throw new Error('Graphify did not write .copilot/skills/graphify/SKILL.md.');
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.rmSync(to, { recursive: true, force: true });
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(path.join(cwd, '.copilot'), { recursive: true, force: true });
    log('Graphify skill is now at .github/skills/graphify/SKILL.md.');
  },

  /**
   * Gemini CLI: `graphify gemini install` writes GEMINI.md and a BeforeTool hook into the
   * workspace, but puts the skill in the user's global ~/.gemini/skills. It runs here with a
   * temporary home, and the skill is moved to the workspace's .gemini/skills. The hook is
   * rewritten to run Graphify through Python (the uv launcher may be blocked by App Control),
   * and a /graphify project command is added because Gemini skills are not slash commands.
   */
  async graphifyGemini({ cwd, log }) {
    const g = await graphifyCommand();
    if (!g) throw new Error('Graphify is not installed. Install it on the Overview page.');
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbench-gfx-home-'));
    try {
      const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome };
      const r = await runCmd(g.prefix[0], [...g.prefix.slice(1), 'gemini', 'install'], { cwd, env, timeoutMs: 300_000 });
      const out = [r.stdout, r.stderr].join('\n').trim();
      if (out) log(out);
      if (r.code !== 0) throw new Error(`graphify gemini install exited with ${r.code}`);
      const from = path.join(tmpHome, '.gemini', 'skills', 'graphify');
      if (!fs.existsSync(path.join(from, 'SKILL.md'))) throw new Error('Graphify did not write its Gemini skill (SKILL.md).');
      const to = path.join(cwd, '.gemini', 'skills', 'graphify');
      fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
      log('Graphify skill is at .gemini/skills/graphify/SKILL.md (project scope).');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
    const settingsFile = path.join(cwd, '.gemini', 'settings.json');
    if (fs.existsSync(settingsFile)) {
      const exe = await graphifyExe();
      const st = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      for (const group of st.hooks?.BeforeTool || []) {
        for (const h of group.hooks || []) {
          if (typeof h.command === 'string' && /hook-guard/.test(h.command)) h.command = `${exe} hook-guard gemini`;
        }
      }
      fs.writeFileSync(settingsFile, JSON.stringify(st, null, 2));
      log(`BeforeTool hook runs: ${exe} hook-guard gemini`);
    }
    const cmdDir = path.join(cwd, '.gemini', 'commands');
    fs.mkdirSync(cmdDir, { recursive: true });
    fs.writeFileSync(path.join(cmdDir, 'graphify.toml'),
      'description = "Graphify: build or query the knowledge graph of this codebase"\n' +
      `prompt = ${JSON.stringify('Activate the `graphify` skill (.gemini/skills/graphify/SKILL.md) and follow it exactly with these arguments: {{args}}')}\n`);
    log('Added the /graphify command (.gemini/commands/graphify.toml).');
  },

  async graphifyCost({ expId, taskId, cwd, log }) {
    const f = path.join(cwd, 'graphify-out', 'cost.json');
    if (!fs.existsSync(f)) { log('No graphify-out/cost.json (no LLM extraction cost reported by Graphify).'); return; }
    let raw;
    try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { log('graphify-out/cost.json is not valid JSON; ignored.'); return; }
    const num = (...keys) => { for (const k of keys) { const v = k.split('.').reduce((o, p) => o?.[p], raw); if (typeof v === 'number') return v; } return 0; };
    const extra = {
      input: num('input_tokens', 'inputTokens', 'usage.input_tokens', 'tokens.input'),
      output: num('output_tokens', 'outputTokens', 'usage.output_tokens', 'tokens.output'),
      costUsd: num('total_cost_usd', 'cost_usd', 'costUsd', 'total_cost', 'cost'),
    };
    log(`Graphify extraction cost: ${JSON.stringify(extra)}`);
    update(expId, (e) => {
      const t = e.tasks[taskId];
      t.graphifyCost = { ...extra, raw };
      t.totals.input += extra.input; t.totals.output += extra.output; t.totals.costUsd += extra.costUsd;
    });
  },

  async commitInit({ expId, task, cwd, log }) {
    const sha = await commitAll(cwd, 'agentbench: initialization');
    const base = get(expId).armState[task.arm].baseCommit;
    const stats = await diffStats(cwd, base, sha);
    log(`Initialization snapshot ${sha.slice(0, 8)} · ${stats.filesChanged} files generated/changed`);
    update(expId, (e) => { Object.assign(e.armState[task.arm], { initCommit: sha, initStats: stats, initialized: true }); });
  },

  async snapshotBefore({ expId, task, cwd, log }) {
    const f = findFeature(get(expId), task.featureId);
    const prev = f.impl?.[task.arm]?.before;
    if (prev) {
      log(`Resetting workspace to ${prev.slice(0, 8)} for a clean attempt`);
      await git(cwd, ['reset', '--hard', '--quiet', prev]);
      await resetWorkingTree(cwd);
    } else {
      await resetWorkingTree(cwd);
    }
    const before = prev || (await headSha(cwd));
    update(expId, (e) => {
      const ff = findFeature(e, task.featureId);
      ff.impl[task.arm] = { before, after: null, stats: null };
    });
  },

  async commitImpl({ expId, task, cwd, log }) {
    const f = findFeature(get(expId), task.featureId);
    const before = f.impl[task.arm].before;
    const after = await commitAll(cwd, `agentbench: implement ${task.featureId}`);
    const stats = await diffStats(cwd, before, after);
    log(`Implementation snapshot ${after.slice(0, 8)} · ${stats.filesChanged} files · +${stats.additions} −${stats.deletions}`);
    update(expId, (e) => { Object.assign(findFeature(e, task.featureId).impl[task.arm], { after, stats }); });
  },

  async parseSpec({ expId, task }) {
    const text = lastResult(task, 'author');
    const spec = extractBlock(text, '<<<SPEC>>>') ?? text;
    if (!spec.trim()) throw new Error('The spec writer returned no content.');
    update(expId, (e) => { const f = findFeature(e, task.featureId); f.spec = stripFences(spec).trim() + '\n'; f.specGeneratedAt = now(); });
  },

  async parseTests({ expId, task }) {
    const text = lastResult(task, 'author');
    const yaml = stripFences(extractBlock(text, '<<<TESTS>>>') ?? text).trim() + '\n';
    const { errors } = parseSuite(yaml);
    update(expId, (e) => { const f = findFeature(e, task.featureId); f.tests = yaml; f.testErrors = errors; f.testsGeneratedAt = now(); });
  },

  async evaluate({ expId, taskId, task, cwd, log }) {
    const exp = get(expId);
    const f = findFeature(exp, task.featureId);
    const { suite, errors } = parseSuite(f.tests || '');
    if (errors.length) throw new Error(`Test suite is invalid: ${errors.join(' ')}`);
    const impl = f.impl?.[task.arm];
    if (!impl?.after) throw new Error('This arm has no completed implementation of the feature.');
    await resetWorkingTree(cwd);
    const evaluatedCommit = await headSha(cwd);
    const setResult = (patch) => update(expId, (e) => {
      const ff = findFeature(e, task.featureId);
      ff.results[task.arm] = { ...(ff.results[task.arm] || {}), ...patch };
    });
    setResult({ status: 'running', cases: [], startedAt: now(), evaluatedCommit, suiteHash: hash(f.tests) });

    try {
      if (suite.setup) {
        log(`$ ${suite.setup}`);
        const r = await runCmd(suite.setup, [], { cwd, shell: true, timeoutMs: 900_000, signal: controller(taskId).signal, onLine: (l) => log(l.slice(0, 400)) });
        if (r.code !== 0) {
          // Keep the end of the output (progress bars redraw with \r, so split on it too): it is
          // the only record of why the test environment could not be prepared.
          const tail = `${r.stdout}\n${r.stderr}`.split(/\r?\n|\r/).map((l) => l.trimEnd()).filter(Boolean).slice(-25).join('\n');
          const why = r.timedOut ? 'timed out after 15 minutes' : `exited with ${r.code}`;
          log(`Setup ${why}; continuing, but command cases that need it will fail for reasons unrelated to the implementation.`);
          if (tail) log(`Setup output (last lines):\n${tail}`);
          setResult({ setup: { ok: false, code: r.code, timedOut: r.timedOut, tail: tail.slice(-4000) } });
        } else setResult({ setup: { ok: true } });
      }
      const cases = [];
      for (const c of suite.cases) {
        if (controller(taskId).signal.aborted) break;
        log(`▶ ${c.id} ${c.title || ''}`);
        let r;
        if (c.kind === 'judge') {
          const diff = await diffText(cwd, impl.before, impl.after);
          const step = { id: `judge-${c.id}`, readOnly: true, rosetta: false };
          const res = await runAgentStep(expId, taskId, step, judgePrompt({ spec: f.spec, testCase: c, diff }), null);
          let v = null;
          try { v = JSON.parse(stripFences(extractBlock(res.resultText, '<<<VERDICT>>>') || '').trim()); } catch {}
          r = v
            ? { pass: !!v.pass, score: Math.max(0, Math.min(1, Number(v.score ?? (v.pass ? 1 : 0)))), reason: String(v.reason || ''), durationMs: res.durationMs }
            : { pass: false, score: 0, reason: `Judge returned no verdict${res.error ? `: ${res.error}` : ''}`, durationMs: res.durationMs };
        } else {
          r = await runCommandCase(cwd, c, controller(taskId).signal);
        }
        log(`${r.pass ? '✔ PASS' : '✘ FAIL'} ${c.id} — ${r.reason}`);
        cases.push({ id: c.id, title: c.title || '', covers: c.covers || [], kind: c.kind, weight: c.weight, ...r });
        setResult({ cases: [...cases] });
      }
      const totalW = cases.reduce((s, c) => s + c.weight, 0) || 1;
      setResult({
        status: 'done',
        endedAt: now(),
        score: cases.reduce((s, c) => s + c.weight * c.score, 0) / totalW,
        passed: cases.filter((c) => c.pass).length,
        total: suite.cases.length,
      });
    } catch (e) {
      setResult({ status: 'failed', error: e.message });
      throw e;
    } finally {
      await resetWorkingTree(cwd);
    }
  },
};

const hash = (s) => { let h = 0; for (let i = 0; i < (s || '').length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(16); };

// ---------- high-level operations used by the API ----------
export function createExperiment(input) {
  const sourcePath = path.resolve(String(input.sourcePath || ''));
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isDirectory()) throw new Error('The selected repository folder does not exist.');
  const arms = (input.arms || []).filter((a) => ARMS[a]);
  if (!arms.length) throw new Error('Select at least one arm.');
  const adapter = getAdapter(input.agent || 'claude-code');
  const exp = {
    id: newId('x_'),
    name: String(input.name || path.basename(sourcePath)).slice(0, 120),
    sourcePath,
    createdAt: now(),
    agent: adapter.id,
    model: input.model || adapter.defaultModel || 'sonnet',
    graphifyInitMode: input.graphifyInitMode === 'cli' ? 'cli' : 'agent',
    setupCommand: (input.setupCommand || '').trim(),
    maxBudgetUsd: Number(input.maxBudgetUsd) || null,
    prices: adapter.userPriced ? cleanPrices(input.prices) : null,
    parallel: input.parallel !== false,
    arms: Object.keys(ARMS).filter((a) => arms.includes(a)),
    // Both arm copies the Rosetta arm's setup instead of running Rosetta init again (on by default).
    sharedRosettaInit: input.sharedRosettaInit !== false && arms.includes('rosetta') && arms.includes('both'),
    prompts: { ...DEFAULT_PROMPTS, ...(input.prompts || {}) },
    armState: {},
    tasks: {},
    features: [],
  };
  create(exp);
  prepare(exp.id);
  return exp;
}

export function prepare(expId) {
  const exp = get(expId);
  const steps = [{ type: 'fn', fn: 'prepareWorkspaces', label: 'Create isolated workspaces (git clone per arm)' }];
  if (exp.setupCommand) {
    for (const arm of [...exp.arms, REFERENCE]) {
      steps.push({ type: 'cmd', label: `Setup · ${ARMS[arm]?.label || 'Reference'}`, command: exp.setupCommand, arm, timeoutSec: 1800 });
    }
  }
  const id = startTask(expId, { kind: 'prepare', label: 'Prepare workspaces', steps });
  update(expId, (e) => { e.prepareTaskId = id; });
  return id;
}

function initSteps(exp, arm) {
  const a = ARMS[arm];
  const steps = [];
  // Shared Rosetta setup: the Both arm starts from the Rosetta arm's initialized workspace and
  // adds only Graphify, so Graphify is the only difference between the two arms.
  const shared = arm === 'both' && exp.sharedRosettaInit;
  if (shared) {
    steps.push({ id: 'adopt-rosetta', type: 'fn', fn: 'adoptRosettaInit', label: "Copy the Rosetta arm's initialized workspace (shared Rosetta setup)" });
  }
  if (a.graphify) {
    const platform = getAdapter(exp.agent).graphifyPlatform || 'claude';
    if (platform === 'gemini') {
      steps.push({ id: 'gfx-install', type: 'fn', fn: 'graphifyGemini', label: 'Install Graphify for Gemini CLI into this workspace (GEMINI.md, hook, project skill)' });
    } else if (platform === 'copilot') {
      // Graphify's Copilot install writes .copilot/skills/, which Copilot CLI does not read as a
      // project skill folder; the next step moves it to .github/skills/, which it does read.
      steps.push({ id: 'gfx-install', type: 'cmd', label: 'Install Graphify skill for Copilot into this workspace (--project)', command: '{{graphify}} copilot install --project' });
      steps.push({ id: 'gfx-copilot-skill', type: 'fn', fn: 'moveCopilotSkill', label: 'Move the Graphify skill to .github/skills (where Copilot CLI looks)' });
    } else {
      steps.push({ id: 'gfx-install', type: 'cmd', label: 'Install Graphify skill into this workspace (--project)', command: `{{graphify}} install --project${platform === 'claude' ? '' : ` --platform ${platform}`}` });
    }
    if (exp.graphifyInitMode === 'cli') {
      steps.push({ id: 'gfx-extract', type: 'cmd', label: 'Build knowledge graph (code-only, no LLM)', command: '{{graphify}} extract . --code-only' });
      steps.push({ id: 'gfx-cluster', type: 'cmd', label: 'Cluster graph + report (no LLM labels)', command: '{{graphify}} cluster-only . --no-label', allowFail: true });
    } else {
      steps.push({ id: 'gfx-agent', type: 'agent', label: 'Build knowledge graph via agent (/graphify)', prompt: exp.prompts.initGraphifyAgent, rosetta: a.rosetta });
    }
    steps.push({ id: 'gfx-cost', type: 'fn', fn: 'graphifyCost', label: 'Collect Graphify extraction cost' });
  }
  if (a.rosetta && !shared) {
    steps.push({ id: 'rosetta-init', type: 'agent', label: 'Rosetta init-workspace-flow', prompt: exp.prompts.initRosetta, rosetta: true });
  }
  steps.push({ id: 'commit', type: 'fn', fn: 'commitInit', label: arm === 'baseline' ? 'Snapshot (control arm — no initialization)' : 'Snapshot initialized workspace' });
  return steps;
}

export function initArms(expId, arms) {
  const exp = get(expId);
  const prepTask = exp.tasks[exp.prepareTaskId];
  if (prepTask?.status !== 'done') throw new Error('Workspaces are not ready yet.');
  let targets = (arms?.length ? arms : exp.arms).filter((a) => exp.arms.includes(a));
  // The Both arm reuses the Rosetta arm's setup: start Rosetta too if it has not been initialized
  // and is not running. Arms are kept in ARMS order, so one-at-a-time runs do Rosetta first.
  if (exp.sharedRosettaInit && targets.includes('both') && !targets.includes('rosetta')) {
    const rt = exp.tasks[exp.armState.rosetta?.initTaskId];
    if (!exp.armState.rosetta?.initialized && !['queued', 'running', 'awaiting_input'].includes(rt?.status)) targets.push('rosetta');
  }
  targets = Object.keys(ARMS).filter((a) => targets.includes(a));
  const defs = targets
    .filter((arm) => {
      const t = exp.tasks[exp.armState[arm]?.initTaskId];
      return !t || ['failed', 'cancelled', 'interrupted'].includes(t.status) || (t.status === 'done' && arms?.length);
    })
    .map((arm) => ({ arm, def: { kind: 'init', arm, label: `Initialize · ${ARMS[arm].label}`, steps: initSteps(exp, arm) } }));
  return runMany(expId, defs, (arm, id) => update(expId, (e) => { e.armState[arm].initTaskId = id; e.armState[arm].initialized = false; }));
}

/** Start tasks in parallel, or one after another when the experiment is set to sequential. */
function runMany(expId, defs, onCreated) {
  const exp = get(expId);
  if (exp.parallel) {
    return defs.map(({ arm, def }) => { const id = startTask(expId, def); onCreated(arm, id); return id; });
  }
  const ids = defs.map(({ arm, def }) => { const id = createTask(expId, def); onCreated(arm, id); return id; });
  (async () => {
    for (const id of ids) {
      if (get(expId).tasks[id]?.status !== 'queued') continue;
      advance(expId, id);
      await waitForTask(expId, id);
    }
  })();
  return ids;
}

export function createFeature(expId, request) {
  request = String(request || '').trim();
  if (!request) throw new Error('Describe the feature to implement.');
  const exp = get(expId);
  if (exp.tasks[exp.prepareTaskId]?.status !== 'done') throw new Error('Workspaces are not ready yet.');
  const featureId = `FEAT-${String(exp.features.length + 1).padStart(3, '0')}`;
  update(expId, (e) => {
    e.features.push({
      id: featureId, request, createdAt: now(),
      spec: '', tests: '', testErrors: [],
      specTaskId: null, testsTaskId: null, implTasks: {}, evalTasks: {}, impl: {}, results: {},
      specLocked: false,
    });
  });
  generateSpec(expId, featureId);
  return featureId;
}

export function generateSpec(expId, featureId) {
  const f = findFeature(get(expId), featureId);
  if (f.specLocked) throw new Error('The spec is locked because implementation has started.');
  const id = startTask(expId, {
    kind: 'spec', featureId, label: `Write specification · ${featureId}`,
    steps: [
      { id: 'author', type: 'agent', label: 'Neutral spec writer (read-only, no plugins)', prompt: specPrompt({ featureId, request: f.request }), readOnly: true },
      { id: 'parse', type: 'fn', fn: 'parseSpec', label: 'Extract specification' },
    ],
  });
  update(expId, (e) => { findFeature(e, featureId).specTaskId = id; });
  return id;
}

export function generateTests(expId, featureId) {
  const f = findFeature(get(expId), featureId);
  if (!f.spec.trim()) throw new Error('Write or generate the specification first.');
  const id = startTask(expId, {
    kind: 'tests', featureId, label: `Write test suite · ${featureId}`,
    steps: [
      { id: 'author', type: 'agent', label: 'Neutral QA writer (read-only, no plugins)', prompt: testsPrompt({ featureId, spec: f.spec, platform: process.platform }), readOnly: true },
      { id: 'parse', type: 'fn', fn: 'parseTests', label: 'Extract and validate test suite' },
    ],
  });
  update(expId, (e) => { findFeature(e, featureId).testsTaskId = id; });
  return id;
}

export function saveFeature(expId, featureId, patch) {
  update(expId, (e) => {
    const f = findFeature(e, featureId);
    if (typeof patch.spec === 'string') {
      if (f.specLocked) throw new Error('The spec is locked because implementation has started.');
      f.spec = patch.spec;
    }
    if (typeof patch.tests === 'string') {
      f.tests = patch.tests;
      f.testErrors = parseSuite(patch.tests).errors;
    }
  });
}

const IMPL_PROMPT_KEY = { baseline: 'implBaseline', rosetta: 'implRosetta', graphify: 'implGraphify', both: 'implBoth' };

export function implement(expId, featureId, arms) {
  const exp = get(expId);
  const f = findFeature(exp, featureId);
  if (!f.spec.trim()) throw new Error('The feature has no specification yet.');
  const targets = (arms?.length ? arms : exp.arms).filter((a) => exp.arms.includes(a));
  const notReady = targets.filter((a) => !exp.armState[a]?.initialized);
  if (notReady.length) throw new Error(`Initialize these arms first: ${notReady.map((a) => ARMS[a].label).join(', ')}`);
  if (targets.includes('both') && exp.sharedRosettaInit && exp.armState.both?.sharedFrom?.commit !== exp.armState.rosetta?.initCommit) {
    throw new Error('Rosetta + Graphify was built on an older Rosetta setup. Re-initialize Rosetta + Graphify first, so both arms start from the same Rosetta setup.');
  }
  const busy = targets.filter((a) => ['running', 'queued', 'awaiting_input'].includes(exp.tasks[f.implTasks[a]]?.status));
  if (busy.length) throw new Error(`Already implementing in: ${busy.map((a) => ARMS[a].label).join(', ')}`);
  update(expId, (e) => { findFeature(e, featureId).specLocked = true; });
  const defs = targets.map((arm) => ({
    arm,
    def: {
      kind: 'implement', arm, featureId, label: `Implement ${featureId} · ${ARMS[arm].label}`,
      steps: [
        { id: 'before', type: 'fn', fn: 'snapshotBefore', label: 'Record starting point' },
        { id: 'impl', type: 'agent', label: ARMS[arm].rosetta ? 'Agent implementation via Rosetta /coding-flow' : 'Agent implementation', prompt: render(exp.prompts[IMPL_PROMPT_KEY[arm]], { spec: f.spec }), rosetta: ARMS[arm].rosetta },
        { id: 'commit', type: 'fn', fn: 'commitImpl', label: 'Snapshot implementation and measure diff' },
      ],
    },
  }));
  return runMany(expId, defs, (arm, id) => update(expId, (e) => { findFeature(e, featureId).implTasks[arm] = id; }));
}

export function evaluate(expId, featureId, arms) {
  const exp = get(expId);
  const f = findFeature(exp, featureId);
  const { errors } = parseSuite(f.tests || '');
  if (errors.length) throw new Error(`Fix the test suite first: ${errors[0]}`);
  const targets = (arms?.length ? arms : exp.arms).filter((a) => f.impl?.[a]?.after);
  if (!targets.length) throw new Error('No arm has finished implementing this feature yet.');
  // Evaluations run one arm at a time: test commands may bind ports or share caches.
  const ids = targets.map((arm) => {
    const id = createTask(expId, {
      kind: 'evaluate', arm, featureId, label: `Evaluate ${featureId} · ${ARMS[arm].label}`,
      steps: [{ id: 'eval', type: 'fn', fn: 'evaluate', label: 'Run acceptance tests' }],
    });
    update(expId, (e) => { findFeature(e, featureId).evalTasks[arm] = id; });
    return id;
  });
  (async () => {
    for (const id of ids) {
      if (get(expId).tasks[id]?.status !== 'queued') continue;
      advance(expId, id);
      await waitForTask(expId, id);
    }
  })();
  return ids;
}

export function updateSettings(expId, patch) {
  update(expId, (e) => {
    if (patch.prompts) e.prompts = { ...e.prompts, ...patch.prompts };
    if (patch.model) e.model = String(patch.model);
    if ('maxBudgetUsd' in patch) e.maxBudgetUsd = Number(patch.maxBudgetUsd) || null;
    if ('parallel' in patch) e.parallel = !!patch.parallel;
    if (patch.name) e.name = String(patch.name).slice(0, 120);
    if ('prices' in patch && getAdapter(e.agent).userPriced) {
      e.prices = cleanPrices(patch.prices);
      repriceAll(e);
    }
  });
}

/** Recomputes estimated dollars for every agent session after the experiment's prices change. */
function repriceAll(e) {
  for (const t of Object.values(e.tasks || {})) {
    for (const seg of t.segments || []) {
      if (!seg.usage) continue;
      const next = priceUsage(seg.usage, e.prices);
      t.totals.costUsd += next - (seg.costUsd || 0);
      seg.costUsd = next;
    }
    if (Math.abs(t.totals.costUsd) < 1e-12) t.totals.costUsd = 0;
  }
}
