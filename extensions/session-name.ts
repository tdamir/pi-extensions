/**
 * Auto-generate session names from conversation context.
 *
 * Two strategies:
 *   fresh (default) - Sends only a short excerpt (first user messages) with no cached
 *              prefix, a cheaper/cleaner request for a from-scratch name.
 *   full             - Sends the full session to leverage provider-side prompt caching.
 *              Subsequent calls benefit from cache hits on the shared conversation prefix.
 *
 * Usage:
 *   /session-name              - Generate a name (fresh short-excerpt context)
 *   /session-name full           - Generate a name (full-session context, cached)
 *   /session-name "My Name"      - Set the session name manually
 *   /session-name show           - Show the current session name
 *   /session-name auto [on|off]  - Show/toggle automatic naming after the first turn
 *   /session-name-model          - Pick the model used for name suggestions (saved to settings.json)
 *   /session-name-model show     - Show the configured suggestion model
 *   /session-name-model clear    - Reset to the current model
 *
 * Auto-naming: enabled by default. Once a persisted session has settled its first
 * agent run (agent_settled), the name is generated and applied directly via
 * pi.setSessionName() unless the session already has a name. Disable it with
 * /session-name auto off, or with "sessionName": { "auto": false } in settings.json.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { convertToLlm, DynamicBorder, getAgentDir } from "@earendil-works/pi-coding-agent";
import { complete } from "@earendil-works/pi-ai/compat";
import {
    Container,
    fuzzyFilter,
    getKeybindings,
    Input,
    Spacer,
    Text,
    type Focusable,
    type SelectItem,
} from "@earendil-works/pi-tui";

const NAME_PROMPT = `Generate a concise session name (3-6 words) for this conversation.
The first user message is the main topic — base the name on it but consider the overall conversation.
Use title case. No quotes, no prefix — just the name.
If coding, mention the key action: refactor, debug, create, migrate, etc.
Respond with ONLY the name, nothing else.`;

type Strategy = "fresh" | "full";

/** How a generated name is applied: pre-filled in the editor, or set immediately. */
type ApplyMode = "editor" | "direct";

// =============================================================================
// Searchable + scrollable model picker (fuzzy search, like the built-in /model)
// =============================================================================

class SearchableModelPicker extends Container implements Focusable {
    private searchInput: Input;
    private listContainer: Container;
    private allItems: SelectItem[];
    private filtered: SelectItem[];
    private initialIndex: number;
    private selectedIndex: number;
    private currentRef?: string;
    private theme: Theme;
    private onSelect: (value: string) => void;
    private onCancel: () => void;
    private maxVisible = 10;
    private _focused = false;

    // Focusable implementation - propagate to searchInput for IME cursor positioning
    get focused(): boolean {
        return this._focused;
    }

    set focused(value: boolean) {
        this._focused = value;
        this.searchInput.focused = value;
    }

    constructor(
        items: SelectItem[],
        theme: Theme,
        currentRef: string | undefined,
        onSelect: (value: string) => void,
        onCancel: () => void,
    ) {
        super();
        this.allItems = items;
        this.filtered = items;
        this.theme = theme;
        this.onSelect = onSelect;
        this.onCancel = onCancel;

        const current = items.findIndex((i) => i.value === currentRef);
        this.initialIndex = current >= 0 ? current : 0;
        this.selectedIndex = this.initialIndex;
        this.currentRef = currentRef;

        this.addChild(new DynamicBorder());
        this.addChild(new Text(this.theme.fg("accent", this.theme.bold("Model for /session-name suggestions")), 1, 0));
        this.addChild(new Text(this.theme.fg("dim", "Type to search (fuzzy match)"), 1, 0));
        this.addChild(new Spacer(1));
        this.searchInput = new Input();
        this.addChild(this.searchInput);
        this.addChild(new Spacer(1));
        this.listContainer = new Container();
        this.addChild(this.listContainer);
        this.addChild(new Spacer(1));
        this.addChild(new Text(this.theme.fg("dim", "↑↓ navigate • enter select • esc cancel"), 0, 0));
        this.addChild(new DynamicBorder());

        this.renderList();
    }

