import { useState } from 'react';
import { Link, NavLink, useNavigate, useParams } from 'react-router-dom';
import {
  AlertTriangle, BarChart3, Boxes, ChevronRight, Download, FileCode2, FlaskConical, Gauge, ListChecks, PlayCircle, Settings, Sparkles, Trash2,
} from 'lucide-react';
import { api, useExperiment, useMeta } from '../api';
import { ArmChip, BarChart, Empty, Kpi, PriceFields, TaskCard, pricesToDraft, useAction, type BarRow, type PriceDraft } from '../components';
import {
  ARM_BLURB, ARM_LABEL, armSummary, fmtDuration, fmtInt, fmtPct, fmtTokens, harnessOverhead, isActive, tokensOf, addTotals,
  CostUnitContext, LiveUsageContext, costLabel, costUnitFor, costValue, fmtCost, fmtCostNumber, useCostUnit,
  headToHead, sharedSetupStale, type ArmSummary,
} from '../lib';
import type { ArmKey, Experiment } from '../types';
import { FeaturesTab } from './Features';

const TABS = [
  { key: '', label: 'Overview', icon: Gauge },
  { key: 'init', label: 'Initialize', icon: Boxes },
  { key: 'features', label: 'Features', icon: ListChecks },
  { key: 'results', label: 'Results', icon: BarChart3 },
  { key: 'settings', label: 'Settings', icon: Settings },
];

export function ExperimentPage() {
  const { id, '*': rest = '' } = useParams();
  const exp = useExperiment(id);
  const meta = useMeta();
  const [tab, sub] = rest.split('/');
  if (!exp) return <div className="page"><Empty icon={<FlaskConical size={36} />} title="Loading experiment…" /></div>;
  const agentName = meta?.agents.find((a) => a.id === exp.agent)?.name || exp.agent;
  const waiting = (kind: string[]) => Object.values(exp.tasks).filter((t) => t.status === 'awaiting_input' && kind.includes(t.kind)).length;
  const badges: Record<string, number> = { init: waiting(['init']), features: waiting(['implement', 'spec', 'tests']) };
  return (
    <CostUnitContext.Provider value={costUnitFor(exp, meta)}>
    <LiveUsageContext.Provider value={meta?.agents.find((a) => a.id === exp.agent)?.liveUsage !== false}>
    <div className="page">
      <div className="crumbs"><Link to="/">Experiments</Link><ChevronRight size={12} aria-hidden /><span>{exp.name}</span></div>
      <div className="page-head">
        <div>
          <h1>{exp.name}</h1>
          <p className="sub mono" style={{ fontSize: 12 }}>{exp.sourcePath} · {agentName} · model {exp.model}{exp.arms.some((a) => a === 'graphify' || a === 'both') ? ` · graphify init: ${exp.graphifyInitMode}` : ''}</p>
        </div>
        <div className="row" style={{ gap: 14 }}>{exp.arms.map((a) => <ArmChip key={a} arm={a} />)}</div>
      </div>
      <nav className="tabs" aria-label="Experiment sections">
        {TABS.map((t) => (
          <NavLink key={t.key} end={t.key === ''} to={`/e/${exp.id}${t.key ? `/${t.key}` : ''}`} className={({ isActive }) => `tab ${isActive || (t.key === 'features' && tab === 'features') ? 'active' : ''}`}>
            <t.icon size={15} aria-hidden /> {t.label}
            {badges[t.key] > 0 && <span className="badge" aria-label={`${badges[t.key]} waiting for input`}>{badges[t.key]}</span>}
          </NavLink>
        ))}
      </nav>
      {tab === '' && <OverviewTab exp={exp} />}
      {tab === 'init' && <InitTab exp={exp} />}
      {tab === 'features' && <FeaturesTab exp={exp} featureId={sub} />}
      {tab === 'results' && <ResultsTab exp={exp} />}
      {tab === 'settings' && <SettingsTab exp={exp} />}
    </div>
    </LiveUsageContext.Provider>
    </CostUnitContext.Provider>
  );
}

