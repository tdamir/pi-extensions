/**
 * Engine detection - which server actually served the current model.
 *
 * The guard must act on engines that enforce a request-body limit and stay out
 * of the way everywhere else, so it needs the engine behind the model rather
 * than the model name. llama-swap tags each response with engine-specific
 * telemetry and the llama-swap extension persists one usage record per request
 * into the session, which is enough to identify it. TensorFold is the only
 * engine with a hard body limit today, so it is the only one the guard knows.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { pickEngine } from "../llama-swap/engines";
import { collectUsageRecords } from "../llama-swap/stats";

/** Engine id of the body-limit-enforcing engine (see ../llama-swap/engines/tensorfold.ts). */
export const TENSORFOLD_ENGINE_ID = "tensorfold";

/**
 * Engine that served the most recent request for `modelId`, from the
 * llama-swap usage records persisted in the session. Records for other models
 * on the same server are skipped (a server can front several engines).
 */
export function detectEngine(entries: SessionEntry[], modelId: string | undefined): string | undefined {
	const records = collectUsageRecords(entries);
	// Records whose response carried no model name still describe this server;
	// keep the newest one as a fallback when no record matches the model.
	let unknownModelEngine: string | undefined;
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i].record;
		const engine = pickEngine(record);
		if (!engine) continue;
		const served = record.model;
		if (!served) {
			unknownModelEngine ??= engine.id;
			continue;
		}
		if (!modelId || served === modelId || served.startsWith(modelId) || modelId.startsWith(served)) {
			return engine.id;
		}
	}
	return unknownModelEngine;
}

/** Does this engine enforce a request-body limit the guard has to respect? */
export function enforcesBodyLimit(engine: string | undefined): boolean {
	return engine === TENSORFOLD_ENGINE_ID;
}
