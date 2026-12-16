// Google Gemini CLI adapter: runs `gemini -p` headless with stream-json output, signed in with a
// Gemini API key (from AI Studio).
//
// Isolation: every run sets GEMINI_CLI_HOME to a Gemini home folder that AgentBench owns
// (data/tools/gemini-home/<kind>), so nothing from the user's own ~/.gemini (extensions,
// skills, GEMINI.md, settings) leaks into an arm. There are three homes:
//   plain    - no extensions (Baseline, Graphify, and all non-Rosetta work)
//   readonly - no extensions, file-writing and shell tools removed (spec, tests, judge)
//   rosetta  - Rosetta installed as a Gemini CLI extension (Rosetta and Both arms)
// Rosetta ships no Gemini CLI plugin, so AgentBench converts Rosetta's Antigravity build
// (skills, agents, always-on rules) into a Gemini extension; see buildRosettaExtension().
//
// Usage: the final `result` event has per-model token stats (subagents included). Gemini CLI
// reports no price, so costUsd is 0 here and the pipeline estimates dollars from the prices the
// user entered for the experiment. There are no live counters; numbers appear when a session ends.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../store.js';
import { IS_WIN, killTree, runCmd, which } from '../proc.js';
import { readSettings } from '../settings.js';
import { graphifyInArgs } from '../toolstats.js';

export const GEMINI_DIR = path.join(HOME, 'tools', 'gemini');
const HOMES_DIR = path.join(HOME, 'tools', 'gemini-home');
const EXT_BUILD_DIR = path.join(HOME, 'tools', 'gemini-ext');
const BUNDLE_REL = path.join('node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');
// Bump when the Rosetta conversion changes, so existing homes are rebuilt.
const CONVERTER_VERSION = 1;

/**
 * Locates Gemini CLI. Order: GEMINI_CLI_PATH, AgentBench's own install (data/tools/gemini),
 * then a global install on PATH. The npm `.cmd` shim is resolved to the JS bundle, which runs
 * under the current Node, so prompts are never re-quoted by cmd.exe.
 */
export async function findGemini() {
  const override = process.env.GEMINI_CLI_PATH;
  if (override && fs.existsSync(override)) {
    return /\.(c|m)?js$/i.test(override) ? { cmd: process.execPath, pre: [override] } : { cmd: override, pre: [] };
  }
  const local = path.join(GEMINI_DIR, BUNDLE_REL);
  if (fs.existsSync(local)) return { cmd: process.execPath, pre: [local] };
  const onPath = await which('gemini');
  if (!onPath) return null;
  const bundle = path.join(path.dirname(onPath), BUNDLE_REL);
  if (fs.existsSync(bundle)) return { cmd: process.execPath, pre: [bundle] };
  return IS_WIN && /\.(cmd|bat|ps1)$/i.test(onPath) ? null : { cmd: onPath, pre: [] };
}

/** The API key and where it came from. Environment variables win over the saved key. */
export function geminiKey() {
  for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY']) if (process.env[k]) return { key: process.env[k], source: k };
  const saved = readSettings().geminiApiKey;
  return saved ? { key: saved, source: 'settings' } : { key: null, source: null };
}

const READ_ONLY_EXCLUDE = ['write_file', 'replace', 'run_shell_command', 'write_todos', 'save_memory'];

function homeSettings(kind) {
  const s = {
    security: { auth: { selectedType: 'gemini-api-key' }, folderTrust: { enabled: false } },
    general: { enableAutoUpdate: false, enableAutoUpdateNotification: false },
    privacy: { usageStatisticsEnabled: false },
    telemetry: { enabled: false },
  };
  if (kind === 'readonly') s.tools = { exclude: READ_ONLY_EXCLUDE };
  return s;
}

const stripFrontmatter = (s) => s.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
const firstDescription = (md) => (md.match(/^description:\s*"?(.*?)"?\s*$/m) || [])[1] || '';

/**
 * Converts a Rosetta plugin build (Antigravity layout: rules/, skills/, agents/) into a Gemini
 * CLI extension: skills and agents are copied, the always-on rules become the extension's
 * GEMINI.md context, and every `*-flow` skill also gets a slash command (/coding-flow, ...).
 */
