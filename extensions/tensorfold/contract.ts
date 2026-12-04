/**
 * The tensorfold extension's public surface for other extensions.
 *
 * The request-body guard runs where requests are built (this extension), but
 * its results belong to whoever needs them: the benchmark extension reports
 * per-run numbers in `summary.md` / `report.html`, and a future stats view
 * could chart them. Nothing crosses the boundary through guard internals -
 * only through this file:
 *
 * - **Stats** travel through the session file, one small custom entry per
 *   guard event (the same mechanism the llama-swap usage records use), read
 *   back with `collectGuardEvents()` / `summarizeGuardEvents()`. Being
 *   persisted, they survive `/reload`, session resume, and the session copy
 *   the report is generated from.
 * - **The rejection signal** travels on pi's extension event bus, so an
 *   extension that wants to react to a rejected body (benchmark retries its
 *   run once) can subscribe without knowing anything about TensorFold.
 *
 * Import from this module only; `./guard.ts` and `./index.ts` are internal.
 */

import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";

/** `customType` of the session entries this extension appends. */
export const GUARD_ENTRY_TYPE = "tensorfold-body-guard";

/** What happened: the cutoff advanced, or the server rejected the body. */
export type GuardEventKind = "prune" | "rejected";

/** One guard event, persisted as a custom session entry. */
export interface GuardEventRecord {
	/** `"prune"` = the sticky cutoff advanced, `"rejected"` = the server refused the body. */
	kind: GuardEventKind;
	/** Images newly omitted from the request by this event (0 for a rejection). */
	droppedImages: number;
	/** Size of the sticky omitted set after this event. */
	omittedImages: number;
	/** Requests affected by this event (always 1). */
	requests: number;
	/** Effective budget in force after this event, in bytes. */
	budgetBytes: number;
	/** Engine that enforced the limit. */
	engine?: string;
}

/** Guard activity over a set of entries (a whole session, or one run). */
export interface GuardSummary {
	/** Unique images omitted from requests. */
	prunedImages: number;
	/** Batch prune steps (cutoff advances). */
	pruneEvents: number;
	/** Requests the server rejected for body size. */
	rejections: number;
	/** Size of the sticky omitted set after the last event. */
	omittedImages: number;
	/** Smallest budget that was in force (the tightest limit reached). */
	budgetBytes?: number;
}

/** Append one guard event to the session. */
export function recordGuardEvent(pi: Pick<ExtensionAPI, "appendEntry">, record: GuardEventRecord): void {
	pi.appendEntry(GUARD_ENTRY_TYPE, record);
}

/** Guard events persisted in the session, optionally only those at/after `sinceMs`. */
export function collectGuardEvents(entries: SessionEntry[], sinceMs?: number): GuardEventRecord[] {
	const out: GuardEventRecord[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== GUARD_ENTRY_TYPE) continue;
		if (sinceMs != null) {
			const at = Date.parse(entry.timestamp);
			if (Number.isFinite(at) && at < sinceMs) continue;
		}
		const record = entry.data as GuardEventRecord | undefined;
		if (record && typeof record.kind === "string") out.push(record);
	}
	return out;
}

/** Aggregate guard activity - what a summary or a report line needs. */
export function summarizeGuardEvents(entries: SessionEntry[], sinceMs?: number): GuardSummary {
	const summary: GuardSummary = { prunedImages: 0, pruneEvents: 0, rejections: 0, omittedImages: 0 };
	for (const record of collectGuardEvents(entries, sinceMs)) {
		if (record.kind === "prune") {
			summary.prunedImages += Math.max(0, record.droppedImages ?? 0);
			summary.pruneEvents += 1;
		} else if (record.kind === "rejected") {
			summary.rejections += 1;
		}
		summary.omittedImages = Math.max(summary.omittedImages, record.omittedImages ?? 0);
		if (record.budgetBytes > 0) {
			summary.budgetBytes = summary.budgetBytes
				? Math.min(summary.budgetBytes, record.budgetBytes)
				: record.budgetBytes;
		}
	}
	return summary;
}

/** Event-bus channel announced when the server rejects a request body as too large. */
export const BODY_LIMIT_REJECTED_CHANNEL = "tensorfold:body-limit-rejected";

/** Payload of {@link BODY_LIMIT_REJECTED_CHANNEL}. */
export interface BodyLimitRejected {
	/** When the rejection was seen (ms since epoch). */
	at: number;
	/** Budget the guard shrank to in response, in bytes. */
	budgetBytes: number;
	/** Prompt to send so the model continues the task with a trimmed context. */
	prompt: string;
}

/** Announce a rejected request body (publisher side; called by ./index.ts). */
export function emitBodyLimitRejected(pi: Pick<ExtensionAPI, "events">, event: BodyLimitRejected): void {
	pi.events.emit(BODY_LIMIT_REJECTED_CHANNEL, event);
}

/**
 * Subscribe to rejections (consumer side). The event bus is untyped, so the
 * payload shape is validated here and subscribers get a typed object. Returns
 * the unsubscribe function.
 */
export function onBodyLimitRejected(
	pi: Pick<ExtensionAPI, "events">,
	handler: (event: BodyLimitRejected) => void,
): () => void {
	return pi.events.on(BODY_LIMIT_REJECTED_CHANNEL, (data) => {
		const event = data as Partial<BodyLimitRejected> | null;
		if (!event || typeof event.at !== "number" || typeof event.prompt !== "string") return;
		handler({ at: event.at, budgetBytes: event.budgetBytes ?? 0, prompt: event.prompt });
	});
}
