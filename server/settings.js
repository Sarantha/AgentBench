// App-level settings (not per experiment), stored in <HOME>/settings.json on this machine only.
// Holds secrets such as the Gemini API key, so it is never sent to the browser in full.
import fs from 'node:fs';
import path from 'node:path';
import { HOME } from './store.js';

const FILE = path.join(HOME, 'settings.json');

export function readSettings() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return {}; }
}

export function writeSettings(patch) {
  const next = { ...readSettings(), ...patch };
  for (const [k, v] of Object.entries(next)) if (v === null || v === '') delete next[k];
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return next;
}

/** Shows only the last 4 characters of a secret. */
export const maskSecret = (s) => (s ? `••••${String(s).slice(-4)}` : null);
