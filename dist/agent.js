import { randomUUID } from "node:crypto";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthStorage, createAgentSession, createCodingTools, createLocalBashOperations, getAgentDir, ModelRegistry, SessionManager, SettingsManager, } from "@earendil-works/pi-coding-agent";
import { Check, Convert } from "typebox/value";
import { compactAgentHistory } from "./agent-history.js";
import { applyToolPolicy } from "./agent-registry.js";
import { DEFAULT_BASH_TIMEOUT_SECONDS } from "./config.js";
import { classifyProviderLimit, WorkflowError, WorkflowErrorCode } from "./errors.js";
import { canonicalModelSpec, resolveModelSpecWithThinking } from "./model-spec.js";
import { loadModelTierConfig, resolveTierModel } from "./model-tier-config.js";
import { createStructuredOutputTool } from "./structured-output.js";
/**
 * Bash operations that inject a default per-call timeout. The SDK kills the
 * child process tree when the timeout expires, so one command that never
 * returns cannot hang the whole workflow run. An agent can still override the
 * timeout per call.
 */
export function withDefaultBashTimeout(operations, defaultTimeoutSeconds = DEFAULT_BASH_TIMEOUT_SECONDS) {
    return {
        exec: (command, cwd, options) => operations.exec(command, cwd, {
            ...options,
            timeout: options.timeout ?? defaultTimeoutSeconds,
        }),
    };
}
/** Coding tools for a workflow subagent, with a bounded default bash timeout. */
export function createWorkflowCodingTools(cwd, defaultBashTimeoutSeconds = DEFAULT_BASH_TIMEOUT_SECONDS) {
    return createCodingTools(cwd, {
        bash: {
            operations: withDefaultBashTimeout(createLocalBashOperations(), defaultBashTimeoutSeconds),
        },
    });
}
/**
 * Collect candidate JSON blocks from free-form text: a fenced ```json block if
 * present, plus every balanced {...} or [...] span. Best-effort (the schema
 * check is the real gate). Multiple candidates are returned because prose may
 * contain a markdown link `[x](url)` or bracketed note `[1]` before the JSON —
 * stopping at the first opener would shadow a valid block later in the text.
 * The scanner is string-aware: braces/brackets inside quoted JSON string values
 * (and escaped quotes) do not affect nesting, so `{"url": "a}b"}` is not
 * truncated at the `}` inside the string.
 */
function findJsonBlocks(text) {
    const blocks = [];
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence?.[1])
        blocks.push(fence[1].trim());
    for (let start = 0; start < text.length; start++) {
        const open = text[start];
        if (open !== "{" && open !== "[")
            continue;
        const close = open === "{" ? "}" : "]";
        let depth = 0;
        let inString = false;
        let escaped = false;
        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped)
                    escaped = false;
                else if (ch === "\\")
                    escaped = true;
                else if (ch === '"')
                    inString = false;
                continue;
            }
            if (ch === '"') {
                inString = true;
                continue;
            }
            if (ch === open)
                depth++;
            else if (ch === close && --depth === 0) {
                blocks.push(text.slice(start, i + 1));
                break;
            }
        }
    }
    return blocks;
}
/**
 * Last-resort structured-output recovery: extract a JSON block from prose, coerce
 * it toward the schema, and accept it only if it then validates. Never fabricates
 * — returns undefined unless the parsed value genuinely satisfies the schema.
 */
export function extractValidated(text, schema) {
    for (const json of findJsonBlocks(text)) {
        let parsed;
        try {
            parsed = JSON.parse(json);
        }
        catch {
            continue;
        }
        try {
            const converted = Convert(schema, parsed);
            if (Check(schema, converted))
                return converted;
        }
        catch {
            // typebox can throw on exotic schemas; treat as no match.
        }
    }
    return undefined;
}
/**
 * The last assistant message's terminal metadata (stopReason/errorMessage). The pi
 * SDK does NOT throw provider usage/quota limits — it records them as an assistant
 * message with stopReason "error" and an errorMessage. This is the only place that
 * metadata is observable to the workflow layer.
 */
export function lastAssistantError(messages) {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.role !== "assistant")
            continue;
        return { stopReason: message.stopReason, errorMessage: message.errorMessage };
    }
    return undefined;
}
/**
 * If the subagent's turn ended in a provider usage/quota/rate-limit error, throw a
 * PROVIDER_USAGE_LIMIT WorkflowError carrying the real provider message + reset hint.
 * Gated on stopReason === "error" so a successful turn whose text merely mentions
 * "rate limit" is never misclassified. recoverable:false so the run checkpoints
 * (paused) rather than being retried into the same wall or collapsed to a silent null.
 */