    handleInput(keyData: string): void {
        const kb = getKeybindings();
        if (kb.matches(keyData, "tui.select.up")) {
            if (this.filtered.length === 0) return;
            this.selectedIndex = this.selectedIndex === 0 ? this.filtered.length - 1 : this.selectedIndex - 1;
            this.renderList();
        } else if (kb.matches(keyData, "tui.select.down")) {
            if (this.filtered.length === 0) return;
            this.selectedIndex = this.selectedIndex === this.filtered.length - 1 ? 0 : this.selectedIndex + 1;
            this.renderList();
        } else if (kb.matches(keyData, "tui.select.confirm")) {
            const item = this.filtered[this.selectedIndex];
            if (item) this.onSelect(item.value);
        } else if (kb.matches(keyData, "tui.select.cancel")) {
            this.onCancel();
        } else {
            this.searchInput.handleInput(keyData);
            this.applyFilter(this.searchInput.getValue());
        }
    }

    private applyFilter(query: string): void {
        const q = query.trim();
        this.filtered = q
            ? fuzzyFilter(this.allItems, q, (item) => `${item.value} ${item.description ?? ""}`)
            : [...this.allItems];
        // Best match first when searching; restore the highlighted item when clearing
        this.selectedIndex = q ? 0 : Math.min(this.initialIndex, this.filtered.length - 1);
        this.renderList();
    }

    private renderList(): void {
        this.listContainer.clear();
        if (this.filtered.length === 0) {
            this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching options"), 0, 0));
            return;
        }

        const startIndex = Math.max(
            0,
            Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filtered.length - this.maxVisible),
        );
        const endIndex = Math.min(startIndex + this.maxVisible, this.filtered.length);

        for (let i = startIndex; i < endIndex; i++) {
            const item = this.filtered[i];
            if (!item) continue;
            const isSelected = i === this.selectedIndex;
            const isCurrent = item.value === this.currentRef;
            const currentBadge = isCurrent ? this.theme.fg("success", " ✓ current") : "";
            const line = isSelected
                ? `${this.theme.fg("accent", `→ ${item.value}`)}${currentBadge}`
                : `  ${item.value}${currentBadge}`;
            this.listContainer.addChild(new Text(line, 0, 0));
            if (item.description) {
                this.listContainer.addChild(new Text(this.theme.fg("muted", `     ${item.description}`), 0, 0));
            }
        }

