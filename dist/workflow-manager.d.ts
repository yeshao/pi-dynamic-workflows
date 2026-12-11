/**
 * Workflow manager for background execution, pause/resume, and run management.
 */
import { EventEmitter } from "node:events";
import type { ModelRegistry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { WorkflowAgent } from "./agent.js";
import { type WorkflowSnapshot } from "./display.js";
import { WorkflowError } from "./errors.js";
import { type PersistedRunState, type RunLease, type RunPersistence, type RunStatus } from "./run-persistence.js";
import { type JournalEntry, type WorkflowRunResult } from "./workflow.js";
export interface ManagedRun {
    runId: string;
    status: RunStatus;
    snapshot: WorkflowSnapshot;
    result?: WorkflowRunResult;
    error?: WorkflowError;
    controller: AbortController;
    startedAt: Date;
    /** The real script, kept so the run can be resumed. */
    script: string;
    args?: unknown;
    /** Accumulated agent results for resume (deterministic call index -> result). */
    journal: JournalEntry[];
    /** Cross-process execution lease for this run, when it is actively executing. */
    lease?: RunLease;
    /**
     * True when the run was started in the background (or resumed) and the caller is
     * not awaiting its result inline. Only background runs deliver their result back
     * into the conversation; a foreground sync run already returns it as the tool
     * result, so re-delivering would duplicate it.
     */
    background: boolean;
}
/** Per-execution options shared by sync, background, and resume runs. */
export interface ExecOptions {
    /** Replay these journaled agent results for the unchanged prefix (resume). */
    resumeJournal?: Map<number, JournalEntry>;
    /** Cap on total agents for this run. */
    maxAgents?: number;
    /** Per-agent timeout in milliseconds. null/omitted means no hard timeout. */
    agentTimeoutMs?: number | null;
    /** Host signal (e.g. tool/Esc) that should abort this run when fired. */
    externalSignal?: AbortSignal;
    /** Called with the live snapshot on every progress event. */
    onProgress?: (snapshot: WorkflowSnapshot) => void;
    /** Hard token budget for this run; once spent reaches it, agent() throws. */
    tokenBudget?: number | null;
    /** Resume: token usage already spent before this execution. */
    initialTokenUsage?: {
        input: number;
        output: number;
        total: number;
        cost?: number;
        cacheRead?: number;
        cacheWrite?: number;
    };
    /** Max concurrent agents for this execution. */
    concurrency?: number;
    /** Retry attempts after recoverable agent failures for this execution. */
    agentRetries?: number;
    /** Resolve a checkpoint() question with a human reply (only for UI-bearing runs). */
    confirm?: (promptText: string, options: unknown) => Promise<unknown>;
    /**
     * Per-run tools override. When provided, agents in this run use these tools
     * instead of the manager's default coding tools. Use this to give specific
     * runs access to additional capabilities (e.g. web search/fetch for research).
     */
    tools?: ToolDefinition[];
    /**
     * Called when the workflow enters a new phase (declared via meta.phases or
     * phase() in the script). Use to surfacephase progress in an external UI.
     */
    onPhase?: (title: string) => void;
}
export interface WorkflowManagerOptions {
    cwd?: string;
    concurrency?: number;
    /** Resolve a saved-workflow name to its script, enabling nested `workflow('name')`. */
    loadSavedWorkflow?: (name: string) => string | undefined;
    /** Inject a custom agent runner (tests); defaults to a real subagent session. */
    agent?: Pick<WorkflowAgent, "run">;
    /** The session's main model (provider/id), for auto-tiering explore agents. */
    mainModel?: string;
    /**
     * The host Pi session's model registry. When provided, workflow subagents
     * resolve models against the same registry as the main session, including
     * extension-registered providers such as ollama-cloud.
     */
    modelRegistry?: ModelRegistry;
    /** The pi session id to tag runs with (see setSessionId). */
    sessionId?: string;
    /** Default per-agent timeout when a run does not pass agentTimeoutMs. null means no hard timeout. */
    defaultAgentTimeoutMs?: number | null;
    /** Default retry attempts after recoverable agent failures. */
    defaultAgentRetries?: number;
    /**
     * Persist each subagent transcript as a real pi session file under the
     * standard sessions directory. Default false (in-memory, discarded).
     */
    persistAgentSessions?: boolean;
}
export declare class WorkflowManager extends EventEmitter {
    private runs;
    private persistence;
    private cwd;
    private concurrency;
    /** Cached persistence.list() — invalidated only on add/delete, never on saves. */
    private _runListCache;
    /** Per-run debounce timers for Fix 2 debounced persistence. */
    private _persistTimers;
    private loadSavedWorkflow?;
    private agent?;
    /** The session's main model (provider/id), for auto-tiering explore agents. */
    private mainModel?;
    /** The host Pi session's model registry, shared with subagents. */
    private modelRegistry?;
    /** The current pi session id; runs are stamped with it and listRuns() filters by it. */
    private sessionId?;
    private defaultAgentTimeoutMs;
    private defaultAgentRetries;
    private persistAgentSessions;
    /** RunIds with an execution that has not settled yet (guards resume vs abort). */
    private inflightRuns;
    /**
     * Per-run ExecOptions captured at start. Custom tool definitions carry
     * functions, so they cannot round-trip through the JSON persisted state;
     * keeping them here preserves a run's tool set across an in-process resume.
     */
    private execOptions;
    constructor(options?: WorkflowManagerOptions);
    /** Bind the manager to the current pi session, so new runs are tagged with it and
     * the navigator/task-panel show only this session's runs (set on session_start). */
    setSessionId(id: string | undefined): void;
    /**
     * On startup, any persisted run still marked "running" belongs to a process
     * that died mid-run (this fresh manager has it nowhere in memory). Reconcile it
     * to "paused" — never "failed" — so its journal is preserved and resume() can
     * replay the completed prefix and finish the rest.
     */
    private recoverStaleRuns;
    /** Set the session's main model (provider/id). Used to auto-tier explore agents. */
    setMainModel(spec: string | undefined): void;
    /** Set the host session's model registry so subagents resolve models consistently. */
    setModelRegistry(registry: ModelRegistry): void;
    /**
     * The host session's model registry, when set. Read lazily (e.g. by the
     * workflow tool's model routing guideline) since `setModelRegistry` is called
     * from `session_start`, which runs after the tool is created — a snapshot
     * taken at tool-creation time would miss it.
     */
    getModelRegistry(): ModelRegistry | undefined;
    /**
     * Start a workflow in the background.
     * Returns immediately with a run ID; the workflow executes asynchronously.
     */
    startInBackground(script: string, args?: unknown, exec?: ExecOptions): {
        runId: string;
        promise: Promise<WorkflowRunResult>;
    };
    /**
     * Execute a workflow synchronously (blocking) while still tracking it like a
     * background run, so the `/workflows` navigator and the live task panel see it.
     * `onProgress` fires on every progress event with the current snapshot, letting
     * a caller (e.g. the workflow tool) drive its own inline display.
     */
    runSync(script: string, args?: unknown, exec?: ExecOptions): Promise<WorkflowRunResult>;
    /** Build a fresh managed run with an empty snapshot. */
    private createManaged;
    private executeRun;
    private releaseRunLease;
    /**
     * Schedule a persist. Intermediate states are debounced (500ms trailing edge)
     * so bursts of per-agent events coalesce into a single write; terminal states
     * flush immediately. The captured `ManagedRun` reference is mutated in place
     * by the engine, so the delayed write naturally picks up all later mutations.
     */
    persistRun(managed: ManagedRun, immediate?: boolean): void;
    /** Cancel a pending debounced write for `runId` without flushing. */
    private _flushPersistTimer;
    private _writePersistedState;
    /** Pure projection of a live managed run onto its persisted shape. */
    private _buildPersistedState;
    /**
     * Pause a running workflow.
     */
    pause(runId: string): boolean;
    /**
     * Resume an interrupted run: replay journaled results for the unchanged prefix
     * and run the rest live. Returns false if there is nothing resumable.
     */
    resume(runId: string): Promise<boolean>;
    /**
     * Stop a running workflow.
     */
    stop(runId: string): boolean;
    /**
     * Get status of a specific run.
     */
    getRun(runId: string): ManagedRun | undefined;
    /**
     * Lightweight run summaries for UI rendering — serves from the manager's
     * in-memory run map + a cached projection of persisted runs, so the panel
     * and navigator never have to readdir/readFile/JSON.parse the full run files.
     * Returns the same shape as listRuns() (PersistedRunState) but with agents
     * capped at 0 for persisted-only runs (the UI only needs counts, not full
     * agent detail, for finished runs).
     */
    private _summaryCache;
    private _summaryCacheVersion;
    private _runListCacheVersion;
    listRuns(): PersistedRunState[];
    /** Snapshot version of listRuns() for the live panel/navigator — avoids
     * per-render readdir+JSON.parse by serving counts from the in-memory map
     * and a versioned cache for persisted-only runs. */
    getRunSummaries(): PersistedRunState[];
    /** All persisted runs regardless of session (used by cross-session recovery). */
    listAllRuns(): PersistedRunState[];
    private _invalidateListCache;
    /**
     * Get snapshot of a run.
     */
    getSnapshot(runId: string): WorkflowSnapshot | null;
    /**
     * Delete a persisted run. Refuses while the run's execution is still
     * settling: executeRun()'s finally persists terminal state, which would
     * resurrect a deleted run (and releasing the lease early would let a second
     * execution start while the first is still winding down).
     */
    deleteRun(runId: string): boolean;
    /**
     * Get the persistence layer (for saving workflows).
     */
    getPersistence(): RunPersistence;
}
