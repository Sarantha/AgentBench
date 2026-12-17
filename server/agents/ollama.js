// Ollama adapter: AgentBench's own coding agent, running a local model (for example qwen3.5:4b)
// through Ollama's /api/chat with tool calling. It needs only Ollama: no Claude Code, Gemini CLI
// or other agent is installed or started.
//
// How the arms are wired:
//   Rosetta  - the Rosetta plugin folder (plugins/rosetta-claude, plain Markdown) is read directly:
//              its always-on rules go into the system prompt, skills and workflows load with the
//              `skill` tool, its agents run as subagents with the `task` tool, and a prompt such as
//              "/coding-flow ..." is expanded to the workflow's text, as Claude Code would.
//   Graphify - `graphify install --project` writes CLAUDE.md and .claude/skills/graphify; the agent
//              reads CLAUDE.md / AGENTS.md as project instructions and finds the project skill, so
//              "/graphify ." works too. Graphify's commands run through the `bash` tool.
//
// Sessions are saved as JSON under data/tools/ollama-sessions, so an answered approval gate resumes
// the same conversation. Tokens are what Ollama reports for each request: prompt_eval_count (prompt
// tokens it processed) and eval_count (generated tokens, thinking included). Ollama does not report
// prompt-cache reuse, so the cache columns stay 0. A local model is free; cost comes only from
// optional prices the user enters for the experiment (userPriced).
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from '../store.js';
import { readSettings } from '../settings.js';
import { graphifyInArgs } from '../toolstats.js';
import {
  ALL_TOOLS, DISALLOW_MAP, agentPrompt, clip, discoverUnits, execTool, findShell, loadUnit, pluginContext, summarizeArgs, toolDefs,
} from './localTools.js';

export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434';
export const DEFAULT_OLLAMA_CONTEXT = 65536;
const SESSIONS_DIR = path.join(HOME, 'tools', 'ollama-sessions');
const MAX_TURNS = 200;
const MAX_SUB_TURNS = 80;

