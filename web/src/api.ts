import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Experiment, LogEntry, Meta } from './types';

export async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${res.statusText}`);
  return data as T;
}

// ---------- live experiment store (REST snapshot + SSE updates) ----------
let experiments: Record<string, Experiment> = {};
let loaded = false;
const listeners = new Set<() => void>();
const logListeners = new Map<string, Set<(e: LogEntry[]) => void>>();
const notify = () => { experiments = { ...experiments }; listeners.forEach((l) => l()); };

let started = false;
function start() {
  if (started) return;
  started = true;
  api<Experiment[]>('GET', '/api/experiments').then((list) => {
    for (const e of list) experiments[e.id] = e;
    loaded = true;
    notify();
  });
  const connect = () => {
    const es = new EventSource('/api/events');
    es.addEventListener('experiment', (ev) => {
      const e = JSON.parse((ev as MessageEvent).data) as Experiment;
      experiments[e.id] = e;
      notify();
    });
    es.addEventListener('experiment-deleted', (ev) => {
      delete experiments[JSON.parse((ev as MessageEvent).data).id];
      notify();
    });
    es.addEventListener('log', (ev) => {
      const { taskId, entries } = JSON.parse((ev as MessageEvent).data);
      logListeners.get(taskId)?.forEach((l) => l(entries));
    });
    es.onerror = () => { es.close(); setTimeout(connect, 2000); };
  };
  connect();
}

const subscribe = (l: () => void) => { start(); listeners.add(l); return () => listeners.delete(l); };

export function useExperiments() {
  const map = useSyncExternalStore(subscribe, () => experiments);
  return { experiments: Object.values(map).sort((a, b) => b.createdAt.localeCompare(a.createdAt)), loaded };
}

export function useExperiment(id: string | undefined) {
  const map = useSyncExternalStore(subscribe, () => experiments);
  return id ? map[id] : undefined;
}

export function useTaskLog(expId: string, taskId: string | undefined | null) {
  const [entries, setEntries] = useState<LogEntry[]>([]);
  useEffect(() => {
    setEntries([]);
    if (!taskId) return;
    let alive = true;
    const buffer: LogEntry[] = [];
    let ready = false;
    const onLive = (e: LogEntry[]) => {
      if (!ready) buffer.push(...e);
      else setEntries((prev) => [...prev, ...e].slice(-3000));
    };
    let set = logListeners.get(taskId);
    if (!set) logListeners.set(taskId, (set = new Set()));
    set.add(onLive);
    api<LogEntry[]>('GET', `/api/experiments/${expId}/tasks/${taskId}/log`).then((hist) => {
      if (!alive) return;
      const lastTs = hist.length ? hist[hist.length - 1].ts : 0;
      ready = true;
      setEntries([...hist, ...buffer.filter((b) => b.ts > lastTs)].slice(-3000));
    });
    return () => { alive = false; set!.delete(onLive); };
  }, [expId, taskId]);
  return entries;
}

let metaPromise: Promise<Meta> | null = null;
export function useMeta() {
  const [meta, setMeta] = useState<Meta | null>(null);
  useEffect(() => {
    metaPromise ??= api<Meta>('GET', '/api/meta');
    metaPromise.then(setMeta);
  }, []);
  return meta;
}
