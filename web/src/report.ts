// The numbers behind the Results tab, shared by the on-screen tables, the CSV export and the PDF
// report, so all three always show the same figures.
import {
  ARM_LABEL, addTotals, armSummary, costLabel, costValue, evalProblem, fmtCost, fmtCostNumber, fmtDuration, fmtInt,
  fmtPct, fmtTokens, headToHead, sharedSetupStale, tokensOf, type ArmSummary, type CostUnit, type HeadToHead,
} from './lib';
import type { Experiment, Totals } from './types';

// ---------------- arm comparison ----------------
export type Better = 'low' | 'high' | null;
export interface ResultRow { section?: string; label?: string; better?: Better; vals?: (number | null)[]; fmt?: (n: number) => string }

export function resultRows(exp: Experiment, unit: CostUnit, sums: ArmSummary[] = exp.arms.map((a) => armSummary(exp, a))): ResultRow[] {
  const tot = (s: ArmSummary) => addTotals(s.init, s.impl);
  const perPass = (s: ArmSummary, v: number) => (s.passed ? v / s.passed : null);
  const cv = (t: Totals) => costValue(t, unit);
  const fmtC = (n: number) => fmtCostNumber(n, unit);
  const cLabel = costLabel(unit);
  return [
    { section: 'Initialization' },
    { label: 'Tokens', better: 'low', vals: sums.map((s) => tokensOf(s.init)), fmt: fmtTokens },
    { label: cLabel, better: 'low', vals: sums.map((s) => cv(s.init)), fmt: fmtC },
    { label: 'Agent time', better: 'low', vals: sums.map((s) => s.init.durationMs), fmt: fmtDuration },
    { label: 'Files generated', better: null, vals: exp.arms.map((a) => exp.armState[a]?.initStats?.filesChanged ?? null), fmt: fmtInt },
    { section: 'Implementation (all features)' },
    { label: 'Tokens', better: 'low', vals: sums.map((s) => tokensOf(s.impl)), fmt: fmtTokens },
    { label: '· input', better: 'low', vals: sums.map((s) => s.impl.input), fmt: fmtTokens },
    { label: '· output', better: 'low', vals: sums.map((s) => s.impl.output), fmt: fmtTokens },
    { label: '· cache write', better: 'low', vals: sums.map((s) => s.impl.cacheWrite), fmt: fmtTokens },
    { label: '· cache read', better: 'low', vals: sums.map((s) => s.impl.cacheRead), fmt: fmtTokens },
    { label: cLabel, better: 'low', vals: sums.map((s) => cv(s.impl)), fmt: fmtC },
    { label: 'Agent time', better: 'low', vals: sums.map((s) => s.impl.durationMs), fmt: fmtDuration },
    { label: 'Agent turns', better: 'low', vals: sums.map((s) => s.impl.turns), fmt: fmtInt },
    { label: 'Human gates (all phases)', better: 'low', vals: sums.map((s) => s.gates), fmt: fmtInt },
    { label: 'Human wait time', better: 'low', vals: sums.map((s) => s.humanWaitMs), fmt: fmtDuration },
    { label: 'Files changed', better: null, vals: sums.map((s) => s.filesChanged), fmt: fmtInt },
    { label: 'Lines added / removed', better: null, vals: sums.map((s) => s.additions + s.deletions), fmt: (n) => fmtInt(n) },
    { section: 'Accuracy' },
    { label: 'Weighted test score', better: 'high', vals: sums.map((s) => s.accuracy), fmt: (n) => fmtPct(n) },
    { label: 'Cases passed', better: 'high', vals: sums.map((s) => (s.total ? s.passed : null)), fmt: fmtInt },
    { label: 'Tokens per passed case', better: 'low', vals: sums.map((s) => perPass(s, tokensOf(tot(s)))), fmt: fmtTokens },
    { label: `${cLabel} per passed case`, better: 'low', vals: sums.map((s) => perPass(s, cv(tot(s)))), fmt: fmtC },
    { section: 'Total (init + implementation)' },
    { label: 'Tokens', better: 'low', vals: sums.map((s) => tokensOf(tot(s))), fmt: fmtTokens },
    { label: cLabel, better: 'low', vals: sums.map((s) => cv(tot(s))), fmt: fmtC },
    { section: 'Evaluation overhead (not attributed to arms)' },
    { label: 'LLM-judge tokens', better: null, vals: sums.map((s) => tokensOf(s.judge)), fmt: fmtTokens },
  ];
}

/** Index of the best value in a row, or -1 when the row has no "better" direction or fewer than two values. */
export function bestIdx(vals: (number | null)[], better: Better) {
  if (!better) return -1;
  const v = vals.map((x, i) => [x, i] as const).filter(([x]) => x !== null && !(better === 'low' && x === 0)) as [number, number][];
  if (v.length < 2) return -1;
  v.sort((a, b) => (better === 'low' ? a[0] - b[0] : b[0] - a[0]));
  // A tie for first place has no single best value.
  return Math.abs(v[0][0] - v[1][0]) < 1e-12 ? -1 : v[0][1];
}

