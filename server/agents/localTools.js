// Tools for AgentBench's built-in agent (used by the Ollama adapter): file reading and editing,
// search, a shell, skills/workflows, subagents and a todo list. Everything runs in-process or as a
// child process, so no other coding agent (Claude Code, Gemini CLI, ...) needs to be installed.
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, runCmd, which } from '../proc.js';

const MAX_OUT = 30_000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', 'coverage', 'graphify-out', '.agentbench']);

export const clip = (s, n = MAX_OUT) => (s.length > n ? `${s.slice(0, n)}\n… [${s.length - n} more characters not shown]` : s);

// ---------- shell ----------
let shellPromise = null;
/**
 * The shell for the `bash` tool. Windows: Git Bash (AgentBench needs Git, which ships it), else
 * PowerShell. WSL's bash.exe in System32 is skipped: it runs in a different filesystem.
 */
export function findShell() {
  if (!shellPromise) {
    shellPromise = (async () => {
      if (!IS_WIN) return { cmd: fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh', args: ['-c'], name: 'bash' };
      const cands = [process.env.AGENTBENCH_BASH];
      for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
        if (base) cands.push(path.join(base, 'Git', 'bin', 'bash.exe'));
      }
      const git = await which('git');
      if (git) cands.push(path.join(path.dirname(git), '..', 'bin', 'bash.exe'), path.join(path.dirname(git), 'bash.exe'));
      const bash = cands.find((p) => p && fs.existsSync(p) && !/\\System32\\/i.test(p));
      if (bash) return { cmd: path.resolve(bash), args: ['-c'], name: 'Git Bash (bash syntax; Windows paths also work, e.g. C:/Users/...)' };
      return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command'], name: 'Windows PowerShell 5.1 (PowerShell syntax, not bash)' };
    })();
  }
  return shellPromise;
}

// ---------- Markdown units (skills, workflows, agents) ----------
const stripFrontmatter = (s) => s.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
const frontmatterField = (md, key) => {
  const fm = md.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
  const m = fm && fm[1].match(new RegExp(`^${key}:\\s*"?(.*?)"?\\s*$`, 'm'));
  return m ? m[1] : '';
};
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

/**
 * Finds the skills, workflows (slash commands) and subagents available to a session: those of the
 * plugin folders (Rosetta) and the workspace's own (.claude/skills, .claude/commands, .agents/skills),
 * which is where `graphify install --project` puts its skill.
 */
export function discoverUnits(cwd, pluginDirs = []) {
  const units = { skill: new Map(), workflow: new Map(), agent: new Map() };
  const add = (kind, name, file, dir) => {
    if (units[kind].has(name)) return;
    const md = readText(file);
    if (md === null) return;
    units[kind].set(name, { name, file, dir, description: frontmatterField(md, 'description').slice(0, 160) });
  };
  const scanSkills = (root) => {
    if (!fs.existsSync(root)) return;
    for (const d of fs.readdirSync(root)) {
      const f = path.join(root, d, 'SKILL.md');
      if (fs.existsSync(f)) add('skill', d, f, path.join(root, d));
    }
  };
  const scanMd = (kind, root) => {
    if (!fs.existsSync(root)) return;
    for (const f of fs.readdirSync(root)) if (f.endsWith('.md')) add(kind, f.slice(0, -3), path.join(root, f), root);
  };
  // Workspace units first, so a project's own skill wins over a plugin's of the same name.
  for (const base of ['.claude', '.agents', '.github']) {
    scanSkills(path.join(cwd, base, 'skills'));
    scanMd('workflow', path.join(cwd, base, 'commands'));
    scanMd('agent', path.join(cwd, base, 'agents'));
  }
  for (const p of pluginDirs) {
    scanMd('workflow', path.join(p, 'workflows'));
    scanMd('workflow', path.join(p, 'commands'));
    scanSkills(path.join(p, 'skills'));
    scanMd('agent', path.join(p, 'agents'));
  }
  return units;
}

