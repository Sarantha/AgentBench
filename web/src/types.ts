export type ArmKey = 'baseline' | 'rosetta' | 'graphify' | 'both';
export const ARM_KEYS: ArmKey[] = ['baseline', 'rosetta', 'graphify', 'both'];

export interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number }
/** costUsd for Claude Code; credits (AI credits) and premiumRequests for GitHub Copilot. */
export interface Totals extends Usage { costUsd: number; credits?: number; premiumRequests?: number; durationMs: number; turns: number; segments: number }

export type TaskStatus = 'queued' | 'running' | 'awaiting_input' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface Step {
  id: string; type: 'cmd' | 'agent' | 'fn'; label: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  sessionId?: string | null; exitCode?: number; startedAt?: string; endedAt?: string;
}

export interface Segment {
  id: string; stepId: string; prompt: string; resumed: boolean; startedAt: string; endedAt?: string;
  sessionId?: string; usage?: Usage; costUsd?: number; turns?: number; durationMs?: number;
  isError?: boolean; error?: string | null; models?: string[]; resultText?: string;
}

export interface Task {
  id: string;
  kind: 'prepare' | 'init' | 'spec' | 'tests' | 'implement' | 'evaluate';
  arm: ArmKey | null; featureId: string | null; label: string;
  status: TaskStatus; steps: Step[]; stepIndex: number; segments: Segment[];
  totals: Totals; live: Usage | null; question: string | null; awaitingSince?: string | null;
  gates: number; humanWaitMs: number;
  createdAt: string; startedAt: string | null; endedAt: string | null; error: string | null;
  graphifyCost?: { input: number; output: number; costUsd: number };
  /** How the agent explored the code (init and implementation tasks, set when the task finishes). */
  toolStats?: ToolStats;
}

export interface ToolStats {
  /** Graphify lookups (query, def, callers, outline, …); graphifySub of them inside subagents. */
  graphify: number; graphifyCalls: number; graphifySub: number;
  /** Plain file reads and searches (Read/Grep/Glob tools, grep/cat in the shell). */
  reads: number; toolCalls: number;
}

export interface DiffStats {
  files: { path: string; additions: number; deletions: number; binary: boolean }[];
  filesChanged: number; additions: number; deletions: number;
}

export interface CaseResult {
  id: string; title: string; covers: string[]; kind: 'command' | 'judge'; weight: number;
  pass: boolean; score: number; reason: string; durationMs?: number; exitCode?: number; output?: string;
}

export interface ArmResult {
  status: 'running' | 'done' | 'failed'; cases: CaseResult[]; score?: number; passed?: number; total?: number;
  startedAt?: string; endedAt?: string; error?: string; evaluatedCommit?: string; suiteHash?: string;
  /** Result of the suite's setup command. ok: false means command cases may have failed for environment reasons. */
  setup?: { ok: boolean; code?: number; timedOut?: boolean; tail?: string };
}

export interface Feature {
  id: string; request: string; createdAt: string;
  spec: string; tests: string; testErrors: string[];
  specTaskId: string | null; testsTaskId: string | null;
  implTasks: Partial<Record<ArmKey, string>>; evalTasks: Partial<Record<ArmKey, string>>;
  impl: Partial<Record<ArmKey, { before: string; after: string | null; stats: DiffStats | null }>>;
  results: Partial<Record<ArmKey, ArmResult>>;
  specLocked: boolean;
}

export interface ArmState {
  path: string; baseCommit: string; initTaskId?: string; initCommit?: string; initStats?: DiffStats; initialized?: boolean;
  /** Both arm with a shared Rosetta setup: the Rosetta init it was copied from. */
  sharedFrom?: { arm: ArmKey; commit: string; taskId?: string };
}

export interface Experiment {
  id: string; name: string; sourcePath: string; createdAt: string;
  agent: string; model: string; graphifyInitMode: 'agent' | 'cli'; setupCommand: string;
  maxBudgetUsd: number | null; parallel: boolean; arms: ArmKey[];
  /** The Both arm copies the Rosetta arm's initialized workspace and adds only Graphify. */
  sharedRosettaInit?: boolean;
  /** USD per 1M tokens, for agents that report no price (Gemini CLI). */
  prices?: Prices | null;
  prompts: Record<string, string>;
  armState: Partial<Record<ArmKey, ArmState>>;
  tasks: Record<string, Task>; features: Feature[]; prepareTaskId?: string;
}

export interface Prices { input: number | null; cachedInput: number | null; output: number | null }

export interface LogEntry {
  ts: number;
  t: 'sys' | 'text' | 'tool' | 'result' | 'done' | 'raw' | 'step' | 'cmd' | 'cmd-err' | 'error' | 'prompt' | 'gate' | 'reply';
  text: string; name?: string; sub?: boolean; error?: boolean;
}

export interface Meta {
  arms: Record<ArmKey, { key: ArmKey; label: string; rosetta: boolean; graphify: boolean }>;
  agents: {
    id: string; name: string; available: boolean;
    costUnit?: 'usd' | 'credits'; userPriced?: boolean; liveUsage?: boolean;
    models?: string[]; defaultModel?: string; modelHint?: string;
  }[];
  formats: { spec: string; tests: string };
  defaultPrompts: Record<string, string>;
  platform: string; home: string;
}