function buildRosettaExtension(srcDir, outDir, installedPath) {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'commands'), { recursive: true });
  for (const sub of ['skills', 'agents']) {
    if (fs.existsSync(path.join(srcDir, sub))) fs.cpSync(path.join(srcDir, sub), path.join(outDir, sub), { recursive: true });
  }
  let version = '0.0.0';
  try { version = JSON.parse(fs.readFileSync(path.join(srcDir, 'plugin.json'), 'utf8')).version || version; } catch {}

  const rulesDir = path.join(srcDir, 'rules');
  const rules = fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir).filter((f) => f.endsWith('.md')).sort() : [];
  // bootstrap-alwayson first, as in the Claude plugin's session-start hooks.
  rules.sort((a, b) => (b.startsWith('bootstrap') ? 1 : 0) - (a.startsWith('bootstrap') ? 1 : 0));
  const context = [
    '# Rosetta (installed as a Gemini CLI extension)',
    `Rosetta Plugin Path: ${installedPath}`,
    'SKILLs resolve to `skills/<name>/SKILL.md` and SUBAGENTs to `agents/<name>.md` under that path; WORKFLOWs/COMMANDs are the `skills/*-flow` skills. Activate a skill with the activate_skill tool, or read its SKILL.md from the plugin path.',
    ...rules.map((f) => stripFrontmatter(fs.readFileSync(path.join(rulesDir, f), 'utf8'))),
  ].join('\n\n');
  fs.writeFileSync(path.join(outDir, 'GEMINI.md'), context + '\n');

  const skillsDir = path.join(outDir, 'skills');
  const flows = fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir).filter((d) => /-flow$/.test(d) && fs.existsSync(path.join(skillsDir, d, 'SKILL.md'))) : [];
  for (const flow of flows) {
    const desc = firstDescription(fs.readFileSync(path.join(skillsDir, flow, 'SKILL.md'), 'utf8'));
    const prompt = `Run the Rosetta workflow \`${flow}\`: activate the skill \`${flow}\` (Rosetta plugin file skills/${flow}/SKILL.md) and execute it FULLY, phase by phase.\n\nRequest:\n{{args}}`;
    fs.writeFileSync(path.join(outDir, 'commands', `${flow}.toml`),
      `description = ${JSON.stringify(`Rosetta workflow: ${desc}`.slice(0, 300))}\nprompt = ${JSON.stringify(prompt)}\n`);
  }
  fs.writeFileSync(path.join(outDir, 'gemini-extension.json'), JSON.stringify({
    name: 'rosetta', version, description: 'Rosetta (converted from the Antigravity plugin by AgentBench)', contextFileName: 'GEMINI.md',
  }, null, 2));
  return { version, flows: flows.length };
}

/** Prepares a Gemini home folder and returns its path (the GEMINI_CLI_HOME value). */
export async function ensureGeminiHome(kind, rosettaSrc) {
  const home = path.join(HOMES_DIR, kind);
  const dotGemini = path.join(home, '.gemini');
  fs.mkdirSync(dotGemini, { recursive: true });
  fs.writeFileSync(path.join(dotGemini, 'settings.json'), JSON.stringify(homeSettings(kind), null, 2));
  if (kind !== 'rosetta') return home;
  if (!rosettaSrc || !fs.existsSync(rosettaSrc)) throw new Error('Rosetta is not installed. Clone it on the Overview page.');

  const installed = path.join(dotGemini, 'extensions', 'rosetta');
  let srcStamp = '';
  try { srcStamp = `${fs.statSync(path.join(rosettaSrc, 'plugin.json')).mtimeMs}:${fs.readFileSync(path.join(rosettaSrc, 'plugin.json'), 'utf8')}`; } catch {}
  const stamp = JSON.stringify({ CONVERTER_VERSION, rosettaSrc, srcStamp });
  const stampFile = path.join(home, 'rosetta-stamp.json');
  const current = fs.existsSync(path.join(installed, 'gemini-extension.json')) && fs.existsSync(stampFile) && fs.readFileSync(stampFile, 'utf8') === stamp;
  if (current) return home;

  const built = path.join(EXT_BUILD_DIR, 'rosetta');
  buildRosettaExtension(rosettaSrc, built, installed);
  fs.rmSync(installed, { recursive: true, force: true });
  // Prefer Gemini's own installer (it records install metadata); fall back to a plain copy.
  const g = await findGemini();
  let ok = false;
  if (g) {
    const r = await runCmd(g.cmd, [...g.pre, 'extensions', 'install', built, '--consent', '--skip-settings'], {
      env: { ...process.env, GEMINI_CLI_HOME: home }, timeoutMs: 120_000,
    });
    ok = r.code === 0 && fs.existsSync(path.join(installed, 'gemini-extension.json'));
  }
  if (!ok) {
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.cpSync(built, installed, { recursive: true });
  }
  fs.writeFileSync(stampFile, stamp);
  return home;
}

