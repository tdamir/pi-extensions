/**
 * Llama-Swap Provider Extension
 *
 * This file is the registration manifest: the single place where the wiring
 * into pi (`pi.register*`, `pi.on`) is kicked off. Feature modules export
 * plain definitions or registration functions (commands, provider
 * registration, handlers) with no side effects of their own.
 *
 * Registers llama-swap as an OpenAI-compatible provider. Dynamically
 * discovers models from the llama-swap API at startup. Captures the raw SSE
 * telemetry dropped by the built-in parser — llama.cpp's `usage` and
 * `timings`, vLLM's `usage` and `metrics`, and tensorfold's
 * `tensorfold`/`speculative`/`exact_mode` diagnostics — and stores them as
 * `llama-swap-usage` custom entries in the session record.
 *
 * The detected engine (llama.cpp, vLLM, tensorfold, OpenAI) is shown in the
 * footer status line once it has been recognized, together with the response's
 * `system_fingerprint` when the engine reports one (llama.cpp: build info like
 * `b6000-6b4a3f0`, vLLM: `vllm-<version>-<hash>`). The status stays there for
 * the rest of the session (left of the tok/s rate from tokens-per-second) and
 * refreshes if the fingerprint changes, e.g. after a server upgrade or swap.
 *
 * The active model's load state on its llama-swap server is shown on the
 * same status line as a colored dot (green = loaded, yellow = loading,
 * red = unloaded) before `(provider) model-id • thinking-level`, mirroring
 * the built-in footer. It is checked on
 * model change, thinking level change, and at session start (one `/models`
 * fetch per check, no live subscription), so on-demand loads and TTL unloads
 * only show up at the next check.
 *
 * /swap-stats toggles a panel with aggregate stats (token throughput, rates,
 * draft acceptance) computed from the llama-swap-usage entries in the
 * session log, so it works across reloads and resumed sessions.
 *
 * Servers are configured in settings.json under `llamaSwap.servers`; each
 * entry is registered as a provider named after the server:
 *   - `servers.gx10: "http://gx10.local:9292"` → provider `gx10`
 * If no servers are configured, no provider is registered.
 *
 * Commands:
 *   /llama-swap-url     — manage the configured servers
 *   /swap-stats         — toggle the stats panel (compact | full)
 *   /export-with-stats  — HTML export including llama-swap-usage entries
 *
 * Module layout:
 *   index.ts                      — registration manifest (this file)
 *   commands/                     — one file per command (definitions only)
 *     types.ts                      — shared CommandDefinition type
 *     llama-swap-url.ts             — /llama-swap-url
 *     swap-stats.ts                 — /swap-stats
 *     export-with-stats.ts          — /export-with-stats
 *   config.ts       — settings.json servers read/write
 *   providers.ts    — provider discovery + registration (teed fetch hookup)
 *   models.ts       — /models discovery, model mapping, load status fetch
 *   model-status.ts — footer status showing the active model's load state
 *   sse.ts          — SSE tee + raw telemetry tap
 *   capture.ts      — response-id → telemetry record registry
 *   engines/        — one metric parser per engine (llama.cpp, vLLM, tensorfold)
 *   format.ts       — summary/breakdown formatting
 *   stats.ts        — aggregation + report builders (shared with benchmark)
 *   export.ts       — HTML exporter loading + session-entry rewriting
 *   types.ts        — raw telemetry shapes
 *
 * Usage:
 *   pi -e ./llama-swap
 *
 * Or place in ~/.pi/agent/extensions/ for auto-discovery (hot-reloads on /reload).
 */

