// GitHub Copilot CLI adapter: runs `copilot -p` non-interactively with JSONL output.
//
// Token usage comes from `--usage-output-file`, which Copilot writes when the session ends:
// per-model token counts (subagents and background work included), AI credits
// (totalNanoAiu / 1e9) and premium requests. Copilot does not report a dollar cost, so
// costUsd stays 0 and the UI shows AI credits (or premium requests on legacy billing).
// Copilot emits no per-call usage while it runs, so live token counters stay at 0 and the
// final numbers appear when each session ends.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME } from '../store.js';
import { IS_WIN, killTree, runCmd, which } from '../proc.js';
import { graphifyInArgs } from '../toolstats.js';

export const COPILOT_DIR = path.join(HOME, 'tools', 'copilot');
const exeName = IS_WIN ? 'copilot.exe' : 'copilot';
const platformPkg = () => `copilot-${process.platform}-${process.arch}`;

/** Native binary inside an npm install of @github/copilot rooted at `nodeModules`. */
function nativeIn(nodeModules) {
  const candidates = [
    path.join(nodeModules, '@github', platformPkg(), exeName),
    path.join(nodeModules, '@github', 'copilot', 'node_modules', '@github', platformPkg(), exeName),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * Locates the Copilot CLI. Order: COPILOT_CLI_PATH, AgentBench's own install
 * (data/tools/copilot), then a global install on PATH. npm's `copilot.cmd` shim is resolved
 * to the native binary, so prompts are passed as real arguments without cmd.exe quoting.
 * Returns { cmd, pre } where `pre` holds extra leading args (for the node loader fallback).
 */
export async function findCopilot() {
  const override = process.env.COPILOT_CLI_PATH;
  if (override && fs.existsSync(override)) {
    // A .js/.mjs path (such as npm's loader) runs under the current Node.
    return /\.(c|m)?js$/i.test(override) ? { cmd: process.execPath, pre: [override] } : { cmd: override, pre: [] };
  }
  const local = nativeIn(path.join(COPILOT_DIR, 'node_modules'));
  if (local) return { cmd: local, pre: [] };
  const onPath = await which('copilot');
  if (!onPath) return null;
  // A real binary (or, off Windows, npm's executable loader script) can be spawned directly.
  if (IS_WIN ? /\.exe$/i.test(onPath) : true) return { cmd: onPath, pre: [] };
  const dir = path.dirname(onPath);
  const native = nativeIn(path.join(dir, 'node_modules'));
  if (native) return { cmd: native, pre: [] };
  const loader = path.join(dir, 'node_modules', '@github', 'copilot', 'npm-loader.js');
  if (fs.existsSync(loader)) return { cmd: process.execPath, pre: [loader] };
  return null;
}

const truncate = (s, n) => (s.length > n ? s.slice(0, n) + ` … (+${s.length - n} chars)` : s);

function summarizeArgs(args) {
  if (!args) return '';
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return truncate(args, 220); } }
  const pick = args.command ?? args.path ?? args.file_path ?? args.filePath ?? args.pattern ?? args.query ?? args.url ?? args.description ?? args.prompt;
  return truncate(pick !== undefined ? String(pick) : JSON.stringify(args), 220);
}

