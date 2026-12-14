// Workspace isolation: every arm gets its own git clone of the selected repository,
// so Baseline / Rosetta / Graphify / Both never see each other's files or context.
import fs from 'node:fs';
import path from 'node:path';
import { runCmd } from './proc.js';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.venv', 'venv', '__pycache__', '.next', 'target', '.gradle', '.idea', 'graphify-out']);

export async function git(cwd, args, opts = {}) {
  const r = await runCmd('git', args, { cwd, ...opts });
  if (r.code !== 0 && !opts.allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 600)}`);
  }
  return r.stdout.trim();
}

export const isGitRepo = (p) => fs.existsSync(path.join(p, '.git'));

async function configureIdentity(dest) {
  await git(dest, ['config', 'user.name', 'AgentBench']);
  await git(dest, ['config', 'user.email', 'agentbench@localhost']);
  await git(dest, ['config', 'core.autocrlf', 'false']);
  await git(dest, ['config', 'commit.gpgsign', 'false']);
}

/**
 * Create an isolated copy of `source` at `dest`, with a single "baseline snapshot" commit on top
 * that captures any uncommitted work from the source. Returns the snapshot commit SHA.
 */
export async function createArmWorkspace(source, dest, log = () => {}) {
  fs.rmSync(dest, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  if (isGitRepo(source)) {
    log(`git clone ${source}`);
    await git(path.dirname(dest), ['clone', '--quiet', '--no-hardlinks', source, dest]);
    // Never let an agent push to the user's real repository.
    await git(dest, ['remote', 'remove', 'origin'], { allowFail: true });
    await configureIdentity(dest);

    // Carry over uncommitted tracked changes and untracked files, so the arm matches the working tree.
    const patch = await runCmd('git', ['diff', 'HEAD', '--binary'], { cwd: source });
    if (patch.code === 0 && patch.stdout.trim()) {
      log('Applying uncommitted changes from the source working tree');
      const applied = await runCmd('git', ['apply', '--whitespace=nowarn', '-'], { cwd: dest, input: patch.stdout + '\n' });
      if (applied.code !== 0) log(`Warning: could not apply uncommitted changes: ${applied.stderr.trim()}`);
    }
    const untracked = await runCmd('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: source });
    for (const rel of untracked.stdout.split('\0').filter(Boolean)) {
      const from = path.join(source, rel);
      const to = path.join(dest, rel);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
  } else {
    log(`Copying ${source} (not a git repository)`);
    fs.cpSync(source, dest, {
      recursive: true,
      filter: (src) => !SKIP_DIRS.has(path.basename(src)),
    });
    await git(dest, ['init', '--quiet']);
    await configureIdentity(dest);
    fs.appendFileSync(path.join(dest, '.git', 'info', 'exclude'), '\nnode_modules/\n.venv/\nvenv/\n__pycache__/\n');
  }
  return commitAll(dest, 'agentbench: baseline snapshot');
}

/** Stage everything and commit (allow empty). Returns HEAD SHA. */
export async function commitAll(cwd, message) {
  await git(cwd, ['add', '-A']);
  await git(cwd, ['commit', '--quiet', '--allow-empty', '--no-verify', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

export const headSha = (cwd) => git(cwd, ['rev-parse', 'HEAD']);

/** Per-file additions/deletions between two commits. */
export async function diffStats(cwd, from, to) {
  const out = await git(cwd, ['diff', '--numstat', from, to]);
  const files = out.split(/\r?\n/).filter(Boolean).map((l) => {
    const [a, d, ...rest] = l.split('\t');
    return { path: rest.join('\t'), additions: a === '-' ? 0 : +a, deletions: d === '-' ? 0 : +d, binary: a === '-' };
  });
  return {
    files,
    filesChanged: files.length,
    additions: files.reduce((s, f) => s + f.additions, 0),
    deletions: files.reduce((s, f) => s + f.deletions, 0),
  };
}

export async function diffText(cwd, from, to, maxChars = 60_000) {
  const r = await runCmd('git', ['diff', from, to], { cwd });
  const t = r.stdout;
  return t.length > maxChars ? t.slice(0, maxChars) + `\n\n[diff truncated: ${t.length - maxChars} more characters]` : t;
}

/** Throw away uncommitted changes and untracked (non-ignored) files. */
export async function resetWorkingTree(cwd) {
  await git(cwd, ['checkout', '--', '.'], { allowFail: true });
  await git(cwd, ['clean', '-fdq'], { allowFail: true });
}
