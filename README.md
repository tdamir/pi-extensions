# pi-extensions

A collection of [pi](https://github.com/earendil-works/pi) extensions.

| Extension | Description |
| --- | --- |
| [llama-swap provider](#llama-swap-provider) | Registers [llama-swap](https://github.com/mostlygeek/llama-swap) as an OpenAI-compatible LLM provider with model auto-discovery |
| [handoff](#handoff) | Transfers context to a new focused session instead of a lossy compaction (full or compacted mode) |
| [session-name](#session-name) | Auto-generates a session name from the conversation (fresh excerpt or full cached session), or set it manually |
| [commit-message](#commit-message) | Suggests a commit message from the current git changes with the current model, optionally committing it (`--commit`) |
| [benchmark](#benchmark) | Runs a build requirement against the current model in a per-model working directory to compare LLMs, with an auto-generated HTML report (stats + chat) |
| [context-size](#context-size) | `context_size` tool (and `/context-size` command) that reports the current session context usage |
| [tokens-per-second](#tokens-per-second) | Shows a live token generation speed (`⚡ 34.2 tok/s`) in the status bar for the running turn, measured locally from the stream — no provider stats needed |
| [screenshot](#screenshot) | `screenshot`/`list_windows` tools (and `/screenshot` command) that capture the desktop or a specific window and show the image to the agent (Windows, Linux planned) |
| [vision](#vision) | `analyze_image` tool that answers questions about image files with a vision model, keeping images out of the conversation so request bodies stay small |
| [tensorfold](#tensorfold) | Request-body guard for TensorFold's hard 32 MiB limit: omits the oldest images from the outgoing request (the transcript keeps them) so image-heavy sessions don't get rejected |
| [headless-browser skill](#headless-browser-skill) | Skill with scripts to run headless Chrome/Edge via puppeteer-core — page screenshots, JS evaluation, and scripted UI interactions without downloading a browser |
| [terminal-app-testing skill](#terminal-app-testing-skill) | Skill for driving terminal apps (PowerShell/cmd/WSL/TUI) with keystrokes and screenshots, plus pi-specific testing: RPC command driving and a pi-tui component render harness |

## Installation

Install the full collection via `pi install`:

```bash
pi install git:github.com/tdamir/pi-extensions
```

To try it without installing, use the `--extension` flag:

```bash
pi --extension git:github.com/tdamir/pi-extensions
```

## llama-swap provider

Registers [llama-swap](https://github.com/mostlygeek/llama-swap) as an OpenAI-compatible LLM provider.

It dynamically discovers available models from each configured llama-swap server at startup and registers one pi provider per server — named after the server — ready to use in the pi coding agent.

### Features

- **Auto-discovery** — Fetches the full model list from each server's `/models` API on load; an unreachable server is skipped without blocking the others
- **OpenAI-compatible** — Uses the `openai-completions` API format, so it works with any OpenAI-style client
- **Smart inference** — Detects reasoning models (e.g. `*-think`, `*.think`, or `meta.llamaswap.thinking`) and vision capabilities from model metadata (`capabilities.vision` or `architecture.input_modalities`)
- **Server-reported thinking levels** — Uses `meta.llamaswap.thinkingLevels` (or `meta.thinkingLevels`) to expose only the levels the server supports, mapping names like `no_think` to pi's `off`
- **Pinned reasoning effort** — Models with a `:{level}` suffix (e.g. `qwen3-coder:medium`) are pinned to that thinking level; all other levels are hidden for them
- **Token & performance stats** — Taps the raw SSE stream to capture the telemetry the built-in parser drops — llama.cpp's `usage`/`timings`, vLLM's `usage`/`metrics`, and tensorfold's `tensorfold`/`speculative`/`exact_mode` diagnostics — and shows it under each assistant message (for a provider-agnostic live speed meter that needs no server telemetry, see [tokens-per-second](#tokens-per-second))
- **HTML export with stats** — `/export-with-stats` exports the session to HTML with the usage stats included (the built-in `/export` skips them)
- **Configurable servers** — One or more llama-swap server addresses via settings or the `/llama-swap-url` command
- **Hot-reload** — Changes apply automatically on `/reload`

### Prerequisites

- [pi](https://github.com/earendil-works/pi) installed
- [llama-swap](https://github.com/mostlygeek/llama-swap) running on your network

### Configuration

#### Setting the llama-swap servers (required)

The provider **requires** at least one configured server. If `llamaSwap.servers` is empty or missing, no provider is registered (you'll see a notice in the console at startup). Each entry in `llamaSwap.servers` becomes a provider named after its key:

```json
{
  "llamaSwap": {
    "servers": {
      "gx10": "http://gx10.local:8080"
    }
  }
}
```

You can also manage it interactively:

```
/llama-swap-url                  # add a server (prompt for name and URL)
```

Then enter a server name and its llama-swap base URL (without `/v1`).

The provider will automatically append `/v1` to each base URL.

#### Multiple servers

Run several llama-swap instances (e.g. llama.cpp on one GPU, vLLM on another) and register them all — each key in `servers` becomes a provider of the same name:

```json
{
  "llamaSwap": {
    "servers": {
      "gx10": "http://gx10.local:8080",
      "gb10": "http://gb10.local:8000"
    }
  }
}
```

Models are namespaced per provider, so two servers exposing the same model id are both usable — pick `gx10/gemma` vs `gb10/gemma` when switching models. An unreachable server is skipped at startup without preventing the others from registering.

Manage servers from the TUI:

```
/llama-swap-url                               # list servers + add one (prompt)
/llama-swap-url add gx10 http://gx10.local:8080 # add a server
/llama-swap-url remove gx10                   # remove a server
```

`/reload` is required after changes.

#### Project-scoped configuration

Use `-l` with `pi install` to write to `.pi/settings.json` (project scope) instead:

```bash
pi install -l git:github.com/tdamir/pi-extensions
```

This is useful for sharing configuration with your team.

### Token & performance stats

For every llama-swap turn, the provider captures the raw `usage` and timing SSE fields — llama.cpp's `timings`, vLLM's `metrics`, or tensorfold's `tensorfold`/`speculative`/`exact_mode` diagnostics — and stores them as `llama-swap-usage` entries in the session record, placed directly below the corresponding assistant message.

All server formats are normalized to the same summary:

- **llama.cpp** — `timings` (`prompt_ms`/`prompt_n`, `predicted_ms`/`predicted_n`, `draft_n`/`draft_n_accepted`)
- **vLLM / OpenAI-style** — `metrics` (`time_to_first_token_ms`, `generation_time_ms`, `tokens_per_second`, and `speculative_decoding` counts) plus `usage.prompt_tokens_details.cached_tokens`
- **tensorfold** — `tensorfold` (`engine`, `seconds`, `prefill_seconds`, `time_to_first_token`, `tokens_per_second`, `sampling`, `token_sha`, …), `speculative` (`rounds`, `drafted`, `accepted`, `acceptance_rate`, `tokens_per_round`), and `exact_mode`

In the TUI, each entry renders as a dimmed one-liner, e.g.:

```
⚡ llama-swap prompt 420 tok/s · gen 28.4 tok/s · draft 12/20 · 512→384 tok (256 cached)
⚡ llama-swap [gx10] tensorfold/exact · prompt 1674 tok/s · gen 77.5 tok/s · draft 94/148 (64%) · 2.9s · 6081→132 tok (4096 cached)
```

With multiple servers, the serving provider is tagged, e.g. `⚡ llama-swap [gx10] …`. tensorfold responses additionally show an `engine/sampling` tag (e.g. `tensorfold/exact`); tensorfold's internal engine name (e.g. `lanes`) appears in the expanded diagnostics.

- **prompt tok/s** — prompt processing speed
- **gen tok/s** — generation speed
- **draft n/m** — speculative-decoding draft acceptance (when applicable)
- **tokens** — prompt→completion tokens, with cached prompt tokens in parentheses

Press the expand key on the entry to see the full raw `usage`/`timings`/`metrics`/`tensorfold` JSON. tensorfold records also get a formatted diagnostics block above the JSON (engine, thinking/effort, sampling mode and `token_sha`, TTFT/prefill/decode/total times, prefill widths and raised batches, and speculative rounds). Captured records also persist in the session file, so the stats survive across sessions.

Run `/swap-stats` to toggle a panel above the editor with aggregate stats across every captured turn in the current session (request count, total and cached tokens, prompt/generation throughput, average TTFT, draft acceptance and speculative rounds, engine and exact-mode counts, and the five most recent requests). It also shows a tool-calls section: total calls and failures, malformed model arguments, total tool execution time, per-tool call counts (with failure counts), skills used (detected from successful `read` calls on `SKILL.md` / skill files, counted per skill), the slowest calls, and nested (codemode) call counts. The panel is computed from the session log, so it works across reloads and resumed sessions. With multiple servers, the panel groups the stats per provider and tags the recent requests with the serving provider.

The panel has two modes: the default **compact** view merges related facts into a few rows so it always fits pi's 10-line widget budget (pi truncates plain-text widgets beyond 10 lines with a "... (widget truncated)" marker), and **`/swap-stats full`** renders the complete report as a custom component — no line cap, with long rows word-wrapped at the terminal width. Re-running the command (or switching modes with the same invocation) hides the panel.

### Exporting the session to HTML

The built-in `/export` command skips `llama-swap-usage` entries, so the stats are missing from the exported HTML. Use `/export-with-stats` instead — it rewrites each usage entry as a visible hook message and runs the built-in HTML exporter:

```
/export-with-stats                  # export to pi-session-<name>.html in the current directory
/export-with-stats path/to/out.html  # export to a specific file
```

Each turn's stats appear in the export as a one-liner under the corresponding assistant message, e.g. `⚡ llama-swap — prompt 420 tok/s · gen 28.4 tok/s · 512→384 tok` (tagged with the provider name, e.g. `⚡ llama-swap [gx10] — …`, when multiple servers are configured).

### llama-swap model configuration

This provider relies on llama-swap's `capabilities` section in `config.yaml` to report model metadata such as context length, input modalities, and tool support. Make sure your llama-swap config defines `capabilities` for each model so that information like context window size is properly handled:

```yaml
models:
  "your-model":
    capabilities:
      in:
        - text
        - image
      out:
        - text
      context: 128000
```

See the [llama-swap config example](https://github.com/mostlygeek/llama-swap/blob/main/config.example.yaml) for the full list of available capabilities.

#### Reasoning-effort model variants

If llama-swap exposes fixed-effort model variants with a `:{level}` suffix (`off`, `low`, `medium`, or `xhigh`, e.g. `qwen3-coder:medium`), the provider pins each variant to its matching thinking level and hides the others, so you can switch effort by switching models.

Models that advertise `meta.llamaswap.thinkingLevels` (or `meta.thinkingLevels`) use those levels directly: reported names are sent as `reasoning_effort` (`no_think` maps to pi's `off`), and unreported pi levels are hidden. A `:{level}` suffix still pins the model to one level.

### Usage

After installation and a `/reload`, models from each configured server are available in pi, each under the provider named after the server (e.g. `gx10/<model>`, `gb10/<model>`). Select them like any other provider when chatting with the agent.

## handoff

Transfers context from the current session to a new, focused session. Instead of compacting (which is lossy), handoff extracts what matters for your next task and creates a new session with a generated prompt.

### Modes

- **Compact (default):** `/handoff <goal>` sends the latest compaction summary plus the entries kept after compaction (if the session was compacted), with a dedicated summarizer system prompt. A much smaller context than the full session — cheaper to process.
- **Full:** `/handoff full <goal>` (or `--full`) sends the entire session verbatim with the active system prompt and tools replicated, so it leverages provider-side prompt caching; subsequent calls benefit from cache hits on the shared conversation prefix. 

### Usage

```
/handoff [full] <goal for new thread>
```

Examples:

```
/handoff now implement this for teams as well
/handoff execute phase one of the plan
/handoff full check other places that need this fix
```

The generated prompt appears as a draft in the editor so you can review or edit it before starting the new session. The new session tracks the current session as its parent.

Requires interactive (TUI) mode.

## session-name

Auto-generates a session name from the conversation context using the current model. When run manually, the generated name is placed in the input as `/name <suggestion>` — press Enter to confirm or edit first. When auto-naming kicks in, the name is set immediately.

### Automatic naming

Auto-naming is **on by default**. Once a persisted session settles its first agent run (after the first turn, including any tool calls), the name is generated with the fresh strategy and applied directly via `pi.setSessionName()` — no Enter needed. It only runs once per session, and never overwrites a name that is already set (manual `/name`, resumed session, or an earlier auto-name). Ephemeral sessions without a session file are skipped.

```
/session-name auto            # show whether auto-naming is on
/session-name auto on|off     # toggle it (persisted in settings.json)
```

Or set it in `~/.pi/agent/settings.json`:

```json
{ "sessionName": { "auto": false } }
```

### Strategies

- **Fresh (default):** `/session-name` sends only a short excerpt of the first user messages — a cheap, clean request with no cached prefix.
- **Full:** `/session-name full` sends the entire session with the active system prompt and tools, so it leverages provider-side prompt caching; subsequent calls benefit from cache hits on the shared conversation prefix.

### Suggestion model

By default the name is generated with the **current** model. Use `/session-name-model` to pick a different model (e.g. a cheap local one) — it opens a model picker and saves the choice to `sessionName.model` in `~/.pi/agent/settings.json`:

```
/session-name-model          # pick the suggestion model from a list
/session-name-model show     # show the configured suggestion model
/session-name-model clear    # reset to the current model
```

The picker also offers a `(default) current model` option to clear the setting. If the configured model is no longer available, generation falls back to the current model with a warning.

### Usage

```
/session-name                # generate a name (fresh excerpt, default)
/session-name full             # generate a name from the full session (cached prefix)
/session-name "My Name"        # set the name manually
/session-name show             # show the current session name
/session-name auto [on | off]  # show/toggle automatic naming after the first turn
/session-name-model [show | clear]   # configure which model generates suggestions
```

Requires interactive (TUI) mode.

## commit-message

Suggests a commit message for the current git changes using the current session model.

It reads the working tree — `git status`, the staged diff, the unstaged diff, the contents of untracked files (which `git diff` never shows), the branch name, and the last 10 commit subjects for style — and asks the model for a message that matches the repository's conventions (Conventional Commits only when the history uses them). Diffs are truncated, so very large changes still produce a fast request.

The suggestion is shown in a **scrollable popup overlay** (so long messages are fully readable, unlike the 10-line widget limit):

```
↑↓ / PgUp / PgDn / Home / End   scroll the message
c                               copy the message to the clipboard (OSC 52 fallback)
m                               edit the message, then commit it
Enter / Esc                     close
```

It is **not** written to the session file, so it does not show up in `/export`, benchmark reports, or the session JSONL. In RPC/print modes, where custom components are unavailable, the message is shown in a widget above the editor instead.

### Usage

```
/commit-message                  # suggest a message for the current changes
/commit-message --commit         # suggest, edit, then commit in one step
/commit-message <hint>           # extra guidance, e.g. /commit-message mention the parser fix
/commit-message --commit <hint>
```

With `--commit` the popup is skipped and the suggestion opens directly in a multi-line editor: press Enter to commit, or edit it first (Esc cancels). Committing stages the entire working tree first (`git add -A`), including untracked files, so the commit always contains all current changes — no partially staged commits from forgetting to `git add`.

Requires interactive (TUI) mode.

## benchmark

Benchmarks the currently selected model by giving it a build requirement and executing it right in the current interactive session.

Each run creates a working directory named after the model (and its active thinking level, if any), plus `-all` for unrestricted runs and the vision mode, under `./benchmarks/`:

```
benchmarks/<provider>_<model>[@<thinking>][-all]-vision-embedded|tool/
├── task.md            # the requirement plus run metadata (model, timestamp)
├── workspace/         # intermediate work files while building
├── final/             # final deliverables
├── summary.md         # execution summary, auto-written when the task ends
├── session-*.jsonl    # copy of the pi session file - the single source of truth for the report
└── report.html        # HTML report (dashboard + chat), auto-written when the task ends
```

If the directory already exists (e.g. from an earlier run), a timestamp suffix is appended so runs never collide. The current session is renamed to `<task> - <provider>/<model>[@ <thinking>] [vision=embedded|tool]` (plus `, all tools` for `--all` runs) before the run starts, so benchmark sessions are easy to spot in the session selector.

### Usage

```
/benchmark [--vision=embedded|tool] [--all] <requirement to build, or a file containing it>
```

If the argument is a path to an existing file (relative to the current directory), the file's content is used as the requirement — handy for sharing one task file across all model runs.

Examples:

```
/benchmark build a python CLI that converts csv files to json
/benchmark tasks/csv-to-cli.md
/benchmark --vision-tool @tasks/csv-to-cli.md
/benchmark --vision-embedded @tasks/csv-to-cli.md
/benchmark --vision=tool @tasks/csv-to-cli.md
/benchmark --all @tasks/csv-to-cli.md
```

### Tool and skill profile

By default a benchmark run is **restricted**: only pi's own built-in tools stay active (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls` — whichever were enabled), every extension tool (`screenshot`, `analyze_image`, `context_size`, …) is removed, and the only skill offered to the model is `headless-browser`. That keeps model comparisons on the same footing regardless of which extensions are installed.

`--all` (aliases `--unrestricted`, `--full`) skips the restriction and keeps the session's current tools and skills; its runs are named `<model>-all-vision-<mode>`.

The restriction is session-scoped: pi records the tool loadout in the session transcript, and the skill filter is re-applied on every run until `/reload` or a new session (and restored when a benchmark session is resumed). pi has no `setActiveSkills()` API — the extension filters `systemPromptOptions.skills` in a `before_agent_start` handler, which is the per-run hook for the skills list.

### Vision mode: embedded vs tool

A benchmark run can inspect images in two ways, selected with leading flags:

- **embedded** (default) — the model uses its own image modality: it can `read` a PNG and the image goes into the transcript and every subsequent request. Nothing extra is enabled.
- **tool** — enables the vision extension's `analyze_image` tool, which answers questions about image files through a separate nested model call, and makes the session behave like a **text-only model**: images returned by tools (`read` on a PNG, screenshots) or attached to input are replaced by a placeholder before they enter the transcript, history images are stripped from requests, and the system prompt tells the model it cannot view images directly and must call `analyze_image`. The image never enters the transcript, so request bodies stay small even in long sessions.

| Flag | Effect |
| --- | --- |
| `--vision-tool`, `--vision=tool` (also `--vision tool`) | adds `analyze_image` to the run's tools |
| `--vision-embedded`, `--vision=embedded` (also `--vision embedded`) | withholds `analyze_image`; only the model's own image modality |
| no flag | restricted profile: `embedded` |

`--vision` on its own is rejected — it needs a mode, since "vision" alone doesn't say whether the tool or the model's own modality is meant. The old `--vision` / `--no-vision` spellings are rejected as unknown options.

The mode is resolved before anything is recorded and persisted everywhere: the working directory name (`-vision-embedded` / `-vision-tool`, after `-all` for unrestricted runs), `task.md`, the session name (`[vision=embedded|tool]`), the benchmark run marker (footer + transcript card), `summary.md`, and **Vision** / **Tools/skills** cards in `report.html` — so variant runs of the same model sit side by side and can be compared directly.

Selecting `tool` requires the vision extension to be loaded (the `analyze_image` tool registered); otherwise the command refuses to start. The toolset change and the native-image block are session-scoped, exactly like `/vision on|off`, so they stay in effect after the run (and are restored when a benchmark session is resumed); a later `--vision-embedded` run or `/reload` restores native image input. A `--all` run only blocks native images when `tool` was requested explicitly — without a flag it leaves the session's own behavior alone.

### Request-body guard

An image-heavy `--vision-embedded` run can outgrow the request-body limit of the engine it runs on — TensorFold rejects bodies over 32 MiB (`request body exceeds the 32 MiB limit`), which pi's token-based auto-compaction cannot see (each image counts as ~1200 tokens regardless of its byte size).

That guard is its own extension, [tensorfold](#tensorfold): it detects the engine, trims the oldest images out of the outgoing request, and persists one guard event per prune step / rejected body into the session. Benchmark consumes that published record rather than implementing anything itself — the per-run numbers land in `summary.md` (a **Request-body guard (tensorfold)** line) and as a **Request body guard** card in `report.html`, and a run that ends on a rejected body is retried once with the guard's recovery prompt (`run retried 1 time(s) after a rejected body`). Nothing here knows how the trimming works or which engine needs it.

To benchmark several models, select each model (`Ctrl+P` / `/model`) and run `/benchmark` with the same requirement — then compare the `final/` folders of the per-model directories.

When the task finishes (the agent run ends), the extension writes `summary.md` into the run's directory: model, vision mode (embedded/tool), tools/skills profile, start/end timestamps, wall-clock duration, outcome (`completed` / `aborted` / `error`), the same llama-swap stats the `/swap-stats` command shows (including the tool-calls and skills sections), and a pi-style session section (message counts, input/cached/uncached/output/total tokens, final context usage, cost). Everything except the session identity (name/file/id) is scoped to that run only, so multiple benchmark runs can share one session without polluting each other's summaries.

Alongside the summary it also writes:

- `session-*.jsonl` — a copy of the pi session file (chat transcript plus all persisted stats: tool calls, llama-swap usage entries, the benchmark run marker). It is the single source of truth for the report — there is no separate results.json
- `report.html` — the chat rendered with pi's built-in session exporter (the same path as `/export-with-stats`, so ⚡ llama-swap per-request lines are visible), with a benchmark dashboard injected at the top: run header with outcome badge and links to all artifacts, stat cards (duration, tool calls, tokens, throughput, cache hit rate, draft acceptance, context usage — the context window comes from the run marker, captured from the model metadata when the run ends — plus vision and tools/skills profile), a per-tool breakdown with time-share bars and skills-used chips, a llama-swap engine panel, and a collapsible per-request table. All stats are computed from the session copy, scoped to the run's time window; all styling is scoped to the injected section so exporter theme changes can't collide

To (re)generate the HTML report — e.g. for older runs made before the report existed — use:

```
/benchmark-report [workDir]
```

Without an argument it prefers the current session's own benchmark run (read from its persisted run marker), falling back to the most recent run under `./benchmarks/`.

## context-size

Reports the current context usage of the active session.

### Features

- **`context_size` tool** — The agent can call it to find out how full the context is: used tokens, the active model's context window, usage percentage, and remaining free tokens. Useful when you ask "how much context is left?" or want the agent to self-check before long tasks
- **`/context-size` command** — Prints the same information as a notification, no LLM involved
- **Graceful degradation** — Reports "unknown" (with the context window) when usage is not yet available, e.g. right after compaction or before the first LLM response

### Output

```
Context usage: 45,231 / 200,000 tokens (22.6%)
Free: 154,769 tokens
```

## tokens-per-second

Shows the measured token generation speed of the currently running turn in the footer status bar, e.g.:

```
⚡ 34.2 tok/s
```

The rate is measured **locally from the token stream**, so it works with any provider — it does not wait for, or rely on, usage/timing metrics arriving from the engine (unlike the [llama-swap](#llama-swap-provider) stats, which need the server to emit them). Nothing is written to the session log; the number lives only in the status bar and disappears when the run settles.

### How it works

- **Counts streamed deltas** — every `text_delta`, `thinking_delta`, and `toolcall_delta` of the streaming assistant message contributes its characters, converted to approximate tokens with pi's own estimator constant (`chars / 3.5`)
- **Streams-only timing** — time accrues only while tokens are actually arriving (first delta → message end), so tool execution and other gaps do not drag the number down. Across a multi-message turn it aggregates: `total tokens / total streaming time`
- **Live updates** — refreshed on every delta plus a 500 ms timer, deduplicated so it does not spam re-renders. An 800 ms grace period hides the meaningless spike from the first couple of deltas
- **Stays visible while tools run** — the rate freezes at each message end and remains shown during tool execution, then clears when the agent has fully settled (`agent_settled`), so a stale value never lingers
- **Resets per turn** — cleared on `turn_start` and `session_start`; no-ops in print/JSON mode (`ctx.hasUI` guard)

### Notes

- The count is an *estimate* (`chars / 3.5`), so for CJK-heavy or code-heavy output the absolute number can drift ~10–20%; the trend and instantaneous speed are accurate. Swap the `estTokens()` helper for a real tokenizer if you need exact counts
- No commands, tools, or settings — it registers nothing but the status entry, and loads automatically with the package

## screenshot

Screen capture for the agent: it can see your screen and windows.

### Features

- **`screenshot` tool** — Captures the whole virtual desktop (all monitors combined), a single monitor, or a specific application window. Returns the image to the model (so it can actually look at the result) and saves the PNG to disk
- **`list_windows` tool** — Lists visible, capturable windows (title, pid, process, size) in z-order so the agent can pick a target
- **`/screenshot` command** — Manual capture without the LLM: `/screenshot [desktop|monitor <index>|window "<title>"] [savePath]`
- **Window capture that works** — Uses `PrintWindow` with `PW_RENDERFULLCONTENT`, so occluded windows and Chromium/Electron apps capture correctly; GPU-composited windows that ignore it fall back to a screen-region copy with a note in the result
- **DPI-correct** — Physical pixel dimensions on high-DPI displays; images are downscaled (default 1600 px wide) to keep model payloads small
- **Zero dependencies (Windows)** — Built on Windows PowerShell 5.1 + .NET `System.Drawing`, both shipped with Windows

### Usage examples

Ask the agent:

```
Take a screenshot of my desktop and tell me what's on screen
Screenshot the window titled "Visual Studio Code" and check for build errors
List my windows, then capture the one from the error dialog
```

Or capture manually:

```
/screenshot
/screenshot monitor 1
/screenshot window "Sparks" C:\shots\terminal.png
```

Windows is implemented; Linux support is planned (see [extension README](extensions/screenshot/README.md)).

## vision

Answers questions about image files with a vision model while keeping the image out of the conversation.

### The problem it solves

Every image that reaches the session (a screenshot tool result, `read` on a PNG, a browser automation capture) is embedded in the transcript and re-sent with every subsequent request. In long sessions — benchmarks that verify rendered pages, browser-driven testing — request bodies can grow past engine limits (TensorFold rejects bodies over 32 MB, and the limit is not configurable).

`analyze_image` breaks that coupling: the model passes a file path and a question, the tool runs a **separate, one-off model call** with the image, and only the text answer enters the conversation. The image never touches the transcript. For models that must use their own image modality, the [tensorfold](#tensorfold) extension's request-body guard trims the oldest images from the outgoing request automatically when TensorFold is the engine.

### Features

- **`analyze_image` tool** — `path` (or `paths` for multiple images, max 10) + `question` (+ optional `maxWidth`/`maxHeight`, defaults 1600×2000) → text answer. Images are resized with pi's built-in Photon pipeline (dimension and byte limits, cheapest of PNG/JPEG) before they are sent
- **Multi-image analysis** — pass several files in `paths` to analyze them together in one call (e.g. compare before/after screenshots); they are labelled "Image 1 of N", "Image 2 of N", ... so the model can attribute observations to the right image
- **Session model by default** — uses the model currently selected in the session when it accepts image input, so a benchmarked model judges its own output
- **Fallback judge model** — when the session model cannot see images (e.g. text-only coder models), configure a dedicated analysis model once and every run uses it:

```json
{
  "vision": {
    "analyzeModel": "gx10/qwen3-vl-8b"
  }
}
```

A fixed judge model also keeps comparisons consistent across benchmark runs.

- **Usage accounting** — the nested model call's token usage is reported on the tool result, so session totals stay accurate
- **Session toggle** — `/vision` (or `/vision on|off|toggle|status`) disables `analyze_image` for the current session, removing it from the model's active tool set and prompt. The change is session-scoped and not persisted: `/reload` or a new session restores the tool. `/benchmark --vision-tool` / `--vision-embedded` select the same tool for a benchmark run and record the resulting mode in the run's artifacts. Disabling the tool does not take away a model's native vision — a vision-capable model can still read image files directly

### Recommended benchmark setup

`/benchmark` restricts the session to pi's built-in tools and the `headless-browser` skill by default; `--vision-tool` adds `analyze_image` to that set (see [benchmark](#benchmark)).

Optionally combine the tool with pi's built-in `images.blockImages` setting, which replaces every image in the transcript with an "Image reading is disabled." placeholder before the request is sent. With both enabled, request bodies stay small by construction, while the agent can still inspect any image on demand:

```json
{
  "images": {
    "blockImages": true
  }
}
```

Set it in `.pi/settings.json` (project scope) so only benchmark workspaces are affected. Note that `blockImages` also blocks the model's own image input — use it when you want the model to see images *only* through `analyze_image`, and leave it off when a vision-capable model should be able to read screenshots natively. `/benchmark --vision-tool` already blocks native image input for its run, so `blockImages` is only needed to cover images that predate the run (or sessions that are not benchmarks).

### Usage examples

```
Analyze the screenshot at final/login-page.png — does the form render correctly? List any layout issues.
Use analyze_image on workspace/preview.png and tell me whether the chart axis labels overlap.
Compare final/before.png and final/after.png with analyze_image — what changed between the two renders?
```

### Trade-offs

- The model cannot refer back to the image in later turns — each check is a fresh call, so ask focused questions (answers are text, so they compact well)
- Each call costs tokens on the analysis model (reported in the tool result usage)

## tensorfold

Keeps outgoing requests under TensorFold's hard **32 MiB request-body limit** (enforced by the engine, not configurable). Images are re-sent with every request and pi counts each image as ~1200 tokens regardless of its byte size, so context-window based auto-compaction never reacts to image bytes — an image-heavy session can therefore die mid-task on `400 … request body exceeds the 32 MiB limit` with no way out. This extension guards the request in **bytes** instead of tokens.

- **Only where it is needed.** It reads the llama-swap usage records to learn which engine serves the current model and stays completely inert for every other engine. An actual rejection (`400 … request body exceeds`, or `413`) also proves the limit and turns the guard on for that engine.
- **Non-destructive pruning.** Before each request it estimates the body size (base64 image bytes dominate) and omits the **oldest images** until the body fits the budget — 28 MiB, i.e. 32 MiB minus 4 MiB headroom for the system prompt, tool declarations and JSON overhead. The transcript, `session-*.jsonl` and `report.html` keep every image; only the outgoing request is trimmed, and each omitted image leaves behind a placeholder telling the model to re-read the file if it needs it.
- **Sticky, cache-friendly cutoff.** Every image at or before a remembered timestamp stays omitted, so the request prefix does not change while new images are appended. The cutoff advances in batches (hysteresis): crossing the 28 MiB high watermark drops the body to about half the budget (the low watermark), then nothing changes until new images push it past the high watermark again — one prompt-cache-invalidating change per batch of images instead of one per image.
- **Recovery.** After a rejection the budget shrinks to 12 MiB, so the next request's cutoff advance drops enough images to fit with a wide margin (the session keeps the smaller budget), and the rejection is published on pi's event bus for other extensions to react to — the [benchmark](#benchmark) extension uses it to retry a run once, asking the model to continue from where it left off.
- **Observable.** Each prune step and each rejection is persisted as a session entry (one compact transcript line, expandable for engine and budget), the user is notified once per session when pruning first happens, and `/tensorfold status` reports engine, budget and session totals.

### Usage

```
/tensorfold               # status: engine, budget, images omitted this session
/tensorfold on|off|toggle # enable/disable for this session
/tensorfold reset         # forget the sticky cutoff and restart the guard
```

### Settings

```json
{ "tensorfold": { "bodyGuard": false } }
```

The guard is **on by default**. The setting (or `/tensorfold off`, which is session-scoped and restored by `/reload`) keeps it from ever trimming requests or reacting to rejections — handy when you want to see the server's own answer about an oversized body.

### Code layout

| File | Responsibility |
| --- | --- |
| `guard.ts` | pure byte estimation and sticky-cutoff pruning — no pi runtime, no UI |
| `engine.ts` | which engine is behind the current model (from the llama-swap usage records) |
| `contract.ts` | the public surface for other extensions: persisted guard events (`summarizeGuardEvents`) and the rejection signal on pi's event bus (`onBodyLimitRejected`) |
| `index.ts` | the handlers wiring the two to pi, plus `/tensorfold` and the transcript entries |

Other extensions never import the guard itself: [benchmark](#benchmark) reads the persisted events for its per-run numbers and subscribes to rejections to retry a run once. Both sides are covered by `tests/tensorfold-guard.test.mjs`, which drives the two extensions against a mock `ExtensionAPI` (`npm test`).

## headless-browser skill

A [skill](https://github.com/earendil-works/pi/blob/main/docs/skills.md) (in `skills/headless-browser/`) that lets the agent drive headless Chrome/Edge via `puppeteer-core` — no browser download, auto-detects an installed Chrome → Edge → chromium (override with `CHROME_PATH`).

### Tools

- **`scripts/shot.js <url|file>`** — screenshot a page (`--out`, `--width/--height`, `--full`, `--waitfor`, `--wait`), printing any page/console/network errors; WebGL works headless (SwiftShader)
- **`scripts/eval.js <url|file> --js "<expr>"`** — evaluate JS in the page (awaited, so async works) and print the JSON result; `--jsfile` for longer probes
- **`scripts/interact.js <url|file> --script actions.json`** — scripted UI flows from a JSON action list: `click`, `clickText`, `type`, `keys`, `scroll`, mouse drag, `eval`, `screenshot`, waits — with a final screenshot and error report

`scripts/lib.js` exposes `launch(opts)` and `watchErrors(page, bag)` for one-off custom scripts. See `skills/headless-browser/SKILL.md` for full usage.

> **Note:** `puppeteer-core` is declared in this package's `dependencies`, so `pi install` installs it at the package root; the scripts resolve it through the normal Node lookup. If you copy the skill directory somewhere else standalone, run `npm install` inside it.

## terminal-app-testing skill

A [skill](https://github.com/earendil-works/pi/blob/main/docs/skills.md) (in `skills/terminal-app-testing/`) for driving terminal applications instead of guessing at them, and for testing pi extensions.

**Any terminal app (Windows):**

- `scripts/launch-terminal.ps1 -Command "ls" -Shell powershell` starts a PowerShell/cmd/WSL/bash session in a new Windows Terminal tab or window, injects a unique title marker, waits until the window appears, and prints `<pid> <title>`
- `scripts/send-keys.ps1 -ProcessId <pid> -Keys "ls,{ENTER}"` sends comma-separated keystroke sequences with a delay between parts (`{ESC}`, `^u`, `{PGDN}`, …)
- screenshot the window with the `screenshot` tool by pid, then verify with `analyze_image`

That covers plain shells, SSH sessions, interactive CLIs, and full-screen TUIs (vim, htop, …).

**pi extensions:**

- **RPC drive** — `scripts/rpc-drive.mjs "/my-command args" -e ./extensions/my-extension.ts` runs the real session in RPC mode, waits until the command is registered (no startup race), then prints every `notify`, `setStatus`, `setWidget`, `entry_appended`, and dialog request it emits. Dialogs are answered automatically (`--dialog accept|cancel|value:<text>`, `--confirm yes|no`), so `ctx.ui.editor()` flows can be tested end to end. Exit code `0` means the command handled the prompt, `2` means it fell through to the agent (wrong or unregistered name)
- **Render harness** — `scripts/render-harness.mjs --module ./extensions/x.ts --export MyPopup --width 80 --rows 40 --keys "down,pageDown,end"` imports the extension's `.ts` directly (Node >= 22 type stripping) and renders a component with a fake TUI and plain theme, flagging any line wider than the viewport and printing `done()` calls. Widget string arrays are capped at 10 lines by pi; a scrollable `ctx.ui.custom()` overlay is not
- **Real TUI** — launch pi through `launch-terminal.ps1`, send keys with `send-keys.ps1`, screenshot. Needed for overlay compositing, focus, and mouse behavior

See `skills/terminal-app-testing/SKILL.md` for full usage and the Git Bash path-conversion caveat.

## Development

```bash
# Install dependencies
npm install

# Run a single extension locally without installing
pi -e ./extensions/llama-swap
pi -e ./extensions/handoff.ts
pi -e ./extensions/session-name.ts
pi -e ./extensions/benchmark.ts
pi -e ./extensions/context-size.ts
pi -e ./extensions/tokens-per-second.ts
pi -e ./extensions/screenshot
pi -e ./extensions/vision
pi -e ./extensions/tensorfold

# Run the tests (tensorfold guard + benchmark integration, mock ExtensionAPI)
npm test
```

## License

MIT
