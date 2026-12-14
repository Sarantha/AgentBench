# AgentBench

AgentBench measures how much **[Rosetta](https://github.com/griddynamics/rosetta)** and **[Graphify](https://github.com/Graphify-Labs/graphify)** help an AI coding agent. It compares token consumption and implementation accuracy side by side on your own repository.

## Quick start

```bash
npm install
npm start          # builds the UI and serves it at http://localhost:4317
# or: npm run dev  # Vite dev middleware with hot reload, same port
```

Open the **Overview** page. Under **Toolchain**, install the tools the arms need. AgentBench never installs anything without a click:

| Tool | Why | Button |
|---|---|---|
| Claude Code | The coding agent. It uses your existing login. | (already installed) |
| Rosetta plugin | Cloned to `data/tools/rosetta` and loaded with `--plugin-dir` **only** in the Rosetta and Both arms. | Clone / update |
| uv + Graphify | `uv tool install graphifyy`. Installed into the Graphify and Both workspaces with `graphify install --project`. | Install |

The page warns you if Rosetta or Graphify is installed globally, because a global install leaks into the Baseline arm.

## How an experiment works

1. **Pick a repo and choose arms.** The arms are Baseline (control), Rosetta, Graphify, and Rosetta + Graphify. Each arm gets an isolated `git clone`. Uncommitted work is carried over, and the clone's `origin` remote is removed so an agent cannot push. A neutral reference copy is also made, which is used for writing specs and tests. Your original folder is never modified.
2. **Initialize.**
   - Rosetta runs `init-workspace-flow`.
   - Graphify is installed into the workspace with `--project` and builds its graph. You choose how: through the agent skill `/graphify .`, or with the code-only CLI, which makes no LLM calls. Any cost Graphify reports in `cost.json` is added.
   - The Baseline arm is left as is.
   - Tokens are counted live for every arm.
3. **Add a feature.** Type what you want in plain words.
   - A neutral, read-only agent with no plugins writes a structured **specification**. You can edit it.
   - The same agent then writes a **hidden test suite** against the spec's *Interface Contract*. You can edit that too.
4. **Implement.** Each arm receives the identical spec through its own workflow. Rosetta uses `/coding-flow`, and Graphify is told to use its graph. When an agent needs approval or clarification (for example a Rosetta HITL gate), the arm pauses and shows **Approve / Reply** in the UI. Your answer resumes the same agent session.
5. **Evaluate.** For each arm, AgentBench writes the hidden test files into the workspace, runs them, and removes them again. LLM-judged cases are graded by a neutral reviewer that sees the spec and the diff. You get a pass/fail matrix and a weighted score.
6. **Results.**
   - Init tokens, implementation tokens (input, output, cache write, cache read), cost, agent time and turns.
   - The number of human gates and the time spent waiting on you.
   - Diff size, accuracy, and tokens or cost per passed test.
   - CSV export.

### Token accounting

Tokens come from Claude Code's own per-model usage report (`claude -p --output-format stream-json`, `modelUsage`). That report includes subagents and background calls. The total is fresh input + output + cache writes + cache reads. Live counters update while a session runs, and the final numbers replace them when it ends. Spec, test and judge sessions are counted separately as harness overhead and are not charged to any arm.

## Formats

**Specification (Markdown):**
- Frontmatter: `id`, `title`, `priority`.
- Sections: Summary, Scope (in and out), **Acceptance Criteria** (`AC-n`, written as Given/When/Then), **Interface Contract** (every name a test may depend on), Constraints, and Assumptions.

**Test suite (YAML):**

```yaml
suite: FEAT-001
setup: npm install            # optional, runs once per arm
cases:
  - id: TC-01
    title: multiply(3, 4) returns 12
    covers: [AC-1]
    kind: command             # command | judge
    weight: 1
    files:                    # hidden files written into the arm, removed afterwards
      tests/agentbench/feat001.test.js: |
        ...
    run: node --test tests/agentbench/feat001.test.js
    timeout: 120
    expect: { exitCode: 0, stdoutIncludes: [], stdoutMatches: "" }
  - id: TC-02
    title: Error message wording
    covers: [AC-4]
    kind: judge
    rubric: PASS only if ...
```

## Adding another coding agent

Agents are adapters. Implement `{ id, name, supportsPlugins, detect(), run(opts) }` the way [server/agents/claudeCode.js](server/agents/claudeCode.js) does, and register it in [server/agents/index.js](server/agents/index.js). Codex, Cursor and Gemini CLI already appear in the UI as planned adapters.

## Notes

- **Agent permissions:** agents run with `--dangerously-skip-permissions` inside their isolated clone. Don't point AgentBench at a repository whose scripts you don't trust.
- **Storage:** data lives in `./data`. Set `AGENTBENCH_HOME` to move it, and `PORT` to change the port.
- **Graphify under App Control / Device Guard:** organization policies often block uv's launcher (`graphify.exe`). AgentBench therefore runs Graphify as `<uv tool venv>\Scripts\python.exe -m graphify`. It also puts `graphify` / `graphify.cmd` shims in `data/tools/shims` first on PATH for agent sessions, so the skill's `graphify query` and similar commands go through Python as well.
- **Windows build:** Windows Smart App Control blocks Rollup's native binary. `package.json` overrides Rollup with `@rollup/wasm-node`, so the build works anyway.
