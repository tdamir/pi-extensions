/**
 * Usage/telemetry capture wiring for llama-swap.
 *
 * Owns everything that turns the SSE telemetry tapped in `sse.ts` into
 * persisted session data and visible status:
 *
 *   - the `turn_end` handler that waits for the captured telemetry of the
 *     just-finished assistant message and appends it as a
 *     `llama-swap-usage` entry in the session record,
 *   - the footer status showing the detected engine (llama.cpp, vLLM,
 *     tensorfold, OpenAI) and its `system_fingerprint`,
 *   - the `llama-swap-usage` entry renderer (collapsed summary line,
 *     expanded engine diagnostics + raw record).
 *
 * index.ts's manifest calls registerUsageCapture() at startup; this module
 * has no side effects of its own.
 *
 * Persistence uses turn_end (not message_end) so the custom entry is
 * appended AFTER the assistant message entry is already persisted, keeping
 * the record attached directly below its message in the session file.
 *
 * The engine is a property of the server/model, not of a single turn, so
 * once detected it stays in the footer (unlike the tok/s rate). The status
 * key sorts before `tokens-per-sec`, so the engine shows up left of the
 * tok/s rate from tokens-per-second. The fingerprint is shown next to it
 * when the engine reports one (llama.cpp: build info like `b6000-6b4a3f0`,
 * vLLM: `vllm-<version>-<hash>`); it can change mid-session (server
 * restart/upgrade), so it is part of the key. The status stays for the rest
 * of the session and refreshes if the fingerprint changes, e.g. after a
 * server upgrade or swap.
 */

import { Box, Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { forgetCapture, waitForCapture } from "./capture";
import { pickEngine } from "./engines";
import { formatDiagnosticsLines, formatUsageSummary } from "./format";
import type { LlamaSwapUsageRecord } from "./types";

/**
 * Footer status key for the detected engine. Sorts before
 * `tokens-per-sec`, so the engine shows up left of the tok/s rate.
 */
const ENGINE_STATUS_KEY = "engine";

/** Custom entry type under which captured telemetry is persisted. */
export const USAGE_ENTRY_TYPE = "llama-swap-usage";

/**
 * Register the usage/telemetry wiring. `providerIds` holds the ids (server
 * names) of the registered llama-swap providers; records are only captured
 * for messages served by those.
 */
export function registerUsageCapture(pi: ExtensionAPI, providerIds: Set<string>): void {
  let lastEngineStatus: string | undefined;

  const clearEngineStatus = (ctx: ExtensionContext): void => {
    lastEngineStatus = undefined;
    ctx.ui.setStatus(ENGINE_STATUS_KEY, undefined);
  };

  pi.on("session_start", (_event, ctx) => clearEngineStatus(ctx));
  pi.on("session_shutdown", (_event, ctx) => clearEngineStatus(ctx));

  // Persist captured usage/timings into the session record, correlated via
  // the chat completion id that pi stores as `responseId` on the message.
  pi.on("turn_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (!providerIds.has(message.provider)) return;
    if (!message.responseId) return;

    const record = await waitForCapture(message.responseId);
    forgetCapture(message.responseId);
    if (!record) return;

    record.server = message.provider;
    pi.appendEntry(USAGE_ENTRY_TYPE, record);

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

  pi.registerEntryRenderer(USAGE_ENTRY_TYPE, (entry, { expanded }, theme) => {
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