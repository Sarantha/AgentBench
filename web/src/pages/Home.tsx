import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, Download, FlaskConical, KeyRound, LogIn, Plus, RefreshCw, Wrench } from 'lucide-react';
import { api, useExperiments, useMeta } from '../api';
import { ArmChip, Empty, StatusPill, useAction } from '../components';
import { armSummary, fmtTime, fmtTokens, tokensOf, addTotals, fmtPct, zeroTotals, costUnitFor, fmtCost } from '../lib';

interface Prereqs {
  [k: string]: any;
  warnings: string[];
}

const TOOLS: { key: string; name: string; what: string; install?: string; installLabel?: string }[] = [
  { key: 'claude-code', name: 'Claude Code', what: 'Coding agent (headless, stream-json token reporting)' },
  { key: 'github-copilot', name: 'GitHub Copilot CLI', what: 'Coding agent. Installed into AgentBench’s tools folder, not globally.', install: 'copilot', installLabel: 'Install / update' },
  { key: 'gemini', name: 'Gemini CLI', what: 'Coding agent. Uses a Gemini API key. Installed into AgentBench’s tools folder, not globally.', install: 'gemini', installLabel: 'Install / update' },
  { key: 'ollama', name: 'Ollama', what: 'Runs a local model (for example qwen3.5:4b) with AgentBench’s built-in agent. Needs no other agent. Install Ollama from ollama.com.', install: 'ollama-pull', installLabel: 'Pull qwen3.5:4b' },
  { key: 'git', name: 'Git', what: 'Workspace isolation and diffs' },
  { key: 'rosetta', name: 'Rosetta plugin', what: 'Cloned into AgentBench and loaded per arm with --plugin-dir', install: 'rosetta', installLabel: 'Clone / update' },
  { key: 'uv', name: 'uv', what: 'Python tool installer used for Graphify', install: 'uv', installLabel: 'Install' },
  { key: 'graphify', name: 'Graphify CLI', what: 'graphifyy package; installed into arms with --project', install: 'graphify', installLabel: 'Install / upgrade' },
];

