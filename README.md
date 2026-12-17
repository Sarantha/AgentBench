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
| GitHub Copilot CLI / Gemini CLI | Optional coding agents (see below). | Install / update |
| Ollama | Optional: runs a local model with the built-in agent, no other agent needed (see below). | Pull qwen3.5:4b |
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

## Using GitHub Copilot CLI as the agent

Pick **GitHub Copilot CLI** as the coding agent when you create an experiment. Each experiment uses one agent for every arm. To compare Claude Code with Copilot, create two experiments on the same repository.

1. **Install:** on the Overview page, click **Install / update** next to GitHub Copilot CLI. It installs `@github/copilot` into `data/tools/copilot`, not globally. AgentBench also finds a global install on PATH, or a path you set in `COPILOT_CLI_PATH`.
2. **Sign in:** click **Sign in**. A terminal window runs `copilot login`, which signs you in through the browser with a GitHub account that has Copilot. Instead, you can set `COPILOT_GITHUB_TOKEN` (a fine-grained token with the "Copilot Requests" permission) before you start AgentBench.
3. **Model:** choose a fixed Copilot model id, for example `claude-sonnet-4.6`, so every arm uses the same model. Run `copilot` and then `/model` to see the ids. `auto` lets Copilot choose, which can route arms to different models.

How the arms are wired for Copilot:

| Arm | What changes |
|---|---|
| Rosetta | Loads Rosetta's Copilot plugin (`plugins/rosetta-copilot`) with `--plugin-dir`. Its session-start hooks inject the Rosetta bootstrap, and `/init-workspace-flow` and `/coding-flow` resolve to the plugin's workflows. |
| Graphify | Runs `graphify copilot install --project`. Graphify writes the skill to `.copilot/skills/`, which Copilot CLI does not read in a project, so AgentBench moves it to `.github/skills/graphify/`. |

How it runs: `copilot -p <prompt> --output-format json --yolo --no-ask-user --usage-output-file <file>`, with `--session-id` for a new session and `--resume` when you answer a question. Copilot has no `--append-system-prompt`, so the harness rules are added to the end of the first prompt of each session. Read-only helpers (spec, tests, judge) run with `--deny-tool=write --deny-tool=shell`.

**Usage numbers:** the token boxes come from `--usage-output-file`. That report covers every model in the session, subagents included, and AgentBench splits it into the same four boxes (input, output, cache write, cache read). Copilot meters **AI credits** (or premium requests on legacy billing), not dollars, so cost columns show `AIC` (or `PR`) in Copilot experiments. Copilot reports usage only when a session ends, so there are no live counters while it runs. There is no per-session budget cap.

**Global installs:** personal Copilot skills (`~/.copilot/skills`, `~/.agents/skills`), `~/.copilot/copilot-instructions.md` and installed Copilot plugins load in every arm. The Toolchain panel warns if any of them mention Graphify or Rosetta.

## Using Google Gemini CLI as the agent