export function ollamaConfig() {
  const s = readSettings();
  const host = String(s.ollamaHost || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST).trim().replace(/\/+$/, '');
  const ctx = Number(s.ollamaContext) || DEFAULT_OLLAMA_CONTEXT;
  // OLLAMA_HOST may be "0.0.0.0:11434" (a bind address); connect to localhost then.
  const url = (/^https?:\/\//i.test(host) ? host : `http://${host}`).replace('//0.0.0.0', '//127.0.0.1');
  return { host: url, context: Math.max(8192, Math.min(ctx, 1_048_576)) };
}

async function ollamaGet(host, p, timeoutMs = 4000) {
  const res = await fetch(host + p, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

export async function listOllamaModels() {
  const { host } = ollamaConfig();
  const r = await ollamaGet(host, '/api/tags');
  // Skip models an earlier AgentBench version derived for Claude Code.
  return (r?.models || []).map((m) => m.name).filter((n) => !n.startsWith('agentbench-')).sort();
}

/**
 * One streamed /api/chat request. Streaming keeps the connection alive while a slow GPU generates,
 * and lets an abort stop it at once. Returns the assistant message and Ollama's token counts.
 */
async function chat({ host, model, messages, tools, context, signal }) {
  let res;
  try {
    res = await fetch(`${host}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages, tools, stream: true, keep_alive: '30m', options: { num_ctx: context } }),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new Error(`Ollama is not reachable at ${host} (${e.cause?.code || e.message}). Start Ollama and retry.`);
  }
  if (!res.ok) {
    const t = await res.text();
    let msg = t;
    try { msg = JSON.parse(t).error || t; } catch {}
    if (res.status === 404 || /not found/i.test(msg)) throw new Error(`Ollama has no model "${model}". Pull it first: ollama pull ${model}`);
    if (/does not support tools/i.test(msg)) throw new Error(`The model "${model}" does not support tool calling, which a coding agent needs. Pick another model.`);
    throw new Error(`Ollama error (HTTP ${res.status}): ${msg}`);
  }
  const out = { content: '', thinking: '', toolCalls: [], promptTokens: 0, outputTokens: 0, doneReason: null };
  const dec = new TextDecoder();
  let buf = '';
  const take = (line) => {
    if (!line.trim()) return;
    const ev = JSON.parse(line);
    if (ev.error) throw new Error(`Ollama error: ${ev.error}`);
    const m = ev.message || {};
    if (m.content) out.content += m.content;
    if (m.thinking) out.thinking += m.thinking;
    if (m.tool_calls?.length) out.toolCalls.push(...m.tool_calls);
    if (ev.done) {
      out.promptTokens = ev.prompt_eval_count || 0;
      out.outputTokens = ev.eval_count || 0;
      out.doneReason = ev.done_reason || null;
    }
  };
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  take(buf);
  return out;
}

/** Rough token estimate (about 3.5 characters per token) to keep requests inside num_ctx. */
const estimate = (messages) => Math.ceil(messages.reduce((n, m) => n + (m.content?.length || 0) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0) / 3.5);

/**
 * Keeps the conversation inside the context window. First, old tool outputs are cut short; then,
 * if needed, the oldest exchanges after the first user message are dropped. Ollama would otherwise
 * silently drop the start of the prompt, which loses the system prompt and the task.
 */
function compact(messages, budget) {
  if (estimate(messages) <= budget) return false;
  const keepTail = 8;
  for (let i = 2; i < messages.length - keepTail; i++) {
    const m = messages[i];
    if (m.role === 'tool' && m.content.length > 600) m.content = `${m.content.slice(0, 400)}\n… [older tool output shortened by AgentBench to fit the context window; run the tool again if you need it]`;
  }
  let dropped = 0;
  while (estimate(messages) > budget && messages.length > keepTail + 3) {
    messages.splice(2, 1);
    dropped++;
    while (messages[2]?.role === 'tool') { messages.splice(2, 1); dropped++; }
  }
  if (dropped) messages.splice(2, 0, { role: 'user', content: `[AgentBench: ${dropped} older messages were removed to fit the context window. Your todo list and the files on disk are still current.]` });
  return true;
}

const sessionFile = (id) => path.join(SESSIONS_DIR, `${id.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
function loadSession(id) { try { return JSON.parse(fs.readFileSync(sessionFile(id), 'utf8')); } catch { return null; } }
function saveSession(id, data) {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  fs.writeFileSync(sessionFile(id), JSON.stringify(data));
}

function listUnits(units) {
  const fmt = (m) => [...m.values()].map((u) => `- ${u.name}${u.description ? `: ${u.description}` : ''}`).join('\n');
  // Rosetta's sub-step workflows (name-flow-step) are loaded by their parent workflow; list only the entry points.
  const flows = new Map([...units.workflow].filter(([n]) => !/-flow-./.test(n)));
  const parts = [];
  if (flows.size) parts.push(`Workflows / slash commands (load with the skill tool):\n${fmt(flows)}`);
  if (units.skill.size) parts.push(`Skills (load with the skill tool when relevant):\n${fmt(units.skill)}`);
  if (units.agent.size) parts.push(`Subagents (run with the task tool):\n${fmt(units.agent)}`);
  return parts.join('\n\n');
}

function projectInstructions(cwd) {
  const out = [];
  for (const f of ['CLAUDE.md', 'AGENTS.md', path.join('.claude', 'CLAUDE.md')]) {
    try { const t = fs.readFileSync(path.join(cwd, f), 'utf8').trim(); if (t) out.push(`<project_instructions file="${f.replace(/\\/g, '/')}">\n${clip(t, 20_000)}\n</project_instructions>`); } catch {}
  }
  return out.join('\n\n');
}

async function systemPrompt({ cwd, pluginDirs, units, tools, extra, agentBody }) {
  const sh = await findShell();
  return [
    agentBody ? `${agentBody}\n\n---` : '',
    `You are a coding agent working in the repository at ${cwd}. Platform: ${process.platform}. Today is ${new Date().toISOString().slice(0, 10)}.`,
    `Use the tools to explore, edit and run code: ${tools.join(', ')}. Paths are relative to the repository root unless absolute.${tools.includes('bash') ? ` The bash tool runs ${sh.name}.` : ''}`,
    'Work step by step: look at the relevant code first, make focused changes with edit_file / write_file, then verify them (build, tests). Call tools whenever you need information; do not guess file contents. When the task is complete, reply with a short summary and no tool call.',
    ...pluginDirs.map((p) => `<rosetta>\n${pluginContext(p)}\n</rosetta>`),
    listUnits(units),
    projectInstructions(cwd),
    extra || '',
  ].filter(Boolean).join('\n\n');
}

/** Expands "/name args" to the workflow or skill text, as Claude Code does for slash commands. */
function expandSlash(prompt, units) {
  const m = prompt.trim().match(/^\/([\w:.-]+)(?:[ \t]+|\r?\n|$)([\s\S]*)$/);
  if (!m) return prompt;
  const body = loadUnit(units, m[1]);
  if (!body) return prompt;
  return `The user invoked the command /${m[1]}. Execute it fully.\n\n${body}\n\nARGUMENTS: ${m[2].trim() || '(none)'}`;
}

export const ollama = {
  id: 'ollama',
  name: 'Ollama (local model, built-in agent)',
  supportsPlugins: true,
  // Plain-Markdown Rosetta build, read directly by the built-in agent.
  rosettaPlugin: 'rosetta-claude',
  // `graphify install --project` (Claude layout): CLAUDE.md + .claude/skills/graphify, both read here.
  graphifyPlatform: 'claude',
  costUnit: 'usd',
  userPriced: true,
  models: ['qwen3.5:4b'],
  defaultModel: 'qwen3.5:4b',
  modelHint: 'Any model you have pulled into Ollama (ollama list). It must support tool calling.',

  async listModels() {
    try { const m = await listOllamaModels(); return m.length ? m : this.models; } catch { return this.models; }
  },

  async detect() {
    const { host, context } = ollamaConfig();
    try {
      const { version } = await ollamaGet(host, '/api/version');
      const models = await listOllamaModels();
      return {
        ok: true, host, context, models, noModels: models.length === 0,
        version: `Ollama ${version} at ${host} · ${models.length ? models.join(', ') : 'no models pulled yet'}`,
      };
    } catch (e) {
      return { ok: false, host, context, error: `Ollama is not reachable at ${host} (${e.cause?.code || e.message}). Start Ollama, or change the address below.` };
    }
  },

  /** Same contract as claudeCode.run. maxBudgetUsd is ignored (local runs are free). */
  async run(o) {
    const { host, context } = ollamaConfig();
    const model = o.model || this.defaultModel;
    const started = Date.now();
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const log = (entries) => entries.length && o.onEvent?.({ kind: 'log', entries });
    const pluginDirs = (o.pluginDirs || []).filter((p) => fs.existsSync(p));
    const units = discoverUnits(o.cwd, pluginDirs);
    const env = o.env || process.env;

    const blocked = new Set((o.disallowedTools || []).flatMap((t) => DISALLOW_MAP[t] || []));
    if (o.readOnly) for (const t of ['write_file', 'edit_file', 'bash', 'task']) blocked.add(t);
    if (!units.agent.size) blocked.add('task');
    const tools = ALL_TOOLS.filter((t) => !blocked.has(t) && (t !== 'skill' || units.skill.size || units.workflow.size));
    const subTools = tools.filter((t) => t !== 'task');

    // Session: new, or resumed after an approval gate.
    let sessionId = o.resume || randomUUID();
    let saved = o.resume ? loadSession(o.resume) : null;
    if (o.resume && !saved) { log([{ t: 'sys', text: `Session ${o.resume} was not found; starting a new one.` }]); sessionId = randomUUID(); }
    const messages = saved?.messages || [{ role: 'system', content: await systemPrompt({ cwd: o.cwd, pluginDirs, units, tools, extra: o.appendSystemPrompt }) }];
    const todos = saved?.todos || [];
    messages.push({ role: 'user', content: o.resume && saved ? o.prompt : expandSlash(o.prompt, units) });
    o.onEvent?.({ kind: 'session', sessionId });
    log([{ t: 'sys', text: `Session ${saved ? 'resumed' : 'started'} · Ollama ${model} · ${Math.round(context / 1024)}k context · ${tools.length} tools${pluginDirs.length ? ` · Rosetta (${units.skill.size} skills, ${units.workflow.size} workflows, ${units.agent.size} subagents)` : ''}${units.skill.has('graphify') ? ' · Graphify skill' : ''}` }]);

    const budget = Math.floor(context * 0.75);
    let turns = 0;

    /** The agent loop: ask the model, run the tools it calls, repeat until it answers without tools. */
    const loop = async (msgs, toolNames, maxTurns, sub) => {
      let lastText = '';
      let nudges = 0;
      let lastKey = '';
      let repeats = 0;
      for (let n = 0; n < maxTurns; n++) {
        if (o.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (compact(msgs, budget)) log([{ t: 'sys', sub, text: 'Context is nearly full: older tool output was shortened.' }]);
        const r = await chat({ host, model, messages: msgs, tools: toolDefs(toolNames), context, signal: o.signal });
        turns++;
        usage.input += r.promptTokens;
        usage.output += r.outputTokens;
        o.onEvent?.({ kind: 'usage', usage: { ...usage } });
        const msg = { role: 'assistant', content: r.content };
        if (r.toolCalls.length) msg.tool_calls = r.toolCalls;
        msgs.push(msg);
        if (r.content.trim()) { log([{ t: 'text', sub, text: r.content.trim() }]); lastText = r.content.trim(); }

        if (!r.toolCalls.length) {
          if (r.content.trim() || nudges >= 2) return { text: lastText, complete: true };
          // Only thinking, or nothing: ask once or twice for an action or an answer.
          nudges++;
          msgs.push({ role: 'user', content: r.doneReason === 'length' ? 'Your reply was cut off. Continue, more briefly.' : 'Continue: call a tool, or give your final answer.' });
          continue;
        }
        for (const call of r.toolCalls) {
          const name = call.function?.name || '';
          const args = call.function?.arguments ?? {};
          log([{ t: 'tool', sub, name, text: summarizeArgs(name, args), gfx: name === 'bash' ? graphifyInArgs(args) : 0 }]);
          const key = name + JSON.stringify(args);
          repeats = key === lastKey ? repeats + 1 : 0;
          lastKey = key;
          let result;
          if (!toolNames.includes(name)) result = `Error: the tool "${name}" is not available. Available tools: ${toolNames.join(', ')}.`;
          else if (repeats >= 3) result = 'You already made this exact call several times in a row with the same result. Do something different.';
          else {
            result = await execTool(name, args, {
              cwd: o.cwd, env, signal: o.signal, units, todos,
              runSubagent: sub ? null : (agent, prompt) => runSubagent(agent, prompt),
            });
          }
          log([{ t: 'result', sub, error: /^(Error|Exit code [1-9]|Timed out)/.test(result), text: result.length > 600 ? result.slice(0, 600) + ' …' : result }]);
          msgs.push({ role: 'tool', tool_name: name, content: result });
        }
      }
      return { text: lastText, complete: false };
    };

    const runSubagent = async (agent, prompt) => {
      const body = agentPrompt(units, agent);
      if (!body) return `Error: no subagent named "${agent}". Available: ${[...units.agent.keys()].join(', ')}.`;
      log([{ t: 'sys', sub: true, text: `Subagent ${agent} started` }]);
      const subMsgs = [
        { role: 'system', content: await systemPrompt({ cwd: o.cwd, pluginDirs, units, tools: subTools, agentBody: body, extra: 'You are a subagent. Do the task you are given, then reply with a concise report of what you did and found. You cannot ask the user questions.' }) },
        { role: 'user', content: prompt },
      ];
      const r = await loop(subMsgs, subTools, MAX_SUB_TURNS, true);
      return clip(r.text || '(The subagent returned no report.)', 20_000) + (r.complete ? '' : `\n[The subagent stopped after ${MAX_SUB_TURNS} turns.]`);
    };

    let result = { text: '', complete: false };
    let error = null;
    try {
      result = await loop(messages, tools, MAX_TURNS, false);
      if (!result.complete) error = `Stopped after ${MAX_TURNS} model turns without finishing.`;
    } catch (e) {
      if (!o.signal?.aborted) error = e.message;
    }
    try { saveSession(sessionId, { model, messages, todos, updatedAt: Date.now() }); } catch {}
    log([{ t: 'done', text: `${error ? 'error' : o.signal?.aborted ? 'cancelled' : 'success'} · ${turns} turns · ${usage.input + usage.output} tokens` }]);
    return {
      sessionId,
      usage,
      costUsd: 0,
      turns,
      durationMs: Date.now() - started,
      resultText: result.text,
      isError: !!error || !!o.signal?.aborted,
      aborted: !!o.signal?.aborted,
      error,
      models: [model],
    };
  },
};