export function PrereqPanel() {
  const [p, setP] = useState<Prereqs | null>(null);
  const [busy, run] = useAction();
  const [output, setOutput] = useState('');
  const refresh = () => api<Prereqs>('GET', '/api/prereqs').then(setP);
  useEffect(() => { refresh(); }, []);
  const install = (tool: string) => run(async () => {
    setOutput(`Installing ${tool}…`);
    const r = await api<{ ok: boolean; output: string }>('POST', '/api/prereqs/install', { tool });
    setOutput(r.output || (r.ok ? 'Done.' : 'Failed.'));
    await refresh();
    if (!r.ok) throw new Error(`Installing ${tool} failed. See output.`);
  }, `${tool} ready`);
  return (
    <div className="card">
      <div className="card-head">
        <h2 className="row" style={{ gap: 8 }}><Wrench size={16} aria-hidden /> Toolchain</h2>
        <button className="btn sm ghost" onClick={() => refresh()} aria-label="Re-check toolchain"><RefreshCw size={14} /> Re-check</button>
      </div>
      <div className="table-wrap">
        <table className="data">
          <tbody>
            {TOOLS.map((t) => {
              const s = p?.[t.key];
              // Each agent is optional: an experiment needs only the one it uses.
              const optional = t.key === 'claude-code' || t.key === 'github-copilot' || t.key === 'gemini' || t.key === 'ollama';
              const signedOut = s?.ok && s.loggedIn === false;
              const noKey = s?.ok && s.keySet === false;
              const noModels = s?.ok && s.noModels === true;
              // The pull button only makes sense when Ollama runs and the default model is missing.
              const showInstall = t.install && (t.key !== 'ollama' || (s?.ok && !s.models?.includes('qwen3.5:4b')));
              return (
                <tr key={t.key}>
                  <td style={{ width: 170, fontWeight: 600 }}>{t.name}</td>
                  <td style={{ width: 130 }}>
                    {!p ? <StatusPill status="queued" />
                      : signedOut ? <span className="pill warn">Not signed in</span>
                      : noKey ? <span className="pill warn">No API key</span>
                      : noModels ? <span className="pill warn">No models</span>
                      : s?.ok ? <span className="pill ok">Ready</span>
                      : optional ? <span className="pill idle">Optional</span>
                      : <span className="pill fail">Missing</span>}
                  </td>
                  <td className="small muted">
                    {s?.ok ? <span className="mono">{s.version || s.path}{s.tokenEnv ? ` · signed in via ${s.tokenEnv}` : ''}{s.keySource && s.keySource !== 'settings' ? ` · API key from ${s.keySource}` : ''}</span> : (s?.error || t.what)}
                    {t.key === 'gemini' && s?.ok && (!s.keySource || s.keySource === 'settings') && <GeminiKey onSaved={refresh} />}
                    {t.key === 'ollama' && p && <OllamaSettings status={s} onSaved={refresh} />}
                    {signedOut && <div>Sign in once with your GitHub account that has Copilot, or set COPILOT_GITHUB_TOKEN before starting AgentBench.</div>}
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
                      {signedOut && <button className="btn sm primary" disabled={busy} onClick={() => install('copilot-login')}><LogIn size={13} /> Sign in</button>}
                      {showInstall && (
                        <button className="btn sm" disabled={busy} onClick={() => install(t.install!)}><Download size={13} /> {t.installLabel}</button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(p?.warnings?.length || output) ? (
        <div className="card-pad stack" style={{ gap: 8, borderTop: '1px solid var(--line)' }}>
          {p?.warnings.map((w) => (
            <div key={w} className="callout warn small"><AlertTriangle size={16} color="var(--warn)" aria-hidden />{w}</div>
          ))}
          {output && <pre className="log" style={{ maxHeight: 180, padding: 10, margin: 0, whiteSpace: 'pre-wrap' }}>{output}</pre>}
        </div>
      ) : null}
    </div>
  );
}

/** Ollama address and the context window AgentBench gives local models (data/settings.json). */
function OllamaSettings({ status, onSaved }: { status: any; onSaved: () => void }) {
  const [host, setHost] = useState('');
  const [ctx, setCtx] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, run] = useAction();
  const load = () => api<{ ollamaHost: string | null; ollamaContext: number | null }>('GET', '/api/settings')
    .then((r) => { setHost(r.ollamaHost || ''); setCtx(r.ollamaContext ? String(r.ollamaContext) : ''); });
  useEffect(() => { load(); }, []);
  const save = () => run(async () => {
    await api('POST', '/api/settings', { ollamaHost: host.trim(), ollamaContext: ctx.trim() ? Number(ctx) : null });
    setEditing(false); onSaved();
  }, 'Ollama settings saved');
  if (!editing) {
    return (
      <div className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap' }}>
        <span className="mono">Context {Math.round((status?.context || 65536) / 1024)}k tokens{status?.ok ? '' : ` · ${status?.host || 'http://localhost:11434'}`}</span>
        <button className="btn sm ghost" onClick={() => setEditing(true)}>Change</button>
      </div>
    );
  }
  return (
    <form className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap', alignItems: 'flex-end' }} onSubmit={(e) => { e.preventDefault(); save(); }}>
      <div className="field" style={{ flex: '2 1 200px', minWidth: 0 }}>
        <label htmlFor="ollama-host">Ollama address</label>
        <input id="ollama-host" className="input code" value={host} onChange={(e) => setHost(e.target.value)} placeholder="http://localhost:11434" />
      </div>
      <div className="field" style={{ flex: '1 1 120px', minWidth: 0 }}>
        <label htmlFor="ollama-ctx">Context (tokens)</label>
        <input id="ollama-ctx" className="input code" type="number" min={8192} step={1024} value={ctx} onChange={(e) => setCtx(e.target.value)} placeholder="65536" />
      </div>
      <button className="btn sm primary" type="submit" disabled={busy}>Save</button>
      <button className="btn sm ghost" type="button" onClick={() => { setEditing(false); load(); }}>Cancel</button>
      <span className="help" style={{ flexBasis: '100%' }}>
        Rosetta's rules and workflows need about 10-20k tokens before any code is read, so keep at least 32k. A larger context needs more GPU memory.
      </span>
    </form>
  );
}

/** Saves the Gemini API key to data/settings.json on this machine. The browser only ever sees it masked. */
function GeminiKey({ onSaved }: { onSaved: () => void }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState('');
  const [busy, run] = useAction();
  useEffect(() => { api<{ geminiApiKey: string | null }>('GET', '/api/settings').then((r) => setSaved(r.geminiApiKey)); }, []);
  const save = (value: string) => run(async () => {
    const r = await api<{ geminiApiKey: string | null }>('POST', '/api/settings', { geminiApiKey: value });
    setSaved(r.geminiApiKey); setKey(''); setEditing(false); onSaved();
  }, value ? 'Gemini API key saved' : 'Gemini API key removed');
  if (saved && !editing) {
    return (
      <div className="row" style={{ gap: 8, marginTop: 6 }}>
        <span className="mono"><KeyRound size={12} aria-hidden /> API key {saved}</span>
        <button className="btn sm ghost" onClick={() => setEditing(true)}>Change</button>
        <button className="btn sm ghost" disabled={busy} onClick={() => save('')}>Remove</button>
      </div>
    );
  }
  return (
    <form className="row" style={{ gap: 8, marginTop: 6, flexWrap: 'wrap' }} onSubmit={(e) => { e.preventDefault(); if (key.trim()) save(key.trim()); }}>
      <input className="input code" style={{ flex: '1 1 220px', minWidth: 0 }} type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)}
        placeholder="Paste your Gemini API key" aria-label="Gemini API key" />
      <button className="btn sm primary" type="submit" disabled={busy || !key.trim()}>Save key</button>
      {saved && <button className="btn sm ghost" type="button" onClick={() => setEditing(false)}>Cancel</button>}
      <span className="help" style={{ flexBasis: '100%' }}>Create one at aistudio.google.com/apikey. It is stored only on this computer, in AgentBench's data folder.</span>
    </form>
  );
}

export function HomePage() {
  const { experiments, loaded } = useExperiments();
  const meta = useMeta();
  const nav = useNavigate();
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Experiments</h1>
          <p className="sub">Compare Rosetta alone with Rosetta + Graphify, or add the Baseline and Graphify arms. Same repository, same features, same hidden tests.</p>
        </div>
        <Link to="/new" className="btn primary"><Plus size={16} /> New experiment</Link>
      </div>
      <div className="stack">
        <div className="card">
          {loaded && experiments.length === 0 ? (
            <Empty icon={<FlaskConical size={36} />} title="No experiments yet">
              <p className="small">Pick a cloned repository, choose arms, and AgentBench creates an isolated workspace for each.</p>
              <Link to="/new" className="btn primary"><Plus size={16} /> New experiment</Link>
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr><th>Experiment</th><th>Arms</th><th className="num">Features</th><th className="num">Tokens</th><th className="num">Cost</th><th className="num">Best accuracy</th><th>Created</th></tr>
                </thead>
                <tbody>
                  {experiments.map((e) => {
                    const sums = e.arms.map((a) => armSummary(e, a));
                    const all = sums.length ? sums.reduce((acc, s) => addTotals(acc, addTotals(s.init, s.impl)), zeroTotals()) : null;
                    const best = sums.filter((s) => s.accuracy !== null).sort((a, b) => (b.accuracy! - a.accuracy!))[0];
                    return (
                      <tr key={e.id} className="click" onClick={() => nav(`/e/${e.id}`)}>
                        <td><div style={{ fontWeight: 600 }}>{e.name}</div><div className="small muted mono">{e.sourcePath}</div></td>
                        <td><div className="row" style={{ gap: 12 }}>{e.arms.map((a) => <ArmChip key={a} arm={a} short />)}</div></td>
                        <td className="num">{e.features.length}</td>
                        <td className="num">{all ? fmtTokens(tokensOf(all)) : '—'}</td>
                        <td className="num">{all ? fmtCost(all, costUnitFor(e, meta)) : '—'}</td>
                        <td className="num">{best ? <span className="row" style={{ justifyContent: 'flex-end', gap: 8 }}><ArmChip arm={best.arm} short /> {fmtPct(best.accuracy)}</span> : '—'}</td>
                        <td className="small muted">{fmtTime(e.createdAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
        <PrereqPanel />
      </div>
    </div>
  );
}