// ---------------- head to head ----------------
export type Tone = 'good' | 'bad' | '';
export type H2HRow = { label: string; hint?: string; r: string; b: string; d: [string, Tone] } | { section: string };
export interface H2HReport {
  h: HeadToHead;
  rows: H2HRow[];
  /** Plain-text footnotes; `warn` ones are shown as warnings. */
  notes: { text: string; warn?: boolean }[];
  staleSetup: boolean;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function headToHeadReport(exp: Experiment, unit: CostUnit): H2HReport | null {
  const h = headToHead(exp, unit);
  if (!h) return null;
  const { rosetta: r, both: b } = h;
  const cv = (t: Totals) => costValue(t, unit);
  const hasCost = unit !== 'none';
  const cLabel = costLabel(unit);
  const fmtC = (n: number) => fmtCostNumber(n, unit);
  /** Rosetta + Graphify minus Rosetta, with a percentage. Lower is better unless higherBetter. */
  const delta = (vr: number, vb: number, fmt: (n: number) => string, higherBetter = false): [string, Tone] => {
    const d = vb - vr;
    // A difference that rounds to zero in its format (e.g. a few milliseconds) is no change.
    if (Math.abs(d) < 1e-12 || fmt(Math.abs(d)) === fmt(0)) return ['no change', ''];
    const pct = vr ? ` (${d > 0 ? '+' : '−'}${Math.abs((d / vr) * 100).toFixed(1)}%)` : '';
    return [`${d > 0 ? '+' : '−'}${fmt(Math.abs(d))}${pct}`, (d < 0) !== higherBetter ? 'good' : 'bad'];
  };
  const totR = addTotals(r.init, h.implR);
  const totB = addTotals(b.init, h.implB);
  const costRow = (rt: Totals, bt: Totals): H2HRow[] =>
    hasCost ? [{ label: cLabel, r: fmtCost(rt, unit), b: fmtCost(bt, unit), d: delta(cv(rt), cv(bt), fmtC) }] : [];
  const accDelta: [string, Tone] = h.accR === null || h.accB === null ? ['—', '']
    : Math.abs(h.accB - h.accR) < 1e-9 ? ['no change', '']
    : [`${h.accB > h.accR ? '+' : '−'}${(Math.abs(h.accB - h.accR) * 100).toFixed(1)} pts`, h.accB > h.accR ? 'good' : 'bad'];
  const rows: H2HRow[] = [
    { section: 'Setup (initialization)' },
    { label: 'Tokens', r: fmtTokens(tokensOf(r.init)), b: fmtTokens(tokensOf(b.init)), d: delta(tokensOf(r.init), tokensOf(b.init), fmtTokens) },
    ...costRow(r.init, b.init),
    { section: `Implementation · ${plural(h.implFeatures, 'feature')} both arms finished` },
    { label: 'Tokens', r: fmtTokens(tokensOf(h.implR)), b: fmtTokens(tokensOf(h.implB)), d: delta(tokensOf(h.implR), tokensOf(h.implB), fmtTokens) },
    ...costRow(h.implR, h.implB),
    { label: 'Agent time', r: fmtDuration(h.implR.durationMs), b: fmtDuration(h.implB.durationMs), d: delta(h.implR.durationMs, h.implB.durationMs, fmtDuration) },
    ...(h.toolsR || h.toolsB ? [
      { label: 'Graphify lookups', hint: 'graphify query, def, callers, callees, outline, explain, … run by the agent or its subagents',
        r: h.toolsR ? fmtInt(h.toolsR.graphify) : '—',
        b: h.toolsB ? `${fmtInt(h.toolsB.graphify)}${h.toolsB.graphify ? ` in ${plural(h.toolsB.graphifyCalls, 'call')}` : ''}` : '—',
        d: ['', ''] as [string, Tone] },
      { label: 'File reads and searches', hint: 'Read, Grep and Glob tool calls, and grep/cat-style shell commands',
        r: h.toolsR ? fmtInt(h.toolsR.reads) : '—', b: h.toolsB ? fmtInt(h.toolsB.reads) : '—',
        d: h.toolsR && h.toolsB ? delta(h.toolsR.reads, h.toolsB.reads, fmtInt) : ['', ''] as [string, Tone] },
    ] : []),
    { label: 'Fewer tokens on', hint: 'Features where the arm used fewer implementation tokens', r: plural(h.cheaper.rosetta, 'feature'), b: plural(h.cheaper.both, 'feature'), d: ['', ''] },
    { section: 'Total (setup + those features)' },
    { label: 'Tokens', r: fmtTokens(tokensOf(totR)), b: fmtTokens(tokensOf(totB)), d: delta(tokensOf(totR), tokensOf(totB), fmtTokens) },
    ...costRow(totR, totB),
    { section: `Accuracy · ${plural(h.evalFeatures, 'feature')} both arms were evaluated on` },
    { label: 'Weighted test score', r: fmtPct(h.accR), b: fmtPct(h.accB), d: accDelta },
    { label: 'Higher score on', hint: 'Features where the arm scored higher on the hidden tests', r: plural(h.wins.rosetta, 'feature'), b: plural(h.wins.both, 'feature'), d: [h.wins.tie ? `${h.wins.tie} tied` : '', ''] },
  ];

  const payback = (n: number | null, what: string) => n === null
    ? `In ${what}, Graphify's extra setup is not repaid: implementation was not cheaper with Graphify on these features.`
    : n === 0 ? `In ${what}, Graphify added no setup cost.`
    : `In ${what}, Graphify's extra setup is repaid after about ${plural(n, 'feature')}, at the average saving per feature so far.`;
  const notes: H2HReport['notes'] = [];
  notes.push({ text: exp.sharedRosettaInit
    ? `Both arms share one Rosetta setup. The Rosetta + Graphify setup figure includes that shared setup (${fmtTokens(tokensOf(b.sharedInit || r.init))} tokens), so the setup difference is what Graphify added (${fmtTokens(tokensOf(b.ownInit))} tokens).`
    : 'Each arm ran its own Rosetta setup, so part of the setup difference may be Rosetta varying between runs rather than Graphify.' });
  if (h.implFeatures > 0) {
    const costWord = cLabel === 'Cost' ? 'cost' : 'AI credits';
    notes.push({ text: !hasCost || h.breakEven.cost === h.breakEven.tokens
      ? payback(h.breakEven.tokens, hasCost ? `tokens and ${costWord}` : 'tokens')
      : `${payback(h.breakEven.tokens, 'tokens')} ${payback(h.breakEven.cost, costWord)}` });
  }
  if (h.toolsB && h.implFeatures > 0) {
    notes.push(h.toolsB.graphify === 0
      ? { text: 'Rosetta + Graphify made no Graphify lookups while implementing, so the graph was not used: any difference in tokens or accuracy comes from something else, most likely run-to-run noise.', warn: true }
      : { text: `Rosetta + Graphify made ${plural(h.toolsB.graphify, 'Graphify lookup')} while implementing${h.toolsB.graphifySub ? ` (${fmtInt(h.toolsB.graphifySub)} inside subagents)` : ''}, so the graph was used.` });
  }
  notes.push({ text: 'Implementation and accuracy count only features that both arms completed, so both arms are compared on the same work. Each feature runs once per arm, so small differences can be noise.' });
  return { h, rows, notes, staleSetup: sharedSetupStale(exp) };
}

/** Accuracy warnings per feature and arm, for the report. */
export function evalWarnings(exp: Experiment): string[] {
  const out: string[] = [];
  for (const f of exp.features) for (const a of exp.arms) {
    const p = evalProblem(f.results[a]);
    if (p) out.push(`${f.id} · ${ARM_LABEL[a]}: ${p}`);
  }
  return out;
}

// ---------------- CSV ----------------
const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function exportFileBase(exp: Experiment) {
  return `${exp.name.replace(/[^\w.-]+/g, '_')}-agentbench`;
}

export function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function downloadCsv(exp: Experiment, unit: CostUnit) {
  const lines = [['metric', ...exp.arms.map((a) => ARM_LABEL[a])].map(csvCell).join(',')];
  let section = '';
  const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
  for (const r of resultRows(exp, unit)) {
    if (r.section) { section = r.section; continue; }
    // Plain numbers for spreadsheets, with the unit in the label.
    let label = `${section} – ${r.label!.replace(/^· /, '')}${r.label!.startsWith('·') ? ' tokens' : ''}`;
    let conv = (v: number): number => v;
    if (r.fmt === fmtDuration) { label += ' (seconds)'; conv = (v) => round(v / 1000, 1); }
    else if (r.fmt === fmtPct || r.label === 'Weighted test score') { label += ' (%)'; conv = (v) => round(v * 100, 2); }
    else if (/cost/i.test(r.label!) && unit === 'usd') { label += ' (USD)'; conv = (v) => round(v, 4); }
    else if (/per passed case/.test(r.label!)) conv = (v) => Math.round(v);
    lines.push([label, ...r.vals!.map((v) => (v === null ? '' : conv(v)))].map(csvCell).join(','));
  }
  for (const f of exp.features) {
    lines.push([`${f.id} accuracy (%)`, ...exp.arms.map((a) => { const s = f.results[a]?.score; return s === undefined ? '' : round(s * 100, 2); })].map(csvCell).join(','));
    lines.push([`${f.id} tokens`, ...exp.arms.map((a) => { const t = exp.tasks[f.implTasks[a] || '']; return t ? tokensOf(t.totals) : ''; })].map(csvCell).join(','));
  }
  // The byte-order mark makes Excel read the file as UTF-8; without it Excel assumes the Windows
  // code page and shows "–" as "â€“". CRLF line endings are what Excel expects on Windows.
  saveBlob(new Blob(['﻿' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' }), `${exportFileBase(exp)}.csv`);
}
