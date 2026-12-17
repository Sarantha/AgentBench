// Ollama adapter: runs a local model (for example qwen3.5:4b) through Claude Code.
//
// Ollama serves an Anthropic-compatible Messages API (/v1/messages), so Claude Code can drive a
// local model when ANTHROPIC_BASE_URL points at Ollama. That keeps everything else identical to
// the Claude Code agent: the Rosetta Claude plugin, Graphify's Claude skill, stream-json logs and
// per-message token usage. Only the model, the endpoint and the price differ.
//
// Context window: Ollama's default context is far smaller than Claude Code's system prompt and
// tools need, and the Anthropic API has no way to ask for more per request. So AgentBench creates
// a derived model with a larger num_ctx (for example agentbench-qwen3.5-4b-64k, which shares the
// base model's weights, so it costs no disk space) and runs that. Claude Code is told to compact
// the conversation before it reaches that limit.
//
// Cost: a local model is free. The pipeline prices usage from the experiment's optional token
// prices (userPriced), so an experiment shows tokens only unless the user enters prices.
import { claudeCode } from './claudeCode.js';
import { readSettings } from '../settings.js';

export const DEFAULT_OLLAMA_HOST = 'http://localhost:11434';
export const DEFAULT_OLLAMA_CONTEXT = 65536;
/** Claude Code sizes its auto-compaction against this window for non-Claude models. */
const CLAUDE_CODE_WINDOW = 200_000;

export function ollamaConfig() {
  const s = readSettings();
  const host = String(s.ollamaHost || process.env.OLLAMA_HOST || DEFAULT_OLLAMA_HOST).trim().replace(/\/+$/, '');
  const ctx = Number(s.ollamaContext) || DEFAULT_OLLAMA_CONTEXT;
  return { host: /^https?:\/\//i.test(host) ? host : `http://${host}`, context: Math.max(8192, Math.min(ctx, 1_048_576)) };
}

async function ollamaApi(host, path, body, timeoutMs = 10_000) {
  const res = await fetch(host + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text.trim().split('\n').pop() || 'null'); } catch {}
  if (!res.ok || json?.error) throw new Error(json?.error || `Ollama ${path} returned HTTP ${res.status}`);
  return json;
}

const DERIVED_PREFIX = 'agentbench-';
const derivedName = (model, ctx) => `${DERIVED_PREFIX}${model.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/-latest$/, '')}-${Math.round(ctx / 1024)}k`;

/** Models pulled into Ollama, without the derived models AgentBench created. */
export async function listOllamaModels() {
  const { host } = ollamaConfig();
  const r = await ollamaApi(host, '/api/tags', null, 4000);
  return (r?.models || []).map((m) => m.name).filter((n) => !n.startsWith(DERIVED_PREFIX)).sort();
}

const ensured = new Map(); // "host|model|ctx" -> Promise<derived model name>
/**
 * Returns the name of a model that is `model` with num_ctx = ctx, creating it on first use.
 * Ollama's create with `from` reuses the base model's layers, so it is quick and uses no disk.
 */
function ensureContextModel(host, model, ctx) {
  const key = `${host}|${model}|${ctx}`;
  if (!ensured.has(key)) {
    const p = (async () => {
      const name = derivedName(model, ctx);
      try {
        const info = await ollamaApi(host, '/api/show', { model: name });
        if (new RegExp(`num_ctx\\s+${ctx}\\b`).test(info?.parameters || '')) return name;
      } catch {}
      try {
        await ollamaApi(host, '/api/show', { model });
      } catch {
        throw new Error(`Ollama has no model "${model}". Pull it first: ollama pull ${model}`);
      }
      await ollamaApi(host, '/api/create', { model: name, from: model, parameters: { num_ctx: ctx }, stream: false }, 300_000);
      return name;
    })();
    ensured.set(key, p);
    p.catch(() => ensured.delete(key));
  }
  return ensured.get(key);
}

