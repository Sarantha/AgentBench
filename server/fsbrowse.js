// Server-side folder browser (a browser page cannot read absolute local paths itself).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from './proc.js';

function drives() {
  if (!IS_WIN) return ['/'];
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const d = `${String.fromCharCode(c)}:\\`;
    try { fs.accessSync(d); out.push(d); } catch {}
  }
  return out;
}

export function listDir(p) {
  const dir = path.resolve(p || os.homedir());
  const entries = [];
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('$') || d.name === 'System Volume Information') continue;
    const full = path.join(dir, d.name);
    let isGit = false;
    try { isGit = fs.existsSync(path.join(full, '.git')); } catch {}
    entries.push({ name: d.name, path: full, isGit, hidden: d.name.startsWith('.') });
  }
  entries.sort((a, b) => Number(b.isGit) - Number(a.isGit) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const parent = path.dirname(dir);
  return {
    path: dir,
    parent: parent === dir ? null : parent,
    isGit: fs.existsSync(path.join(dir, '.git')),
    home: os.homedir(),
    drives: drives(),
    sep: path.sep,
    entries,
  };
}
