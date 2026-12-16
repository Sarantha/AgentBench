import { createContext, useContext } from 'react';
import type { ArmKey, ArmResult, Experiment, Meta, Task, ToolStats, Totals, Usage } from './types';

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
  both: 'Rosetta plus the Graphify knowledge graph and skill.',
};

export const zeroTotals = (): Totals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, credits: 0, premiumRequests: 0, durationMs: 0, turns: 0, segments: 0 });

// ---------- cost units ----------
// Claude Code reports dollars. GitHub Copilot reports AI credits (or premium requests on
// legacy billing). One experiment uses one agent, so every arm shares a unit.
// Gemini CLI reports no price: dollars are estimated from prices entered for the experiment,
// and the unit is 'none' (cost shown as —) until prices are set.
export type CostUnit = 'usd' | 'credits' | 'none';
export const CostUnitContext = createContext<CostUnit>('usd');
export const useCostUnit = () => useContext(CostUnitContext);
/** False for agents that report usage only when a session ends (no live counters). */
export const LiveUsageContext = createContext<boolean>(true);
export const useLiveUsage = () => useContext(LiveUsageContext);
export function costUnitFor(exp: Pick<Experiment, 'agent' | 'prices'> | undefined, meta: Meta | null | undefined): CostUnit {
  if (!exp) return 'usd';
  const info = meta?.agents.find((a) => a.id === exp.agent);
  if (info?.userPriced || exp.agent === 'gemini') return exp.prices ? 'usd' : 'none';
  return info?.costUnit || (exp.agent === 'github-copilot' ? 'credits' : 'usd');
}
/** The number to compare arms by: dollars, AI credits, or premium requests when no credits were reported. */
export const costValue = (t: Totals, unit: CostUnit) => (unit === 'credits' ? (t.credits || t.premiumRequests || 0) : unit === 'none' ? 0 : t.costUsd);
const fmtCredits = (n: number) => `${n >= 1000 ? fmtInt(Math.round(n)) : n >= 10 ? n.toFixed(1) : n.toFixed(2)} AIC`;
export function fmtCost(t: Totals, unit: CostUnit): string {
  if (unit === 'usd') return fmtUsd(t.costUsd);
  if (unit === 'none') return '—';
  if (t.credits) return fmtCredits(t.credits);
  if (t.premiumRequests) return `${+t.premiumRequests.toFixed(2)} PR`;
  return fmtCredits(0);
}
/** Formats a bare number in the unit (for derived values such as cost per passed case). */
export const fmtCostNumber = (n: number, unit: CostUnit) => (unit === 'usd' ? fmtUsd(n) : unit === 'none' ? '—' : fmtCredits(n));
export const costLabel = (unit: CostUnit) => (unit === 'credits' ? 'AI credits' : 'Cost');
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
    costUsd: a.costUsd + b.costUsd, credits: (a.credits || 0) + (b.credits || 0), premiumRequests: (a.premiumRequests || 0) + (b.premiumRequests || 0),
    durationMs: a.durationMs + b.durationMs, turns: a.turns + b.turns, segments: a.segments + b.segments,
  };
}

export interface ArmSummary {
  arm: ArmKey;
  /** init includes sharedInit: the Rosetta setup the Both arm copied, when the setup is shared. */
  init: Totals; ownInit: Totals; sharedInit: Totals | null; impl: Totals; judge: Totals;
  gates: number; humanWaitMs: number;
  filesChanged: number; additions: number; deletions: number;
  accuracy: number | null; passed: number; total: number; evaluatedFeatures: number; implementedFeatures: number;
  initStatus: Task['status'] | 'not started';
}

