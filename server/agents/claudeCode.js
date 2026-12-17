// Claude Code adapter: runs `claude -p` headless with stream-json output and reports
// exact token usage (from the final `result` event's per-model usage, which includes
// subagents and background calls).
import { spawn } from 'node:child_process';
import { killTree, runCmd, which } from '../proc.js';
import { graphifyInArgs } from '../toolstats.js';

let exePath = null;
async function exe() {
  if (!exePath) exePath = (await which('claude')) || 'claude';
  return exePath;
}

const truncate = (s, n) => (s.length > n ? s.slice(0, n) + ` … (+${s.length - n} chars)` : s);

function summarizeToolInput(name, input = {}) {
  if (!input || typeof input !== 'object') return '';
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.skill ?? input.description ?? input.prompt;
  if (pick !== undefined) return truncate(String(pick), 220);
  return truncate(JSON.stringify(input), 220);
}

function contentToText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[image]' : '')).join('\n');
  return '';
}

/** Turn a raw stream-json event into zero or more compact log entries for the UI. */
function condense(ev) {
  const sub = !!ev.parent_tool_use_id;
  const out = [];
  if (ev.type === 'system' && ev.subtype === 'init') {
    const plugins = (ev.plugins || []).map((p) => p.name || p).join(', ') || 'none';
    out.push({ t: 'sys', text: `Session started · model ${ev.model} · ${ev.tools?.length ?? '?'} tools · plugins: ${plugins}` });
  } else if (ev.type === 'assistant') {
    for (const c of ev.message?.content || []) {
      if (c.type === 'text' && c.text.trim()) out.push({ t: 'text', sub, text: c.text });
      else if (c.type === 'tool_use') out.push({ t: 'tool', sub, name: c.name, text: summarizeToolInput(c.name, c.input), gfx: graphifyInArgs(c.input) });
    }
  } else if (ev.type === 'user') {
    const content = ev.message?.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c.type === 'tool_result') out.push({ t: 'result', sub, error: !!c.is_error, text: truncate(contentToText(c.content), 600) });
      }
    }
  } else if (ev.type === 'result') {
    out.push({ t: 'done', text: `${ev.subtype} · ${ev.num_turns} turns · $${(ev.total_cost_usd ?? 0).toFixed(4)}` });
  }
  return out;
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

function usageFromModelUsage(mu) {
  const u = emptyUsage();
  for (const m of Object.values(mu || {})) {
    u.input += m.inputTokens || 0;
    u.output += m.outputTokens || 0;
    u.cacheRead += m.cacheReadInputTokens || 0;
    u.cacheWrite += m.cacheCreationInputTokens || 0;
  }
  return u;
}

