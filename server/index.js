// AgentBench server: REST API + SSE + the web UI (Vite middleware in --dev, static build otherwise).
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, HOME, loadAll, list, get, remove } from './store.js';
import { sseHandler } from './events.js';
import { listDir } from './fsbrowse.js';
import { checkPrereqs, install } from './prereqs.js';
import { describeAdapters, plannedAdapters } from './agents/index.js';
import { readSettings, writeSettings, maskSecret } from './settings.js';
import { parseSuite } from './testsuite.js';
import { SPEC_FORMAT, TESTS_FORMAT, DEFAULT_PROMPTS } from './prompts.js';
import * as P from './pipeline.js';

const DEV = process.argv.includes('--dev');
const PORT = Number(process.env.PORT || 4317);

loadAll();
P.backfillToolStats();
const app = express();
app.use(express.json({ limit: '5mb' }));

const h = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
};
const exp404 = (id) => { const e = get(id); if (!e) throw new Error('Experiment not found'); return e; };

app.get('/api/events', sseHandler);
app.get('/api/meta', h(async () => ({
  arms: P.ARMS,
  agents: (await describeAdapters()).map((a) => ({ ...a, available: true })).concat(plannedAdapters.map((a) => ({ ...a, available: false }))),
  formats: { spec: SPEC_FORMAT, tests: TESTS_FORMAT },
  defaultPrompts: DEFAULT_PROMPTS,
  platform: process.platform,
  home: HOME,
})));
app.get('/api/prereqs', h(() => checkPrereqs()));
app.post('/api/prereqs/install', h(async (req) => {
  const r = await install(req.body.tool);
  return { ok: r.code === 0, code: r.code, output: `${r.stdout}\n${r.stderr}`.trim().slice(-6000) };
}));
// Saved credentials are only ever returned masked.
const publicSettings = () => { const s = readSettings(); return { geminiApiKey: maskSecret(s.geminiApiKey), ollamaHost: s.ollamaHost || null, ollamaContext: s.ollamaContext || null }; };
app.get('/api/settings', h(() => publicSettings()));
app.post('/api/settings', h((req) => {
  const patch = {};
  if ('geminiApiKey' in req.body) patch.geminiApiKey = String(req.body.geminiApiKey || '').trim() || null;
  if ('ollamaHost' in req.body) patch.ollamaHost = String(req.body.ollamaHost || '').trim() || null;
  if ('ollamaContext' in req.body) {
    const n = Math.round(Number(req.body.ollamaContext));
    if (req.body.ollamaContext && !(n >= 8192 && n <= 1_048_576)) throw new Error('Context length must be between 8192 and 1048576 tokens.');
    patch.ollamaContext = req.body.ollamaContext ? n : null;
  }
  writeSettings(patch);
  return publicSettings();
}));
app.get('/api/fs', h((req) => listDir(req.query.path)));

app.get('/api/experiments', h(() => list()));
app.post('/api/experiments', h((req) => P.createExperiment(req.body)));
app.get('/api/experiments/:id', h((req) => exp404(req.params.id)));
app.patch('/api/experiments/:id', h((req) => { exp404(req.params.id); P.updateSettings(req.params.id, req.body); }));
app.delete('/api/experiments/:id', h((req) => {
  const e = exp404(req.params.id);
  for (const t of Object.values(e.tasks)) if (['running', 'queued'].includes(t.status)) P.cancel(e.id, t.id);
  setTimeout(() => remove(e.id), 1500);
}));
app.post('/api/experiments/:id/prepare', h((req) => { exp404(req.params.id); return { taskId: P.prepare(req.params.id) }; }));
app.post('/api/experiments/:id/init', h((req) => { exp404(req.params.id); return { taskIds: P.initArms(req.params.id, req.body.arms) }; }));

app.get('/api/experiments/:id/tasks/:tid/log', h((req) => P.readLog(req.params.id, req.params.tid)));
app.post('/api/experiments/:id/tasks/:tid/reply', h((req) => P.reply(req.params.id, req.params.tid, String(req.body.message || '').trim() || 'Yes, I approve.')));
app.post('/api/experiments/:id/tasks/:tid/cancel', h((req) => P.cancel(req.params.id, req.params.tid)));
app.post('/api/experiments/:id/tasks/:tid/retry', h((req) => P.retry(req.params.id, req.params.tid)));

app.post('/api/experiments/:id/features', h((req) => ({ featureId: P.createFeature(req.params.id, req.body.request) })));
app.patch('/api/experiments/:id/features/:fid', h((req) => P.saveFeature(req.params.id, req.params.fid, req.body)));
app.post('/api/experiments/:id/features/:fid/spec', h((req) => ({ taskId: P.generateSpec(req.params.id, req.params.fid) })));
app.post('/api/experiments/:id/features/:fid/tests', h((req) => ({ taskId: P.generateTests(req.params.id, req.params.fid) })));
app.post('/api/experiments/:id/features/:fid/implement', h((req) => ({ taskIds: P.implement(req.params.id, req.params.fid, req.body.arms) })));
app.post('/api/experiments/:id/features/:fid/evaluate', h((req) => ({ taskIds: P.evaluate(req.params.id, req.params.fid, req.body.arms) })));
app.post('/api/validate-tests', h((req) => ({ errors: parseSuite(String(req.body.yaml || '')).errors })));

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

if (DEV) {
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: path.join(ROOT, 'vite.config.ts'), server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  const dist = path.join(ROOT, 'dist');
  if (!fs.existsSync(dist)) {
    console.error('No UI build found. Run `npm start` (builds first) or `npm run dev`.');
    process.exit(1);
  }
  app.use(express.static(dist));
  app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));
}

app.listen(PORT, '127.0.0.1', () => {
  console.log(`AgentBench running at http://localhost:${PORT}  (data: ${HOME})`);
});
