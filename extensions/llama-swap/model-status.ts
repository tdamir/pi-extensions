/**
 * Active model load status footer for llama-swap.
 *
 * Shows a green/yellow/red dot (green = loaded, yellow = loading, red =
 * unloaded) for the active model's load state on its llama-swap server
 * before `(provider) model-id • thinking-level`, mirroring the built-in
 * footer. The status key sorts between `engine` and `tokens-per-sec` on the
 * status line.
 *
 * index.ts's manifest calls registerModelStatus() at startup; this module
 * has no side effects of its own.
 *
 * The state is checked on model change, thinking level change, and at
 * session start (ctx.model is already updated when model_select fires),
 * one `/models` fetch per check, no live subscription — so on-demand loads
 * and TTL unloads only show up at the next check.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { fetchModelStatus } from "./models";

/** Footer status key for the model load dot. */
const MODEL_STATUS_KEY = "model-load";

/**
 * Register the model load status footer. `serverUrls` maps provider ids to
 * their llama-swap server base URLs.
 */
export function registerModelStatus(pi: ExtensionAPI, serverUrls: Map<string, string>): void {
  let lastLoadStatus: string | undefined;
  // Guards against out-of-order fetches when models are switched quickly.
  let loadStatusToken = 0;

  const formatLoadState = (
    ctx: ExtensionContext,
    model: ExtensionContext["model"],
    state: string | undefined,
  ): string | undefined => {
    // A single colored dot: green = loaded, yellow = loading, red = unloaded.
    const theme = ctx.ui.theme;
    let dot: string;
    switch (state) {
      case "loaded":
        dot = theme.fg("success", "●");
        break;
      case "loading":
        dot = theme.fg("warning", "●");
        break;
      case "unloaded":
        dot = theme.fg("error", "●");
        break;
      default:
        // Unknown state from a newer llama-swap: muted dot + raw value. No
        // state (model not listed, fetch error): hide the status.
        if (state === undefined) return undefined;
        dot = `${theme.fg("muted", "●")} ${theme.fg("muted", state)}`;
    }
    if (!model) return dot;
    // Mirror the built-in stats line: `(provider) model-id • thinking-level`.
    // The level is omitted for non-reasoning models and spelled out when
    // off, like the footer does.
    let head = `(${model.provider}) ${model.id}`;
    if (model.reasoning) {
      const level = ctx.thinkingLevel || "off";
      head += level === "off" ? " • thinking off" : ` • ${level}`;
    }
    return `${dot} ${theme.fg("dim", head)}`;
  };

  const applyLoadStatus = (
    ctx: ExtensionContext,
    model: ExtensionContext["model"],
    state: string | undefined,
  ): void => {
    const status = formatLoadState(ctx, model, state);
    if (status === lastLoadStatus) return;
    lastLoadStatus = status;
    ctx.ui.setStatus(MODEL_STATUS_KEY, status);
  };

  const refreshModelLoadStatus = async (ctx: ExtensionContext): Promise<void> => {
    const token = ++loadStatusToken;
    const model = ctx.model;
    const url = model ? serverUrls.get(model.provider) : undefined;
    let state: string | undefined;
    if (model && url) {
      try {
        state = await fetchModelStatus(url, model.id);
      } catch {
        state = undefined;
      }
    }
    if (token !== loadStatusToken) return; // superseded by a newer switch
    applyLoadStatus(ctx, model, state);
  };

  pi.on("session_start", (_event, ctx) => {
    lastLoadStatus = undefined;
    void refreshModelLoadStatus(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    lastLoadStatus = undefined;
    ctx.ui.setStatus(MODEL_STATUS_KEY, undefined);
  });

  pi.on("model_select", (_event, ctx) => refreshModelLoadStatus(ctx));

  // A thinking level change can move the request to a different server-side
  // instance, so re-check the load state. When /model also switches the
  // model, model_select fires after this and its (later) check wins.
  pi.on("thinking_level_select", (_event, ctx) => refreshModelLoadStatus(ctx));
}