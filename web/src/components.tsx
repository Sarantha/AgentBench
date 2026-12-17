import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, ChevronRight, Circle, CircleDashed, Folder, FolderGit2, HardDrive, Home,
  Loader2, MessageSquareReply, RotateCcw, Square, Terminal, X, XCircle, ArrowUp, Play,
} from 'lucide-react';
import { api, useTaskLog } from './api';
import { ARM_LABEL, STATUS_LABEL, costLabel, fmtCost, fmtDuration, fmtInt, fmtTokens, taskUsage, tokensOf, useCostUnit, useLiveUsage } from './lib';
import type { ArmKey, Experiment, LogEntry, Prices, Task } from './types';

// ---------- toasts ----------
type Toast = { id: number; text: string; kind: 'error' | 'ok' };
let toasts: Toast[] = [];
const toastSubs = new Set<() => void>();
export function toast(text: string, kind: Toast['kind'] = 'error') {
  const id = Date.now() + Math.random();
  toasts = [...toasts, { id, text, kind }];
  toastSubs.forEach((s) => s());
  setTimeout(() => { toasts = toasts.filter((t) => t.id !== id); toastSubs.forEach((s) => s()); }, kind === 'error' ? 7000 : 3500);
}
export function Toasts() {
  const list = useSyncExternalStore((s) => { toastSubs.add(s); return () => toastSubs.delete(s); }, () => toasts);
  return (
    <div className="toast-wrap" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === 'error' ? <AlertTriangle size={16} aria-hidden /> : <CheckCircle2 size={16} aria-hidden />}
          <span>{t.text}</span>
        </div>
      ))}
    </div>
  );
}