const truncate = (s, n) => (s.length > n ? s.slice(0, n) + ` … (+${s.length - n} chars)` : s);

function summarizeArgs(args) {
  if (!args) return '';
  if (typeof args === 'string') return truncate(args, 220);
  const pick = args.command ?? args.file_path ?? args.dir_path ?? args.path ?? args.pattern ?? args.query ?? args.name ?? args.url ?? args.description ?? args.prompt;
  return truncate(pick !== undefined ? String(pick) : JSON.stringify(args), 220);
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

/**
 * Converts the stream `result` stats to AgentBench's disjoint buckets. Per model:
 * input_tokens = prompt tokens (cached included), cached = cache hits, input = fresh prompt
 * tokens, total_tokens - input_tokens = output + thinking (+ tool-use prompt) tokens.
 * Gemini's implicit caching has no separate cache-write charge, so cacheWrite stays 0.
 */
function usageFromStats(stats) {
  const u = emptyUsage();
  if (!stats) return u;
  const models = Object.values(stats.models || {});
  const rows = models.length ? models : [stats];
  for (const m of rows) {
    const prompt = m.input_tokens || 0, cached = m.cached || 0;
    u.input += m.input ?? Math.max(0, prompt - cached);
    u.cacheRead += cached;
    u.output += Math.max(m.output_tokens || 0, (m.total_tokens || 0) - prompt);
  }
  return u;
}

export const gemini = {
  id: 'gemini',
  name: 'Google Gemini CLI',
  supportsPlugins: true,
  /** Converted to a Gemini extension at run time; see buildRosettaExtension(). */
  rosettaPlugin: 'rosetta-antigravity',
  /** `graphify gemini install`, run by the pipeline with a temporary home; see FNS.graphifyGemini. */
  graphifyPlatform: 'gemini',
  /** Gemini CLI reports no price: dollars are estimated from the per-experiment prices. */
  costUnit: 'usd',
  userPriced: true,
  liveUsage: false,
  models: ['flash', 'pro', 'flash-lite'],
  defaultModel: 'flash',
  modelHint: "Gemini CLI aliases: 'flash', 'pro', 'flash-lite'. Or type a full model id, such as gemini-3-flash-preview.",

  async detect() {
    const g = await findGemini();
    if (!g) return { ok: false };
    const v = await runCmd(g.cmd, [...g.pre, '--version'], { timeoutMs: 60000, env: { ...process.env, GEMINI_CLI_HOME: path.join(HOMES_DIR, 'plain') } });
    const out = (v.stdout || v.stderr).trim();
    if (v.code !== 0 || /blocked|Device Guard|Application Control/i.test(out)) return { ok: false, path: g.pre[0] || g.cmd, error: out.split(/\r?\n/).pop() };
    const k = geminiKey();
    return { ok: true, version: out.split(/\r?\n/).pop(), path: g.pre[0] || g.cmd, keySet: !!k.key, keySource: k.source };
  },

  /**
   * Same contract as claudeCode.run. Differences:
   *  - appendSystemPrompt has no CLI flag, so it is appended to the first prompt of a session.
   *  - readOnly runs in the read-only home, where write and shell tools are excluded.
   *  - a non-empty pluginDirs (Rosetta arms) selects the Rosetta home; maxBudgetUsd is ignored.
   */
  async run(o) {
    const fail = (error) => ({ sessionId: o.resume || null, usage: emptyUsage(), costUsd: 0, turns: 0, durationMs: 0, resultText: '', isError: true, aborted: false, error, models: [] });
    const g = await findGemini();
    if (!g) return fail('Gemini CLI is not installed. Install it on the Overview page.');
    const { key } = geminiKey();
    if (!key) return fail('No Gemini API key. Add it on the Overview page (Toolchain → Gemini CLI), or set GEMINI_API_KEY before starting AgentBench.');
    const rosettaSrc = (o.pluginDirs || [])[0];
    let home;
    try { home = await ensureGeminiHome(rosettaSrc ? 'rosetta' : o.readOnly ? 'readonly' : 'plain', rosettaSrc); } catch (e) { return fail(e.message); }

    const sessionId = o.resume || randomUUID();
    let prompt = o.prompt;
    if (!o.resume && o.appendSystemPrompt) prompt = `${prompt}\n\n---\n\n${o.appendSystemPrompt}`;
    // The prompt goes in through stdin (no command-line length limit); -p only switches to headless.
    const args = [...g.pre, '-p', '', '--output-format', 'stream-json', '--approval-mode', 'yolo', '--skip-trust'];
    if (o.resume) args.push('--resume', o.resume);
    else args.push('--session-id', sessionId);
    if (o.model && o.model !== 'auto') args.push('--model', o.model);

    const env = { ...process.env, ...(o.env || {}), GEMINI_CLI_HOME: home, GEMINI_API_KEY: key };
    delete env.GOOGLE_API_KEY; delete env.GOOGLE_GENAI_USE_VERTEXAI; delete env.GOOGLE_GENAI_USE_GCA;
    const started = Date.now();
    const child = spawn(g.cmd, args, { cwd: o.cwd, env, windowsHide: true });
    const onAbort = () => killTree(child);
    o.signal?.addEventListener('abort', onAbort);
    o.onEvent?.({ kind: 'session', sessionId });

    let stats = null;
    let initModel = null;
    let resultStatus = null;
    let turns = 0;
    let text = '';
    let lastText = '';
    let inAssistant = false;
    let errorMsg = null;
    let sawAssistant = false;
    const models = new Set();
    const rawLines = [];
    let stderr = '';
    let buf = '';
    const log = (entries) => entries.length && o.onEvent?.({ kind: 'log', entries });
    const flushText = () => {
      if (text.trim()) { log([{ t: 'text', text }]); lastText = text; }
      text = '';
      inAssistant = false;
    };

    const handle = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch {
        rawLines.push(line);
        log([{ t: 'raw', text: truncate(line, 400) }]);
        return;
      }
      switch (ev.type) {
        case 'init':
          // ev.model may be an alias ('flash'); the real model ids come from the result stats.
          initModel = ev.model || null;
          log([{ t: 'sys', text: `Session started · Gemini CLI · model ${ev.model || '?'}` }]);
          break;
        case 'message':
          if (ev.role !== 'assistant') break;
          sawAssistant = true;
          if (!inAssistant) { turns++; inAssistant = true; }
          text += ev.content || '';
          break;
        case 'tool_use':
          flushText();
          log([{ t: 'tool', name: ev.tool_name, text: summarizeArgs(ev.parameters), gfx: graphifyInArgs(ev.parameters) }]);
          break;
        case 'tool_result':
          flushText();
          log([{ t: 'result', error: ev.status === 'error', text: truncate(String(ev.output || ev.error?.message || ''), 600) }]);
          break;
        case 'error':
          flushText();
          log([{ t: ev.severity === 'warning' ? 'sys' : 'result', error: ev.severity !== 'warning', text: truncate(String(ev.message || ''), 600) }]);
          break;
        case 'result':
          flushText();
          stats = ev.stats || null;
          resultStatus = ev.status;
          if (ev.status === 'error') errorMsg = ev.error?.message || 'Gemini CLI reported an error.';
          break;
        default:
          break;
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
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);

    const code = await new Promise((resolve) => {
      child.on('error', (e) => { stderr += e.message; resolve(-1); });
      child.on('close', resolve);
    });
    if (buf.trim()) handle(buf.trim());
    flushText();
    o.signal?.removeEventListener('abort', onAbort);

    for (const m of Object.keys(stats?.models || {})) models.add(m);
    if (!models.size && initModel) models.add(initModel);
    const failText = (stderr.trim() || rawLines.join('\n').trim());
    const isError = code !== 0 || resultStatus === 'error' || !!errorMsg || !sawAssistant;
    return {
      sessionId,
      usage: usageFromStats(stats),
      costUsd: 0,
      turns,
      durationMs: Date.now() - started,
      resultText: lastText,
      isError,
      aborted: !!o.signal?.aborted,
      error: isError ? (errorMsg || truncate(failText, 2000) || `gemini exited with code ${code}`) : null,
      models: [...models],
    };
  },
};