export function throwIfProviderLimit(messages, label) {
    const err = lastAssistantError(messages);
    if (err?.stopReason !== "error")
        return;
    const { matched, resetHint } = classifyProviderLimit(err.errorMessage);
    if (!matched)
        return;
    throw new WorkflowError(err.errorMessage ?? "Provider usage/quota limit reached", WorkflowErrorCode.PROVIDER_USAGE_LIMIT, { recoverable: false, agentLabel: label, resetHint });
}
/**
 * Resolve a schema agent's result. If the tool was called, return the captured
 * value. Otherwise re-prompt up to maxSchemaRetries (tools restricted to
 * structured_output), then try strict schema-validated prose extraction, else
 * throw SCHEMA_NONCOMPLIANCE (non-recoverable — surfaced, never a silent null).
 * Module-level with an injected `lastText` so it is unit-testable.
 */
export async function resolveStructuredOutput(session, capture, schema, options, lastText) {
    if (capture.called)
        return capture.value;
    const maxRetries = Math.max(0, options.maxSchemaRetries ?? 2);
    // Restrict to the schema tool so the only useful next action is calling it
    // (takes effect on the next prompt turn). Best-effort.
    try {
        session.setActiveToolsByName?.(["structured_output"]);
    }
    catch {
        // ignore — the re-prompt alone still drives most models to comply
    }
    for (let attempt = 0; attempt < maxRetries && !capture.called; attempt++) {
        if (options.signal?.aborted)
            throw new Error("Subagent was aborted");
        await session.prompt("You did not call the structured_output tool. Call structured_output now as your only action, with the required fields filled in. Do not write a prose answer.");
    }
    if (capture.called)
        return capture.value;
    const extracted = extractValidated(lastText(session.messages), schema);
    if (extracted !== undefined) {
        console.warn("[workflow] structured_output recovered from prose extraction (the model never called the tool); prefer a tool-reliable model");
        return extracted;
    }
    // A repair re-prompt can itself hit the provider limit. Surface that as the real
    // (recoverable) cause instead of the misleading non-recoverable SCHEMA_NONCOMPLIANCE.
    throwIfProviderLimit(session.messages, options.label);
    throw new WorkflowError("Subagent did not produce valid structured_output after repair attempts", WorkflowErrorCode.SCHEMA_NONCOMPLIANCE, { recoverable: false, agentLabel: options.label });
}
/**
 * Resolve which concrete model spec a subagent should use. Precedence, most
 * specific first:
 *   1. options.model — an explicit per-agent model (also carries agentType /
 *      phase model, which the workflow layer folds into options.model).
 *   2. options.tier  — resolved via the model-tiers config, falling back to the
 *      session's main model when the tier has no configured entry.
 *   3. DEFAULT TIER — when neither is set but the user has a model-tiers config,
 *      untagged agents default to the "medium" tier so a configured tier set
 *      actually affects the whole workflow (not just agents the script tagged).
 *      Fresh-install medium == the session model, so this is a no-op until the
 *      user customizes tiers via /workflows-models.
 * Returns undefined when nothing applies, so the session default is used.
 *
 * `loadConfig` is injectable for testing; it defaults to reading from disk.
 */
export function resolveAgentModelSpec(options, mainModel, loadConfig = loadModelTierConfig) {
    if (options.model)
        return options.model;
    const config = loadConfig();
    if (options.tier) {
        return (config ? resolveTierModel(options.tier, config) : undefined) ?? mainModel;
    }
    // Untagged agent: default to the configured medium tier when one exists.
    if (config) {
        const medium = resolveTierModel("medium", config);
        if (medium)
            return medium;
    }
    return undefined;
}
/**
 * List the user's currently available models (those with auth configured) as
 * `provider/modelId` specs. Used to tell the workflow author which models it may
 * route agents to. Best-effort: returns [] if the registry can't be built.
 */