/** Wrap an async action with busy state + error toast. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, okText?: string) => {
    setBusy(true);
    try { await fn(); if (okText) toast(okText, 'ok'); }
    catch (e: any) { toast(e.message || String(e)); }
    finally { setBusy(false); }
  };
  return [busy, run] as const;
}

// ---------- small bits ----------
export function ArmChip({ arm, short }: { arm: ArmKey; short?: boolean }) {
  return (
    <span className="arm-chip">
      <span className="arm-dot" style={{ background: `var(--arm-${arm})` }} aria-hidden />
      {short && arm === 'both' ? 'Both' : ARM_LABEL[arm]}
    </span>
  );
}

export function StatusPill({ status }: { status: string }) {
  const cls = status === 'done' ? 'ok' : status === 'failed' ? 'fail' : status === 'awaiting_input' || status === 'interrupted' ? 'warn' : status === 'running' || status === 'queued' ? 'run' : 'idle';
  const Icon = status === 'done' ? Check : status === 'failed' ? XCircle : status === 'awaiting_input' ? MessageSquareReply : status === 'running' ? Loader2 : status === 'interrupted' ? AlertTriangle : CircleDashed;
  return (
    <span className={`pill ${cls}`}>
      <Icon size={12} className={status === 'running' ? 'spin' : undefined} aria-hidden />
      {STATUS_LABEL[status] || status}
    </span>
  );
}

export function Kpi({ label, value, sub, color, icon }: { label: string; value: ReactNode; sub?: ReactNode; color?: string; icon?: ReactNode }) {
  return (
    <div className="kpi" style={color ? ({ ['--kpi-color' as any]: color }) : undefined}>
      <div className="k-label">{icon}{label}</div>
      <div className="k-value">{value}</div>
      {sub && <div className="k-sub">{sub}</div>}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      {icon}
      <div style={{ color: 'var(--fg)', fontWeight: 600 }}>{title}</div>
      {children}
    </div>
  );
}

export function Modal({ title, onClose, children, footer, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={typeof title === 'string' ? title : undefined}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="btn ghost icon" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

// ---------- token panel ----------
export function TokenPanel({ task, compact }: { task?: Task; compact?: boolean }) {
  const u = taskUsage(task);
  const live = !!task?.live;
  const unit = useCostUnit();
  const liveUsage = useLiveUsage();
  // Copilot and Gemini CLI report usage only when a session ends, so a running session shows no live counters.
  const pendingReport = (unit === 'credits' || !liveUsage) && task?.status === 'running' && !live;
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="tok-total">
        <div>
          <div className="small muted row" style={{ gap: 6 }}>Total tokens {live && <><span className="live-dot" aria-hidden /> live</>}</div>
          <div className="big" title={fmtInt(tokensOf(u))}>{fmtTokens(tokensOf(u))}</div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div className="small muted">{costLabel(unit)}</div>
          <div className="mono tnum" style={{ fontWeight: 600 }} title={unit === 'credits' && u.premiumRequests ? `${u.premiumRequests} premium requests` : undefined}>{live || pendingReport ? '…' : fmtCost(u, unit)}</div>
        </div>
      </div>
      {!compact && (
        <div className="tokgrid" aria-label="Token breakdown">
          <div><div className="t-l">Input</div><div className="t-v" title={fmtInt(u.input)}>{fmtTokens(u.input)}</div></div>
          <div><div className="t-l">Output</div><div className="t-v" title={fmtInt(u.output)}>{fmtTokens(u.output)}</div></div>
          <div><div className="t-l">Cache write</div><div className="t-v" title={fmtInt(u.cacheWrite)}>{fmtTokens(u.cacheWrite)}</div></div>
          <div><div className="t-l">Cache read</div><div className="t-v" title={fmtInt(u.cacheRead)}>{fmtTokens(u.cacheRead)}</div></div>
        </div>
      )}
      {task && (
        <div className="row small muted tnum" style={{ gap: 14 }}>
          <span>{fmtDuration(u.durationMs)} agent time</span>
          <span>{u.turns} turns</span>
          <span>{task.segments.length} sessions</span>
          {task.gates > 0 && <span>{task.gates} gate{task.gates > 1 ? 's' : ''}</span>}
        </div>
      )}
    </div>
  );
}

export function StepList({ task }: { task: Task }) {
  return (
    <ul className="steps">
      {task.steps.map((s, i) => {
        const current = i === task.stepIndex && !['done'].includes(task.status);
        const icon = s.status === 'done' ? <CheckCircle2 size={14} color="var(--ok)" aria-hidden />
          : s.status === 'failed' ? <XCircle size={14} color="var(--danger)" aria-hidden />
          : current && task.status === 'running' ? <Loader2 size={14} className="spin" color="var(--info)" aria-hidden />
          : current && task.status === 'awaiting_input' ? <MessageSquareReply size={14} color="var(--warn)" aria-hidden />
          : <Circle size={14} aria-hidden />;
        return (
          <li key={s.id} className={s.status === 'pending' && !current ? 'pending' : ''}>
            {icon}<span>{s.label}</span>
          </li>
        );
      })}
    </ul>
  );
}

// ---------- gate / reply ----------
const APPROVE = 'Yes, I approve.';
const AUTONOMOUS = 'Yes, I approve. Continue fully autonomous — No HITL for the rest of this session; make reasonable decisions yourself and record assumptions.';

export function GatePanel({ exp, task }: { exp: Experiment; task: Task }) {
  const [text, setText] = useState('');
  const [busy, run] = useAction();
  const send = (message: string) => run(() => api('POST', `/api/experiments/${exp.id}/tasks/${task.id}/reply`, { message }).then(() => setText('')));
  return (
    <div className="gate" role="region" aria-label="Agent needs input">
      <div className="gate-title"><MessageSquareReply size={16} aria-hidden /> The agent is waiting for you</div>
      <div className="gate-q">{task.question}</div>
      <label className="sr-only" htmlFor={`reply-${task.id}`} style={{ position: 'absolute', left: -9999 }}>Reply</label>
      <textarea
        id={`reply-${task.id}`} className="textarea" rows={3} value={text} placeholder="Type an answer, or approve…"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && text.trim()) send(text.trim()); }}
      />
      <div className="row">
        <button className="btn primary sm" disabled={busy} onClick={() => send(APPROVE)}><Check size={14} /> Approve</button>
        <button className="btn sm" disabled={busy || !text.trim()} onClick={() => send(text.trim())}><ArrowUp size={14} /> Send reply</button>
        <button className="btn ghost sm" disabled={busy} onClick={() => send(AUTONOMOUS)} title="Approves and tells the agent to stop asking for this session. Affects comparability.">Approve &amp; stop asking</button>
      </div>
    </div>
  );
}

// ---------- task card ----------
export function TaskCard({ exp, task, arm, title, subtitle, emptyText, startAction }: {
  exp: Experiment; task?: Task; arm?: ArmKey; title?: ReactNode; subtitle?: ReactNode; emptyText?: string; startAction?: ReactNode;
}) {
  const [showLog, setShowLog] = useState(false);
  const [busy, run] = useAction();
  const call = (verb: string, body?: object) => run(() => api('POST', `/api/experiments/${exp.id}/tasks/${task!.id}/${verb}`, body));
  const canResume = task && ['interrupted', 'failed'].includes(task.status) && task.steps[task.stepIndex]?.type === 'agent' && task.steps[task.stepIndex]?.sessionId;
  return (
    <div className="card armcard" style={{ ['--arm-color' as any]: arm ? `var(--arm-${arm})` : 'var(--line-strong)' }}>
      <div className="ac-head">
        <div className="grow">
          <h3>{title ?? (arm ? <ArmChip arm={arm} /> : task?.label)}</h3>
          {subtitle && <div className="small muted" style={{ marginTop: 2 }}>{subtitle}</div>}
        </div>
        <StatusPill status={task?.status || 'not started'} />
      </div>
      <div className="ac-body">
        {!task ? (
          <>
            <p className="small muted">{emptyText || 'Not started.'}</p>
            {startAction}
          </>
        ) : (
          <>
            <TokenPanel task={task} />
            <StepList task={task} />
            {task.status === 'awaiting_input' && <GatePanel exp={exp} task={task} />}
            {task.error && task.status !== 'awaiting_input' && (
              <div className={`callout ${task.status === 'interrupted' ? 'warn' : 'error'}`}>
                <AlertTriangle size={16} aria-hidden /><div className="small" style={{ wordBreak: 'break-word' }}>{task.error}</div>
              </div>
            )}
            <div className="row">
              <button className="btn sm" onClick={() => setShowLog((v) => !v)} aria-expanded={showLog}><Terminal size={14} /> {showLog ? 'Hide log' : 'Log'}</button>
              {['running', 'queued', 'awaiting_input'].includes(task.status) && (
                <button className="btn sm danger" disabled={busy} onClick={() => call('cancel')}><Square size={13} /> Cancel</button>
              )}
              {canResume && (
                <button className="btn sm" disabled={busy} onClick={() => call('reply', { message: 'Continue where you left off.' })}><Play size={13} /> Resume session</button>
              )}
              {['failed', 'cancelled', 'interrupted'].includes(task.status) && (
                <button className="btn sm" disabled={busy} onClick={() => call('retry')}><RotateCcw size={13} /> Retry step</button>
              )}
              {startAction && ['done', 'failed', 'cancelled'].includes(task.status) && startAction}
            </div>
            {showLog && <LogView expId={exp.id} taskId={task.id} height={340} />}
          </>
        )}
      </div>
    </div>
  );
}

// ---------- log ----------
const KIND: Record<LogEntry['t'], string> = {
  sys: 'system', text: 'agent', tool: 'tool', result: 'result', done: 'done', raw: 'raw', step: 'step',
  cmd: 'shell', 'cmd-err': 'stderr', error: 'error', prompt: 'prompt', gate: 'gate', reply: 'you',
};
export function LogView({ expId, taskId, height = 320 }: { expId: string; taskId: string; height?: number }) {
  const entries = useTaskLog(expId, taskId);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [entries]);
  return (
    <div
      className="log" ref={ref} style={{ height }} role="log" aria-live="off"
      onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
    >
      {entries.length === 0 && <div className="log-empty">No output yet.</div>}
      {entries.map((e, i) => (
        <div key={i} className={`ln ${e.t} ${e.sub ? 'sub' : ''} ${e.error ? 'err' : ''}`}>
          <span className="ts">{new Date(e.ts).toLocaleTimeString(undefined, { hour12: false })}</span>
          <span className="kind">{e.t === 'tool' ? e.name : KIND[e.t]}</span>
          <span className="tx">{e.text}</span>
        </div>
      ))}
    </div>
  );
}

// ---------- folder picker ----------
interface FsList { path: string; parent: string | null; isGit: boolean; home: string; drives: string[]; entries: { name: string; path: string; isGit: boolean; hidden: boolean }[] }
export function FolderPicker({ initial, onPick, onClose }: { initial?: string; onPick: (p: string) => void; onClose: () => void }) {
  const [data, setData] = useState<FsList | null>(null);
  const [err, setErr] = useState('');
  const [typed, setTyped] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const load = (p?: string) => api<FsList>('GET', `/api/fs${p ? `?path=${encodeURIComponent(p)}` : ''}`).then((d) => { setData(d); setTyped(d.path); setErr(''); }).catch((e) => setErr(e.message));
  useEffect(() => { load(initial || undefined); }, []);
  return (
    <Modal
      title="Select repository folder" onClose={onClose}
      footer={<>
        <span className="grow small muted" style={{ alignSelf: 'center' }}>{data?.isGit ? <span className="row" style={{ gap: 6 }}><FolderGit2 size={14} color="var(--ok)" /> Git repository</span> : 'Not a git repository. It will be copied and git-initialized per arm.'}</span>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!data} onClick={() => data && onPick(data.path)}>Use this folder</button>
      </>}
    >
      <div className="stack" style={{ gap: 10 }}>
        <form className="row" onSubmit={(e) => { e.preventDefault(); load(typed); }}>
          <input className="input code grow" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Folder path" style={{ flex: 1 }} />
          <button className="btn" type="submit">Go</button>
        </form>
        <div className="row">
          {data?.parent && <button className="btn sm" onClick={() => load(data.parent!)}><ArrowUp size={14} /> Up</button>}
          <button className="btn sm" onClick={() => data && load(data.home)}><Home size={14} /> Home</button>
          {data?.drives.map((d) => <button key={d} className="btn sm" onClick={() => load(d)}><HardDrive size={14} /> {d.replace('\\', '')}</button>)}
          <label className="row small muted" style={{ marginLeft: 'auto', gap: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> Show hidden
          </label>
        </div>
        {err && <div className="callout error small"><AlertTriangle size={16} />{err}</div>}
        <div className="fs-list">
          {data?.entries.filter((e) => showHidden || !e.hidden).map((e) => (
            <button key={e.path} className="fs-item" onClick={() => load(e.path)} onDoubleClick={() => onPick(e.path)}>
              {e.isGit ? <FolderGit2 size={16} color="var(--ok)" aria-hidden /> : <Folder size={16} color="var(--fg-muted)" aria-hidden />}
              <span className="grow">{e.name}</span>
              {e.isGit && <span className="pill ok">git</span>}
              <ChevronRight size={14} aria-hidden />
            </button>
          ))}
          {data && data.entries.length === 0 && <div className="log-empty">No sub-folders.</div>}
        </div>
      </div>
    </Modal>
  );
}

/** The root zoom set by --ui-zoom in styles.css; pointer coordinates are not zoomed, fixed offsets are. */
export const uiZoom = () => parseFloat(getComputedStyle(document.documentElement).zoom) || 1;