// ---------------- Overview ----------------
function OverviewTab({ exp }: { exp: Experiment }) {
  const unit = useCostUnit();
  const prep = exp.tasks[exp.prepareTaskId || ''];
  const sums = exp.arms.map((a) => armSummary(exp, a));
  const initDone = exp.arms.every((a) => exp.armState[a]?.initialized);
  const anyImpl = exp.features.some((f) => Object.values(f.impl).some((i) => i?.after));
  const anyEval = exp.features.some((f) => Object.values(f.results).some((r) => r?.status === 'done'));
  const steps = [
    { label: 'Prepare workspaces', done: prep?.status === 'done', to: '' },
    { label: 'Initialize arms', done: initDone, to: 'init' },
    { label: 'Add a feature, spec and tests', done: exp.features.some((f) => f.tests), to: 'features' },
    { label: 'Implement in every arm', done: anyImpl, to: 'features' },
    { label: 'Evaluate against hidden tests', done: anyEval, to: 'results' },
  ];
  const next = steps.find((s) => !s.done);
  return (
    <div className="stack">
      {prep && prep.status !== 'done' && (
        <TaskCard exp={exp} task={prep} title="Preparing isolated workspaces" subtitle="One git clone per arm and a neutral reference copy for writing specs and tests" />
      )}
      <div className="card card-pad">
        <div className="row" style={{ gap: 0, alignItems: 'stretch' }}>
          {steps.map((s, i) => (
            <Link key={s.label} to={`/e/${exp.id}${s.to ? `/${s.to}` : ''}`} className="grow" style={{ textDecoration: 'none', color: 'inherit', padding: '4px 12px', borderLeft: i ? '1px solid var(--line)' : 0, minWidth: 140 }}>
              <div className="small muted mono">STEP {i + 1}</div>
              <div style={{ fontWeight: 600, color: s.done ? 'var(--fg-2)' : s === next ? 'var(--fg)' : 'var(--fg-muted)' }}>
                {s.done ? '✓ ' : ''}{s.label}
              </div>
            </Link>
          ))}
        </div>
      </div>
      <div className="kpis">
        {sums.map((s) => {
          const tot = addTotals(s.init, s.impl);
          return (
            <Kpi key={s.arm} color={`var(--arm-${s.arm})`} label={ARM_LABEL[s.arm]}
              value={fmtTokens(tokensOf(tot))}
              sub={<>{fmtCost(tot, unit)} · accuracy {fmtPct(s.accuracy)}</>} />
          );
        })}
      </div>
      <HeadToHeadCard exp={exp} />
      <ComparisonCharts exp={exp} sums={sums} />
    </div>
  );
}