Pick **Google Gemini CLI** as the coding agent when you create an experiment. It uses a Gemini API key from [AI Studio](https://aistudio.google.com/apikey).

1. **Install:** on the Overview page, click **Install / update** next to Gemini CLI. It installs `@google/gemini-cli` into `data/tools/gemini`, not globally. AgentBench also finds a global install on PATH, or a path you set in `GEMINI_CLI_PATH`.
2. **API key:** paste it into the Gemini CLI row and click **Save key**. It is stored only on this computer, in `data/settings.json`, and the page only shows its last 4 characters. Alternatively, set `GEMINI_API_KEY` before you start AgentBench; the environment variable wins over the saved key.
3. **Model:** `flash` (default), `pro`, `flash-lite`, or a full model id such as `gemini-3-flash-preview`. Gemini CLI may use other models for its own subagents; the Log and the session records show every model used.
4. **Run arms one at a time** on a free-tier key. The form selects this for you, because parallel arms hit the free tier's rate limits and throttle each other.
5. **Token prices (optional):** Gemini CLI reports tokens but no price. Enter your model's prices per million tokens from [ai.google.dev/gemini-api/docs/pricing](https://ai.google.dev/gemini-api/docs/pricing) (on the New experiment form, or later under Settings) to see estimated dollars. Changing them re-prices every past session. Without prices, cost columns show `—`.

How the arms are wired for Gemini:

| Arm | What changes |
|---|---|
| Every arm | Runs with its own Gemini home (`GEMINI_CLI_HOME` = `data/tools/gemini-home/…`), so your own `~/.gemini` extensions, skills, `GEMINI.md` and settings never load. |
| Rosetta | Rosetta ships no Gemini CLI plugin, so AgentBench converts its Antigravity build (`plugins/rosetta-antigravity`) into a Gemini extension. Skills and agents are copied, the always-on rules become the extension's `GEMINI.md`, and every `*-flow` workflow gets a slash command (`/coding-flow`, `/init-workspace-flow`, …). The extension is installed only in the Rosetta home, and it is rebuilt when Rosetta updates. |
| Graphify | Runs `graphify gemini install`, which writes `GEMINI.md` and a `BeforeTool` hook into the workspace. Its skill would go to your global `~/.gemini/skills`, so AgentBench installs with a temporary home and moves the skill to the workspace's `.gemini/skills/graphify`. The hook is rewritten to run Graphify through Python (App Control), and a `/graphify` project command is added, because Gemini skills are not slash commands. |

How it runs: `gemini -p "" --output-format stream-json --approval-mode yolo --skip-trust`, with the prompt on stdin, `--session-id` for a new session and `--resume` when you answer a question. Like Copilot, there is no flag to append a system prompt, so the harness rules go at the end of the first prompt. Read-only helpers (spec, tests, judge) run in a home where `write_file`, `replace` and `run_shell_command` are removed.

**Usage numbers:** the token boxes come from the per-model stats in Gemini CLI's final `result` event, subagents included. Input is fresh prompt tokens, Cache read is Gemini's cached tokens, Output includes thinking tokens, and Cache write is always 0 (Gemini has no cache-write charge). Usage arrives when a session ends, so there are no live counters. There is no per-session budget cap.

## Using a local Ollama model (for example qwen3.5:4b)

Pick **Ollama (local model, built-in agent)** as the coding agent. AgentBench then runs its own coding agent against [Ollama](https://ollama.com) on this computer. **No other agent is needed**: Claude Code, Copilot CLI and Gemini CLI can all be missing. Nothing leaves the machine, and there is no token cost.

1. **Install Ollama** from ollama.com and start it.
2. **Pull a model:** `ollama pull qwen3.5:4b`, or click **Pull qwen3.5:4b** in the Ollama row on the Overview page. The New experiment form lists every model Ollama has. The model must support tool calling.
3. **Settings (optional):** in the Ollama row, click **Change** to set the Ollama address (default `http://localhost:11434`, or `OLLAMA_HOST`) and the context window (default 65536 tokens). Rosetta's rules and workflows need about 10-20k tokens before any code is read, so keep at least 32k. A larger context needs more GPU memory.

**The built-in agent** ([server/agents/ollama.js](server/agents/ollama.js), [server/agents/localTools.js](server/agents/localTools.js)) calls Ollama's `/api/chat` with tool calling and repeats until the model answers without calling a tool. Its tools are `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `bash`, `skill`, `task` (subagent) and `todo_write`.
- **Shell:** `bash` runs Git Bash on Windows (it comes with Git, which AgentBench needs), or PowerShell if Git Bash is not found. Set `AGENTBENCH_BASH` to use another bash.
- **Writes:** files can only be written inside the arm's workspace.
- **Read-only helpers** (spec, tests, judge) get no write, edit, shell or subagent tools.
- **Sessions** are saved in `data/tools/ollama-sessions`, so answering an approval gate continues the same conversation.
- **Context:** when the conversation nears the context window, older tool output is shortened first, then the oldest messages are dropped. The system prompt and the task are always kept.

How the arms are wired:

| Arm | What the built-in agent gets |
|---|---|
| Rosetta | Reads the Rosetta plugin files (`plugins/rosetta-claude`) directly. The always-on rules go into the system prompt. Skills and workflows load with the `skill` tool, and Rosetta's agents run as subagents with the `task` tool. A prompt such as `/coding-flow …` is expanded to the workflow's text. |
| Graphify | `graphify install --project` writes `CLAUDE.md` and `.claude/skills/graphify`. The agent reads `CLAUDE.md` and `AGENTS.md` as project instructions and finds the project skill, so `/graphify .` works. Graphify commands run through `bash`. Graphify's Claude Code hook does not apply. |

**Usage numbers:** input is Ollama's `prompt_eval_count` (the prompt tokens it processed) and output is `eval_count` (generated tokens, thinking included), summed over every request, subagents included. Ollama does not report prompt-cache reuse, so the cache columns are 0. Live counters update after each model turn. Cost columns show `—` unless you enter token prices, for example a hosted model's prices to estimate what the same runs would cost there. There is no budget cap. New Ollama experiments run arms one at a time by default, because parallel arms share one GPU and would skew agent time.

**Small models:** a 4B model follows long Rosetta workflows and approval gates less reliably than a hosted model, and it is slower on a laptop GPU. Expect more failed or partial runs. Compare arms within the same model, not across models.

## Adding another coding agent

Agents are adapters. Implement `{ id, name, rosettaPlugin, graphifyPlatform, costUnit, models, detect(), run(opts) }` the way [server/agents/claudeCode.js](server/agents/claudeCode.js), [server/agents/copilot.js](server/agents/copilot.js) [server/agents/gemini.js](server/agents/gemini.js) and [server/agents/ollama.js](server/agents/ollama.js) do, and register it in [server/agents/index.js](server/agents/index.js). Codex and Cursor already appear in the UI as planned adapters.

## Notes

- **Agent permissions:** agents run with `--dangerously-skip-permissions` inside their isolated clone. Don't point AgentBench at a repository whose scripts you don't trust.
- **Storage:** data lives in `./data`. Set `AGENTBENCH_HOME` to move it, and `PORT` to change the port.
- **Graphify under App Control / Device Guard:** organization policies often block uv's launcher (`graphify.exe`). AgentBench therefore runs Graphify as `<uv tool venv>\Scripts\python.exe -m graphify`. It also puts `graphify` / `graphify.cmd` shims in `data/tools/shims` first on PATH for agent sessions, so the skill's `graphify query` and similar commands go through Python as well.
- **Windows build:** Windows Smart App Control blocks Rollup's native binary. `package.json` overrides Rollup with `@rollup/wasm-node`, so the build works anyway.