// ---------- bar chart (single measure, one bar per arm) ----------
export interface BarRow { key: string; label: ReactNode; color: string; value: number; display: string; tip?: [string, string][] }
export function BarChart({ rows, ariaLabel, max }: { rows: BarRow[]; ariaLabel: string; max?: number }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(560);
  const [tip, setTip] = useState<{ x: number; y: number; row: BarRow } | null>(null);
  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const labelW = 150, valueW = 84, rowH = 36, barH = 18, top = 8;
  const plotW = Math.max(60, w - labelW - valueW);
  const vmax = max ?? Math.max(1e-9, ...rows.map((r) => r.value));
  const h = top + rows.length * rowH + 22;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div ref={wrap} style={{ position: 'relative' }}>
      <svg className="chart" width={w} height={h} role="img" aria-label={ariaLabel}>
        {ticks.map((t) => (
          <line key={t} className="grid" x1={labelW + t * plotW} x2={labelW + t * plotW} y1={top} y2={top + rows.length * rowH} />
        ))}
        {rows.map((r, i) => {
          const y = top + i * rowH + (rowH - barH) / 2;
          const bw = r.value > 0 ? Math.max(3, (r.value / vmax) * plotW) : 0;
          const rad = Math.min(4, bw);
          const x0 = labelW;
          const path = bw > 0
            ? `M${x0},${y} H${x0 + bw - rad} Q${x0 + bw},${y} ${x0 + bw},${y + rad} V${y + barH - rad} Q${x0 + bw},${y + barH} ${x0 + bw - rad},${y + barH} H${x0} Z`
            : '';
          return (
            <g key={r.key} className="row"
              onMouseMove={(e) => { const z = uiZoom(); setTip({ x: e.clientX / z, y: e.clientY / z, row: r }); }}
              onMouseLeave={() => setTip(null)}>
              <rect className="hit" x={0} y={top + i * rowH} width={w} height={rowH} />
              <text className="axis-label" x={labelW - 12} y={y + barH / 2 + 4} textAnchor="end">{typeof r.label === 'string' ? r.label : r.key}</text>
              {bw > 0 && <path className="bar" d={path} fill={r.color} />}
              <text className="val-label" x={x0 + bw + 8} y={y + barH / 2 + 4}>{r.display}</text>
            </g>
          );
        })}
        <line x1={labelW} x2={labelW} y1={top} y2={top + rows.length * rowH} stroke="var(--line-strong)" />
      </svg>
      {tip && tip.row.tip && (
        <div className="tooltip" style={{ left: tip.x + 14, top: tip.y + 12 }}>
          <div style={{ fontWeight: 700, marginBottom: 4 }}>{tip.row.label}</div>
          {tip.row.tip.map(([k, v]) => <div key={k} className="tt-row"><span className="muted">{k}</span><span>{v}</span></div>)}
        </div>
      )}
    </div>
  );
}

