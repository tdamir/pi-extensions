/**
 * TensorFold extension - keep requests under TensorFold's hard request-body limit.
 *
 * TensorFold (fronted by llama-swap) rejects request bodies above 32 MiB, and
 * the limit is not configurable. Images are re-sent with every request, and pi
 * counts each image as ~1200 tokens regardless of its byte size, so pi's
 * context-window based auto-compaction never reacts to image bytes. An
 * image-heavy session can therefore hit the wall mid-task with no way out.
 *
 * This extension guards the request in bytes instead of tokens. Before a
 * request goes out it estimates the body size and omits the **oldest images**
 * from the request until it fits the budget (32 MiB minus headroom). Omitting
 * is non-destructive: the transcript, the session file and any report keep
 * every image - only the outgoing request is trimmed, and each omitted image
 * leaves behind a placeholder telling the model to re-read the file if it
 * needs it.
 *
 * The omitted set is sticky, which keeps the provider's prompt cache useful: a
 * cutoff timestamp is remembered, so the same images stay omitted on later
 * requests and new images are only appended after it - the request prefix does
 * not change. The cutoff advances in batches (hysteresis): crossing the high
 * watermark drops the body to about half the budget, then nothing changes
 * until new images push it past the high watermark again. A cache-invalidating
 * change therefore happens once per batch of images, not once per image.
 *
 * Scope: the guard only acts when the engine serving the current model is
 * TensorFold - detected from the llama-swap usage records (./engine.ts), or
 * proven by an actual 400/413 rejection. Anywhere else it is inert. When the
 * server does reject a body, the budget shrinks (12 MiB) so the next request
 * omits enough images to fit with margin, and the rejection is published for
 * other extensions to react to (the benchmark extension retries its run once).
 *
 * Settings:
 * - `tensorfold.bodyGuard` (boolean, default true) - disable to keep the
 *   extension from ever trimming requests, e.g. to debug what the server
 *   itself says about an oversized body:
 *   `{ "tensorfold": { "bodyGuard": false } }`
 *
 * Command:
 * - `/tensorfold` (or `/tensorfold status`) - engine, budget, and what has
 *   been omitted this session
 * - `/tensorfold on|off|toggle` - session-scoped enable (settings default
 *   restored on `/reload` or a new session)
 * - `/tensorfold reset` - forget the sticky cutoff and restart the guard
 *
 * Layout:
 * - `./guard.ts`    - pure byte estimation and pruning math, no runtime
 * - `./engine.ts`   - which engine is behind the current model
 * - `./contract.ts` - what other extensions may read (persisted guard events,
 *                     the rejection signal on pi's event bus)
 * - `./index.ts`    - this file: the handlers that wire the two together
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
	BODY_GUARD_HEADROOM_BYTES,
	BODY_GUARD_RETRY_BUDGET_BYTES,
	BODY_LIMIT_ERROR_RE,
	BODY_LIMIT_RECOVERY_PROMPT,
	type BodyGuardState,
	createBodyGuardState,
	estimateBodyBytes,
	pruneImagesForBudget,
	resetBodyGuardState,
	TENSORFOLD_BODY_LIMIT_BYTES,
} from "./guard";
import { detectEngine, enforcesBodyLimit, TENSORFOLD_ENGINE_ID } from "./engine";
import {
	emitBodyLimitRejected,
	GUARD_ENTRY_TYPE,
	type GuardEventRecord,
	recordGuardEvent,
	summarizeGuardEvents,
} from "./contract";

/** A 400 body-limit error surfaces twice (failed response + assistant error message). */
const REJECTION_DEDUPE_MS = 5000;

