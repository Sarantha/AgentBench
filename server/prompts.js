// Prompt templates. Implementation/init templates are editable per experiment
// (stored in experiment.prompts); harness prompts (spec, tests, judge) are fixed so
// every arm is graded by the same neutral process.

export const GATE_START = '<<<AGENTBENCH_INPUT_REQUIRED>>>';
export const GATE_END = '<<<END>>>';

/** Appended to the system prompt of every arm run (init + implementation). */
export const HARNESS_SYSTEM_PROMPT = `You are running inside AgentBench, a headless benchmarking harness. There is no interactive terminal and the AskUserQuestion tool is unavailable.

A human operator IS available through the harness. Whenever you need a human decision, a clarification, or an approval (including any approval / human-in-the-loop gate required by your workflow or instructions), do this:
1. Finish any in-progress tool work you can safely finish.
2. End your turn with a message whose LAST part is exactly:
${GATE_START}
<your question(s) or the item to approve — self-contained and concise; the operator cannot see earlier messages easily>
${GATE_END}
3. Stop. The operator's reply arrives as the next user message.

Do not use this for routine progress updates. If you do not need human input, complete the task and finish with a short summary.
Do not create git commits, branches, or stashes; the harness snapshots your changes itself.`;

export const DEFAULT_PROMPTS = {
  initRosetta:
    'Initialize this repository using the respective Rosetta workflow (init-workspace-flow). This is an existing (brownfield) repository.',
  initGraphifyAgent: '/graphify .',
  implBaseline:
    'Implement the following feature in this repository. Work until it is complete and verified.\n\n{{spec}}',
  implRosetta:
    '/coding-flow Implement the following feature specification in this repository.\n\n{{spec}}',
  implGraphify:
    'Use the graphify skill and the knowledge graph in graphify-out/ to explore and navigate the codebase before and while you work. Implement the following feature in this repository. Work until it is complete and verified.\n\n{{spec}}',
  // Exactly implRosetta plus one Graphify sentence, so the prompt differs only by Graphify.
  // Names the commands, not the skill: CLAUDE.md/GEMINI.md already explain them, and loading the
  // ~55 KB graphify skill adds ~14k tokens that are re-sent on every later turn.
  implBoth:
    '/coding-flow Implement the following feature specification in this repository. Use the graphify commands and the knowledge graph in graphify-out/ to explore and navigate the codebase.\n\n{{spec}}',
};

export const render = (tpl, vars) => tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');

export const SPEC_FORMAT = `---
id: {{featureId}}
title: <short imperative title>
priority: must | should | could
---

# <title>

## Summary
<2-4 sentences: what the feature does and why>

## Scope
### In scope
- <bullet>
### Out of scope
- <bullet>

## Acceptance Criteria
- **AC-1** — Given <context>, when <action>, then <observable outcome>.
- **AC-2** — …

## Interface Contract
<Every name an automated test will depend on, fitted to this repository's conventions:
file/module paths, exported functions or classes with exact signatures and return shapes,
HTTP method + path + request/response bodies + status codes, CLI commands and flags,
UI element ids / data-testid values, database tables/fields, config keys, error messages.>

## Constraints
- <technical / compatibility / security constraints, existing conventions to follow>

## Assumptions
- <anything inferred that the requester did not state>`;

export function specPrompt({ featureId, request }) {
  return `You are a senior product engineer writing a requirement specification for a feature request against THIS repository. Explore the repository as needed (read-only) so the spec matches its real structure, stack and conventions.

Feature request from the user:
"""
${request}
"""

Write the specification in exactly this Markdown format:

${SPEC_FORMAT.replace('{{featureId}}', featureId)}

Rules:
- Acceptance criteria must be objectively testable and numbered AC-1 … AC-n. Keep them focused: typically 3-8.
- The Interface Contract must pin every name that a hidden automated test will rely on, so that independent implementations can all be tested by the same tests.
- No implementation steps, no code beyond signatures/examples.
- If the request is ambiguous, choose the most reasonable interpretation and record it under Assumptions.

Output ONLY the specification, wrapped between a line containing <<<SPEC>>> and a line containing <<<END>>>.`;
}

