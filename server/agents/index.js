// Agent adapter registry. To add another coding agent (Codex, Cursor CLI, …), implement the
// same interface as claudeCode.js / copilot.js / gemini.js:
//   { id, name, supportsPlugins, rosettaPlugin, graphifyPlatform, costUnit ('usd'|'credits'),
//     userPriced?, liveUsage?, models, defaultModel, modelHint, detect(): {ok, version}, run(opts): RunResult }
// where RunResult = { sessionId, usage:{input,output,cacheRead,cacheWrite}, costUsd,
//   credits?, premiumRequests?, turns, durationMs, resultText, isError, aborted, error, models }
// and register it below.
import { claudeCode } from './claudeCode.js';
import { copilot } from './copilot.js';
import { gemini } from './gemini.js';
import { ollama } from './ollama.js';

export const adapters = { [claudeCode.id]: claudeCode, [copilot.id]: copilot, [gemini.id]: gemini, [ollama.id]: ollama };

// Shown in the UI so users know what is coming; not selectable until implemented.
export const plannedAdapters = [
  { id: 'codex', name: 'OpenAI Codex CLI' },
  { id: 'cursor', name: 'Cursor Agent CLI' },
];

export function getAdapter(id) {
  const a = adapters[id];
  if (!a) throw new Error(`Unknown agent adapter: ${id}`);
  return a;
}

/**
 * Public, serializable description of each adapter for the UI. Adapters with listModels()
 * (Ollama) report the models installed on this machine.
 */
export async function describeAdapters() {
  return Promise.all(Object.values(adapters).map(async (a) => ({
    id: a.id, name: a.name, costUnit: a.costUnit, userPriced: !!a.userPriced, liveUsage: a.liveUsage !== false,
    models: (a.listModels ? await a.listModels().catch(() => null) : null) || a.models, defaultModel: a.defaultModel, modelHint: a.modelHint,
  })));
}
