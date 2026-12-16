import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle, ArrowRight, Check, ChevronRight, Eye, FileText, FlaskConical, Lock, Pencil, PlayCircle, Plus, RefreshCw, Save, Sparkles, TestTubes, Wand2, X,
} from 'lucide-react';
import { api, useMeta } from '../api';
import { ArmChip, Empty, Markdown, Modal, StatusPill, TaskCard, useAction } from '../components';
import { ARM_LABEL, evalProblem, fmtInt, fmtPct, isActive } from '../lib';
import type { ArmKey, CaseResult, Experiment, Feature } from '../types';

const hash = (s: string) => { let h = 0; for (let i = 0; i < (s || '').length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(16); };

type Stage = 'spec' | 'tests' | 'implement' | 'evaluate';
const STAGES: { key: Stage; label: string }[] = [
  { key: 'spec', label: 'Specification' },
  { key: 'tests', label: 'Hidden tests' },
  { key: 'implement', label: 'Implement' },
  { key: 'evaluate', label: 'Evaluate' },
];

function stageOf(exp: Experiment, f: Feature): Stage {
  if (!f.spec.trim() || isActive(exp.tasks[f.specTaskId || ''])) return 'spec';
  if (!f.tests.trim() || isActive(exp.tasks[f.testsTaskId || ''])) return 'tests';
  const implDone = exp.arms.every((a) => f.impl[a]?.after);
  if (!implDone) return 'implement';
  return 'evaluate';
}
function stageDone(exp: Experiment, f: Feature, s: Stage) {
  if (s === 'spec') return !!f.spec.trim();
  if (s === 'tests') return !!f.tests.trim() && f.testErrors.length === 0;
  if (s === 'implement') return exp.arms.every((a) => f.impl[a]?.after);
  return exp.arms.every((a) => f.results[a]?.status === 'done');
}

export function FeaturesTab({ exp, featureId }: { exp: Experiment; featureId?: string }) {
  const f = exp.features.find((x) => x.id === featureId);
  const showComposer = featureId === 'new' || (!f && exp.features.length === 0);
  return (
    <div className="feat-layout">
      <div className="stack" style={{ gap: 10 }}>
        <Link to={`/e/${exp.id}/features/new`} className="btn primary"><Plus size={16} /> New feature</Link>
        <div className="feat-list" role="list">
          {[...exp.features].reverse().map((x) => {
            const st = stageOf(exp, x);
            const waiting = [x.specTaskId, x.testsTaskId, ...Object.values(x.implTasks)].some((id) => exp.tasks[id || '']?.status === 'awaiting_input');
            return (
              <Link role="listitem" key={x.id} to={`/e/${exp.id}/features/${x.id}`} className={`feat-item ${x.id === featureId ? 'active' : ''}`}>
                <div className="row" style={{ justifyContent: 'space-between' }}>
                  <span className="mono small" style={{ fontWeight: 700 }}>{x.id}</span>
                  {waiting ? <span className="pill warn">Needs input</span> : <span className="pill idle">{stageDone(exp, x, 'evaluate') ? 'Evaluated' : STAGES.find((s) => s.key === st)!.label}</span>}
                </div>
                <span className="fi-title muted">{x.request}</span>
              </Link>
            );
          })}
        </div>
      </div>
      <div>
        {showComposer ? <Composer exp={exp} /> : f ? <FeatureDetail exp={exp} f={f} /> : (
          <div className="card"><Empty icon={<FileText size={32} />} title="Select a feature">Or create a new one to benchmark.</Empty></div>
        )}
      </div>
    </div>
  );
}

function Composer({ exp }: { exp: Experiment }) {
  const [text, setText] = useState('');
  const [busy, run] = useAction();
  const nav = useNavigate();
  const ready = exp.tasks[exp.prepareTaskId || '']?.status === 'done';
  const submit = () => run(async () => {
    const r = await api<{ featureId: string }>('POST', `/api/experiments/${exp.id}/features`, { request: text });
    nav(`/e/${exp.id}/features/${r.featureId}`);
  });
  return (
    <div className="card card-pad stack">
      <div>
        <h2>Describe the feature</h2>
        <p className="small muted" style={{ marginTop: 4 }}>
          Write it in plain words, the way you would brief a developer. A neutral, read-only agent with no plugins turns it into a structured specification.
          The specification pins the interface the hidden tests rely on. Every arm then receives exactly the same spec.
        </p>
      </div>
      <label className="field">
        <span className="label">Feature request</span>
        <textarea className="textarea" rows={7} value={text} onChange={(e) => setText(e.target.value)} autoFocus
          placeholder={'e.g. Add a /health endpoint that returns {"status":"ok","version":<package version>} and responds 503 when the database is unreachable.'}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && text.trim()) submit(); }} />
      </label>
      {!ready && <div className="callout warn small"><AlertTriangle size={16} />Workspaces are still being prepared.</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <span className="small muted">Ctrl + Enter</span>
        <button className="btn primary" disabled={busy || !text.trim() || !ready} onClick={submit}><Wand2 size={16} /> Write specification</button>
      </div>
    </div>
  );
}

