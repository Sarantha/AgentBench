// Test-suite parsing and execution (command cases). Judge cases are run by the pipeline.
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { runCmd } from './proc.js';

/** Parse and validate suite YAML. Returns { suite, errors }. */
export function parseSuite(text) {
  const errors = [];
  let suite;
  try {
    suite = YAML.parse(text);
  } catch (e) {
    return { suite: null, errors: [`YAML syntax error: ${e.message}`] };
  }
  if (!suite || typeof suite !== 'object') return { suite: null, errors: ['The suite must be a YAML mapping.'] };
  if (!Array.isArray(suite.cases) || suite.cases.length === 0) errors.push('`cases` must be a non-empty list.');
  const ids = new Set();
  (suite.cases || []).forEach((c, i) => {
    const where = `cases[${i}]${c?.id ? ` (${c.id})` : ''}`;
    if (!c || typeof c !== 'object') { errors.push(`${where}: must be a mapping.`); return; }
    if (!c.id) errors.push(`${where}: missing id.`);
    else if (ids.has(c.id)) errors.push(`${where}: duplicate id.`);
    ids.add(c.id);
    c.kind = c.kind || 'command';
    c.weight = c.weight ?? 1;
    if (!['command', 'judge'].includes(c.kind)) errors.push(`${where}: kind must be command or judge.`);
    if (c.kind === 'command' && !c.run) errors.push(`${where}: command cases need \`run\`.`);
    if (c.kind === 'judge' && !c.rubric) errors.push(`${where}: judge cases need \`rubric\`.`);
    if (typeof c.weight !== 'number' || c.weight < 0) errors.push(`${where}: weight must be a non-negative number.`);
    if (c.files && typeof c.files !== 'object') errors.push(`${where}: files must map path -> content.`);
    for (const p of Object.keys(c.files || {})) {
      if (path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) errors.push(`${where}: file path ${p} must be relative and inside the repo.`);
    }
  });
  return { suite, errors };
}

/** Run one command case in `cwd`, writing its hidden files first and restoring afterwards. */
export async function runCommandCase(cwd, c, signal) {
  const backups = [];
  for (const [rel, content] of Object.entries(c.files || {})) {
    const abs = path.join(cwd, rel);
    backups.push({ abs, prev: fs.existsSync(abs) ? fs.readFileSync(abs) : null });
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  try {
    const r = await runCmd(c.run, [], { cwd, shell: true, timeoutMs: (c.timeout || 120) * 1000, signal, env: { ...process.env, CI: '1', FORCE_COLOR: '0' } });
    const out = `${r.stdout}\n${r.stderr}`;
    const exp = c.expect || {};
    const reasons = [];
    const wantCode = exp.exitCode ?? 0;
    if (r.timedOut) reasons.push(`timed out after ${c.timeout || 120}s`);
    else if (r.code !== wantCode) reasons.push(`exit code ${r.code}, expected ${wantCode}`);
    for (const s of exp.stdoutIncludes || []) if (!out.includes(s)) reasons.push(`output missing "${s}"`);
    if (exp.stdoutMatches) {
      try { if (!new RegExp(exp.stdoutMatches, 'm').test(out)) reasons.push(`output does not match /${exp.stdoutMatches}/`); }
      catch (e) { reasons.push(`invalid regex: ${e.message}`); }
    }
    return {
      pass: reasons.length === 0,
      score: reasons.length === 0 ? 1 : 0,
      exitCode: r.code,
      durationMs: r.durationMs,
      reason: reasons.join('; ') || 'all expectations met',
      output: out.trim().slice(-8000),
    };
  } finally {
    for (const b of backups.reverse()) {
      if (b.prev === null) fs.rmSync(b.abs, { force: true });
      else fs.writeFileSync(b.abs, b.prev);
    }
  }
}