export const TESTS_FORMAT = `suite: FEAT-001            # feature id
description: <one line>
setup: npm install         # optional; runs once in each arm before the cases (omit if not needed)
cases:
  - id: TC-01
    title: <what is verified>
    covers: [AC-1]          # acceptance criteria covered
    kind: command           # command | judge
    weight: 1               # relative importance (default 1)
    files:                  # optional hidden test files written into the arm, removed afterwards
      tests/agentbench/feat001.test.js: |
        <full file content>
    run: node --test tests/agentbench/feat001.test.js
    timeout: 120            # seconds (default 120)
    expect:
      exitCode: 0           # default 0
      stdoutIncludes: []    # optional substrings (stdout+stderr)
      stdoutMatches: ""     # optional regex (stdout+stderr)
  - id: TC-02
    title: <criterion that cannot be checked mechanically>
    covers: [AC-4]
    kind: judge
    weight: 1
    rubric: |
      PASS only if <precise, observable condition in the code/diff>.`;

export function testsPrompt({ featureId, spec, platform }) {
  const shell = platform === 'win32' ? 'cmd.exe on Windows' : '/bin/sh';
  return `You are a QA engineer writing a HIDDEN acceptance test suite for a feature that several independent coding agents will implement in separate copies of THIS repository. You must not implement the feature. Explore the repository read-only to learn its language, test framework, package scripts and layout.

Feature specification:
"""
${spec}
"""

Write the suite as YAML in exactly this format:

${TESTS_FORMAT.replace('FEAT-001', featureId)}

Rules:
- Every acceptance criterion must be covered by at least one case. Prefer kind: command; use kind: judge only for criteria that cannot be verified by running code (e.g. UI wording, code structure).
- Tests may depend ONLY on the spec's Interface Contract and pre-existing repository code — never on implementation details an implementer could reasonably choose differently.
- Prefer the repository's existing test framework and runner. Put hidden test files under tests/agentbench/ (or the framework's required location) with an agentbench marker in the file name.
- Commands run from the repository root with ${shell}. Keep them cross-platform: invoke runners directly (node, npx, python -m pytest, go test, mvn -q, …); avoid bash-only syntax, pipes and environment-variable prefixes.
- Tests must be deterministic and offline. If a server must be started, do it inside the test file and shut it down.
- If dependencies must be installed first, put the install command in setup.

Output ONLY the YAML, wrapped between a line containing <<<TESTS>>> and a line containing <<<END>>>.`;
}

export function judgePrompt({ spec, testCase, diff }) {
  return `You are an impartial code reviewer grading one acceptance criterion of a feature implementation. You may read files in this repository (read-only) to confirm your judgement.

Feature specification:
"""
${spec}
"""

Criterion under review (${testCase.id}: ${testCase.title}, covers ${(testCase.covers || []).join(', ') || 'n/a'}):
"""
${testCase.rubric}
"""

Implementation diff (all changes the implementer made):
\`\`\`diff
${diff || '(no changes)'}
\`\`\`

Decide strictly against the criterion. Output ONLY a JSON object between a line containing <<<VERDICT>>> and a line containing <<<END>>>:
{"pass": true|false, "score": <0..1 partial credit>, "reason": "<one or two sentences>"}`;
}

/** Extract text between a start marker and <<<END>>> (last occurrence wins). */
export function extractBlock(text, startMarker) {
  if (!text) return null;
  const i = text.lastIndexOf(startMarker);
  if (i < 0) return null;
  const rest = text.slice(i + startMarker.length);
  const j = rest.indexOf(GATE_END);
  return (j < 0 ? rest : rest.slice(0, j)).replace(/^\s*\n/, '').replace(/\s+$/, '');
}