/** Loads a skill or workflow by name; returns its text for the model, or null. */
export function loadUnit(units, name) {
  const clean = String(name || '').trim().replace(/^\//, '').replace(/^.*:/, '');
  const u = units.workflow.get(clean) || units.skill.get(clean);
  if (!u) return null;
  return `<${units.workflow.has(clean) ? 'workflow' : 'skill'} name="${clean}" file="${u.file}" folder="${u.dir}">\n${stripFrontmatter(readText(u.file) || '')}\n</${units.workflow.has(clean) ? 'workflow' : 'skill'}>`;
}

export const agentPrompt = (units, name) => {
  const u = units.agent.get(String(name || '').trim());
  return u ? stripFrontmatter(readText(u.file) || '') : null;
};

/** Rosetta's always-on rules, the same context its Claude plugin injects at session start. */
export function pluginContext(pluginDir) {
  const rulesDir = path.join(pluginDir, 'rules');
  const rules = fs.existsSync(rulesDir) ? fs.readdirSync(rulesDir).filter((f) => f.endsWith('.md')).sort() : [];
  rules.sort((a, b) => (b.startsWith('bootstrap') ? 1 : 0) - (a.startsWith('bootstrap') ? 1 : 0));
  return [
    `Rosetta Plugin Path: ${pluginDir}`,
    'Rosetta runs as a plugin. A SKILL or a WORKFLOW/COMMAND is loaded with the `skill` tool (by name), an AGENT/SUBAGENT runs with the `task` tool, and a RULE is a file under rules/ in the plugin path (read it with read_file). Load the actual file; do not reconstruct it from memory.',
    ...rules.map((f) => stripFrontmatter(readText(path.join(rulesDir, f)) || '')),
  ].join('\n\n');
}

// ---------- file tools ----------
function resolveIn(cwd, p, { write = false } = {}) {
  if (!p || typeof p !== 'string') throw new Error('path is required');
  const abs = path.resolve(cwd, p.replace(/^~(?=[\\/])/, process.env.USERPROFILE || process.env.HOME || '~'));
  if (write) {
    const rel = path.relative(cwd, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Refusing to write outside the repository (${cwd}).`);
  }
  return abs;
}

function globToRegex(glob) {
  let re = '';
  const g = glob.replace(/\\/g, '/');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += g[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += g[i + 2] === '/' ? 2 : 1; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { const end = g.indexOf('}', i); if (end > i) { re += `(?:${g.slice(i + 1, end).split(',').map((x) => x.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|')})`; i = end; } else re += '\\{'; }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, IS_WIN ? 'i' : '');
}

function* walk(root, max = 20_000) {
  const stack = [root];
  let n = 0;
  while (stack.length) {
    const dir = stack.pop();
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(full); }
      else if (e.isFile()) { if (++n > max) return; yield full; }
    }
  }
}
const isBinary = (buf) => buf.subarray(0, 4000).includes(0);
const rel = (cwd, f) => (path.relative(cwd, f) || '.').replace(/\\/g, '/');

const TOOL_DEFS = {
  read_file: {
    description: 'Read a text file. Returns numbered lines. Use offset/limit (1-based line numbers) for large files.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['path'] },
  },
  write_file: {
    description: 'Create or overwrite a file with the given content. Creates folders as needed.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
  edit_file: {
    description: 'Replace an exact string in a file. old_string must match exactly (including indentation) and be unique unless replace_all is true. Read the file first.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } }, required: ['path', 'old_string', 'new_string'] },
  },
  list_dir: {
    description: 'List the files and folders in a directory (default: the repository root).',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
  },
  glob: {
    description: 'Find files by glob pattern, e.g. "src/**/*.ts". Skips node_modules and .git.',
    parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] },
  },
  grep: {
    description: 'Search file contents with a regular expression. Returns file:line: text. Optional glob filters file names, e.g. "*.js".',
    parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' }, ignore_case: { type: 'boolean' } }, required: ['pattern'] },
  },
  bash: {
    description: 'Run a shell command in the repository folder (build, tests, git status, package installs, graphify, ...). Returns exit code and output.',
    parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_sec: { type: 'integer', description: 'default 120, max 900' } }, required: ['command'] },
  },
  skill: {
    description: 'Load a skill or workflow (slash command) by name and return its instructions. Follow them.',
    parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  },
  task: {
    description: 'Run a subagent with a fresh context on a self-contained task, and get its final report. agent is one of the listed subagents.',
    parameters: { type: 'object', properties: { agent: { type: 'string' }, prompt: { type: 'string' } }, required: ['agent', 'prompt'] },
  },
  todo_write: {
    description: 'Replace the todo list (your task ledger). status: pending | in_progress | completed.',
    parameters: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string' } }, required: ['content', 'status'] } } }, required: ['todos'] },
  },
};

/** Ollama tool definitions for the named tools. */
export const toolDefs = (names) => names.map((n) => ({ type: 'function', function: { name: n, ...TOOL_DEFS[n] } }));
export const ALL_TOOLS = Object.keys(TOOL_DEFS);
/** Claude Code tool names the pipeline disallows, mapped to ours. */
export const DISALLOW_MAP = { Edit: ['edit_file'], Write: ['write_file'], NotebookEdit: [], Bash: ['bash'], Task: ['task'] };

/**
 * Executes one tool call. `ctx` = { cwd, env, signal, units, todos, runSubagent }.
 * Returns the text sent back to the model; errors are returned as text, never thrown.
 */
export async function execTool(name, args, ctx) {
  try {
    args = typeof args === 'string' ? JSON.parse(args || '{}') : (args || {});
  } catch { return 'Error: tool arguments are not valid JSON.'; }
  try {
    switch (name) {
      case 'read_file': {
        const f = resolveIn(ctx.cwd, args.path);
        if (fs.statSync(f).isDirectory()) return `Error: ${args.path} is a directory. Use list_dir.`;
        const buf = fs.readFileSync(f);
        if (isBinary(buf)) return `Error: ${args.path} is a binary file (${buf.length} bytes).`;
        const lines = buf.toString('utf8').split(/\r?\n/);
        const start = Math.max(1, Number(args.offset) || 1);
        const limit = Math.min(Math.max(1, Number(args.limit) || 800), 2000);
        const slice = lines.slice(start - 1, start - 1 + limit).map((l, i) => `${start + i}\t${l.length > 2000 ? l.slice(0, 2000) + '…' : l}`);
        const more = lines.length > start - 1 + limit ? `\n… ${lines.length - (start - 1 + limit)} more lines (use offset=${start + limit})` : '';
        return clip(slice.join('\n') + more) || '(empty file)';
      }
      case 'write_file': {
        const f = resolveIn(ctx.cwd, args.path, { write: true });
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, String(args.content ?? ''));
        return `Wrote ${rel(ctx.cwd, f)} (${String(args.content ?? '').split('\n').length} lines).`;
      }
      case 'edit_file': {
        const f = resolveIn(ctx.cwd, args.path, { write: true });
        const text = fs.readFileSync(f, 'utf8');
        const oldS = String(args.old_string ?? '');
        const newS = String(args.new_string ?? '');
        if (!oldS) return 'Error: old_string is empty. Use write_file to create a file.';
        // Tolerate CRLF files when the model sends LF.
        let src = text, o = oldS, nw = newS;
        if (!src.includes(o) && src.includes('\r\n') && !o.includes('\r\n')) { o = o.replace(/\n/g, '\r\n'); nw = nw.replace(/\n/g, '\r\n'); }
        const count = src.split(o).length - 1;
        if (count === 0) return 'Error: old_string was not found. Read the file again and copy the exact text.';
        if (count > 1 && !args.replace_all) return `Error: old_string occurs ${count} times. Add more surrounding lines to make it unique, or set replace_all.`;
        src = args.replace_all ? src.split(o).join(nw) : src.replace(o, () => nw);
        fs.writeFileSync(f, src);
        return `Edited ${rel(ctx.cwd, f)} (${args.replace_all ? count : 1} replacement${count > 1 && args.replace_all ? 's' : ''}).`;
      }
      case 'list_dir': {
        const d = resolveIn(ctx.cwd, args.path || '.');
        const ents = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
        return clip(ents.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join('\n')) || '(empty directory)';
      }
      case 'glob': {
        const root = resolveIn(ctx.cwd, args.path || '.');
        const re = globToRegex(String(args.pattern || '*'));
        const baseOnly = !String(args.pattern).includes('/');
        const out = [];
        for (const f of walk(root)) {
          const r = rel(root, f);
          if (re.test(baseOnly ? path.basename(f) : r)) { out.push(rel(ctx.cwd, f)); if (out.length >= 300) break; }
        }
        return out.length ? out.join('\n') + (out.length >= 300 ? '\n… (first 300 matches)' : '') : 'No files matched.';
      }
      case 'grep': {
        let re;
        try { re = new RegExp(String(args.pattern), args.ignore_case ? 'i' : ''); } catch (e) { return `Error: invalid regular expression: ${e.message}`; }
        const root = resolveIn(ctx.cwd, args.path || '.');
        const fileRe = args.glob ? globToRegex(String(args.glob)) : null;
        const files = fs.statSync(root).isFile() ? [root] : walk(root);
        const out = [];
        for (const f of files) {
          if (fileRe && !fileRe.test(String(args.glob).includes('/') ? rel(root, f) : path.basename(f))) continue;
          let buf;
          try { if (fs.statSync(f).size > 2_000_000) continue; buf = fs.readFileSync(f); } catch { continue; }
          if (isBinary(buf)) continue;
          const lines = buf.toString('utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (re.test(lines[i])) { out.push(`${rel(ctx.cwd, f)}:${i + 1}: ${lines[i].trim().slice(0, 300)}`); if (out.length >= 200) break; }
          }
          if (out.length >= 200) break;
        }
        return out.length ? out.join('\n') + (out.length >= 200 ? '\n… (first 200 matches; narrow the search)' : '') : 'No matches.';
      }
      case 'bash': {
        const sh = await findShell();
        const timeout = Math.min(Math.max(Number(args.timeout_sec) || 120, 5), 900);
        const r = await runCmd(sh.cmd, [...sh.args, String(args.command || '')], { cwd: ctx.cwd, env: ctx.env, timeoutMs: timeout * 1000, signal: ctx.signal });
        const out = `${r.stdout}${r.stderr ? (r.stdout ? '\n' : '') + r.stderr : ''}`.trim();
        const head = r.timedOut ? `Timed out after ${timeout}s.` : `Exit code ${r.code}.`;
        // Keep the end of long output: errors and test summaries are usually last.
        const body = out.length > MAX_OUT ? `… [${out.length - MAX_OUT} earlier characters not shown]\n${out.slice(-MAX_OUT)}` : out;
        return `${head}${body ? `\n${body}` : ' (no output)'}`;
      }
      case 'skill': {
        const t = loadUnit(ctx.units, args.name);
        if (t) return clip(t, 120_000);
        return `Error: no skill or workflow named "${args.name}". Available: ${[...ctx.units.workflow.keys(), ...ctx.units.skill.keys()].join(', ') || 'none'}.`;
      }
      case 'task':
        if (!ctx.runSubagent) return 'Error: subagents are not available here.';
        return await ctx.runSubagent(String(args.agent || ''), String(args.prompt || ''));
      case 'todo_write': {
        ctx.todos.splice(0, ctx.todos.length, ...(Array.isArray(args.todos) ? args.todos : []));
        const mark = { completed: '[x]', in_progress: '[~]' };
        return 'Todo list updated:\n' + ctx.todos.map((t) => `${mark[t.status] || '[ ]'} ${t.content}`).join('\n');
      }
      default:
        return `Error: unknown tool "${name}".`;
    }
  } catch (e) {
    return `Error: ${e.code === 'ENOENT' ? `no such file or directory: ${args.path || ''}` : e.message}`;
  }
}

/** Short text for the log line of a tool call. */
export function summarizeArgs(name, a = {}) {
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return a.slice(0, 220); } }
  const pick = a.command ?? a.path ?? a.pattern ?? a.name ?? (a.agent ? `${a.agent}: ${a.prompt || ''}` : undefined) ?? (a.todos ? `${a.todos.length} items` : undefined);
  const s = pick !== undefined ? String(pick) : JSON.stringify(a);
  return s.length > 220 ? s.slice(0, 220) + ' …' : s;
}