import { Box, Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { forgetCapture, waitForCapture } from "./capture";
import { exportWithStatsCommand } from "./commands/export-with-stats";
import { llamaSwapUrlCommand } from "./commands/llama-swap-url";
import { hideStatsPanel, swapStatsCommand } from "./commands/swap-stats";
import { pickEngine } from "./engines";
import { formatDiagnosticsLines, formatUsageSummary } from "./format";
import { registerModelStatus } from "./model-status";
import { registerProviders } from "./providers";
import type { LlamaSwapUsageRecord } from "./types";

export default async function (pi: ExtensionAPI) {
  // ── Commands ────────────────────────────────────────────────────────────
  const commands = [llamaSwapUrlCommand, swapStatsCommand, exportWithStatsCommand];
  for (const command of commands) {
    pi.registerCommand(command.name, command);
  }

  // ── Event handlers ──────────────────────────────────────────────────────
  // Footer status key for the detected engine. Sorts before
  // `tokens-per-sec`, so the engine shows up left of the tok/s rate.
  const ENGINE_STATUS_KEY = "engine";
  let lastEngineStatus: string | undefined;

  pi.on("session_start", (_event, ctx) => {
    lastEngineStatus = undefined;
    ctx.ui.setStatus(ENGINE_STATUS_KEY, undefined);
  });

  // Hide the /swap-stats panel and the engine status when the session shuts
  // down.
  pi.on("session_shutdown", (_event, ctx) => {
    hideStatsPanel(ctx.ui);
    lastEngineStatus = undefined;
    ctx.ui.setStatus(ENGINE_STATUS_KEY, undefined);
  });

  // ── Providers ───────────────────────────────────────────────────────────
  // Discovery + registration live in providers.ts; bail out when nothing
  // could be registered so the provider-dependent wiring below is skipped.
  const registered = await registerProviders(pi);
  if (!registered) return;
  const { providerIds, serverUrls } = registered;

  // ── Model load status ──────────────────────────────────────────────────
  // Green/yellow/red footer dot for the active model's load state; the
  // wiring lives in model-status.ts.
  registerModelStatus(pi, serverUrls);

  // Persist captured usage/timings into the session record, correlated via
  // the chat completion id that pi stores as `responseId` on the message.
  // Uses turn_end (not message_end) so the custom entry is appended AFTER
  // the assistant message entry is already persisted, keeping the record
  // attached directly below its message in the session file.
  pi.on("turn_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (!providerIds.has(message.provider)) return;
    if (!message.responseId) return;

    const record = await waitForCapture(message.responseId);
    forgetCapture(message.responseId);
    if (!record) return;

    record.server = message.provider;
    pi.appendEntry("llama-swap-usage", record);

    // The engine is a property of the server/model, not of a single turn, so
    // once detected it stays in the footer (unlike the tok/s rate). The
    // fingerprint is shown next to it when the engine reports one; it can
    // change mid-session (server restart/upgrade), so it is part of the key.
    const engine = pickEngine(record);
    if (engine) {
      const fingerprint = record.systemFingerprint;
      const status = fingerprint
        ? `${ctx.ui.theme.fg("muted", engine.label)} (${ctx.ui.theme.fg("dim", fingerprint)})`
        : ctx.ui.theme.fg("muted", engine.label);
      if (status !== lastEngineStatus) {
        lastEngineStatus = status;
        ctx.ui.setStatus(ENGINE_STATUS_KEY, status);
      }
    }
  });

  // ── Entry renderers ─────────────────────────────────────────────────────
  pi.registerEntryRenderer("llama-swap-usage", (entry, { expanded }, theme) => {
    const record = entry.data as LlamaSwapUsageRecord | undefined;
    if (!record) return undefined;

    const box = new Box(0, 0);
    const serverTag = record.server ? ` [${record.server}]` : "";
    box.addChild(new Text(theme.fg("dim", `\u26A1 llama-swap${serverTag} ${formatUsageSummary(record)}`)));
    if (expanded) {
      for (const line of formatDiagnosticsLines(record)) {
        box.addChild(new Text(theme.fg("dim", line)));
      }
      box.addChild(new Text(theme.fg("dim", JSON.stringify(record, null, 2))));
    }
    return box;
  });
}
