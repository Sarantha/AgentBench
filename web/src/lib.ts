import type { ArmKey, Experiment, Task, Totals, Usage } from './types';

export const ARM_LABEL: Record<ArmKey, string> = {
  baseline: 'Baseline',
  rosetta: 'Rosetta',
  graphify: 'Graphify',
  both: 'Rosetta + Graphify',
};
export const ARM_BLURB: Record<ArmKey, string> = {
  baseline: 'Plain agent, no tooling. The control group.',
  rosetta: 'Rosetta plugin: init-workspace-flow, then /coding-flow.',
  graphify: 'Graphify knowledge graph and skill, scoped to this workspace.',
  both: 'Graphify graph first, then Rosetta on top.',
};

export const zeroTotals = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, durationMs: 0, turns: 0, segments: 0 });
export const tokensOf = (u: Usage) => u.input + u.output + u.cacheRead + u.cacheWrite;

/** Task totals including the in-flight segment's live counters. */
export function taskUsage(t: Task | undefined): Totals {
  if (!t) return zeroTotals();
  const x = { ...t.totals };
  if (t.live) {
    x.input += t.live.input; x.output += t.live.output; x.cacheRead += t.live.cacheRead; x.cacheWrite += t.live.cacheWrite;
  }
  return x;
}

export function addTotals(a: Totals, b: Totals): Totals {
  return {
    input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite,
    costUsd: a.costUsd + b.costUsd, durationMs: a.durationMs + b.durationMs, turns: a.turns + b.turns, segments: a.segments + b.segments,
  };
}

export interface ArmSummary {
  arm: ArmKey;
  init: Totals; impl: Totals; judge: Totals;
  gates: number; humanWaitMs: number;
  filesChanged: number; additions: number; deletions: number;
  accuracy: number | null; passed: number; total: number; evaluatedFeatures: number; implementedFeatures: number;
  initStatus: Task['status'] | 'not started';
}

export function armSummary(exp: Experiment, arm: ArmKey): ArmSummary {
  const s: ArmSummary = {
    arm, init: zeroTotals(), impl: zeroTotals(), judge: zeroTotals(), gates: 0, humanWaitMs: 0,
    filesChanged: 0, additions: 0, deletions: 0, accuracy: null, passed: 0, total: 0, evaluatedFeatures: 0, implementedFeatures: 0,
    initStatus: 'not started',
  };
  const initTask = exp.tasks[exp.armState[arm]?.initTaskId || ''];
  if (initTask) {
    s.init = taskUsage(initTask);
    s.gates += initTask.gates;
    s.humanWaitMs += initTask.humanWaitMs;
    s.initStatus = initTask.status;
  }
  let scoreSum = 0;
  for (const f of exp.features) {
    const it = exp.tasks[f.implTasks[arm] || ''];
    if (it) {
      s.impl = addTotals(s.impl, taskUsage(it));
      s.gates += it.gates;
      s.humanWaitMs += it.humanWaitMs;
    }
    const st = f.impl[arm]?.stats;
    if (st) { s.filesChanged += st.filesChanged; s.additions += st.additions; s.deletions += st.deletions; s.implementedFeatures++; }
    const et = exp.tasks[f.evalTasks[arm] || ''];
    if (et) s.judge = addTotals(s.judge, taskUsage(et));
    const r = f.results[arm];
    if (r?.status === 'done' && r.score !== undefined) {
      scoreSum += r.score; s.evaluatedFeatures++; s.passed += r.passed || 0; s.total += r.total || 0;
    }
  }
  if (s.evaluatedFeatures) s.accuracy = scoreSum / s.evaluatedFeatures;
  return s;
}

export function harnessOverhead(exp: Experiment): Totals {
  let t = zeroTotals();
  for (const task of Object.values(exp.tasks)) if (task.kind === 'spec' || task.kind === 'tests') t = addTotals(t, taskUsage(task));
  return t;
}

// ---------- formatting ----------
export function fmtTokens(n: number) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 0 : 1)}k`;
  return String(Math.round(n));
}
export const fmtInt = (n: number) => Math.round(n).toLocaleString();
export const fmtUsd = (n: number) => (n >= 100 ? `$${n.toFixed(0)}` : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(3)}`);
export const fmtPct = (n: number | null) => (n === null ? '—' : `${(n * 100).toFixed(n === 1 || n === 0 ? 0 : 1)}%`);
export function fmtDuration(ms: number) {
  if (!ms) return '0s';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
export const fmtTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export const isActive = (t?: Task) => !!t && ['queued', 'running'].includes(t.status);
export const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued', running: 'Running', awaiting_input: 'Needs input', done: 'Done', failed: 'Failed',
  cancelled: 'Cancelled', interrupted: 'Interrupted', 'not started': 'Not started',
};