export const ollama = {
  id: 'ollama',
  name: 'Ollama (local model, via Claude Code)',
  supportsPlugins: true,
  // Claude Code runs the session, so the Claude builds of Rosetta and Graphify apply.
  rosettaPlugin: 'rosetta-claude',
  graphifyPlatform: 'claude',
  costUnit: 'usd',
  /** Local models are free: cost comes only from optional prices the user enters. */
  userPriced: true,
  models: ['qwen3.5:4b'],
  defaultModel: 'qwen3.5:4b',
  modelHint: 'Any model you have pulled into Ollama (ollama list). It must support tool calling.',

  /** Installed models, for the model picker. Falls back to the static list if Ollama is down. */
  async listModels() {
    try { const m = await listOllamaModels(); return m.length ? m : this.models; } catch { return this.models; }
  },

  async detect() {
    const { host, context } = ollamaConfig();
    const cc = await claudeCode.detect().catch(() => ({ ok: false }));
    let version = null;
    let models = [];
    try {
      version = (await ollamaApi(host, '/api/version', null, 4000))?.version;
      models = await listOllamaModels();
    } catch (e) {
      return { ok: false, host, context, error: `Ollama is not reachable at ${host} (${e.message}). Start the Ollama app, or change the address below.` };
    }
    if (!cc.ok) return { ok: false, host, context, error: 'Claude Code is not installed. AgentBench drives Ollama models through Claude Code.' };
    return {
      ok: true, host, context, models,
      version: `Ollama ${version} at ${host} · ${models.length ? models.join(', ') : 'no models pulled yet'}`,
      noModels: models.length === 0,
    };
  },

  /** Same contract as claudeCode.run; maxBudgetUsd is ignored (Claude Code's price table does not apply). */
  async run(o) {
    const { host, context } = ollamaConfig();
    const fail = (error) => ({ sessionId: o.resume || null, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: 0, turns: 0, durationMs: 0, resultText: '', isError: true, aborted: false, error, models: [] });
    const base = o.model || this.defaultModel;
    let model;
    try {
      model = await ensureContextModel(host, base, context);
    } catch (e) {
      return fail(/fetch failed|ECONNREFUSED|timeout/i.test(e.message) ? `Ollama is not reachable at ${host}. Start the Ollama app and retry.` : e.message);
    }
    o.onEvent?.({ kind: 'log', entries: [{ t: 'sys', text: `Ollama ${host} · model ${base} with a ${Math.round(context / 1024)}k context (${model})` }] });

    const env = { ...process.env, ...(o.env || {}) };
    // Never send the user's Anthropic credentials, or use a cloud provider, in a local run.
    for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_MODEL']) delete env[k];
    Object.assign(env, {
      ANTHROPIC_BASE_URL: host,
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      // Subagents and background calls ask for opus/sonnet/haiku by alias; all map to the local model.
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_SMALL_FAST_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      // Compact the conversation at about 80% of the local window instead of Claude's 200k.
      CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: String(Math.max(1, Math.min(95, Math.floor((context * 0.8 / CLAUDE_CODE_WINDOW) * 100)))),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
    });

    // Claude Code's own "$" in the final log line uses Anthropic prices, which do not apply here.
    const onEvent = o.onEvent && ((e) => {
      if (e.kind === 'log') e = { ...e, entries: e.entries.map((x) => (x.t === 'done' ? { ...x, text: x.text.replace(/ · \$[\d.]+$/, '') } : x)) };
      o.onEvent(e);
    });
    const res = await claudeCode.run({ ...o, model, env, onEvent, maxBudgetUsd: undefined });
    if (res.isError && /ECONNREFUSED|Unable to connect|fetch failed/i.test(res.error || '')) res.error = `Ollama is not reachable at ${host}. ${res.error}`;
    // Report the model the user picked rather than the derived context model.
    return { ...res, costUsd: 0, models: res.models.length ? res.models.map((m) => (m === model ? base : m)) : [base] };
  },
};
