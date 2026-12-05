/**
 * pi provider construction and registration for llama-swap servers.
 *
 * Each configured server becomes a pi provider whose requests flow through a
 * teed fetch (see ./sse) that taps the raw SSE stream for engine-specific
 * usage/timings telemetry. index.ts's manifest calls registerProviders() at
 * startup; this module has no side effects of its own.
 */

import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { ApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";

import { resolveServers, type SwapServer } from "./config";
import { debugLog } from "./log";
import { discoverModels } from "./models";
import { teedFetch } from "./sse";

/** Shared built-in openai-completions stream implementation, loaded once. */
let openaiProvider: ApiProvider | undefined;

function getOpenAiProvider(): ApiProvider {
  if (!openaiProvider) {
    const provider = getApiProvider("openai-completions");
    if (!provider) {
      throw new Error("openai-completions API provider not found in pi-ai registry");
    }
    openaiProvider = provider as ApiProvider;
  }
  return openaiProvider;
}

/**
 * Discover the models exposed by one llama-swap server and build the pi
 * provider config for it. Throws when the server is unreachable.
 */
export async function buildProvider(server: SwapServer): Promise<{ server: SwapServer; config: ProviderConfig }> {
  const openai = getOpenAiProvider();
  const models = await discoverModels(server.url);

  const config: ProviderConfig = {
    baseUrl: server.url,
    apiKey: "none", // llama-swap is a local service, no auth needed
    api: "openai-completions",
    models,
    streamSimple: (model, context, options) => {
      const baseFetch = options?.fetch ?? globalThis.fetch;
      return openai.streamSimple(model, context, { ...options, fetch: teedFetch(baseFetch) });
    },
  };
  return { server, config };
}

/** What the manifest needs after registration: which providers went live and where they point. */
export interface RegisteredProviders {
  /** Ids (server names) of the providers that were registered. */
  providerIds: Set<string>;
  /** Provider id → llama-swap server URL, for load-status checks. */
  serverUrls: Map<string, string>;
}

/**
 * Resolve the configured servers, discover their models, and register each
 * reachable one as a pi provider. Each server is discovered independently, so
 * one unreachable server does not prevent the others from being registered.
 *
 * Returns null when nothing was registered (no servers configured, or none
 * responded); the caller should then skip provider-dependent wiring.
 */
export async function registerProviders(
  pi: Pick<ExtensionAPI, "registerProvider">,
): Promise<RegisteredProviders | null> {
  const servers = resolveServers();
  if (servers.length === 0) {
    debugLog("[llama-swap] No servers configured (llamaSwap.servers in settings.json). Providers not registered.");
    return null;
  }

  const providerIds = new Set<string>();
  const serverUrls = new Map<string, string>();
  const results = await Promise.allSettled(servers.map((server) => buildProvider(server)));

  results.forEach((result, i) => {
    const server = servers[i];
    if (result.status === "fulfilled") {
      pi.registerProvider(server.providerId, result.value.config);
      providerIds.add(server.providerId);
      serverUrls.set(server.providerId, server.url);
      debugLog(
        `[llama-swap] Registered "${server.providerId}" (${result.value.config.models?.length ?? 0} models) from ${server.url}`,
      );
    } else {
      console.error(
        `[llama-swap] Failed to discover models from ${server.url}/models:`,
        result.reason instanceof Error ? result.reason.message : String(result.reason),
      );
    }
  });

  if (providerIds.size === 0) {
    console.error("[llama-swap] No servers responded. Providers will not be available. Is llama-swap running?");
    return null;
  }

  return { providerIds, serverUrls };
}