        if (startIndex > 0 || endIndex < this.filtered.length) {
            this.listContainer.addChild(new Text(this.theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filtered.length})`), 0, 0));
        }
    }

    override invalidate(): void {
        super.invalidate();
        this.renderList();
    }
}

// =============================================================================
// Configured suggestion model (sessionName.model in settings.json)
// =============================================================================

interface ModelRef {
    provider: string;
    id: string;
}

function readSettings(): Record<string, unknown> {
    const settingsPath = join(getAgentDir(), "settings.json");
    if (!existsSync(settingsPath)) return {};
    return JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<string, unknown>;
}

function writeSettings(raw: Record<string, unknown>) {
    const settingsPath = join(getAgentDir(), "settings.json");
    writeFileSync(settingsPath, JSON.stringify(raw, null, 2) + "\n", "utf-8");
}

function getConfiguredModelRef(): ModelRef | undefined {
    try {
        const model = (readSettings().sessionName as { model?: ModelRef } | undefined)?.model;
        if (model && typeof model.provider === "string" && typeof model.id === "string") {
            return model;
        }
    } catch {
        // ignore malformed settings
    }
    return undefined;
}

function setConfiguredModelRef(ref: ModelRef | null) {
    const raw = readSettings();
    const sessionName: Record<string, unknown> = { ...(raw.sessionName as Record<string, unknown> | undefined) };
    if (ref) {
        sessionName.model = ref;
        raw.sessionName = sessionName;
    } else {
        delete sessionName.model;
        if (Object.keys(sessionName).length > 0) {
            raw.sessionName = sessionName;
        } else {
            delete raw.sessionName;
        }
    }
    writeSettings(raw);
}

function getAutoNaming(): boolean {
    try {
        const auto = (readSettings().sessionName as { auto?: unknown } | undefined)?.auto;
        // Enabled by default; only an explicit false disables it
        return auto !== false;
    } catch {
        return true;
    }
}

function setAutoNaming(enabled: boolean) {
    const raw = readSettings();
    const sessionName: Record<string, unknown> = { ...(raw.sessionName as Record<string, unknown> | undefined) };
    sessionName.auto = enabled;
    raw.sessionName = sessionName;
    writeSettings(raw);
}

/**
 * The model to use for name suggestions: the configured sessionName.model if
 * set and still available, otherwise the current model.
 */
function resolveSuggestionModel(ctx: any) {
    const ref = getConfiguredModelRef();
    if (ref) {
        const model = ctx.modelRegistry.find(ref.provider, ref.id);
        if (model) return model;
        ctx.ui.notify(
            `Configured session-name model ${ref.provider}/${ref.id} is not available; falling back to the current model.`,
            "warning",
        );
    }
    return ctx.model;
}

function extractText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((p): p is { type: "text"; text: string } =>
            typeof p === "object" && p != null && "type" in p && p.type === "text" && typeof p.text === "string"
        )
        .map((p) => p.text)
        .join("\n");
}

/**
 * Strip reasoning that some models emit inline in text content — Thinke…​,
 * <thinking>…​ or <reasoning>…​ — whether the block is closed or truncated.
 */
function stripInlineReasoning(text: string): string {
    return text
        .replace(/<[tT]hink(?:ing)?(?:\s[^>]*)?>[\s\S]*?<\/\s*[tT]hink(?:ing)?\s*>/g, "")
        .replace(/<[rR]easoning(?:\s[^>]*)?>[\s\S]*?<\/\s*[rR]easoning\s*>/g, "")
        // Unclosed tag (e.g. output truncated mid-reasoning): drop everything from the tag on
        .replace(/<[tT]hink(?:ing)?(?:\s[^>]*)?>[\s\S]*$/g, "")
        .replace(/<[rR]easoning(?:\s[^>]*)?>[\s\S]*$/g, "");
}

/**
 * Pull the session name out of a completion, tolerating leaked reasoning.
 * Thinking blocks are excluded outright; inline reasoning tags are stripped;
 * the last non-empty line wins (reasoning precedes the final answer).
 */
function extractName(content: unknown): string {
    const text = (Array.isArray(content) ? content : [])
        .filter((c: any): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");

    const lines = stripInlineReasoning(text)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);

    const name = (lines.at(-1) ?? "").replace(/^["']|["']$/g, "").trim();
    // The prompt asks for 3-6 words; much longer means leaked reasoning, not a name —
    // better to report "no name generated" than to set a paragraph as the session name
    if (name.split(/\s+/).length > 10) return "";
    // Clamp pathological length to a word boundary
    return name.length > 60 ? name.slice(0, 60).replace(/\s+\S*$/, "").trim() : name;
}

/** Full branch as messages (for the full strategy). */
function buildMessages(branch: SessionEntry[]): AgentMessage[] {
    const messages: AgentMessage[] = [];
    for (const entry of branch) {
        if (entry?.type === "message") {
            messages.push(entry.message);
        }
    }
    return messages;
}

/** Short excerpt of the first user messages (for the fresh strategy). */
function buildConversationExcerpt(entries: SessionEntry[]): string {
    const parts: string[] = [];
    let count = 0;

    for (const entry of entries) {
        if (entry.type !== "message") continue;
        const msg = entry.message;
        if (!msg || msg.role !== "user") continue;
        if (count >= 3) break;
        count++;

        const text = extractText(msg.content).trim();
        if (text) parts.push(text);
    }

    return parts.join("\n\n");
}

function getSessionId(ctx: any): string | undefined {
    const file = ctx.sessionManager.getSessionFile();
    return file ? file.replace(/[^a-zA-Z0-9_-]/g, "") : undefined;
}

/**
 * Build the request that asks the model for a name. Returns undefined when there
 * is nothing to name yet.
 */
function buildNameRequest(pi: ExtensionAPI, ctx: any, strategy: Strategy): (() => any) | undefined {
    const branch = ctx.sessionManager.getBranch();

    if (strategy === "full") {
        // Full strategy: send the full session so provider-side prompt caching applies
        const messages = buildMessages(branch);
        if (messages.length === 0) return undefined;

        // Replicate active tools so the request matches the cached conversation prefix
        const activeToolNames = pi.getActiveTools();
        const allTools = pi.getAllTools();
        const tools = allTools
            .filter((t) => activeToolNames.includes(t.name))
            .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));

        return () => ({
            systemPrompt: ctx.getSystemPrompt(),
            messages: [
                ...convertToLlm(messages),
                {
                    role: "user" as const,
                    content: [{ type: "text" as const, text: NAME_PROMPT }],
                    timestamp: Date.now(),
                },
            ],
            tools,
            sessionId: getSessionId(ctx),
        });
    }

    // Fresh strategy (default): short, uncached excerpt
    const conversation = buildConversationExcerpt(branch);
    if (!conversation.trim()) return undefined;

    return () => ({
        messages: [
            {
                role: "user" as const,
                content: [{ type: "text" as const, text: NAME_PROMPT + "\n\n" + conversation }],
                timestamp: Date.now(),
            },
        ],
    });
}

function applyGeneratedName(
    pi: ExtensionAPI,
    ctx: any,
    result: { name: string; model: { provider: string; id: string } },
    apply: ApplyMode,
) {
    if (apply === "direct") {
        pi.setSessionName(result.name);
        ctx.ui.notify(`Session named: ${result.name}`, "info");
        return;
    }

    ctx.ui.setEditorText(`/name ${result.name}`);
    ctx.ui.notify(
        `Generated name: ${result.name} (model: ${result.model.provider}/${result.model.id} — press Enter to confirm, or edit first)`,
        "info",
    );
}

async function generateName(pi: ExtensionAPI, ctx: any, strategy: Strategy, apply: ApplyMode = "editor") {
    const buildRequest = buildNameRequest(pi, ctx, strategy);
    if (!buildRequest) {
        ctx.ui.notify("Not enough conversation to generate a name yet", "warning");
        return;
    }

    const result = await generateWithModel(ctx, buildRequest);
    if (!result) return;
    applyGeneratedName(pi, ctx, result, apply);
}

/** Ask the suggestion model for a name. Returns the name plus the model that produced it. */
async function generateWithModel(ctx: any, buildRequest: () => any) {
    if (ctx.hasUI) {
        ctx.ui.setStatus("session-name", "Generating name...");
    }

    // Prefer the configured suggestion model (sessionName.model); fall back to the current model
    const model = resolveSuggestionModel(ctx);

    if (!model) {
        ctx.ui.notify("No model available to generate a name", "error");
        if (ctx.hasUI) ctx.ui.setStatus("session-name", "");
        return undefined;
    }

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
        ctx.ui.notify(`Model error: ${auth.error}`, "warning");
        if (ctx.hasUI) ctx.ui.setStatus("session-name", "");
        return undefined;
    }
    if (!auth.apiKey) {
        ctx.ui.notify(`No API key for ${model.provider}/${model.id}`, "warning");
        if (ctx.hasUI) ctx.ui.setStatus("session-name", "");
        return undefined;
    }

    try {
        const response = await complete(
            model,
            buildRequest(),
            {
                apiKey: auth.apiKey,
                headers: auth.headers,
                env: auth.env,
                // Disable reasoning: omitting `reasoningEffort` is how pi-ai expresses
                // "thinking off" (each adapter maps the omission to its provider's off
                // value). Passing an invalid value like "none" is truthy and actually
                // ENABLES thinking on some providers. `thinking.enabled: false` covers
                // Google models; other APIs ignore it.
                thinking: { enabled: false },
            },
        );

        const name = extractName(response.content);

        if (!name) {
            ctx.ui.notify(`No name generated (model: ${model.provider}/${model.id})`, "warning");
            return undefined;
        }
        return { name, model };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.ui.notify(`Error generating name: ${msg}`, "error");
        return undefined;
    } finally {
        if (ctx.hasUI) ctx.ui.setStatus("session-name", "");
    }
}

function hasAssistantMessage(branch: SessionEntry[]): boolean {
    return branch.some((entry) => entry?.type === "message" && entry.message?.role === "assistant");
}

/**
 * Session identity used to remember that auto-naming was already attempted.
 * Undefined for ephemeral sessions (no session file), which are never auto-named.
 */
function getSessionKey(ctx: any): string | undefined {
    return ctx.sessionManager.getSessionFile() ?? undefined;
}

export default function (pi: ExtensionAPI) {
    // Auto-naming state: only try once per session, never concurrently
    let autoAttemptedSession: string | undefined;
    let autoInFlight = false;

    pi.on("session_start", async (_event, _ctx) => {
        // A new/loaded/forked session gets its own auto-naming attempt
        autoAttemptedSession = undefined;
    });

    pi.on("agent_settled", async (event, ctx) => {
        if (event.aborted) return;
        if (!getAutoNaming()) return;
        // Never overwrite a name that is already set (manual /name, resumed session, earlier auto-name)
        if (pi.getSessionName()) return;
        if (autoInFlight) return;

        // Only persisted sessions are listed by name in the session selector
        const key = getSessionKey(ctx);
        if (!key || autoAttemptedSession === key) return;

        // Wait until the conversation has something to name
        const branch = ctx.sessionManager.getBranch();
        if (!hasAssistantMessage(branch)) return;

        autoAttemptedSession = key;
        autoInFlight = true;

        // Fire and forget so the settled notification is not blocked by the request
        void (async () => {
            try {
                const buildRequest = buildNameRequest(pi, ctx, "fresh");
                if (!buildRequest) return;
                const result = await generateWithModel(ctx, buildRequest);
                if (!result) return;
                // Don't rename a session the user switched away from mid-request
                if (getSessionKey(ctx) !== key) return;
                applyGeneratedName(pi, ctx, result, "direct");
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                try {
                    ctx.ui.notify(`Auto session naming failed: ${msg}`, "warning");
                } catch {
                    // session may be gone already; ignore
                }
            } finally {
                autoInFlight = false;
            }
        })();
    });

    pi.registerCommand("session-name", {
        description:
            "Generate session name from conversation (/session-name, /session-name full), set it manually (/session-name \"Name\"), show it (/session-name show), or toggle auto-naming (/session-name auto [on|off])",
        handler: async (args, ctx) => {
            const trimmed = args?.trim();
            const firstToken = trimmed?.split(/\s+/)[0]?.toLowerCase();

            // "auto" → show/toggle automatic naming after the first turn
            if (firstToken === "auto") {
                const rest = trimmed!.slice(4).trim().toLowerCase();
                if (!rest) {
                    ctx.ui.notify(
                        `Auto session naming: ${getAutoNaming() ? "on" : "off"} (after the first turn)`,
                        "info",
                    );
                    return;
                }
                if (rest !== "on" && rest !== "off") {
                    ctx.ui.notify("Usage: /session-name auto [on | off]", "error");
                    return;
                }
                const enabled = rest === "on";
                setAutoNaming(enabled);
                ctx.ui.notify(
                    enabled
                        ? "Auto session naming enabled (applied after the first turn)."
                        : "Auto session naming disabled.",
                    "info",
                );
                return;
            }

            // "full" → generate using the full session (cached prefix)
            if (trimmed?.toLowerCase() === "full") {
                await generateName(pi, ctx, "full");
                return;
            }

            // No args → generate (fresh short-excerpt context, default)
            if (!trimmed) {
                await generateName(pi, ctx, "fresh");
                return;
            }

            // Explicit "show" → display current name
            if (trimmed.toLowerCase() === "show") {
                const current = pi.getSessionName();
                ctx.ui.notify(current ? `Session: ${current}` : "No session name set", "info");
                return;
            }

            // Any other arg → set manually
            pi.setSessionName(trimmed);
            ctx.ui.notify(`Session named: ${trimmed}`, "info");
        },
    });

    pi.registerCommand("session-name-model", {
        description: "Choose the model used for /session-name suggestions (default: current model)",
        handler: async (args, ctx) => {
            const trimmed = (args ?? "").trim().toLowerCase();
            const configured = getConfiguredModelRef();

            if (trimmed === "show") {
                ctx.ui.notify(
                    configured
                        ? `session-name model: ${configured.provider}/${configured.id}`
                        : "session-name model: current model (default)",
                    "info",
                );
                return;
            }

            if (trimmed === "clear") {
                if (configured) {
                    setConfiguredModelRef(null);
                    ctx.ui.notify("session-name model reset to the current model.", "info");
                } else {
                    ctx.ui.notify("No custom session-name model set.", "info");
                }
                return;
            }

            if (trimmed) {
                ctx.ui.notify("Usage: /session-name-model [show | clear]", "error");
                return;
            }

            // Mirror the built-in model picker: scoped models when configured, else all available
            const models =
                ctx.scopedModels && ctx.scopedModels.length > 0
                    ? ctx.scopedModels.map((entry: any) => entry.model)
                    : ctx.modelRegistry.getAvailable();
            if (models.length === 0) {
                ctx.ui.notify("No models available.", "error");
                return;
            }

            const DEFAULT_OPTION = "(default) current model";
            const items: SelectItem[] = [
                { value: DEFAULT_OPTION, label: DEFAULT_OPTION, description: "use the current model" },
                ...models.map((m: any) => ({
                    value: `${m.provider}/${m.id}`,
                    label: `${m.provider}/${m.id}`,
                    description: m.name,
                })),
            ];

            const choice = await ctx.ui.custom<string | null>((_tui, theme, _keybindings, done) => {
                return new SearchableModelPicker(
                    items,
                    theme,
                    configured ? `${configured.provider}/${configured.id}` : undefined,
                    (v) => done(v),
                    () => done(null),
                );
            });
            if (choice === null) {
                ctx.ui.notify("Cancelled.", "info");
                return;
            }

            if (choice === DEFAULT_OPTION) {
                setConfiguredModelRef(null);
                ctx.ui.notify("/session-name will use the current model.", "info");
                return;
            }

            const slash = choice.indexOf("/");
            setConfiguredModelRef({ provider: choice.slice(0, slash), id: choice.slice(slash + 1) });
            ctx.ui.notify(`session-name model set to: ${choice}`, "info");
        },
    });
}
