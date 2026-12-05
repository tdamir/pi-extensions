/**
 * Llama-Swap Provider Extension
 *
 * This file is the registration manifest: the single place where the wiring
 * into pi (`pi.register*`, `pi.on`) is kicked off. Feature modules export
 * plain definitions or registration functions (commands, provider
 * registration, handlers) with no side effects of their own.
 *
 * Registers llama-swap as an OpenAI-compatible provider. Dynamically
 * discovers models from the llama-swap API at startup. The metrics/usage
 * wiring (capturing the raw SSE telemetry dropped by the built-in parser and
 * storing it as `llama-swap-usage` custom entries, plus the detected-engine
 * footer status) lives in usage-capture.ts.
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
 *   usage-capture.ts — telemetry persistence (turn_end → session entry),
 *                      engine footer status, usage entry renderer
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

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { exportWithStatsCommand } from "./commands/export-with-stats";
import { llamaSwapUrlCommand } from "./commands/llama-swap-url";
import { hideStatsPanel, swapStatsCommand } from "./commands/swap-stats";
import { registerModelStatus } from "./model-status";
import { registerProviders } from "./providers";
import { registerUsageCapture } from "./usage-capture";

export default async function (pi: ExtensionAPI) {
  // ── Commands ────────────────────────────────────────────────────────────
  const commands = [llamaSwapUrlCommand, swapStatsCommand, exportWithStatsCommand];
  for (const command of commands) {
    pi.registerCommand(command.name, command);
  }

  // ── Event handlers ──────────────────────────────────────────────────────
  // Hide the /swap-stats panel when the session shuts down. The engine
  // footer status is cleared by the usage-capture wiring itself.
  pi.on("session_shutdown", (_event, ctx) => {
    hideStatsPanel(ctx.ui);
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

  // ── Usage/telemetry capture ───────────────────────────────────────────
  // turn_end capture → `llama-swap-usage` entry, engine footer status, and
  // the usage entry renderer; the wiring lives in usage-capture.ts.
  registerUsageCapture(pi, providerIds);
}