export function armSummary(exp: Experiment, arm: ArmKey): ArmSummary {
  const s: ArmSummary = {
    arm, init: zeroTotals(), ownInit: zeroTotals(), sharedInit: null, impl: zeroTotals(), judge: zeroTotals(), gates: 0, humanWaitMs: 0,
    filesChanged: 0, additions: 0, deletions: 0, accuracy: null, passed: 0, total: 0, evaluatedFeatures: 0, implementedFeatures: 0,
    initStatus: 'not started',
  };
  const initTask = exp.tasks[exp.armState[arm]?.initTaskId || ''];
  if (initTask) {
    s.init = s.ownInit = taskUsage(initTask);
    if (arm === 'both' && exp.sharedRosettaInit) {
      const shared = exp.tasks[exp.armState.both?.sharedFrom?.taskId || exp.armState.rosetta?.initTaskId || ''];
      if (shared) { s.sharedInit = taskUsage(shared); s.init = addTotals(s.ownInit, s.sharedInit); }
    }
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

/** True when the Both arm was set up from an older Rosetta setup than the Rosetta arm has now. */
export const sharedSetupStale = (exp: Experiment) =>
  !!exp.sharedRosettaInit && !!exp.armState.both?.initialized && exp.armState.both?.sharedFrom?.commit !== exp.armState.rosetta?.initCommit;

export interface HeadToHead {
  rosetta: ArmSummary; both: ArmSummary;
  /** Features both arms finished implementing; implementation numbers cover only these. */
  implFeatures: number; implR: Totals; implB: Totals;
  /** Exploration on those features; null when no finished task has stats yet. */
  toolsR: ToolStats | null; toolsB: ToolStats | null;
  /** Features both arms were evaluated on; accuracy numbers cover only these. */
  evalFeatures: number; accR: number | null; accB: number | null;
  /** Evaluated features whose test environment broke (see evalProblem), so their scores mean little. */
  unreliableEval: string[];
  wins: { both: number; rosetta: number; tie: number };
  cheaper: { both: number; rosetta: number };
  /** Features needed for implementation savings to repay Graphify's setup: 0 = no extra setup cost, null = no savings. */
  breakEven: { tokens: number | null; cost: number | null };
}

/** Module-format errors from the harness folder leaking into the workspace (fixed; older results show it). */
const MODULE_LEAK = /require is not defined in ES module scope|ERR_REQUIRE_ESM/;

/**
 * Why an evaluation's score is not a fair measure of the implementation, or null when it is.
 * Covers a failed suite setup and the old ES-module leak, where command cases could not run at all.
 */
export function evalProblem(r: ArmResult | undefined): string | null {
  if (!r || r.status !== 'done') return null;
  if (r.setup && !r.setup.ok) return r.setup.timedOut ? 'test setup timed out' : `test setup failed (exit ${r.setup.code})`;
  if (r.cases.some((c) => c.kind === 'command' && !c.pass && MODULE_LEAK.test(c.output || ''))) return 'test files could not load (module format error, fixed since)';
  return null;
}

const addStats = (a: ToolStats | null, b: ToolStats): ToolStats => (a
  ? { graphify: a.graphify + b.graphify, graphifyCalls: a.graphifyCalls + b.graphifyCalls, graphifySub: a.graphifySub + b.graphifySub, reads: a.reads + b.reads, toolCalls: a.toolCalls + b.toolCalls }
  : { ...b });

/** Rosetta + Graphify against Rosetta alone, on the features both arms completed. */
export function headToHead(exp: Experiment, unit: CostUnit): HeadToHead | null {
  if (!exp.arms.includes('rosetta') || !exp.arms.includes('both')) return null;
  const rosetta = armSummary(exp, 'rosetta');
  const both = armSummary(exp, 'both');
  const h: HeadToHead = {
    rosetta, both, implFeatures: 0, implR: zeroTotals(), implB: zeroTotals(), toolsR: null, toolsB: null,
    evalFeatures: 0, accR: null, accB: null, unreliableEval: [], wins: { both: 0, rosetta: 0, tie: 0 }, cheaper: { both: 0, rosetta: 0 },
    breakEven: { tokens: null, cost: null },
  };
  let sumR = 0; let sumB = 0;
  for (const f of exp.features) {
    const tr = exp.tasks[f.implTasks.rosetta || ''];
    const tb = exp.tasks[f.implTasks.both || ''];
    if (tr?.status === 'done' && tb?.status === 'done') {
      h.implFeatures++;
      h.implR = addTotals(h.implR, tr.totals); h.implB = addTotals(h.implB, tb.totals);
      if (tr.toolStats) h.toolsR = addStats(h.toolsR, tr.toolStats);
      if (tb.toolStats) h.toolsB = addStats(h.toolsB, tb.toolStats);
      const kr = tokensOf(tr.totals); const kb = tokensOf(tb.totals);
      if (kb < kr) h.cheaper.both++; else if (kr < kb) h.cheaper.rosetta++;
    }
    const rr = f.results.rosetta; const rb = f.results.both;
    if (rr?.status === 'done' && rb?.status === 'done' && rr.score !== undefined && rb.score !== undefined) {
      h.evalFeatures++; sumR += rr.score; sumB += rb.score;
      if (Math.abs(rb.score - rr.score) < 1e-9) h.wins.tie++; else if (rb.score > rr.score) h.wins.both++; else h.wins.rosetta++;
      if (evalProblem(rr) || evalProblem(rb)) h.unreliableEval.push(f.id);
    }
  }
  if (h.evalFeatures) { h.accR = sumR / h.evalFeatures; h.accB = sumB / h.evalFeatures; }
  const payback = (extra: number, saved: number) => {
    if (!h.implFeatures) return null;
    if (extra <= 0) return 0;
    const perFeature = saved / h.implFeatures;
    return perFeature > 0 ? Math.ceil(extra / perFeature) : null;
  };
  h.breakEven.tokens = payback(tokensOf(both.init) - tokensOf(rosetta.init), tokensOf(h.implR) - tokensOf(h.implB));
  if (unit !== 'none') h.breakEven.cost = payback(costValue(both.init, unit) - costValue(rosetta.init, unit), costValue(h.implR, unit) - costValue(h.implB, unit));
  return h;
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