// ---------------- Head-to-head: Rosetta + Graphify vs Rosetta ----------------
type Tone = 'good' | 'bad' | '';
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
function HeadToHeadCard({ exp }: { exp: Experiment }) {
  const unit = useCostUnit();
  const h = headToHead(exp, unit);
  if (!h) return null;
  const { rosetta: r, both: b } = h;
  const cv = (t: ReturnType<typeof addTotals>) => costValue(t, unit);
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
  type Row = { label: string; hint?: string; r: string; b: string; d: [string, Tone] } | { section: string };
  const costRow = (rt: ReturnType<typeof addTotals>, bt: ReturnType<typeof addTotals>): Row[] =>
    hasCost ? [{ label: cLabel, r: fmtCost(rt, unit), b: fmtCost(bt, unit), d: delta(cv(rt), cv(bt), fmtC) }] : [];
  const accDelta: [string, Tone] = h.accR === null || h.accB === null ? ['—', '']
    : Math.abs(h.accB - h.accR) < 1e-9 ? ['no change', '']
    : [`${h.accB > h.accR ? '+' : '−'}${(Math.abs(h.accB - h.accR) * 100).toFixed(1)} pts`, h.accB > h.accR ? 'good' : 'bad'];
  const rows: Row[] = [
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
  return (
    <div className="card">
      <div className="card-head">
        <h2>Rosetta + Graphify vs Rosetta</h2>
        <span className="hint">Difference = Rosetta + Graphify minus Rosetta · green is better</span>
      </div>
      {sharedSetupStale(exp) && (
        <div className="card-pad" style={{ paddingBottom: 0 }}>
          <div className="callout warn small"><AlertTriangle size={16} aria-hidden />
            <span>Rosetta was re-initialized after Rosetta + Graphify copied its setup, so the two arms no longer start from the same Rosetta setup. Re-initialize Rosetta + Graphify on the <Link to={`/e/${exp.id}/init`}>Initialize tab</Link>.</span>
          </div>
        </div>
      )}
      {h.unreliableEval.length > 0 && (
        <div className="card-pad" style={{ paddingBottom: 0 }}>
          <div className="callout warn small"><AlertTriangle size={16} aria-hidden />
            <span>The accuracy scores for {h.unreliableEval.join(', ')} don't measure the implementations: the hidden tests' environment broke, so command cases failed without testing the code. Re-run the evaluation on the <Link to={`/e/${exp.id}/features`}>Features tab</Link>.</span>
          </div>
        </div>
      )}
      <div className="table-wrap">
        <table className="data">
          <thead><tr><th>Metric</th><th className="num"><ArmChip arm="rosetta" short /></th><th className="num"><ArmChip arm="both" short /></th><th className="num">Difference</th></tr></thead>
          <tbody>
            {rows.map((row, i) => 'section' in row ? (
              <tr key={i} className="section"><td colSpan={4}>{row.section}</td></tr>
            ) : (
              <tr key={i}>
                <td title={row.hint}>{row.label}</td>
                <td className="num">{row.r}</td>
                <td className="num">{row.b}</td>
                <td className={`num delta ${row.d[1]}`}>{row.d[0]}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card-pad small muted stack" style={{ borderTop: '1px solid var(--line)', gap: 4 }}>
        {exp.sharedRosettaInit
          ? <span>Both arms share one Rosetta setup. The Rosetta + Graphify setup figure includes that shared setup ({fmtTokens(tokensOf(b.sharedInit || r.init))} tokens), so the setup difference is what Graphify added ({fmtTokens(tokensOf(b.ownInit))} tokens).</span>
          : <span>Each arm ran its own Rosetta setup, so part of the setup difference may be Rosetta varying between runs rather than Graphify.</span>}
        {h.implFeatures > 0 && <span>{!hasCost || h.breakEven.cost === h.breakEven.tokens
          ? payback(h.breakEven.tokens, hasCost ? `tokens and ${cLabel === 'Cost' ? 'cost' : 'AI credits'}` : 'tokens')
          : `${payback(h.breakEven.tokens, 'tokens')} ${payback(h.breakEven.cost, cLabel === 'Cost' ? 'cost' : 'AI credits')}`}</span>}
        {h.toolsB && h.implFeatures > 0 && (h.toolsB.graphify === 0
          ? <span style={{ color: 'var(--warn)' }}>Rosetta + Graphify made no Graphify lookups while implementing, so the graph was not used: any difference in tokens or accuracy comes from something else, most likely run-to-run noise.</span>
          : <span>Rosetta + Graphify made {plural(h.toolsB.graphify, 'Graphify lookup')} while implementing{h.toolsB.graphifySub ? ` (${fmtInt(h.toolsB.graphifySub)} inside subagents)` : ''}, so the graph was used.</span>)}
        <span>Implementation and accuracy count only features that both arms completed, so both arms are compared on the same work. Each feature runs once per arm, so small differences can be noise.</span>
      </div>
    </div>
  );
}

function ComparisonCharts({ exp, sums }: { exp: Experiment; sums: ArmSummary[] }) {
  const unit = useCostUnit();
  const tip = (t: ReturnType<typeof addTotals>): [string, string][] => [
    ['Input', fmtInt(t.input)], ['Output', fmtInt(t.output)], ['Cache write', fmtInt(t.cacheWrite)], ['Cache read', fmtInt(t.cacheRead)],
    [costLabel(unit), fmtCost(t, unit)], ['Agent time', fmtDuration(t.durationMs)],
  ];
  const tokRows = (pick: (s: ArmSummary) => ReturnType<typeof addTotals>): BarRow[] => sums.map((s) => ({
    key: s.arm, label: ARM_LABEL[s.arm], color: `var(--arm-${s.arm})`, value: tokensOf(pick(s)), display: fmtTokens(tokensOf(pick(s))), tip: tip(pick(s)),
  }));
  const accRows: BarRow[] = sums.map((s) => ({
    key: s.arm, label: ARM_LABEL[s.arm], color: `var(--arm-${s.arm})`, value: s.accuracy ?? 0,
    display: s.accuracy === null ? 'not evaluated' : fmtPct(s.accuracy),
    tip: [['Weighted score', fmtPct(s.accuracy)], ['Cases passed', `${s.passed} / ${s.total}`], ['Features evaluated', String(s.evaluatedFeatures)]],
  }));
  const noData = sums.every((s) => tokensOf(addTotals(s.init, s.impl)) === 0);
  if (noData) {
    return <div className="card"><Empty icon={<BarChart3 size={36} />} title="No measurements yet">Token and accuracy comparisons appear here as arms are initialized, implement features and are evaluated.</Empty></div>;
  }
  return (
    <div className="grid-2">
      <div className="card"><div className="card-head"><h2>Initialization tokens</h2><span className="hint">Making the repo tool-ready</span></div><div className="card-pad"><BarChart ariaLabel="Initialization tokens by arm" rows={tokRows((s) => s.init)} /></div></div>
      <div className="card"><div className="card-head"><h2>Implementation tokens</h2><span className="hint">All features, latest attempt</span></div><div className="card-pad"><BarChart ariaLabel="Implementation tokens by arm" rows={tokRows((s) => s.impl)} /></div></div>
      <div className="card"><div className="card-head"><h2>Accuracy</h2><span className="hint">Weighted hidden-test score, mean across features</span></div><div className="card-pad"><BarChart ariaLabel="Accuracy by arm" rows={accRows} max={1} /></div></div>
      <div className="card"><div className="card-head"><h2>{unit === 'credits' ? 'Total AI credits' : 'Total cost'}</h2><span className="hint">{unit === 'none' ? 'Add token prices in Settings' : 'Init + implementation'}</span></div><div className="card-pad">
        {unit === 'none'
          ? <p className="small muted">Gemini CLI reports tokens but no price. Enter your model's prices per million tokens on the Settings tab to see estimated dollars here.</p>
          : <BarChart ariaLabel={`${unit === 'credits' ? 'Total AI credits' : 'Total cost'} by arm`} rows={sums.map((s) => { const t = addTotals(s.init, s.impl); return { key: s.arm, label: ARM_LABEL[s.arm], color: `var(--arm-${s.arm})`, value: costValue(t, unit), display: fmtCost(t, unit), tip: tip(t) }; })} />}
      </div></div>
    </div>
  );
}

// ---------------- Initialize ----------------
function InitTab({ exp }: { exp: Experiment }) {
  const [busy, run] = useAction();
  const prep = exp.tasks[exp.prepareTaskId || ''];
  const ready = prep?.status === 'done';
  const start = (arms?: ArmKey[]) => run(() => api('POST', `/api/experiments/${exp.id}/init`, { arms }));
  const anyRunning = exp.arms.some((a) => isActive(exp.tasks[exp.armState[a]?.initTaskId || '']));
  const allDone = exp.arms.every((a) => exp.armState[a]?.initialized);
  return (
    <div className="stack">
      <div className="card card-pad row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h2>Initialize arms</h2>
          <p className="small muted" style={{ marginTop: 4, maxWidth: 760 }}>
            Rosetta runs its <span className="mono">init-workspace-flow</span>. Graphify is installed into the workspace with <span className="mono">--project</span> and builds its knowledge graph.
            The Baseline arm is left untouched. All token usage is measured from the agent's own usage report. Approval gates pause here until you answer.
            {exp.sharedRosettaInit && <> Rosetta + Graphify shares the Rosetta arm's setup: it waits for Rosetta to finish, copies that workspace, and then adds only Graphify.</>}
          </p>
        </div>
        <button className="btn primary" disabled={!ready || busy || anyRunning || allDone} onClick={() => start()}>
          <PlayCircle size={16} /> {allDone ? 'All arms initialized' : 'Initialize all arms'}
        </button>
      </div>
      {!ready && prep && <TaskCard exp={exp} task={prep} title="Preparing workspaces" />}
      {sharedSetupStale(exp) && (
        <div className="callout warn small"><AlertTriangle size={16} aria-hidden />
          <span>Rosetta was re-initialized after Rosetta + Graphify copied its setup. Re-initialize Rosetta + Graphify so both arms start from the same Rosetta setup. Implementing features in Rosetta + Graphify is blocked until then.</span>
        </div>
      )}
      <div className="grid-arms">
        {exp.arms.map((a) => {
          const st = exp.armState[a];
          const task = exp.tasks[st?.initTaskId || ''];
          const blurb = a === 'both' && exp.sharedRosettaInit ? "Copies the Rosetta arm's initialized workspace, then adds Graphify." : ARM_BLURB[a];
          return (
            <TaskCard key={a} exp={exp} arm={a} task={task}
              subtitle={st?.initStats ? `${blurb} · ${a === 'both' && exp.sharedRosettaInit ? 'with Rosetta, changed' : 'generated'} ${st.initStats.filesChanged} files (+${fmtInt(st.initStats.additions)} lines)` : blurb}
              emptyText={ready ? 'Ready to initialize.' : 'Waiting for workspaces.'}
              startAction={ready ? <button className="btn sm" disabled={busy} onClick={() => start([a])}><PlayCircle size={13} /> {task ? 'Re-initialize' : 'Initialize'}</button> : undefined}
            />
          );
        })}
      </div>
    </div>
  );
}

// ---------------- Results ----------------
type Better = 'low' | 'high' | null;
function ResultsTab({ exp }: { exp: Experiment }) {
  const sums = exp.arms.map((a) => armSummary(exp, a));
  const overhead = harnessOverhead(exp);
  const tot = (s: ArmSummary) => addTotals(s.init, s.impl);
  const perPass = (s: ArmSummary, v: number) => (s.passed ? v / s.passed : null);
  const unit = useCostUnit();
  const cv = (t: ReturnType<typeof addTotals>) => costValue(t, unit);
  const fmtC = (n: number) => fmtCostNumber(n, unit);
  const cLabel = costLabel(unit);
  const rows: { section?: string; label?: string; better?: Better; vals?: (number | null)[]; fmt?: (n: number) => string }[] = [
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
  const bestIdx = (vals: (number | null)[], better: Better) => {
    if (!better) return -1;
    const v = vals.map((x, i) => [x, i] as const).filter(([x]) => x !== null && !(better === 'low' && x === 0)) as [number, number][];
    if (v.length < 2) return -1;
    return v.sort((a, b) => (better === 'low' ? a[0] - b[0] : b[0] - a[0]))[0][1];
  };

  const csv = () => {
    const lines = [['metric', ...exp.arms.map((a) => ARM_LABEL[a])].join(',')];
    let section = '';
    for (const r of rows) {
      if (r.section) { section = r.section; continue; }
      lines.push([`"${section} – ${r.label}"`, ...r.vals!.map((v) => (v === null ? '' : String(v)))].join(','));
    }
    for (const f of exp.features) {
      lines.push([`"${f.id} accuracy"`, ...exp.arms.map((a) => f.results[a]?.score ?? '')].join(','));
      lines.push([`"${f.id} tokens"`, ...exp.arms.map((a) => { const t = exp.tasks[f.implTasks[a] || '']; return t ? tokensOf(t.totals) : ''; })].join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${exp.name.replace(/[^\w.-]+/g, '_')}-agentbench.csv`;
    a.click();
  };

  return (
    <div className="stack">
      <HeadToHeadCard exp={exp} />
      <div className="card">
        <div className="card-head">
          <h2>Arm comparison</h2>
          <div className="row">
            <span className="hint">Green marks the best value in each row</span>
            <button className="btn sm" onClick={csv}><Download size={13} /> CSV</button>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data">
            <thead><tr><th>Metric</th>{exp.arms.map((a) => <th key={a} className="num"><ArmChip arm={a} short /></th>)}</tr></thead>
            <tbody>
              {rows.map((r, i) => r.section ? (
                <tr key={i} className="section"><td colSpan={exp.arms.length + 1}>{r.section}</td></tr>
              ) : (
                <tr key={i}>
                  <td style={{ paddingLeft: r.label!.startsWith('·') ? 28 : 14, color: r.label!.startsWith('·') ? 'var(--fg-muted)' : undefined }}>{r.label!.replace(/^· /, '')}</td>
                  {r.vals!.map((v, j) => {
                    const best = bestIdx(r.vals!, r.better ?? null) === j;
                    return <td key={j} className={`num ${best ? 'best' : ''}`}>{v === null ? '—' : r.fmt!(v)}{best && <span className="sr-only" style={{ position: 'absolute', left: -9999 }}> (best)</span>}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="card-pad small muted" style={{ borderTop: '1px solid var(--line)' }}>
          Writing specs and tests is harness overhead shared by all arms: {fmtTokens(tokensOf(overhead))} tokens · {fmtCost(overhead, unit)}.
          Token totals include fresh input, output, cache writes and cache reads, taken from the agent's per-model usage report, which includes subagents.
        </div>
      </div>

      <div className="card">
        <div className="card-head"><h2>Per feature</h2><span className="hint">Implementation tokens · hidden-test score</span></div>
        {exp.features.length === 0 ? <Empty icon={<FileCode2 size={32} />} title="No features yet" /> : (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Feature</th>{exp.arms.map((a) => <th key={a} className="num"><ArmChip arm={a} short /></th>)}</tr></thead>
              <tbody>
                {exp.features.map((f) => (
                  <tr key={f.id}>
                    <td><Link to={`/e/${exp.id}/features/${f.id}`} style={{ color: 'var(--fg)' }}><span className="mono">{f.id}</span></Link> <span className="small muted">{f.request.slice(0, 70)}{f.request.length > 70 ? '…' : ''}</span></td>
                    {exp.arms.map((a) => {
                      const t = exp.tasks[f.implTasks[a] || ''];
                      const r = f.results[a];
                      return <td key={a} className="num">{t ? fmtTokens(tokensOf(t.totals)) : '—'} · <strong>{r?.status === 'done' ? fmtPct(r.score ?? 0) : '—'}</strong></td>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <ComparisonCharts exp={exp} sums={sums} />
    </div>
  );
}

// ---------------- Settings ----------------
const PROMPT_FIELDS: { key: string; label: string; help: string }[] = [
  { key: 'initRosetta', label: 'Rosetta initialization prompt', help: 'Sent to the Rosetta and Both arms.' },
  { key: 'initGraphifyAgent', label: 'Graphify initialization prompt (agent mode)', help: 'Sent to the Graphify and Both arms.' },
  { key: 'implBaseline', label: 'Implementation: Baseline', help: '{{spec}} is replaced with the feature spec.' },
  { key: 'implRosetta', label: 'Implementation: Rosetta', help: 'Uses the Rosetta /coding-flow workflow.' },
  { key: 'implGraphify', label: 'Implementation: Graphify', help: 'Tells the agent to use the knowledge graph.' },
  { key: 'implBoth', label: 'Implementation: Rosetta + Graphify', help: 'Keep it identical to the Rosetta prompt plus one Graphify sentence, so Graphify is the only difference.' },
];
function SettingsTab({ exp }: { exp: Experiment }) {
  const meta = useMeta();
  const nav = useNavigate();
  const [busy, run] = useAction();
  const [prompts, setPrompts] = useState(exp.prompts);
  const [model, setModel] = useState(exp.model);
  const [budget, setBudget] = useState(exp.maxBudgetUsd ? String(exp.maxBudgetUsd) : '');
  const [prices, setPrices] = useState<PriceDraft>(pricesToDraft(exp.prices));
  const userPriced = !!meta?.agents.find((a) => a.id === exp.agent)?.userPriced;
  const [confirm, setConfirm] = useState('');
  const save = () => run(() => api('PATCH', `/api/experiments/${exp.id}`, { prompts, model, maxBudgetUsd: budget ? Number(budget) : null, ...(userPriced ? { prices } : {}) }), 'Settings saved');
  return (
    <div className="stack" style={{ maxWidth: 980 }}>
      <div className="card card-pad stack">
        <h2>Run settings</h2>
        <div className="grid-2">
          <div className="field"><label htmlFor="m">Model</label><input id="m" className="input code" value={model} onChange={(e) => setModel(e.target.value)} /><span className="help">Applies to tasks started after saving. Keep it the same across arms for a fair comparison.</span></div>
          {userPriced
            ? <div className="field"><span className="label">Budget cap</span><span className="help">Gemini CLI has no per-session budget cap. Watch tokens on the Initialize and Features tabs.</span></div>
            : exp.agent === 'github-copilot'
            ? <div className="field"><span className="label">Budget cap</span><span className="help">Copilot meters AI credits, not dollars, so AgentBench sets no per-session cap. Watch usage on the Initialize and Features tabs.</span></div>
            : <div className="field"><label htmlFor="b">Budget cap per agent session (USD)</label><input id="b" className="input code" type="number" min="0" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="no cap" /></div>}
        </div>
        {userPriced && <PriceFields value={prices} onChange={setPrices} />}
      </div>
      <div className="card card-pad stack">
        <div>
          <h2>Prompt templates</h2>
          <p className="small muted" style={{ marginTop: 4 }}>The prompts define each treatment. Change them before you start a task. The prompts that write specs, tests and judge verdicts are fixed, so every arm is graded the same way.</p>
        </div>
        {PROMPT_FIELDS.map((f) => (
          <div className="field" key={f.key}>
            <label htmlFor={f.key}>{f.label}</label>
            <textarea id={f.key} className="textarea code" rows={f.key.startsWith('impl') ? 4 : 2} value={prompts[f.key] ?? ''} onChange={(e) => setPrompts({ ...prompts, [f.key]: e.target.value })} />
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="help">{f.help}</span>
              {meta && prompts[f.key] !== meta.defaultPrompts[f.key] && <button className="btn ghost sm" onClick={() => setPrompts({ ...prompts, [f.key]: meta.defaultPrompts[f.key] })}>Reset to default</button>}
            </div>
          </div>
        ))}
        <div className="row" style={{ justifyContent: 'flex-end' }}><button className="btn primary" disabled={busy} onClick={save}><Sparkles size={15} /> Save settings</button></div>
      </div>
      <div className="card card-pad stack" style={{ borderColor: 'rgba(239,68,68,0.4)' }}>
        <h2>Delete experiment</h2>
        <p className="small muted">This removes all arm workspaces, logs and results under <span className="mono">{meta?.home}</span>. Your original repository is not touched.</p>
        <div className="row">
          <input className="input" style={{ maxWidth: 320 }} placeholder={`Type "${exp.name}" to confirm`} value={confirm} onChange={(e) => setConfirm(e.target.value)} aria-label="Confirm experiment name" />
          <button className="btn danger" disabled={confirm !== exp.name || busy} onClick={() => run(async () => { await api('DELETE', `/api/experiments/${exp.id}`); nav('/'); })}><Trash2 size={15} /> Delete</button>
        </div>
      </div>
    </div>
  );
}
