// Agent adapter registry. To add another coding agent (Codex, Cursor CLI, Gemini CLI, …),
// implement the same interface as claudeCode.js:
//   { id, name, supportsPlugins, detect(): {ok, version}, run(opts): RunResult }
// where RunResult = { sessionId, usage:{input,output,cacheRead,cacheWrite}, costUsd, turns,
//   durationMs, resultText, isError, aborted, error, models } and register it below.
import { claudeCode } from './claudeCode.js';

export const adapters = { [claudeCode.id]: claudeCode };

// Shown in the UI so users know what is coming; not selectable until implemented.
export const plannedAdapters = [
  { id: 'codex', name: 'OpenAI Codex CLI' },
  { id: 'cursor', name: 'Cursor Agent CLI' },
  { id: 'gemini', name: 'Gemini CLI' },
];

export function getAdapter(id) {
  const a = adapters[id];
  if (!a) throw new Error(`Unknown agent adapter: ${id}`);
  return a;
}
