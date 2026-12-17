import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, FolderOpen, Info, Rocket } from 'lucide-react';
import { api, useMeta } from '../api';
import { FolderPicker, PriceFields, useAction, type PriceDraft } from '../components';
import { ARM_BLURB, ARM_LABEL } from '../lib';
import { ARM_KEYS, type ArmKey, type Experiment } from '../types';

/** The default comparison: does adding Graphify to Rosetta help? */
const PAIR: ArmKey[] = ['rosetta', 'both'];
const PRESETS: { label: string; arms: ArmKey[] }[] = [
  { label: 'Rosetta vs Rosetta + Graphify', arms: PAIR },
  { label: 'All four arms', arms: [...ARM_KEYS] },
];
const sameArms = (a: ArmKey[], b: ArmKey[]) => a.length === b.length && a.every((x) => b.includes(x));

const MODEL_LABEL: Record<string, string> = { sonnet: 'Sonnet', opus: 'Opus', haiku: 'Haiku', auto: 'Auto', flash: 'Flash', pro: 'Pro', 'flash-lite': 'Flash-Lite' };

export function NewExperimentPage() {
  const meta = useMeta();
  const nav = useNavigate();
  const [busy, run] = useAction();
  const [picker, setPicker] = useState(false);
  const [sourcePath, setSourcePath] = useState('');
  const [name, setName] = useState('');
  const [arms, setArms] = useState<ArmKey[]>([...PAIR]);
  const [sharedInit, setSharedInit] = useState(true);
  const [agent, setAgent] = useState('claude-code');
  const [model, setModel] = useState('sonnet');
  const [customModel, setCustomModel] = useState('');
  const [gMode, setGMode] = useState<'agent' | 'cli'>('agent');
  const [setupCommand, setSetupCommand] = useState('');
  const [parallel, setParallel] = useState(true);
  const [budget, setBudget] = useState('');
  const [prices, setPrices] = useState<PriceDraft>({ input: '', cachedInput: '', output: '' });

  useEffect(() => {
    if (sourcePath && !name) setName(sourcePath.split(/[\\/]/).filter(Boolean).pop() || '');
  }, [sourcePath]);

  const agentInfo = meta?.agents.find((a) => a.id === agent);
  const models = agentInfo?.models?.length ? agentInfo.models : ['sonnet', 'opus', 'haiku'];
  const isCopilot = agent === 'github-copilot';
  const isGemini = agent === 'gemini';
  const isOllama = agent === 'ollama';
  const noBudgetCap = isCopilot || isGemini || isOllama;
  const pickAgent = (id: string) => {
    setAgent(id);
    const info = meta?.agents.find((a) => a.id === id);
    setModel(info?.defaultModel || info?.models?.[0] || 'sonnet');
    setCustomModel('');
    // Free-tier Gemini API keys have low rate limits; parallel arms would throttle each other.
    // A local model on one GPU runs arms one after another anyway; parallel would only skew agent time.
    if (id === 'gemini' || id === 'ollama') setParallel(false);
  };

  // On a machine without Claude Code but with Ollama running, start with the Ollama agent.
  const [agentTouched, setAgentTouched] = useState(false);
  useEffect(() => {
    if (!meta || agentTouched) return;
    api<Record<string, { ok?: boolean; noModels?: boolean }>>('GET', '/api/prereqs').then((p) => {
      if (!p['claude-code']?.ok && p.ollama?.ok && !p.ollama.noModels && meta.agents.some((a) => a.id === 'ollama')) pickAgent('ollama');
    }).catch(() => {});
  }, [meta]);

  const toggle = (a: ArmKey) => setArms((s) => (s.includes(a) ? s.filter((x) => x !== a) : [...s, a]));
  const usesGraphify = arms.includes('graphify') || arms.includes('both');
  const pairSelected = arms.includes('rosetta') && arms.includes('both');

  const submit = () => run(async () => {
    const exp = await api<Experiment>('POST', '/api/experiments', {
      name, sourcePath, arms, agent, model: customModel.trim() || model,
      graphifyInitMode: gMode, setupCommand, parallel, sharedRosettaInit: pairSelected && sharedInit, maxBudgetUsd: budget && !noBudgetCap ? Number(budget) : null,
      ...(agentInfo?.userPriced ? { prices } : {}),
    });
    nav(`/e/${exp.id}`);
  });

  return (
    <div className="page" style={{ maxWidth: 980 }}>
      <div className="page-head">
        <div>
          <h1>New experiment</h1>
          <p className="sub">An experiment is one repository benchmarked across several arms. Each arm gets its own isolated git clone, so tools never leak between arms.</p>
        </div>
      </div>

      <div className="stack">
        <section className="card card-pad stack" aria-labelledby="s1">
          <h2 id="s1">1 · Repository</h2>
          <div className="field">
            <label htmlFor="repo">Cloned repository folder</label>
            <div className="row">
              <input id="repo" className="input code" style={{ flex: 1 }} value={sourcePath} onChange={(e) => setSourcePath(e.target.value)} placeholder="C:\path\to\your\repo" />
              <button className="btn" onClick={() => setPicker(true)}><FolderOpen size={16} /> Browse…</button>
            </div>
            <span className="help">The original folder is never modified. Uncommitted changes are carried over into each arm, and the clone's origin remote is removed so agents cannot push.</span>
          </div>
          <div className="field">
            <label htmlFor="name">Experiment name</label>
            <input id="name" className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. checkout-service · Sonnet" />
          </div>
        </section>

        <section className="card card-pad stack" aria-labelledby="s2">
          <h2 id="s2">2 · Arms</h2>
          <div className="seg" role="group" aria-label="Arm presets">
            {PRESETS.map((p) => <button key={p.label} type="button" aria-pressed={sameArms(arms, p.arms)} onClick={() => setArms([...p.arms])}>{p.label}</button>)}
          </div>
          <div className="armpick">
            {ARM_KEYS.map((a) => (
              <button key={a} type="button" className="armopt" aria-pressed={arms.includes(a)} onClick={() => toggle(a)} style={{ ['--arm-color' as any]: `var(--arm-${a})` }}>
                <span className="check" aria-hidden>{arms.includes(a) && <Check size={14} strokeWidth={3} />}</span>
                <span className="arm-chip"><span className="arm-dot" style={{ background: `var(--arm-${a})` }} />{ARM_LABEL[a]}</span>
                <span className="small muted" style={{ paddingRight: 24 }}>{ARM_BLURB[a]}</span>
              </button>
            ))}
          </div>
          {sameArms(arms, PAIR) ? (
            <div className="callout info small"><Info size={16} aria-hidden />Compares Rosetta alone with Rosetta + Graphify on the same features and hidden tests. The Overview and Results tabs show the difference in tokens, cost and accuracy.</div>
          ) : !arms.includes('baseline') && (
            <div className="callout info small"><Info size={16} aria-hidden />Without the Baseline arm you can compare Rosetta and Graphify with each other, but you cannot see whether either one beats a plain agent.</div>
          )}
          {pairSelected && (
            <div className="field">
              <span className="label" id="sh-l">Rosetta setup for Rosetta + Graphify</span>
              <div className="seg" role="group" aria-labelledby="sh-l">
                <button type="button" aria-pressed={sharedInit} onClick={() => setSharedInit(true)}>Share the Rosetta arm's setup (recommended)</button>
                <button type="button" aria-pressed={!sharedInit} onClick={() => setSharedInit(false)}>Run Rosetta setup separately</button>
              </div>
              <span className="help">{sharedInit
                ? "Rosetta's init runs once. Rosetta + Graphify copies that initialized workspace and adds only Graphify, so Graphify is the only difference between the two arms."
                : 'Each arm runs its own Rosetta init. Rosetta can produce different docs on each run, so differences may come from Rosetta, not Graphify.'}</span>
            </div>
          )}
        </section>

        <section className="card card-pad stack" aria-labelledby="s3">
          <h2 id="s3">3 · Agent and execution</h2>
          <div className="grid-2">
            <div className="field">
              <label htmlFor="agent">Coding agent</label>
              <select id="agent" className="select" value={agent} onChange={(e) => { setAgentTouched(true); pickAgent(e.target.value); }}>
                {meta?.agents.map((a) => <option key={a.id} value={a.id} disabled={!a.available}>{a.name}{a.available ? '' : ' (planned)'}</option>)}
              </select>
              <span className="help">
                {isCopilot
                  ? 'Rosetta arms load Rosetta’s Copilot plugin. Graphify arms get its Copilot skill in .github/skills. Usage is reported in AI credits.'
                  : isGemini
                    ? 'Uses your Gemini API key. Rosetta arms load Rosetta as a Gemini extension. Graphify arms get its Gemini skill, GEMINI.md and hook. Each run uses its own Gemini home, so your ~/.gemini is never loaded.'
                    : isOllama
                      ? 'AgentBench’s built-in agent runs a local Ollama model with its own file, search and shell tools. No Claude Code or other agent is needed, and nothing leaves this computer. Rosetta’s skills, workflows and subagents load from the plugin files; Graphify arms get its project skill and CLAUDE.md. Small models follow long Rosetta workflows less reliably.'
                      : 'Adapters are pluggable. See server/agents/index.js.'}
              </span>
            </div>
            <div className="field">
              <span className="label" id="model-l">Model</span>
              <div className="row">
                <div className="seg" role="group" aria-labelledby="model-l">
                  {models.map((m) => <button key={m} type="button" aria-pressed={!customModel && model === m} onClick={() => { setModel(m); setCustomModel(''); }}>{MODEL_LABEL[m] || m}</button>)}
                </div>
                <input className="input code" style={{ flex: 1, minWidth: 140 }} value={customModel} onChange={(e) => setCustomModel(e.target.value)} placeholder="or model id" aria-label="Custom model id" />
              </div>
              <span className="help">{agentInfo?.modelHint || 'Every arm uses the same model.'}{isCopilot ? ' Pick one fixed model for a fair comparison; Auto may route arms to different models.' : ''}{isGemini ? ' Gemini CLI may still use other models for its own subagents; the Log shows which.' : ''}{isOllama ? ' Subagents use the same model.' : ''}</span>
            </div>
            {usesGraphify && (
              <div className="field">
                <span className="label" id="g-l">Graphify initialization</span>
                <div className="seg" role="group" aria-labelledby="g-l">
                  <button type="button" aria-pressed={gMode === 'agent'} onClick={() => setGMode('agent')}>Agent skill (/graphify .)</button>
                  <button type="button" aria-pressed={gMode === 'cli'} onClick={() => setGMode('cli')}>CLI, code only</button>
                </div>
                <span className="help">{gMode === 'agent' ? 'The agent runs the Graphify skill. Tokens are measured the same way as Rosetta init.' : 'Local AST extraction with no LLM calls. Init tokens are 0, plus any cost Graphify reports in cost.json.'}</span>
              </div>
            )}
            <div className="field">
              <span className="label" id="p-l">Run arms</span>
              <div className="seg" role="group" aria-labelledby="p-l">
                <button type="button" aria-pressed={parallel} onClick={() => setParallel(true)}>In parallel</button>
                <button type="button" aria-pressed={!parallel} onClick={() => setParallel(false)}>One at a time</button>
              </div>
              <span className="help">Parallel is faster. One at a time avoids rate-limit interference between arms{isGemini ? ', and is safer on a free-tier Gemini key' : ''}{isOllama ? '. With a local model, parallel arms share one GPU and slow each other down' : ''}.</span>
            </div>
            <div className="field">
              <label htmlFor="setup">Setup command (optional)</label>
              <input id="setup" className="input code" value={setupCommand} onChange={(e) => setSetupCommand(e.target.value)} placeholder="npm ci" />
              <span className="help">Runs once in every workspace after cloning, for example to install dependencies for the tests.</span>
            </div>
            {!noBudgetCap && (
              <div className="field">
                <label htmlFor="budget">Budget cap per agent session, USD (optional)</label>
                <input id="budget" className="input code" type="number" min="0" step="0.5" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="no cap" />
                <span className="help">Passed to the agent as --max-budget-usd.</span>
              </div>
            )}
          </div>
          {agentInfo?.userPriced && <PriceFields value={prices} onChange={setPrices} agent={agent} />}
        </section>

        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn primary" disabled={busy || !sourcePath.trim() || arms.length === 0} onClick={submit}>
            <Rocket size={16} /> Create and prepare workspaces
          </button>
        </div>
      </div>

      {picker && <FolderPicker initial={sourcePath} onClose={() => setPicker(false)} onPick={(p) => { setSourcePath(p); setPicker(false); }} />}
    </div>
  );
}