/** Bytes -> MiB with one decimal, for anything the user reads. */
function mib(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** `tensorfold.bodyGuard` from settings.json - the guard is on unless told otherwise. */
function enabledBySettings(pi: ExtensionAPI): boolean {
	const settings = pi.getSettings() as Record<string, unknown> | undefined;
	const tensorfold = settings?.tensorfold as Record<string, unknown> | undefined;
	return typeof tensorfold?.bodyGuard === "boolean" ? tensorfold.bodyGuard : true;
}

export default function tensorfoldExtension(pi: ExtensionAPI) {
	/**
	 * Session-scoped guard state. `engine` is the engine that served the most
	 * recent request for the current model; the guard only trims requests while
	 * that engine enforces a body limit.
	 */
	const guard: BodyGuardState = createBodyGuardState();

	/** `/tensorfold on|off` for this session; undefined = follow settings.json. */
	let enabledOverride: boolean | undefined;
	/** Last rejection seen, to count one rejection per failed request. */
	let lastRejectionMs = 0;

	const enabled = (): boolean => enabledOverride ?? enabledBySettings(pi);

	// One compact line per guard event in the transcript (rare: prune batches
	// and rejections only), expandable for the details.
	pi.registerEntryRenderer(GUARD_ENTRY_TYPE, (entry, { expanded }, theme) => {
		const record = entry.data as GuardEventRecord | undefined;
		if (!record) return undefined;
		const box = new Box(0, 0);
		const head =
			record.kind === "rejected"
				? `\u26d4 tensorfold: request body rejected, budget -> ${mib(record.budgetBytes)}`
				: `\u26e8 tensorfold guard: ${record.droppedImages} image(s) omitted (${record.omittedImages} total)`;
		box.addChild(new Text(theme.fg("warning", head)));
		if (expanded) {
			box.addChild(new Text(theme.fg("dim", `engine: ${record.engine ?? "unknown"}`)));
			box.addChild(new Text(theme.fg("dim", `budget: ${mib(record.budgetBytes)} of ${mib(TENSORFOLD_BODY_LIMIT_BYTES)} limit`)));
		}
		return box;
	});

	// A body-limit rejection (TensorFold returns 400, which pi does not retry)
	// proves the limit even when the usage records do not reveal the engine yet.
	// Shrink the budget so the next request's cutoff advance omits enough images
	// to fit, and tell whoever is listening (benchmark retries its run once).
	function handleRejection(ctx: ExtensionContext): void {
		// With the guard off the user wants to see the server's own answer, and a
		// retry would just be rejected again - stay out of it entirely.
		if (!enabled()) return;
		guard.engine = TENSORFOLD_ENGINE_ID;
		guard.budgetBytes = Math.min(guard.budgetBytes, BODY_GUARD_RETRY_BUDGET_BYTES);
		const at = Date.now();
		// The same failed request surfaces twice: the provider response and the
		// assistant error message built from it. Record it once.
		if (at - lastRejectionMs < REJECTION_DEDUPE_MS) return;
		lastRejectionMs = at;
		guard.rejections += 1;
		recordGuardEvent(pi, {
			kind: "rejected",
			droppedImages: 0,
			omittedImages: guard.prunedImages,
			requests: 1,
			budgetBytes: guard.budgetBytes,
			engine: guard.engine,
		});
		emitBodyLimitRejected(pi, { at, budgetBytes: guard.budgetBytes, prompt: BODY_LIMIT_RECOVERY_PROMPT });
		ctx.ui.notify(
			`TensorFold rejected the request body as too large. Older images are now omitted from requests and the budget is ${mib(guard.budgetBytes)}.`,
			"warning",
		);
	}

	// Trim the outgoing request when the engine enforcing this limit would
	// reject it. The transcript keeps every image - only the request changes.
	pi.on("context", async (event, ctx) => {
		if (!enabled()) return;
		if (!ctx.model?.input?.includes("image")) return; // images are not sent anyway
		const detected = detectEngine(ctx.sessionManager.getEntries(), ctx.model?.id);
		// Keep a previously forced engine when detection has nothing to go on
		// (a body-limit rejection proves the limit even without usage records).
		if (detected) guard.engine = detected;
		if (!enforcesBodyLimit(guard.engine)) return;

		const pruned = pruneImagesForBudget(event.messages, guard.budgetBytes, guard.pruneBeforeMs);
		if (!pruned) return;

		// Remember the cutoff so the same images stay omitted on later requests.
		guard.pruneBeforeMs = pruned.pruneBeforeMs;
		if (pruned.newlyDropped > 0) {
			guard.prunedImages += pruned.newlyDropped;
			guard.pruneEvents += 1;
			recordGuardEvent(pi, {
				kind: "prune",
				droppedImages: pruned.newlyDropped,
				omittedImages: pruned.dropped,
				requests: 1,
				budgetBytes: guard.budgetBytes,
				engine: guard.engine,
			});
			if (!guard.notified) {
				guard.notified = true;
				ctx.ui.notify(
					`TensorFold request-body guard: ${pruned.dropped} older image(s) omitted from requests to stay under the ${mib(TENSORFOLD_BODY_LIMIT_BYTES)} limit (they remain in the transcript; the omitted set stays fixed until the body grows again).`,
					"warning",
				);
			}
		}
		return { messages: pruned.messages };
	});

	// Detect the rejection from the assistant error message (400 + limit text).
	pi.on("message_end", async (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "error") return;
		if (!message.errorMessage || !BODY_LIMIT_ERROR_RE.test(message.errorMessage)) return;
		handleRejection(ctx);
	});

	// A 413 is also a body-limit rejection (some gateways use it instead of 400).
	pi.on("after_provider_response", async (event, ctx) => {
		if (event.status !== 413) return;
		handleRejection(ctx);
	});

	// A different model may be served by a different engine; re-detect on the
	// next request instead of keeping the previous model's engine.
	pi.on("model_select", async () => {
		guard.engine = undefined;
	});

	// The guard is session-scoped: a new/resumed session starts from the
	// settings default with a fresh budget and no sticky cutoff.
	pi.on("session_start", async () => {
		resetBodyGuardState(guard);
		enabledOverride = undefined;
		lastRejectionMs = 0;
	});

	pi.registerCommand("tensorfold", {
		description:
			"Request-body guard status and control: /tensorfold [status|on|off|toggle|reset] - keeps requests under TensorFold's 32 MiB body limit by omitting the oldest images from the request (the transcript keeps them)",
		getArgumentCompletions: (prefix) => {
			const options = [
				{ value: "status", label: "status", description: "Show engine, budget and what has been omitted" },
				{ value: "on", label: "on", description: "Enable the guard for this session" },
				{ value: "off", label: "off", description: "Disable the guard for this session" },
				{ value: "toggle", label: "toggle", description: "Flip the guard for this session" },
				{ value: "reset", label: "reset", description: "Forget the sticky cutoff and restart the guard" },
			];
			const matching = options.filter((o) => o.value.startsWith((prefix ?? "").trim().toLowerCase()));
			return matching.length > 0 ? matching : null;
		},
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim().toLowerCase();
			if (sub === "on" || sub === "off" || sub === "toggle") {
				enabledOverride = sub === "toggle" ? !enabled() : sub === "on";
				ctx.ui.notify(
					`TensorFold request-body guard ${enabledOverride ? "enabled" : "disabled"} for this session${
						enabledBySettings(pi) ? "" : " (settings.json has it off by default)"
					}`,
					"info",
				);
				return;
			}
			if (sub === "reset") {
				resetBodyGuardState(guard);
				lastRejectionMs = 0;
				ctx.ui.notify("TensorFold request-body guard reset (no images omitted, sticky cutoff cleared)", "info");
				return;
			}

			const entries = ctx.sessionManager.getEntries();
			const total = summarizeGuardEvents(entries);
			const engine = guard.engine ?? detectEngine(entries, ctx.model?.id);
			const imagesSent = ctx.model?.input?.includes("image") === true;
			const transcript: AgentMessage[] = [];
			for (const entry of entries) if (entry.type === "message") transcript.push(entry.message);
			const estimated = estimateBodyBytes(transcript);
			const lines = [
				`Request-body guard: ${enabled() ? "on" : "off"}${enabledOverride === undefined ? " (settings default)" : " (session override)"}`,
				`Engine: ${engine ?? "unknown"}${enforcesBodyLimit(engine) ? "" : " - guard inactive (only TensorFold enforces a request-body limit)"}`,
				`Budget: ${mib(guard.budgetBytes)} of ${mib(TENSORFOLD_BODY_LIMIT_BYTES)} limit (${mib(BODY_GUARD_HEADROOM_BYTES)} headroom)`,
				`Model accepts images: ${imagesSent ? "yes" : "no - nothing to trim"}`,
				total.prunedImages > 0 || total.rejections > 0
					? `This session: ${total.prunedImages} image(s) omitted in ${total.pruneEvents} prune step(s), ${total.rejections} rejected body(ies)` +
						(total.budgetBytes ? ` (tightest budget ${mib(total.budgetBytes)})` : "")
					: "This session: nothing omitted yet",
				`Estimated request body now: ${mib(estimated)} (text + image bytes in the transcript)`,
			];
			if (guard.pruneBeforeMs >= 0) {
				lines.push(`Sticky cutoff: images up to ${new Date(guard.pruneBeforeMs).toISOString()} stay omitted`);
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
