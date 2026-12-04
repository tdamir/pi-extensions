/**
 * tensorfold request-body guard - integration test.
 *
 * Loads the tensorfold and benchmark extensions against a mock ExtensionAPI
 * and drives them through the paths that matter: engine-gated pruning, the
 * sticky cutoff, a rejected body, and the benchmark run retry + summary that
 * consume the guard's published contract. Also covers the `/tensorfold`
 * command and the `tensorfold.bodyGuard` setting.
 *
 * Run with `npm test` (needs the ts-resolving loader in tests/, since the
 * extensions import each other extension-style, without extensions).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import tensorfold from "../extensions/tensorfold/index.ts";
import benchmark from "../extensions/benchmark/index.ts";

const TMP = join(process.cwd(), ".tmp-e2e");
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });

const entries = [];
const notes = [];
const sessionNames = [];
const sent = [];
const settings = {};
const bus = new Map();
const renderers = new Map();
let activeTools = ["read", "bash", "grep"];

function makePi() {
	const handlers = new Map();
	const commands = new Map();
	return {
		__handlers: handlers,
		__commands: commands,
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
		registerEntryRenderer(type, renderer) {
			renderers.set(type, renderer);
		},
		registerTool() {},
		appendEntry(customType, data) {
			entries.push({ type: "custom", customType, data, timestamp: new Date().toISOString(), id: String(entries.length), parentId: null });
		},
		getSettings: () => settings,
		getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "grep" }, { name: "analyze_image" }],
		getActiveTools: () => activeTools.slice(),
		setActiveTools: (t) => (activeTools = t.slice()),
		sendUserMessage: (text) => sent.push(text),
		setSessionName: (name) => { sessionNames.push(name); },
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		setModel: () => true,
		getModel: () => ctx.model,
		events: {
			emit(channel, data) {
				for (const h of bus.get(channel) ?? []) h(data);
			},
			on(channel, handler) {
				if (!bus.has(channel)) bus.set(channel, []);
				bus.get(channel).push(handler);
				return () => {};
			},
		},
	};
}

const ctx = {
	cwd: TMP,
	hasUI: true,
	ui: { notify: (message, level) => notes.push({ level, message }), setStatus() {}, setFooter() {} },
	model: { provider: "llama-swap", id: "qwen3-vl", input: ["text", "image"], contextWindow: 32768 },
	thinkingLevel: "off",
	sessionManager: {
		getEntries: () => entries,
		getSessionFile: () => join(TMP, "session.jsonl"),
		getSessionName: () => "e2e",
		getSessionId: () => "e2e-session",
	},
	getContextUsage: () => ({ tokens: 1000, contextWindow: 32768, percent: 3 }),
	modelRegistry: { find: () => undefined },
};

const tfPi = makePi();
const bmPi = makePi();
tensorfold(tfPi);
benchmark(bmPi);

const fire = async (pi, event, payload) => {
	let result;
	for (const handler of pi.__handlers.get(event) ?? []) {
		const r = await handler(payload, ctx);
		if (r !== undefined) result = r;
	}
	return result;
};

const b64 = (mib) => "A".repeat(Math.ceil((mib * 1024 * 1024) / 4) * 4);
const image = (ts, mib) => ({ role: "user", timestamp: ts, content: [{ type: "text", text: "look" }, { type: "image", data: b64(mib), mimeType: "image/png" }] });
const textMsg = (ts, text) => ({ role: "user", timestamp: ts, content: [{ type: "text", text }] });

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok, detail });

// ---- seed: llama-swap says this model is served by TensorFold --------------
entries.push({
	type: "custom",
	customType: "llama-swap-usage",
	timestamp: new Date().toISOString(),
	id: "u0",
	parentId: null,
	data: { server: "http://gx10.local:9292", model: "qwen3-vl", capturedAt: Date.now(), tensorfold: { prefill_seconds: 0.2 } },
});

// ---- 1. non-TensorFold engine: guard must stay out of the way --------------
entries[0].data = { server: "http://gx10.local:9292", model: "qwen3-vl", capturedAt: Date.now(), llama: { prompt_ms: 1 } };
let res = await fire(tfPi, "context", { type: "context", messages: [textMsg(1, "hi"), image(2, 20)] });
check("inert for non-tensorfold engines", res === undefined, JSON.stringify(res));
entries[0].data = { server: "http://gx10.local:9292", model: "qwen3-vl", capturedAt: Date.now(), tensorfold: { prefill_seconds: 0.2 } };

// ---- 2. start a benchmark run ---------------------------------------------
await bmPi.__commands.get("benchmark").handler("build a tiny csv to json cli", ctx);
check("benchmark run started (task sent)", sent.length === 1, `sent=${sent.length}`);

// ---- 3. oversized body gets pruned ----------------------------------------
const bigTranscript = [textMsg(1, "start"), image(10, 12), image(20, 12), image(30, 12)];
res = await fire(tfPi, "context", { type: "context", messages: bigTranscript });
const pruned = res?.messages;
const omitted = pruned ? pruned.filter((m) => m.content?.[1]?.type === "text").length : 0;
const kept = pruned ? pruned.filter((m) => m.content?.[1]?.type === "image").length : 0;
check("oversized body pruned", !!pruned && omitted >= 2 && kept >= 1, `omitted=${omitted} kept=${kept}`);
check("transcript not mutated", bigTranscript[1].content[1].type === "image");
const guardEntries = () => entries.filter((e) => e.customType === "tensorfold-body-guard").map((e) => e.data);
check("prune event persisted", guardEntries().some((d) => d.kind === "prune" && d.droppedImages >= 2), JSON.stringify(guardEntries()));
check("user notified once", notes.filter((n) => /request-body guard/.test(n.message)).length === 1, JSON.stringify(notes.map((n) => n.message)));

// sticky: a new request with the same messages must not drop more images
res = await fire(tfPi, "context", { type: "context", messages: bigTranscript });
check("sticky cutoff (no extra drops)", res?.messages && res.messages.filter((m) => m.content?.[1]?.type === "text").length === omitted);

// ---- 4. server rejects the body -------------------------------------------
await fire(tfPi, "message_end", {
	message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "400 Bad Request: request body exceeds the 32 MiB limit", timestamp: Date.now() },
});
check("rejection persisted", guardEntries().some((d) => d.kind === "rejected"), JSON.stringify(guardEntries()));
check("budget shrank after rejection", guardEntries().find((d) => d.kind === "rejected")?.budgetBytes === 12 * 1024 * 1024);
// 413 from the same failed request must not double count
await fire(tfPi, "after_provider_response", { status: 413 });
check("one rejection counted (deduped)", guardEntries().filter((d) => d.kind === "rejected").length === 1, JSON.stringify(guardEntries()));

// ---- 5. the run ends on that error -> retried once -------------------------
entries.push({
	type: "message",
	timestamp: new Date().toISOString(),
	id: "a1",
	parentId: null,
	message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "400 Bad Request: request body exceeds the 32 MiB limit", timestamp: Date.now() },
});
sent.length = 0;
await fire(bmPi, "agent_settled", { aborted: false });
check("run retried once with the guard's prompt", sent.length === 1 && sent[0].startsWith("The previous request was rejected"), JSON.stringify(sent[0]?.slice(0, 60)));

// ---- 6. settles for real -> summary carries the guard numbers --------------
entries.push({
	type: "message",
	timestamp: new Date().toISOString(),
	id: "a2",
	parentId: null,
	message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: Date.now() },
});
sent.length = 0;
await fire(bmPi, "agent_settled", { aborted: false });
check("no second retry", sent.length === 0);

const benchRoot = join(TMP, "benchmarks");
const runDir = existsSync(benchRoot)
	? readdirSync(benchRoot).map((d) => join(benchRoot, d)).find((p) => existsSync(join(p, "summary.md")))
	: undefined;
check("summary.md written", !!runDir, benchRoot);
if (runDir) {
	const summary = readFileSync(join(runDir, "summary.md"), "utf8");
	check("summary reports guard activity", /Request-body guard \(tensorfold\)/.test(summary) && /2 image\(s\) omitted/.test(summary), summary.split("\n").find((l) => l.includes("guard")) ?? "(no guard line)");
	check("summary has stats section", /## Stats/.test(summary) && /## Session/.test(summary));
}

// ---- 7. /tensorfold command ------------------------------------------------
notes.length = 0;
await tfPi.__commands.get("tensorfold").handler("status", ctx);
const status = notes.map((n) => n.message).join("\n");
check("status shows engine + budget", /Engine: tensorfold/.test(status) && /Budget: 12\.0 MiB/.test(status), status);
notes.length = 0;
await tfPi.__commands.get("tensorfold").handler("off", ctx);
res = await fire(tfPi, "context", { type: "context", messages: [textMsg(1, "x"), image(99, 30)] });
check("guard off stops pruning", res === undefined, JSON.stringify(res)?.slice(0, 80));
await tfPi.__commands.get("tensorfold").handler("on", ctx);
await tfPi.__commands.get("tensorfold").handler("reset", ctx);
res = await fire(tfPi, "context", { type: "context", messages: [textMsg(1, "x"), image(99, 30)] });
check("reset re-arms the guard", res?.messages?.[1]?.content?.[1]?.type === "text", JSON.stringify(res?.messages?.[1]?.content?.[1]?.type));

// ---- 8. settings opt-out ---------------------------------------------------
settings.tensorfold = { bodyGuard: false };
await fire(tfPi, "session_start", {});
const beforeOff = guardEntries().length;
notes.length = 0;
res = await fire(tfPi, "context", { type: "context", messages: [textMsg(1, "x"), image(120, 30)] });
check("settings.tensorfold.bodyGuard=false disables guard", res === undefined);
await fire(tfPi, "message_end", {
	message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "413 Payload Too Large: request body exceeds the 32 MiB limit", timestamp: Date.now() },
});
check("disabled guard ignores rejections too", guardEntries().length === beforeOff && notes.length === 0, `${JSON.stringify(guardEntries())} ${JSON.stringify(notes)}`);
settings.tensorfold = { bodyGuard: true };
await fire(tfPi, "session_start", {});
res = await fire(tfPi, "context", { type: "context", messages: [textMsg(1, "x"), image(121, 30)] });
check("session_start re-reads settings", res?.messages?.[1]?.content?.[1]?.type === "text");

// ---- 9. transcript renderer renders without throwing ----------------------
const render = renderers.get("tensorfold-body-guard");
let rendered = null;
try {
	rendered = render?.({ type: "custom", customType: "tensorfold-body-guard", data: guardEntries()[0] }, { expanded: true }, { fg: (_c, t) => t, bg: (_c, t) => t });
} catch (err) {
	rendered = `threw: ${err?.message}`;
}
check("entry renderer works", !!rendered && typeof rendered === "object", String(rendered).slice(0, 60));

let failed = 0;
for (const r of results) {
	if (!r.ok) failed++;
	console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.ok ? "" : `\n      ${r.detail}`}`);
}
console.log(`\n${results.length - failed}/${results.length} passed`);
rmSync(TMP, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