function FeatureDetail({ exp, f }: { exp: Experiment; f: Feature }) {
  const current = stageOf(exp, f);
  const [view, setView] = useState<Stage>(current);
  useEffect(() => { setView(stageOf(exp, f)); }, [f.id]);
  return (
    <div className="stack">
      <div className="card card-pad">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div className="grow">
            <div className="mono small muted">{f.id}</div>
            <p style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{f.request}</p>
          </div>
        </div>
      </div>
      <div className="stepper" role="tablist" aria-label="Feature workflow">
        {STAGES.map((s, i) => {
          const done = stageDone(exp, f, s.key);
          return (
            <button key={s.key} role="tab" aria-selected={view === s.key} className={`st ${done ? 'done' : ''} ${view === s.key ? 'current' : ''}`} onClick={() => setView(s.key)}>
              <span className="n">{done ? <Check size={12} strokeWidth={3} /> : i + 1}</span>{s.label}
            </button>
          );
        })}
      </div>
      {view === 'spec' && <SpecPanel exp={exp} f={f} onNext={() => setView('tests')} />}
      {view === 'tests' && <TestsPanel exp={exp} f={f} onNext={() => setView('implement')} />}
      {view === 'implement' && <ImplementPanel exp={exp} f={f} onNext={() => setView('evaluate')} />}
      {view === 'evaluate' && <EvaluatePanel exp={exp} f={f} />}
    </div>
  );
}

// ---------------- spec ----------------
function SpecPanel({ exp, f, onNext }: { exp: Experiment; f: Feature; onNext: () => void }) {
  const meta = useMeta();
  const task = exp.tasks[f.specTaskId || ''];
  const [draft, setDraft] = useState(f.spec);
  const [mode, setMode] = useState<'preview' | 'edit'>('preview');
  const [busy, run] = useAction();
  useEffect(() => { setDraft(f.spec); }, [f.spec]);
  const dirty = draft !== f.spec;
  const generating = isActive(task) || task?.status === 'awaiting_input';
  return (
    <div className="stack">
      {task && (generating || task.status === 'failed') && (
        <TaskCard exp={exp} task={task} title="Writing specification" subtitle="Neutral read-only agent with no Rosetta or Graphify, in the reference copy. Its tokens count as harness overhead." />
      )}
      <div className="card">
        <div className="card-head">
          <h2 className="row" style={{ gap: 8 }}><FileText size={16} /> Specification</h2>
          <div className="row">
            {f.specLocked && <span className="pill idle"><Lock size={11} /> Locked: implementation started</span>}
            {!f.specLocked && f.spec && (
              <div className="seg" role="group" aria-label="Spec view">
                <button aria-pressed={mode === 'preview'} onClick={() => setMode('preview')}><Eye size={13} /> Preview</button>
                <button aria-pressed={mode === 'edit'} onClick={() => setMode('edit')}><Pencil size={13} /> Edit</button>
              </div>
            )}
          </div>
        </div>
        <div className="card-pad stack">
          {!f.spec && !generating && (
            <Empty icon={<FileText size={30} />} title="No specification yet">
              <div className="row">
                <button className="btn primary" disabled={busy} onClick={() => run(() => api('POST', `/api/experiments/${exp.id}/features/${f.id}/spec`))}><Wand2 size={15} /> Generate</button>
                <button className="btn" onClick={() => { setDraft(meta?.formats.spec.replace('{{featureId}}', f.id) || ''); setMode('edit'); }}><Pencil size={15} /> Write by hand</button>
              </div>
            </Empty>
          )}
          {!f.spec && generating && <p className="muted small">The spec appears here when the writer finishes.</p>}
          {(f.spec || draft) && (mode === 'edit' && !f.specLocked
            ? <textarea className="textarea code" rows={26} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Specification markdown" />
            : <Markdown text={f.spec} />)}
        </div>
        {(f.spec || dirty) && (
          <div className="modal-foot" style={{ justifyContent: 'space-between' }}>
            <div className="row">
              {!f.specLocked && <button className="btn sm" disabled={busy || generating} onClick={() => run(() => api('POST', `/api/experiments/${exp.id}/features/${f.id}/spec`))}><RefreshCw size={13} /> Regenerate</button>}
              {dirty && <button className="btn sm ghost" onClick={() => setDraft(f.spec)}><X size={13} /> Discard edits</button>}
            </div>
            <div className="row">
              {dirty && <button className="btn sm primary" disabled={busy} onClick={() => run(() => api('PATCH', `/api/experiments/${exp.id}/features/${f.id}`, { spec: draft }), 'Spec saved')}><Save size={13} /> Save spec</button>}
              {!dirty && f.spec && <button className="btn sm" onClick={onNext}>Next: hidden tests <ArrowRight size={13} /></button>}
            </div>
          </div>
        )}
      </div>
      <FormatDoc title="Specification format" body={meta?.formats.spec.replace('{{featureId}}', f.id)} lang="markdown" />
    </div>
  );
}