export const claudeCode = {
  id: 'claude-code',
  name: 'Claude Code',
  supportsPlugins: true,
  /** Folder under rosetta/plugins/ loaded with --plugin-dir in Rosetta arms. */
  rosettaPlugin: 'rosetta-claude',
  /** Platform name for `graphify install --project`. */
  graphifyPlatform: 'claude',
  costUnit: 'usd',
  models: ['sonnet', 'opus', 'haiku'],
  defaultModel: 'sonnet',
  modelHint: 'Every arm uses the same model. Rosetta recommends a Sonnet-class model.',

  async detect() {
    const r = await runCmd(await exe(), ['--version']);
    return { ok: r.code === 0, version: r.stdout.trim(), path: await exe() };
  },

  /**
   * @param {object} o
   * @param {string} o.cwd           working directory (the arm's clone)
   * @param {string} o.prompt        user prompt (sent on stdin)
   * @param {string} [o.resume]      session id to continue
   * @param {string} [o.model]
   * @param {string[]} [o.pluginDirs]
   * @param {string} [o.appendSystemPrompt]
   * @param {string[]} [o.disallowedTools]
   * @param {number} [o.maxBudgetUsd]
   * @param {(e:{kind:'log',entries:object[]}|{kind:'usage',usage:object}|{kind:'session',sessionId:string})=>void} o.onEvent
   * @param {AbortSignal} [o.signal]
   */
  async run(o) {
    if (!(await which('claude'))) {
      return { sessionId: o.resume || null, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, turns: 0, durationMs: 0, resultText: '', isError: true, aborted: false,
        error: 'Claude Code is not installed on this machine (the claude command was not found). Install it, or create the experiment with another agent, such as Ollama (local model).', models: [] };
    }
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'];
    if (o.model) args.push('--model', o.model);
    if (o.resume) args.push('--resume', o.resume);
    for (const d of o.pluginDirs || []) args.push('--plugin-dir', d);
    if (o.appendSystemPrompt) args.push('--append-system-prompt', o.appendSystemPrompt);
    if (o.disallowedTools?.length) args.push('--disallowedTools', o.disallowedTools.join(','));
    if (o.maxBudgetUsd) args.push('--max-budget-usd', String(o.maxBudgetUsd));

    const started = Date.now();
    // o.env, when given, is the complete environment (the pipeline and the Ollama adapter build
    // it from process.env), so variables removed from it stay removed.
    const child = spawn(await exe(), args, { cwd: o.cwd, env: o.env || process.env, windowsHide: true });
    const onAbort = () => killTree(child);
    o.signal?.addEventListener('abort', onAbort);

    const perMessage = new Map(); // message id -> latest usage (for live counters)
    let result = null;
    let sessionId = o.resume || null;
    let lastText = '';
    let stderr = '';
    let buf = '';

    const handle = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { o.onEvent?.({ kind: 'log', entries: [{ t: 'raw', text: truncate(line, 400) }] }); return; }
      if (ev.session_id && ev.session_id !== sessionId) {
        sessionId = ev.session_id;
        o.onEvent?.({ kind: 'session', sessionId });
      }
      if (ev.type === 'assistant' && ev.message?.usage && ev.message.id) {
        perMessage.set(ev.message.id, ev.message.usage);
        const u = emptyUsage();
        for (const x of perMessage.values()) {
          u.input += x.input_tokens || 0;
          u.output += x.output_tokens || 0;
          u.cacheRead += x.cache_read_input_tokens || 0;
          u.cacheWrite += x.cache_creation_input_tokens || 0;
        }
        o.onEvent?.({ kind: 'usage', usage: u });
        if (!ev.parent_tool_use_id) {
          const t = (ev.message.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
          if (t.trim()) lastText = t;
        }
      }
      if (ev.type === 'result') result = ev;
      const entries = condense(ev);
      if (entries.length) o.onEvent?.({ kind: 'log', entries });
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
    child.stderr.on('data', (c) => { stderr = (stderr + c.toString()).slice(-20_000); });
    child.stdin.end(o.prompt);

    const code = await new Promise((resolve) => {
      child.on('error', (e) => { stderr += e.message; resolve(-1); });
      child.on('close', resolve);
    });
    if (buf.trim()) handle(buf.trim());
    o.signal?.removeEventListener('abort', onAbort);

    const usage = result ? usageFromModelUsage(result.modelUsage) : (() => {
      const u = emptyUsage();
      for (const x of perMessage.values()) {
        u.input += x.input_tokens || 0; u.output += x.output_tokens || 0;
        u.cacheRead += x.cache_read_input_tokens || 0; u.cacheWrite += x.cache_creation_input_tokens || 0;
      }
      return u;
    })();

    return {
      sessionId: result?.session_id || sessionId,
      usage,
      costUsd: result?.total_cost_usd ?? 0,
      turns: result?.num_turns ?? 0,
      durationMs: Date.now() - started,
      resultText: result?.result ?? lastText,
      isError: !result || result.is_error || code !== 0,
      aborted: !!o.signal?.aborted,
      error: !result ? (stderr.trim() || `claude exited with code ${code} and no result`) : result.is_error ? (result.result || result.subtype) : null,
      models: Object.keys(result?.modelUsage || {}),
    };
  },
};
