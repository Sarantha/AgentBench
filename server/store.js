// JSON-file persistence for experiments. Each experiment lives in
// <HOME>/experiments/<id>/experiment.json; arms and logs sit beside it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { emit } from './events.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = path.resolve(process.env.AGENTBENCH_HOME || path.join(ROOT, 'data'));
const EXP_DIR = path.join(HOME, 'experiments');
fs.mkdirSync(EXP_DIR, { recursive: true });

const cache = new Map();

export const newId = (prefix = '') => prefix + crypto.randomBytes(5).toString('hex');
export const expDir = (id) => path.join(EXP_DIR, id);
export const logFile = (expId, taskId) => path.join(expDir(expId), 'logs', `${taskId}.jsonl`);

function save(exp) {
  const file = path.join(expDir(exp.id), 'experiment.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(exp, null, 2));
  fs.renameSync(tmp, file);
}

export function loadAll() {
  for (const id of fs.readdirSync(EXP_DIR)) {
    const file = path.join(EXP_DIR, id, 'experiment.json');
    if (!fs.existsSync(file)) continue;
    try {
      const exp = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Any task that was running when the server stopped is now orphaned.
      let dirty = false;
      for (const t of Object.values(exp.tasks || {})) {
        if (t.status === 'running') {
          t.status = 'interrupted';
          t.error = 'The server stopped while this task was running. Reply to resume the agent session, or restart the task.';
          dirty = true;
        }
      }
      if (exp.prepare?.status === 'running') {
        exp.prepare.status = 'error';
        exp.prepare.error = 'Interrupted by a server restart. Retry the workspace preparation.';
        dirty = true;
      }
      cache.set(id, exp);
      if (dirty) save(exp);
    } catch (e) {
      console.error(`Could not load experiment ${id}:`, e.message);
    }
  }
}

export const list = () => [...cache.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
export const get = (id) => cache.get(id);

export function create(exp) {
  cache.set(exp.id, exp);
  save(exp);
  emit('experiment', exp);
  return exp;
}

/** Mutate an experiment, persist it and broadcast the new snapshot. */
export function update(id, fn) {
  const exp = cache.get(id);
  if (!exp) throw new Error(`Experiment ${id} not found`);
  const r = fn(exp);
  save(exp);
  emit('experiment', exp);
  return r;
}

// Live token counters change many times per second; broadcast them throttled, without disk writes.
const pending = new Map();
export function touch(id) {
  if (pending.has(id)) return;
  pending.set(id, setTimeout(() => {
    pending.delete(id);
    const exp = cache.get(id);
    if (exp) emit('experiment', exp);
  }, 400));
}

export function remove(id) {
  cache.delete(id);
  fs.rmSync(expDir(id), { recursive: true, force: true, maxRetries: 3 });
  emit('experiment-deleted', { id });
}
