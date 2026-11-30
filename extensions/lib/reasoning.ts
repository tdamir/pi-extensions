/**
 * Shared helpers for one-shot generation requests (session names, commit
 * messages, handoff prompts, ...) that must not be polluted by model reasoning.
 */

/**
 * Provider-neutral "no reasoning" options for pi-ai's `complete()`/`stream()`.
 *
 * Omitting `reasoningEffort` is how pi-ai expresses "thinking off": each adapter
 * maps the omission to its provider's off value. Passing an invalid value like
 * "none" instead is truthy and actually ENABLES thinking on some providers
 * (e.g. `thinking: { type: "enabled" }` for the deepseek/zai formats).
 * The `thinking.enabled: false` flag covers Google models; other APIs ignore it.
 */
export const noThinking = { thinking: { enabled: false } } as const;

/**
 * Strip reasoning that some models emit inline in text content: the short think
 * tag (the DeepSeek-style marker) or <thinking>/<reasoning> blocks — whether the
 * block is closed or truncated.
 *
 * This handles reasoning that arrives INSIDE text blocks; reasoning that arrives
 * as separate content blocks (type: "thinking") is excluded by filtering the
 * response content to `type === "text"` blocks before joining.
 */
export function stripInlineReasoning(text: string): string {
    return text
        .replace(/<[tT]hink(?:ing)?(?:\s[^>]*)?>[\s\S]*?<\/\s*[tT]hink(?:ing)?\s*>/g, "")
        .replace(/<[rR]easoning(?:\s[^>]*)?>[\s\S]*?<\/\s*[rR]easoning\s*>/g, "")
        // Unclosed tag (e.g. output truncated mid-reasoning): drop everything from the tag on
        .replace(/<[tT]hink(?:ing)?(?:\s[^>]*)?>[\s\S]*$/g, "")
        .replace(/<[rR]easoning(?:\s[^>]*)?>[\s\S]*$/g, "");
}