// ---------- tiny markdown preview (escaped) ----------
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s: string) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
export function Markdown({ text }: { text: string }) {
  let body = text;
  let fm = '';
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (m) { fm = m[1]; body = text.slice(m[0].length); }
  const html: string[] = [];
  let inList = false, inCode = false;
  const closeList = () => { if (inList) { html.push('</ul>'); inList = false; } };
  for (const line of body.split('\n')) {
    if (line.startsWith('```')) { closeList(); html.push(inCode ? '</code></pre>' : '<pre><code>'); inCode = !inCode; continue; }
    if (inCode) { html.push(esc(line) + '\n'); continue; }
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) { closeList(); const n = Math.min(3, h[1].length); html.push(`<h${n}>${inline(h[2])}</h${n}>`); continue; }
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (li) { if (!inList) { html.push('<ul>'); inList = true; } html.push(`<li>${inline(li[1])}</li>`); continue; }
    closeList();
    if (line.trim()) html.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  if (inCode) html.push('</code></pre>');
  return (
    <div className="md-preview">
      {fm && <div className="fm">{fm}</div>}
      <div dangerouslySetInnerHTML={{ __html: html.join('') }} />
    </div>
  );
}

// ---------- token prices (agents that report no price, such as Gemini CLI) ----------
export type PriceDraft = { input: string; cachedInput: string; output: string };
export const pricesToDraft = (p?: Prices | null): PriceDraft => ({
  input: p?.input != null ? String(p.input) : '', cachedInput: p?.cachedInput != null ? String(p.cachedInput) : '', output: p?.output != null ? String(p.output) : '',
});
export function PriceFields({ value, onChange, agent }: { value: PriceDraft; onChange: (v: PriceDraft) => void; agent?: string }) {
  const field = (key: keyof PriceDraft, label: string) => (
    <div className="field" style={{ flex: '1 1 150px' }}>
      <label htmlFor={'price-' + key}>{label}</label>
      <input id={'price-' + key} className="input code" type="number" min="0" step="0.01" inputMode="decimal" value={value[key]} placeholder="—"
        onChange={(e) => onChange({ ...value, [key]: e.target.value })} />
    </div>
  );
  return (
    <div className="field">
      <span className="label">Token prices, USD per 1 million tokens (optional)</span>
      <div className="row" style={{ flexWrap: 'wrap', alignItems: 'flex-start' }}>
        {field('input', 'Input')}
        {field('cachedInput', 'Cached input')}
        {field('output', 'Output (incl. thinking)')}
      </div>
      {agent === 'ollama' ? (
        <span className="help">
          A local model costs nothing per token, so leave these empty to compare tokens and time only. Enter a hosted model's prices to estimate what the same runs would cost there.
        </span>
      ) : <span className="help">
        Gemini CLI reports tokens but no price. Copy your model's prices from{' '}
        <a href="https://ai.google.dev/gemini-api/docs/pricing" target="_blank" rel="noreferrer">ai.google.dev/gemini-api/docs/pricing</a>{' '}
        to see estimated dollars. Leave empty on the free tier. You can change them later; past runs are re-priced.
      </span>}
    </div>
  );
}
