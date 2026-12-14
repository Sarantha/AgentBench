// Prerequisite detection and one-click installers for the tools under test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOME } from './store.js';
import { IS_WIN, runCmd, which } from './proc.js';
import { adapters } from './agents/index.js';

export const TOOLS_DIR = path.join(HOME, 'tools');
export const ROSETTA_DIR = path.join(TOOLS_DIR, 'rosetta');
export const ROSETTA_PLUGIN_DIR = path.join(ROSETTA_DIR, 'plugins', 'rosetta-claude');

export const SHIM_DIR = path.join(TOOLS_DIR, 'shims');

/** Python interpreter inside uv's isolated graphifyy tool environment, if present. */
function graphifyVenvPython() {
  const dirs = [];
  if (process.env.UV_TOOL_DIR) dirs.push(process.env.UV_TOOL_DIR);
  if (IS_WIN) dirs.push(path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'uv', 'tools'));
  else dirs.push(path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'uv', 'tools'));
  for (const d of dirs) {
    const py = path.join(d, 'graphifyy', IS_WIN ? 'Scripts' : 'bin', IS_WIN ? 'python.exe' : 'python');
    if (fs.existsSync(py)) return py;
  }
  return null;
}

/**
 * How to invoke graphify. Prefers `<venv python> -m graphify` over the uv launcher
 * (graphify.exe), because Windows App Control / Device Guard policies often block
 * unsigned launcher executables while allowing the signed Python interpreter.
 * Returns { prefix: string[] (argv to prepend), display } or null.
 */
export async function graphifyCommand() {
  const py = graphifyVenvPython();
  if (py) return { prefix: [py, '-m', 'graphify'], display: `${py} -m graphify` };
  const exe = await which('graphify');
  return exe ? { prefix: [exe], display: exe } : null;
}

/** Shell-ready command string, e.g. `"C:\...\python.exe" -m graphify`. */
export async function graphifyExe() {
  const g = await graphifyCommand();
  if (!g) return null;
  const [first, ...rest] = g.prefix;
  return [`"${first}"`, ...rest].join(' ');
}

/**
 * Writes `graphify` shims (sh + .cmd) that forward to graphifyCommand(), and returns the
 * directory, to be put first on PATH for agent sessions. Graphify's skill tells the agent
 * to run `graphify query`, `graphify callers`, etc.; without the shim those would hit the
 * blocked launcher too.
 */
export async function ensureGraphifyShims() {
  const g = await graphifyCommand();
  if (!g) return null;
  fs.mkdirSync(SHIM_DIR, { recursive: true });
  const [first, ...rest] = g.prefix;
  const posixPath = IS_WIN ? first.replace(/^([A-Za-z]):\\/, (_, d) => `/${d.toLowerCase()}/`).replace(/\\/g, '/') : first;
  fs.writeFileSync(path.join(SHIM_DIR, 'graphify'), `#!/bin/sh\nexec "${posixPath}" ${rest.join(' ')} "$@"\n`, { mode: 0o755 });
  if (IS_WIN) fs.writeFileSync(path.join(SHIM_DIR, 'graphify.cmd'), `@echo off\r\n"${first}" ${rest.join(' ')} %*\r\n`);
  return SHIM_DIR;
}

/** Returns a copy of `base` env with `dir` prepended to PATH (handles Windows' `Path` key). */
export function withPathPrepended(base, dir) {
  const env = { ...base };
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  env[key] = dir + path.delimiter + (env[key] || '');
  return env;
}

export async function checkPrereqs() {
  const res = {};
  for (const a of Object.values(adapters)) {
    try { res[a.id] = await a.detect(); } catch (e) { res[a.id] = { ok: false, error: e.message }; }
  }
  const gitR = await runCmd('git', ['--version']);
  res.git = { ok: gitR.code === 0, version: gitR.stdout.trim() };

  const uv = await which('uv');
  res.uv = { ok: !!uv, path: uv };

  const g = await graphifyCommand();
  if (g) {
    const v = await runCmd(g.prefix[0], [...g.prefix.slice(1), '--version'], { timeoutMs: 20000 });
    const out = (v.stdout || v.stderr).trim();
    if (/blocked|Device Guard|Application Control/i.test(out)) {
      res.graphify = { ok: false, path: g.display, error: out.split(/\r?\n/)[0] };
    } else {
      res.graphify = { ok: true, path: g.display, version: out.split(/\r?\n/)[0] };
    }
  } else res.graphify = { ok: false };

  const market = path.join(ROSETTA_DIR, '.claude-plugin', 'marketplace.json');
  if (fs.existsSync(path.join(ROSETTA_PLUGIN_DIR, '.claude-plugin', 'plugin.json'))) {
    let version = '';
    try { version = JSON.parse(fs.readFileSync(market, 'utf8')).metadata?.version || ''; } catch {}
    res.rosetta = { ok: true, path: ROSETTA_PLUGIN_DIR, version };
  } else res.rosetta = { ok: false };

  res.warnings = contaminationWarnings();
  return res;
}

/** Global (user-level) installs leak into every arm, including Baseline. Flag them. */
function contaminationWarnings() {
  const w = [];
  const claudeHome = path.join(os.homedir(), '.claude');
  if (fs.existsSync(path.join(claudeHome, 'skills', 'graphify'))) {
    w.push('Graphify skill is installed globally (~/.claude/skills/graphify). It will be visible to the Baseline and Rosetta arms too. Remove it; AgentBench installs Graphify per arm with --project.');
  }
  const md = path.join(claudeHome, 'CLAUDE.md');
  if (fs.existsSync(md) && /graphify|rosetta/i.test(fs.readFileSync(md, 'utf8'))) {
    w.push('~/.claude/CLAUDE.md mentions Graphify or Rosetta. That global instruction file is loaded in every arm and skews the comparison.');
  }
  const installed = path.join(claudeHome, 'plugins', 'installed_plugins.json');
  if (fs.existsSync(installed) && /"rosetta(-light)?@/i.test(fs.readFileSync(installed, 'utf8'))) {
    w.push('The Rosetta plugin is installed in Claude Code (claude plugin list). If it is enabled for user scope it loads in every arm; uninstall it — AgentBench loads Rosetta only in its arms via --plugin-dir.');
  }
  return w;
}

export async function install(tool, onLine) {
  fs.mkdirSync(TOOLS_DIR, { recursive: true });
  if (tool === 'rosetta') {
    if (fs.existsSync(path.join(ROSETTA_DIR, '.git'))) {
      return runCmd('git', ['pull', '--ff-only'], { cwd: ROSETTA_DIR, onLine });
    }
    return runCmd('git', ['clone', '--depth', '1', 'https://github.com/griddynamics/rosetta', ROSETTA_DIR], { onLine });
  }
  if (tool === 'uv') {
    return IS_WIN
      ? runCmd('powershell', ['-NoProfile', '-ExecutionPolicy', 'ByPass', '-c', 'irm https://astral.sh/uv/install.ps1 | iex'], { onLine })
      : runCmd('sh', ['-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh'], { onLine });
  }
  if (tool === 'graphify') {
    const uv = await which('uv');
    if (!uv) return { code: 1, stdout: '', stderr: 'uv is not installed. Install uv first.' };
    return runCmd(uv, ['tool', 'install', '--upgrade', 'graphifyy'], { onLine, timeoutMs: 600_000 });
  }
  return { code: 1, stdout: '', stderr: `Unknown tool ${tool}` };
}
