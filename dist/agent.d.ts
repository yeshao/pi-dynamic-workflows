import { type BashOperations, type CreateAgentSessionOptions, createCodingTools, ModelRegistry, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";
import { type AgentHistoryEntry } from "./agent-history.js";
import { type ModelTierConfig } from "./model-tier-config.js";
import { type StructuredOutputCapture } from "./structured-output.js";
/**
 * Bash operations that inject a default per-call timeout. The SDK kills the
 * child process tree when the timeout expires, so one command that never
 * returns cannot hang the whole workflow run. An agent can still override the
 * timeout per call.
 */
export declare function withDefaultBashTimeout(operations: BashOperations, defaultTimeoutSeconds?: number): BashOperations;
/** Coding tools for a workflow subagent, with a bounded default bash timeout. */
export declare function createWorkflowCodingTools(cwd: string, defaultBashTimeoutSeconds?: number): ReturnType<typeof createCodingTools>;
/**
 * Last-resort structured-output recovery: extract a JSON block from prose, coerce
 * it toward the schema, and accept it only if it then validates. Never fabricates
 * — returns undefined unless the parsed value genuinely satisfies the schema.
 */
export declare function extractValidated<T>(text: string, schema: TSchema): T | undefined;
/**
 * The last assistant message's terminal metadata (stopReason/errorMessage). The pi
 * SDK does NOT throw provider usage/quota limits — it records them as an assistant
 * message with stopReason "error" and an errorMessage. This is the only place that
 * metadata is observable to the workflow layer.
 */
export declare function lastAssistantError(messages: unknown[]): {
    stopReason?: string;
    errorMessage?: string;
} | undefined;
/**
 * If the subagent's turn ended in a provider usage/quota/rate-limit error, throw a
 * PROVIDER_USAGE_LIMIT WorkflowError carrying the real provider message + reset hint.
 * Gated on stopReason === "error" so a successful turn whose text merely mentions
 * "rate limit" is never misclassified. recoverable:false so the run checkpoints
 * (paused) rather than being retried into the same wall or collapsed to a silent null.
 */
export declare function throwIfProviderLimit(messages: unknown[], label?: string): void;
/** Minimal session surface resolveStructuredOutput needs (real session or a test double). */
export interface StructuredSession {
    prompt(text: string): Promise<void>;
    setActiveToolsByName?(names: string[]): void;
    messages: unknown[];
}
/**
 * Resolve a schema agent's result. If the tool was called, return the captured
 * value. Otherwise re-prompt up to maxSchemaRetries (tools restricted to
 * structured_output), then try strict schema-validated prose extraction, else
 * throw SCHEMA_NONCOMPLIANCE (non-recoverable — surfaced, never a silent null).
 * Module-level with an injected `lastText` so it is unit-testable.
 */
export declare function resolveStructuredOutput<T>(session: StructuredSession, capture: StructuredOutputCapture<T>, schema: TSchema, options: {
    maxSchemaRetries?: number;
    signal?: AbortSignal;
    label?: string;
}, lastText: (messages: unknown[]) => string): Promise<T>;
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
export declare function resolveAgentModelSpec(options: {
    model?: string;
    tier?: string;
}, mainModel: string | undefined, loadConfig?: () => ModelTierConfig | null): string | undefined;
export interface WorkflowAgentOptions {
    cwd?: string;
    /** Extra tools available to the subagent in addition to the structured output tool. */
    tools?: ToolDefinition[];
    /** Override any createAgentSession option (model, authStorage, resourceLoader, etc.). */
    session?: Partial<CreateAgentSessionOptions>;
    /** Extra system guidance prepended to every subagent task. */
    instructions?: string;
    /**
     * The session's main model (`provider/modelId`). Used as a fallback when
     * resolving opts.tier and no model-tiers.json config exists. Without this,
     * a workflow using `{ tier: "small" }` would log a warning and fall through
     * to the session default when no config is saved yet.
     */
    mainModel?: string;
    /**
     * Shared model registry from the host Pi session. When provided, subagents
     * resolve tier/model specs against the same registry the main session uses,
     * including dynamically-registered providers such as ollama-cloud. Without
     * this, the agent builds an isolated registry from disk and may miss models
     * that are only available via extension registration.
     */
    modelRegistry?: ModelRegistry;
    /**
     * Persist each subagent transcript as a real pi session file under the
     * standard sessions directory (keyed by the runner's project cwd), instead
     * of the default in-memory session that is discarded when the run ends.
     * Default: false (current behavior).
     */
    persistAgentSessions?: boolean;
}
/**
 * List the user's currently available models (those with auth configured) as
 * `provider/modelId` specs. Used to tell the workflow author which models it may
 * route agents to. Best-effort: returns [] if the registry can't be built.
 */
export declare function listAvailableModelSpecs(registry?: ModelRegistry): string[];
/** Real token/cost usage for a single subagent run, read from the SDK session. */
export interface AgentUsage {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    cost: number;
}
export interface AgentRunOptions<TSchemaDef extends TSchema | undefined = undefined> {
    label?: string;
    /**
     * Display name recorded on the persisted session (session_info entry) when
     * `persistAgentSessions` is enabled, so transcripts are identifiable in
     * session pickers (e.g. `workflow:<runId> <label>`). Ignored for in-memory
     * sessions or when an explicit session.sessionManager override is injected.
     */
    sessionName?: string;
    schema?: TSchemaDef;
    tools?: ToolDefinition[];
    instructions?: string;
    signal?: AbortSignal;
    /**
     * Called once with this subagent's real usage, read from the session right
     * before disposal. Fires on both the success and error paths so partial
     * usage is never lost. `total === 0` means the provider reported no usage.
     */
    onUsage?: (usage: AgentUsage) => void;
    /**
     * Model spec for this subagent: either `provider/modelId` (unambiguous) or a
     * bare `modelId`. When it can't be resolved, the session default is used and
     * a warning is logged. When omitted, the session default applies.
     */
    model?: string;
    /**
     * Model tier name (e.g. "small", "medium", "big"). When set (and no explicit
     * `model` is given), the model is resolved from the user's model-tiers.json
     * config before `run()` starts, falling back to the session's main model when
     * the tier has no configured entry. An explicit `model` always takes priority,
     * so workflow scripts can use `{ tier: "small" }` for coarse routing without
     * caring which concrete model backs that tier.
     */
    tier?: string;
    /** Called with the resolved model id once known (for display/telemetry). */
    onModelResolved?: (modelId: string) => void;
    /** Called when `model`/`tier`/phase resolved to a spec that wasn't found (fell back to session default). */
    onModelFallback?: (requestedSpec: string) => void;
    /** Called with a compact snapshot of this subagent's message/tool history. */
    onHistory?: (history: AgentHistoryEntry[]) => void;
    /** Run this agent in a different working directory (e.g. an isolated worktree). */
    cwd?: string;
    /**
     * Restrict the subagent's coding tools to these names (an agentType
     * definition's `tools` allowlist). Undefined = all coding tools. The
     * structured_output tool is always added after this filter, so a schema
     * still works under a restrictive allowlist.
     */
    toolNames?: string[];
    /** Remove these coding-tool names after the allowlist (an agentType `disallowedTools` denylist). */
    disallowedToolNames?: string[];
    /**
     * With `schema`: how many extra repair turns to allow if the model finishes
     * without calling structured_output. Each retry re-prompts (tools restricted to
     * structured_output) before falling back to strict prose extraction. Default 2.
     */
    maxSchemaRetries?: number;
    /**
     * Tools that are always injected AFTER the tool-policy filter (`toolNames` /
     * `disallowedToolNames`), so they are available even under a restrictive
     * allowlist. Used by the workflow runtime to inject shared-store tools into
     * every agent regardless of its agentType definition.
     */
    systemTools?: ToolDefinition[];
    /**
     * Per-run model registry override. Takes precedence over the constructor's
     * `modelRegistry` (WorkflowAgentOptions.modelRegistry) for both model
     * resolution and the `createAgentSession` call this run makes. Falls back to
     * the constructor's shared registry, then a lazily-built disk registry, when
     * omitted.
     */
    modelRegistry?: ModelRegistry;
}
export type AgentRunResult<TSchemaDef extends TSchema | undefined> = TSchemaDef extends TSchema ? Static<TSchemaDef> : string;
export declare class WorkflowAgent {
    private readonly cwd;
    private readonly baseTools;
    private readonly sessionOptions;
    private readonly persistAgentSessions;
    private readonly instructions?;
    private readonly mainModel?;
    /** Shared registry from the host session, when provided. */
    private readonly sharedRegistry?;
    /** Lazily built once; shares the SDK's agentDir/auth so resolved models are authed. */
    private registry?;
    constructor(options?: WorkflowAgentOptions);
    /**
     * Resolve the registry for a run: an explicit per-run registry wins, then the
     * constructor's shared registry, then a lazily-built disk registry (shared
     * across calls once built).
     */
    private getRegistry;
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
    private createSessionManager;
    /** Best-effort write probe: throws if the session directory isn't actually writable. */
    private assertSessionDirWritable;
    run<TSchemaDef extends TSchema | undefined = undefined>(prompt: string, options?: AgentRunOptions<TSchemaDef>): Promise<AgentRunResult<TSchemaDef>>;
    private buildPrompt;
    private lastAssistantText;
}
