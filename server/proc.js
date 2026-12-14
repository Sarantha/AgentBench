// Process helpers: run commands, stream lines, kill process trees (Windows-safe).
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IS_WIN = process.platform === 'win32';

export function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else child.kill('SIGTERM');
}

/**
 * Run a command. With `shell: true` the command string goes to cmd.exe / sh.
 * Resolves { code, stdout, stderr, timedOut, durationMs } and never rejects on non-zero exit.
 */
export function runCmd(cmd, args = [], { cwd, env, shell = false, timeoutMs = 0, onLine, input, signal } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: env || process.env, shell, windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e.message), timedOut: false, durationMs: 0 });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 400_000;
    const feed = (stream, chunk) => {
      const s = chunk.toString();
      if (stream === 'out') stdout = (stdout + s).slice(-cap);
      else stderr = (stderr + s).slice(-cap);
      if (onLine) for (const l of s.split(/\r?\n/)) if (l.trim()) onLine(l, stream);
    };
    child.stdout.on('data', (c) => feed('out', c));
    child.stderr.on('data', (c) => feed('err', c));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs) : null;
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort);
    child.on('error', (e) => { stderr += String(e.message); });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: code ?? -1, stdout, stderr, timedOut, durationMs: Date.now() - started });
    });
  });
}

/** Locate an executable on PATH or in common user tool folders. */
export async function which(name) {
  const r = await runCmd(IS_WIN ? 'where' : 'which', [name]);
  if (r.code === 0) {
    const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // On Windows prefer real executables over extensionless shims.
    const pick = IS_WIN ? first.find((p) => /\.(exe|cmd|bat)$/i.test(p)) || first[0] : first[0];
    if (pick) return pick;
  }
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', name + (IS_WIN ? '.exe' : '')),
    path.join(home, '.cargo', 'bin', name + (IS_WIN ? '.exe' : '')),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}