function resultText(r) {
  if (!r) return '';
  if (typeof r === 'string') return r;
  return String(r.content ?? r.detailedContent ?? r.textResultForLlm ?? JSON.stringify(r));
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const tc = (d, k) => d?.[k]?.tokenCount || 0;

/**
 * Converts Copilot's usage report (usage file or session.shutdown event) into
 * AgentBench's disjoint buckets. `tokenDetails` is already disjoint; `usage.inputTokens`
 * includes cached tokens, so it is reduced by cache reads and writes when it is the only source.
 */
function usageFromReport(rep) {
  const u = emptyUsage();
  if (!rep) return u;
  const models = Object.values(rep.modelMetrics || {});
  if (models.length) {
    for (const m of models) {
      if (m.tokenDetails) {
        u.input += tc(m.tokenDetails, 'input'); u.output += tc(m.tokenDetails, 'output');
        u.cacheRead += tc(m.tokenDetails, 'cache_read'); u.cacheWrite += tc(m.tokenDetails, 'cache_write');
      } else if (m.usage) {
        const cr = m.usage.cacheReadTokens || 0, cw = m.usage.cacheWriteTokens || 0;
        u.input += Math.max(0, (m.usage.inputTokens || 0) - cr - cw);
        u.output += m.usage.outputTokens || 0; u.cacheRead += cr; u.cacheWrite += cw;
      }
    }
  } else if (rep.tokenDetails) {
    u.input = tc(rep.tokenDetails, 'input'); u.output = tc(rep.tokenDetails, 'output');
    u.cacheRead = tc(rep.tokenDetails, 'cache_read'); u.cacheWrite = tc(rep.tokenDetails, 'cache_write');
  }
  return u;
}

// Prompts longer than this go through a file, because Windows caps a command line at 32,767 chars.
const MAX_ARG_PROMPT = 24_000;

export const copilot = {
  id: 'github-copilot',
  name: 'GitHub Copilot CLI',
  supportsPlugins: true,
  /** Rosetta ships a Copilot build of its plugin in the same repository. */
  rosettaPlugin: 'rosetta-copilot',
  /** `graphify copilot install --project`; AgentBench then moves the skill to .github/skills. */
  graphifyPlatform: 'copilot',
  costUnit: 'credits',
  models: ['auto'],
  defaultModel: 'auto',
  modelHint: "'auto' lets Copilot pick. Or type a Copilot model id (run copilot, then /model, to list them).",

  async detect() {
    const c = await findCopilot();
    if (!c) return { ok: false };
    const v = await runCmd(c.cmd, [...c.pre, '--version'], { timeoutMs: 30000 });
    const out = (v.stdout || v.stderr).trim();
    if (v.code !== 0 || /blocked|Device Guard|Application Control/i.test(out)) {
      return { ok: false, path: c.cmd, error: out.split(/\r?\n/)[0] };
    }
    const version = out.split(/\r?\n/)[0];
    // A remote listing fails fast with "Not authenticated" when nobody is signed in.
    const auth = await runCmd(c.cmd, [...c.pre, 'sessions', 'list', '--remote', '--json', '--limit', '1'], { timeoutMs: 30000 });
    const text = `${auth.stdout}\n${auth.stderr}`;
    const loggedIn = auth.code === 0 || !/not authenticated|authenticate|login/i.test(text);
    const tokenEnv = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'].find((k) => process.env[k]);
    return { ok: true, version, path: c.cmd, loggedIn: loggedIn || !!tokenEnv, tokenEnv: tokenEnv || null };
  },

  /**
   * Same contract as claudeCode.run. Differences:
   *  - appendSystemPrompt has no CLI flag, so it is appended to the first prompt of a session.
   *  - readOnly maps to deny rules for file writes and shell commands.
   *  - maxBudgetUsd is not supported (Copilot meters AI credits, not dollars).
   */
  async run(o) {
    const c = await findCopilot();
    if (!c) {
      return { sessionId: o.resume || null, usage: emptyUsage(), costUsd: 0, credits: 0, premiumRequests: 0, turns: 0, durationMs: 0, resultText: '', isError: true, aborted: false, error: 'GitHub Copilot CLI is not installed. Install it on the Overview page.', models: [] };
    }
    const sessionId = o.resume || randomUUID();
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbench-copilot-'));
    const usageFile = path.join(scratch, 'usage.json');

    let prompt = o.prompt;
    if (!o.resume && o.appendSystemPrompt) prompt = `${prompt}\n\n---\n\n${o.appendSystemPrompt}`;
    const args = [...c.pre];
    if (prompt.length > MAX_ARG_PROMPT) {
      const f = path.join(scratch, 'prompt.md');
      fs.writeFileSync(f, prompt);
      args.push('-p', `Your complete task is in the file ${f}. Read the whole file first, then carry out the task exactly as written there.`, '--add-dir', scratch);
    } else {
      args.push('-p', prompt);
    }
    args.push('--output-format', 'json', '--yolo', '--no-ask-user', '--no-auto-update', '--no-color',
      '--usage-output-file', usageFile, '--add-dir', o.cwd);
    if (o.resume) args.push('--resume', o.resume);
    else args.push('--session-id', sessionId);
    if (o.model && o.model !== 'auto') args.push('--model', o.model);
    for (const d of o.pluginDirs || []) args.push('--plugin-dir', d);
    if (o.readOnly) args.push('--deny-tool=write', '--deny-tool=shell');

    const started = Date.now();
    const child = spawn(c.cmd, args, { cwd: o.cwd, env: { ...process.env, ...(o.env || {}) }, windowsHide: true });
    const onAbort = () => killTree(child);
    o.signal?.addEventListener('abort', onAbort);
    o.onEvent?.({ kind: 'session', sessionId });

    let shutdown = null;
    let turns = 0;
    let lastText = '';
    let errorMsg = null;
    let sawAssistant = false;
    const models = new Set();
    const rawLines = [];
    let stderr = '';
    let buf = '';
    const log = (entries) => entries.length && o.onEvent?.({ kind: 'log', entries });

    const handle = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch {
        rawLines.push(line);
        log([{ t: 'raw', text: truncate(line, 400) }]);
        return;
      }
      const d = ev.data || {};
      const sub = !!(d.parentToolCallId || d.agentId);
      switch (ev.type) {
        case 'session.start':
          log([{ t: 'sys', text: `Session started · Copilot CLI ${d.copilotVersion || ''}`.trim() }]);
          break;
        case 'session.resume':
          log([{ t: 'sys', text: `Session resumed · model ${d.selectedModel || '?'}` }]);
          break;
        case 'session.model_change':
          if (d.newModel) { models.add(d.newModel); log([{ t: 'sys', text: `Model ${d.newModel}${d.reasoningEffort ? ` · effort ${d.reasoningEffort}` : ''}` }]); }
          break;
        case 'assistant.message': {
          sawAssistant = true;
          if (d.model) models.add(d.model);
          const entries = [];
          if (typeof d.content === 'string' && d.content.trim()) {
            entries.push({ t: 'text', sub, text: d.content });
            if (!sub) lastText = d.content;
          }
          for (const r of d.toolRequests || []) entries.push({ t: 'tool', sub, name: r.name, text: summarizeArgs(r.arguments), gfx: graphifyInArgs(r.arguments) });
          log(entries);
          break;
        }
        case 'tool.execution_complete':
          log([{ t: 'result', sub, error: d.success === false, text: truncate(resultText(d.result || d.error), 600) }]);
          break;
        case 'subagent.started':
          if (d.model) models.add(d.model);
          log([{ t: 'sys', text: `Subagent ${d.agentDisplayName || d.agentName || ''} started${d.model ? ` · ${d.model}` : ''}` }]);
          break;
        case 'assistant.turn_end':
          if (!sub) turns++;
          break;
        case 'session.shutdown':
          shutdown = d;
          break;
        case 'abort':
          errorMsg = `Aborted: ${d.reason || 'unknown reason'}`;
          break;
        default:
          if (/error/i.test(ev.type)) {
            errorMsg = d.message || d.error || JSON.stringify(d);
            log([{ t: 'result', error: true, text: truncate(String(errorMsg), 600) }]);
          }
      }
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) handle(line);
      }
    });
    child.stderr.on('data', (x) => { stderr = (stderr + x.toString()).slice(-20_000); });
    child.stdin.end();

    const code = await new Promise((resolve) => {
      child.on('error', (e) => { stderr += e.message; resolve(-1); });
      child.on('close', resolve);
    });
    if (buf.trim()) handle(buf.trim());
    o.signal?.removeEventListener('abort', onAbort);

    let report = null;
    try { report = JSON.parse(fs.readFileSync(usageFile, 'utf8')); } catch {}
    try { fs.rmSync(scratch, { recursive: true, force: true }); } catch {}
    const hasModels = (r) => r && Object.keys(r.modelMetrics || {}).length > 0;
    const src = hasModels(report) ? report : shutdown || report;
    const usage = usageFromReport(src);
    for (const m of Object.keys(src?.modelMetrics || {})) models.add(m);
    const credits = (src?.totalNanoAiu || 0) / 1e9;
    const premiumRequests = src?.totalPremiumRequestCost ?? src?.totalPremiumRequests ?? 0;

    const failText = (stderr.trim() || rawLines.join('\n').trim());
    const isError = code !== 0 || !!errorMsg || !sawAssistant;
    return {
      sessionId,
      usage,
      costUsd: 0,
      credits,
      premiumRequests,
      turns,
      durationMs: Date.now() - started,
      resultText: lastText,
      isError,
      aborted: !!o.signal?.aborted,
      error: isError ? (errorMsg || truncate(failText, 2000) || `copilot exited with code ${code}`) : null,
      models: [...models],
    };
  },
};
