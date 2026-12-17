// Counts how an agent explored the code in one task: Graphify lookups versus plain file reads
// and searches. Used to check whether a token difference actually came from using the graph.

/** Graphify commands that look something up in the graph (not install, update or hook-guard). */
const LOOKUP = /\bgraphify(?:\.exe)?["']?\s+(query|def|callers|callees|chain|importers|tests|outline|path|explain|section)\b/g;
/** Read/search tools across Claude Code, Gemini CLI, Copilot CLI and the built-in Ollama agent. */
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'read_file', 'read_many_files', 'grep_search', 'search_file_content', 'glob', 'view', 'grep', 'list_dir']);
/** Shell commands that read or search files. */
const SHELL_READ = /(^|[;&|(]\s*|\s)(rg|grep|git grep|cat|head|tail|Get-Content|Select-String|findstr|sed -n)\b/;
const SHELL_TOOLS = /^(Bash|PowerShell|run_shell_command|bash|powershell|shell)$/;

/** Number of Graphify lookups in a command line. Adapters call it on the full, untruncated command. */
export const countGraphify = (s) => (typeof s === 'string' ? (s.match(LOOKUP) || []).length : 0);

/** Summarizes a task log. `gfx` on a tool entry is the count from the full command; older logs fall back to the logged text. */
export function toolStats(entries) {
  const s = { graphify: 0, graphifyCalls: 0, graphifySub: 0, reads: 0, toolCalls: 0 };
  for (const e of entries) {
    if (e.t !== 'tool') continue;
    s.toolCalls++;
    const n = typeof e.gfx === 'number' ? e.gfx : countGraphify(e.text);
    if (n) {
      s.graphify += n; s.graphifyCalls++;
      if (e.sub) s.graphifySub += n;
      continue;
    }
    if (READ_TOOLS.has(e.name) || (SHELL_TOOLS.test(e.name || '') && SHELL_READ.test(e.text || ''))) s.reads++;
  }
  return s;
}

/** Graphify lookups in a tool call's arguments (object or JSON string), from the full command. */
export function graphifyInArgs(args) {
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { return countGraphify(args); } }
  return countGraphify(args?.command ?? args?.cmd ?? '');
}