export function listAvailableModelSpecs(registry) {
    try {
        const modelRegistry = registry ??
            (() => {
                const dir = getAgentDir();
                const auth = AuthStorage.create(join(dir, "auth.json"));
                return ModelRegistry.create(auth, join(dir, "models.json"));
            })();
        return modelRegistry.getAvailable().map(canonicalModelSpec);
    }
    catch {
        return [];
    }
}
export class WorkflowAgent {
    cwd;
    baseTools;
    sessionOptions;
    persistAgentSessions;
    instructions;
    mainModel;
    /** Shared registry from the host session, when provided. */
    sharedRegistry;
    /** Lazily built once; shares the SDK's agentDir/auth so resolved models are authed. */
    registry;
    constructor(options = {}) {
        this.cwd = options.cwd ?? process.cwd();
        this.baseTools = options.tools ?? createWorkflowCodingTools(this.cwd);
        this.sessionOptions = options.session ?? {};
        this.persistAgentSessions = options.persistAgentSessions ?? false;
        this.instructions = options.instructions;
        this.mainModel = options.mainModel;
        this.sharedRegistry = options.modelRegistry;
    }
    /**
     * Resolve the registry for a run: an explicit per-run registry wins, then the
     * constructor's shared registry, then a lazily-built disk registry (shared
     * across calls once built).
     */
    getRegistry(perRunRegistry) {
        if (perRunRegistry) {
            return perRunRegistry;
        }
        if (this.sharedRegistry) {
            return this.sharedRegistry;
        }
        if (!this.registry) {
            const dir = getAgentDir();
            // Same agentDir/auth files createAgentSession uses by default, so a model
            // resolved here carries valid credentials.
            const auth = AuthStorage.create(join(dir, "auth.json"));
            this.registry = ModelRegistry.create(auth, join(dir, "models.json"));
        }
        return this.registry;
    }
    /**
     * Session manager for one subagent run. File-backed (persisted under the
     * standard sessions dir, keyed by the runner's project cwd — never a
     * per-call worktree cwd) when persistAgentSessions is on; in-memory otherwise.
     *
     * SessionManager.create() only creates the session directory — the SDK writes
     * the session file lazily (synchronous fs calls, uncaught) on the first
     * assistant message, deep inside session.prompt(). A failure there would
     * otherwise throw mid-run and abort this subagent. Probe writability up front
     * so any create/write failure (permissions, disk full) degrades this single
     * agent to an in-memory session instead — the run continues, just without a
     * persisted transcript.
     */
    createSessionManager() {
        if (!this.persistAgentSessions)
            return SessionManager.inMemory();
        try {
            const manager = SessionManager.create(this.cwd);
            this.assertSessionDirWritable(manager.getSessionDir());
            return manager;
        }
        catch (error) {
            console.warn(`[workflow] persistAgentSessions: could not persist this agent's session (${error instanceof Error ? error.message : String(error)}); continuing with an in-memory session`);
            return SessionManager.inMemory();
        }
    }
    /** Best-effort write probe: throws if the session directory isn't actually writable. */
    assertSessionDirWritable(dir) {
        const probePath = join(dir, `.write-probe-${randomUUID()}`);
        writeFileSync(probePath, "");
        unlinkSync(probePath);
    }
    async run(prompt, options = {}) {
        const capture = { called: false, value: undefined };
        // Per-call cwd (e.g. a worktree) needs coding tools bound to that directory,
        // since tools capture their cwd at construction and can't be relocated.
        const runCwd = options.cwd ?? this.cwd;
        const baseTools = runCwd === this.cwd ? this.baseTools : createWorkflowCodingTools(runCwd);
        // Apply the agentType tool policy BEFORE adding structured_output, so a
        // restrictive allowlist never strips the schema tool.
        const customTools = applyToolPolicy([...baseTools, ...(options.tools ?? [])], options.toolNames, options.disallowedToolNames);
        // System tools bypass the allowlist/denylist filter (e.g. shared-store tools).
        if (options.systemTools?.length) {
            customTools.push(...options.systemTools);
        }
        if (options.schema) {
            customTools.push(createStructuredOutputTool({ schema: options.schema, capture }));
        }
        // Resolve the model spec (explicit model > tier > session default). This
        // composes with phase-based routing in workflow.ts, which only supplies
        // options.model when a phase pattern matches — so an explicit model wins.
        const modelSpec = resolveAgentModelSpec(options, this.mainModel);
        // Resolve a requested model spec to a Model object. Specs use Pi CLI-style
        // parsing, including an optional :thinking suffix such as gpt-5.5:xhigh.
        // A given-but-unresolved spec falls back to the session default (with a
        // warning) rather than failing.
        const modelRegistry = this.getRegistry(options.modelRegistry);
        let resolvedModel;
        let resolvedThinkingLevel;
        if (modelSpec) {
            const resolved = resolveModelSpecWithThinking(modelSpec, modelRegistry);
            if (resolved.warning)
                console.warn(`[workflow] ${resolved.warning}`);
            if (resolved.model) {
                resolvedModel = resolved.model;
                resolvedThinkingLevel = resolved.thinkingLevel;
                options.onModelResolved?.(resolved.resolvedSpec ?? canonicalModelSpec(resolved.model));
            }
            else {
                console.warn(`[workflow] model "${modelSpec}" not found; using session default`);
                options.onModelFallback?.(modelSpec);
            }
        }
        const agentDir = getAgentDir();
        // Key persisted sessions by the runner's project cwd (this.cwd), NOT the
        // per-call runCwd: agents working in short-lived git worktrees should still
        // group under the project's session dir instead of scattering across
        // temporary worktree paths.
        const sessionManager = this.createSessionManager();
        const { session } = await createAgentSession({
            cwd: runCwd,
            agentDir,
            sessionManager,
            // Use real SettingsManager to inherit user's default provider/model settings.
            // SettingsManager.inMemory() doesn't load ~/.pi/settings.json, so subagents
            // would fall back to the first available model (e.g. openai-codex) which may
            // not have valid auth, causing silent empty responses.
            settingsManager: SettingsManager.create(this.cwd, agentDir),
            customTools,
            // Per-run modelRegistry wins over the constructor's shared registry
            // (see getRegistry() precedence above).
            ...(options.modelRegistry || this.sharedRegistry
                ? { modelRegistry: options.modelRegistry ?? this.sharedRegistry }
                : {}),
            ...this.sessionOptions,
            // Per-call model/thinking wins over any sessionOptions defaults.
            ...(resolvedModel ? { model: resolvedModel } : {}),
            ...(resolvedThinkingLevel ? { thinkingLevel: resolvedThinkingLevel } : {}),
        });
        // Name the persisted session so it's identifiable in session pickers.
        // Skip when an injected session.sessionManager override won (tests/embedders).
        if (this.persistAgentSessions && !this.sessionOptions.sessionManager && options.sessionName) {
            try {
                sessionManager.appendSessionInfo(options.sessionName);
            }
            catch {
                // Naming is best-effort; never fail the run over it.
            }
        }
        let removeAbortListener;
        let removeHistoryListener;
        let lastHistoryEmit = 0;
        const emitHistory = () => options.onHistory?.(compactAgentHistory(session.messages));
        const maybeEmitHistory = () => {
            if (!options.onHistory)
                return;
            const now = Date.now();
            if (now - lastHistoryEmit < 250)
                return;
            lastHistoryEmit = now;
            emitHistory();
        };
        try {
            if (options.signal?.aborted)
                throw new Error("Subagent was aborted");
            if (options.signal) {
                const onAbort = () => void session.abort();
                options.signal.addEventListener("abort", onAbort, { once: true });
                removeAbortListener = () => options.signal?.removeEventListener("abort", onAbort);
            }
            if (options.onHistory) {
                removeHistoryListener = session.subscribe(() => maybeEmitHistory());
            }
            await session.prompt(this.buildPrompt(prompt, options, Boolean(options.schema)));
            if (options.signal?.aborted)
                throw new Error("Subagent was aborted");
            // The SDK buries a provider usage/quota limit in the assistant message rather
            // than throwing; detect it here (before the schema/empty-text branches) so it
            // is classified as a recoverable checkpoint, not a SCHEMA_NONCOMPLIANCE failure
            // (schema path) or a silent empty-output null (non-schema path).
            throwIfProviderLimit(session.messages, options.label);
            if (options.schema) {
                return (await resolveStructuredOutput(session, capture, options.schema, options, (m) => this.lastAssistantText(m)));
            }
            const text = this.lastAssistantText(session.messages);
            if (!text.trim()) {
                throw new WorkflowError("Subagent produced no assistant output", WorkflowErrorCode.AGENT_EMPTY_OUTPUT, {
                    recoverable: true,
                    agentLabel: options.label,
                });
            }
            return text;
        }
        finally {
            removeAbortListener?.();
            removeHistoryListener?.();
            try {
                emitHistory();
            }
            catch {
                // History is diagnostic only; never let it mask the real result/error.
            }
            // Read real usage before disposing — dispose tears down the session state.
            if (options.onUsage) {
                try {
                    const { tokens, cost } = session.getSessionStats();
                    options.onUsage({
                        input: tokens.input,
                        output: tokens.output,
                        cacheRead: tokens.cacheRead,
                        cacheWrite: tokens.cacheWrite,
                        total: tokens.total,
                        cost,
                    });
                }
                catch {
                    // Usage is best-effort; never let stats failure mask the real result/error.
                }
            }
            session.dispose();
        }
    }
    buildPrompt(prompt, options, structured) {
        const parts = [
            this.instructions,
            options.instructions,
            options.label ? `Task label: ${options.label}` : undefined,
            prompt,
        ].filter(Boolean);
        if (structured) {
            parts.push([
                "Final output contract:",
                "- Your final action MUST be a structured_output tool call.",
                "- The structured_output arguments are the return value of this subagent.",
                "- Do not emit a prose final answer instead of structured_output.",
                "- If you need to inspect files or run commands first, do so, then call structured_output exactly once.",
            ].join("\n"));
        }
        return parts.join("\n\n");
    }
    lastAssistantText(messages) {
        for (let i = messages.length - 1; i >= 0; i--) {
            const message = messages[i];
            if (message?.role !== "assistant" || !Array.isArray(message.content))
                continue;
            const text = message.content
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("");
            if (text.trim())
                return text;
        }
        return "";
    }
}