function FormatDoc({ title, body, lang }: { title: string; body?: string; lang: string }) {
  if (!body) return null;
  return (
    <details className="disclosure card card-pad">
      <summary><ChevronRight size={14} className="chev" /> {title} <span className="small muted">({lang})</span></summary>
      <pre className="log" style={{ padding: 12, marginTop: 10, whiteSpace: 'pre-wrap' }}>{body}</pre>
    </details>
  );
}

// ---------------- tests ----------------
interface CaseLite { id: string; title?: string; kind?: string; covers?: string[]; weight?: number }
function parseCasesLoose(yaml: string): CaseLite[] {
  // Lightweight preview parse for the case table; the server does the real validation.
  const out: CaseLite[] = [];
  let cur: CaseLite | null = null;
  for (const line of yaml.split('\n')) {
    const m = /^\s*-\s+id:\s*(.+)$/.exec(line);
    if (m) { cur = { id: m[1].trim().replace(/^['"]|['"]$/g, '') }; out.push(cur); continue; }
    if (!cur) continue;
    const kv = /^\s{4}(title|kind|weight|covers):\s*(.*)$/.exec(line);
    if (kv) {
      const [, k, v] = kv;
      if (k === 'covers') cur.covers = v.replace(/[[\]]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
      else if (k === 'weight') cur.weight = Number(v);
      else (cur as any)[k] = v.trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return out;
}

function TestsPanel({ exp, f, onNext }: { exp: Experiment; f: Feature; onNext: () => void }) {
  const meta = useMeta();
  const task = exp.tasks[f.testsTaskId || ''];
  const [draft, setDraft] = useState(f.tests);
  const [errors, setErrors] = useState<string[]>(f.testErrors);
  const [busy, run] = useAction();
  useEffect(() => { setDraft(f.tests); setErrors(f.testErrors); }, [f.tests, f.testErrors.join('|')]);
  useEffect(() => {
    if (draft === f.tests) return;
    const t = setTimeout(() => api<{ errors: string[] }>('POST', '/api/validate-tests', { yaml: draft }).then((r) => setErrors(r.errors)).catch(() => {}), 400);
    return () => clearTimeout(t);
  }, [draft]);
  const dirty = draft !== f.tests;
  const generating = isActive(task);
  const cases = useMemo(() => parseCasesLoose(draft), [draft]);
  const evaluated = exp.arms.some((a) => f.results[a]);
  if (!f.spec.trim()) return <div className="card"><Empty icon={<TestTubes size={30} />} title="Write the specification first" /></div>;
  return (
    <div className="stack">
      {task && (generating || task.status === 'failed') && (
        <TaskCard exp={exp} task={task} title="Writing hidden test suite" subtitle="Neutral read-only agent in the reference copy. No arm ever sees these tests." />
      )}
      <div className="card">
        <div className="card-head">
          <h2 className="row" style={{ gap: 8 }}><TestTubes size={16} /> Hidden acceptance tests</h2>
          <span className="hint">{cases.length} cases · {cases.filter((c) => c.kind === 'judge').length} LLM-judged</span>
        </div>
        <div className="card-pad stack">
          {!f.tests && !generating && !dirty && (
            <Empty icon={<TestTubes size={30} />} title="No test suite yet">
              <p className="small">Tests are written against the spec's Interface Contract before any arm implements the feature.</p>
              <div className="row">
                <button className="btn primary" disabled={busy} onClick={() => run(() => api('POST', `/api/experiments/${exp.id}/features/${f.id}/tests`))}><Sparkles size={15} /> Generate tests</button>
                <button className="btn" onClick={() => setDraft(meta?.formats.tests.replace('FEAT-001', f.id) || '')}><Pencil size={15} /> Write by hand</button>
              </div>
            </Empty>
          )}
          {(f.tests || dirty) && (
            <>
              {cases.length > 0 && (
                <div className="table-wrap" style={{ border: '1px solid var(--line)', borderRadius: 8 }}>
                  <table className="data">
                    <thead><tr><th>Case</th><th>Title</th><th>Kind</th><th>Covers</th><th className="num">Weight</th></tr></thead>
                    <tbody>{cases.map((c) => (
                      <tr key={c.id}><td className="mono">{c.id}</td><td>{c.title}</td><td><span className={`pill ${c.kind === 'judge' ? 'warn' : 'idle'}`}>{c.kind || 'command'}</span></td><td className="mono small">{c.covers?.join(', ')}</td><td className="num">{c.weight ?? 1}</td></tr>
                    ))}</tbody>
                  </table>
                </div>
              )}
              <textarea className="textarea code" rows={24} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Test suite YAML" spellCheck={false} />
              {errors.length > 0 && (
                <div className="callout error small" role="alert"><AlertTriangle size={16} /><ul style={{ margin: 0, paddingLeft: 16 }}>{errors.map((e) => <li key={e}>{e}</li>)}</ul></div>
              )}
              {evaluated && dirty && <div className="callout warn small"><AlertTriangle size={16} />Saving changes makes the existing results stale. Re-run the evaluation afterwards.</div>}
            </>
          )}
        </div>
        {(f.tests || dirty) && (
          <div className="modal-foot" style={{ justifyContent: 'space-between' }}>
            <div className="row">
              <button className="btn sm" disabled={busy || generating} onClick={() => run(() => api('POST', `/api/experiments/${exp.id}/features/${f.id}/tests`))}><RefreshCw size={13} /> Regenerate</button>
              {dirty && <button className="btn sm ghost" onClick={() => setDraft(f.tests)}><X size={13} /> Discard edits</button>}
            </div>
            <div className="row">
              {dirty && <button className="btn sm primary" disabled={busy} onClick={() => run(() => api('PATCH', `/api/experiments/${exp.id}/features/${f.id}`, { tests: draft }), 'Tests saved')}><Save size={13} /> Save tests</button>}
              {!dirty && f.tests && <button className="btn sm" onClick={onNext}>Next: implement <ArrowRight size={13} /></button>}
            </div>
          </div>
        )}
      </div>
      <FormatDoc title="Test case format" body={meta?.formats.tests.replace('FEAT-001', f.id)} lang="yaml" />
    </div>
  );
}

// ---------------- implement ----------------
function ImplementPanel({ exp, f, onNext }: { exp: Experiment; f: Feature; onNext: () => void }) {
  const [busy, run] = useAction();
  const start = (arms?: ArmKey[]) => run(() => api('POST', `/api/experiments/${exp.id}/features/${f.id}/implement`, { arms }));
  const notInit = exp.arms.filter((a) => !exp.armState[a]?.initialized);
  const pending = exp.arms.filter((a) => !exp.tasks[f.implTasks[a] || '']);
  const allDone = exp.arms.every((a) => f.impl[a]?.after);
  return (
    <div className="stack">
      <div className="card card-pad row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h2>Implement in every arm</h2>
          <p className="small muted" style={{ marginTop: 4, maxWidth: 720 }}>
            Each arm gets the same spec through its own workflow. Rosetta uses <span className="mono">/coding-flow</span> and Graphify uses its knowledge graph.
            Approval gates pause the arm until you answer. Starting locks the spec.
          </p>
        </div>
        <div className="row">
          {allDone && <button className="btn" onClick={onNext}>Next: evaluate <ArrowRight size={14} /></button>}
          <button className="btn primary" disabled={busy || notInit.length > 0 || pending.length === 0 || !f.spec} onClick={() => start(pending)}>
            <PlayCircle size={16} /> {pending.length === exp.arms.length ? 'Implement in all arms' : `Start remaining (${pending.length})`}
          </button>
        </div>
      </div>
      {notInit.length > 0 && (
        <div className="callout warn small"><AlertTriangle size={16} />Initialize {notInit.map((a) => ARM_LABEL[a]).join(', ')} first, on the <Link to={`/e/${exp.id}/init`}>Initialize tab</Link>.</div>
      )}
      {!f.tests && <div className="callout info small"><TestTubes size={16} />You can implement before the tests exist. The tests stay hidden from the arms either way.</div>}
      <div className="grid-arms">
        {exp.arms.map((a) => {
          const task = exp.tasks[f.implTasks[a] || ''];
          const st = f.impl[a]?.stats;
          return (
            <div key={a} className="stack" style={{ gap: 8 }}>
              <TaskCard exp={exp} arm={a} task={task}
                subtitle={st ? `${st.filesChanged} files · +${fmtInt(st.additions)} −${fmtInt(st.deletions)}` : undefined}
                emptyText={exp.armState[a]?.initialized ? 'Not started.' : 'Arm not initialized.'}
                startAction={exp.armState[a]?.initialized ? <button className="btn sm" disabled={busy || isActive(task) || task?.status === 'awaiting_input'} onClick={() => start([a])}><PlayCircle size={13} /> {task ? 'Re-implement' : 'Implement'}</button> : undefined}
              />
              {st && st.files.length > 0 && (
                <details className="disclosure card card-pad">
                  <summary><ChevronRight size={14} className="chev" /> Changed files ({st.files.length})</summary>
                  <ul className="small mono" style={{ margin: '8px 0 0', paddingLeft: 16, maxHeight: 200, overflow: 'auto' }}>
                    {st.files.map((x) => <li key={x.path}>{x.path} <span className="muted">+{x.additions} −{x.deletions}</span></li>)}
                  </ul>
                </details>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------- evaluate ----------------
function EvaluatePanel({ exp, f }: { exp: Experiment; f: Feature }) {
  const [busy, run] = useAction();
  const [detail, setDetail] = useState<{ arm: ArmKey; c: CaseResult } | null>(null);
  const implemented = exp.arms.filter((a) => f.impl[a]?.after);
  const running = exp.arms.some((a) => isActive(exp.tasks[f.evalTasks[a] || '']));
  const curHash = hash(f.tests);
  const caseIds = useMemo(() => {
    const ids: { id: string; title: string; kind: string; covers: string[]; weight: number }[] = [];
    for (const a of exp.arms) for (const c of f.results[a]?.cases || []) if (!ids.find((x) => x.id === c.id)) ids.push(c);
    if (!ids.length) for (const c of parseCasesLoose(f.tests)) ids.push({ id: c.id, title: c.title || '', kind: c.kind || 'command', covers: c.covers || [], weight: c.weight ?? 1 });
    return ids;
  }, [f, exp.arms]);
  const canRun = implemented.length > 0 && f.tests && f.testErrors.length === 0 && !running;
  return (
    <div className="stack">
      <div className="card card-pad row" style={{ justifyContent: 'space-between' }}>
        <div>
          <h2>Evaluate</h2>
          <p className="small muted" style={{ marginTop: 4, maxWidth: 720 }}>
            Hidden test files are written into each arm, run, and then removed. Arms run one at a time, because tests may bind ports.
            Judge cases are graded by a neutral read-only agent that sees the spec and the diff.
          </p>
        </div>
        <button className="btn primary" disabled={busy || !canRun} onClick={() => run(() => api('POST', `/api/experiments/${exp.id}/features/${f.id}/evaluate`, {}))}>
          <FlaskConical size={16} /> {exp.arms.some((a) => f.results[a]) ? 'Re-run evaluation' : 'Run hidden tests'}
        </button>
      </div>
      {!f.tests && <div className="callout warn small"><AlertTriangle size={16} />Write the hidden tests first.</div>}
      {f.testErrors.length > 0 && <div className="callout error small"><AlertTriangle size={16} />The test suite has errors. Fix them in Hidden tests.</div>}
      {exp.arms.filter((a) => evalProblem(f.results[a])).map((a) => {
        const r = f.results[a]!;
        return (
          <div key={a} className="callout warn small" style={{ alignItems: 'flex-start' }}>
            <AlertTriangle size={16} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
            <div className="stack" style={{ gap: 6, minWidth: 0 }}>
              <span><strong>{ARM_LABEL[a]}: {evalProblem(r)}.</strong> Command cases failed without testing the code, so this score doesn't measure the implementation. Fix the cause, then re-run the evaluation.</span>
              {r.setup?.tail && <pre className="mono small" style={{ margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 180, overflow: 'auto' }}>{r.setup.tail}</pre>}
            </div>
          </div>
        );
      })}

      <div className="card">
        <div className="card-head"><h2>Results matrix</h2><span className="hint">Select a result to see its output</span></div>
        <div className="table-wrap">
          <table className="data matrix">
            <thead>
              <tr>
                <th>Case</th><th>Covers</th>
                {exp.arms.map((a) => {
                  const r = f.results[a];
                  const t = exp.tasks[f.evalTasks[a] || ''];
                  return (
                    <th key={a} className="num" style={{ textAlign: 'center' }}>
                      <div className="stack" style={{ gap: 4, alignItems: 'center' }}>
                        <ArmChip arm={a} short />
                        {t && t.status !== 'done' ? <StatusPill status={t.status} /> : r?.suiteHash && r.suiteHash !== curHash ? <span className="pill warn">stale</span> : null}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {caseIds.map((c) => (
                <tr key={c.id}>
                  <td><span className="mono">{c.id}</span> <span className="small muted">{c.title}</span>{c.kind === 'judge' && <span className="pill warn" style={{ marginLeft: 6 }}>judge</span>}</td>
                  <td className="mono small">{c.covers.join(', ')}</td>
                  {exp.arms.map((a) => {
                    const rc = f.results[a]?.cases.find((x) => x.id === c.id);
                    return (
                      <td key={a} className="cell">
                        {rc ? (
                          <button className={`mark ${rc.pass ? 'p' : 'f'}`} onClick={() => setDetail({ arm: a, c: rc })} aria-label={`${c.id} ${ARM_LABEL[a]}: ${rc.pass ? 'pass' : 'fail'}. Show details`}>
                            {rc.pass ? <Check size={12} strokeWidth={3} /> : <X size={12} strokeWidth={3} />}{rc.pass ? 'PASS' : rc.score > 0 ? `${Math.round(rc.score * 100)}%` : 'FAIL'}
                          </button>
                        ) : <span className="mark n">—</span>}
                      </td>
                    );
                  })}
                </tr>
              ))}
              <tr className="section">
                <td colSpan={2}>Weighted score</td>
                {exp.arms.map((a) => {
                  const r = f.results[a];
                  return <td key={a} className="cell mono" style={{ fontSize: 14, color: 'var(--fg)' }}>{r?.status === 'done' ? `${fmtPct(r.score ?? 0)} · ${r.passed}/${r.total}` : r?.status === 'failed' ? 'error' : '—'}</td>;
                })}
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="grid-arms">
        {exp.arms.filter((a) => f.evalTasks[a]).map((a) => (
          <TaskCard key={a} exp={exp} arm={a} task={exp.tasks[f.evalTasks[a]!]} subtitle="Evaluation run. Judge tokens are evaluation overhead." />
        ))}
      </div>

      {detail && (
        <Modal wide title={<span className="row" style={{ gap: 10 }}><span className="mono">{detail.c.id}</span><ArmChip arm={detail.arm} /><span className={`pill ${detail.c.pass ? 'ok' : 'fail'}`}>{detail.c.pass ? 'PASS' : 'FAIL'}</span></span>} onClose={() => setDetail(null)}>
          <div className="stack">
            <div><div className="label">{detail.c.title}</div><div className="small muted">Covers {detail.c.covers.join(', ') || '—'} · {detail.c.kind} · weight {detail.c.weight}{detail.c.exitCode !== undefined ? ` · exit ${detail.c.exitCode}` : ''}</div></div>
            <div className="callout"><div className="small" style={{ whiteSpace: 'pre-wrap' }}>{detail.c.reason}</div></div>
            {detail.c.output && <pre className="log" style={{ padding: 12, maxHeight: 460, whiteSpace: 'pre-wrap', margin: 0 }}>{detail.c.output}</pre>}
          </div>
        </Modal>
      )}
    </div>
  );
}
