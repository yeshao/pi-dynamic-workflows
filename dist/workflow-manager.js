/**
 * Workflow manager for background execution, pause/resume, and run management.
 */
import { EventEmitter } from "node:events";
import { WorkflowAgent } from "./agent.js";
import { preview } from "./display.js";
import { WorkflowError, WorkflowErrorCode } from "./errors.js";
import { createRunPersistence, generateRunId, } from "./run-persistence.js";
import { parseWorkflowScript, runWorkflow, } from "./workflow.js";
export class WorkflowManager extends EventEmitter {
    runs = new Map();
    persistence;
    cwd;
    concurrency;
    /** Cached persistence.list() — invalidated only on add/delete, never on saves. */
    _runListCache = null;
    /** Per-run debounce timers for Fix 2 debounced persistence. */
    _persistTimers = new Map();
    loadSavedWorkflow;
    agent;
    /** The session's main model (provider/id), for auto-tiering explore agents. */
    mainModel;
    /** The host Pi session's model registry, shared with subagents. */
    modelRegistry;
    /** The current pi session id; runs are stamped with it and listRuns() filters by it. */
    sessionId;
    defaultAgentTimeoutMs;
    defaultAgentRetries;
    persistAgentSessions;
    /** RunIds with an execution that has not settled yet (guards resume vs abort). */
    inflightRuns = new Set();
    /**
     * Per-run ExecOptions captured at start. Custom tool definitions carry
     * functions, so they cannot round-trip through the JSON persisted state;
     * keeping them here preserves a run's tool set across an in-process resume.
     */
    execOptions = new Map();
    constructor(options = {}) {
        super();
        // Node throws ERR_UNHANDLED_ERROR when 'error' is emitted with no listener.
        // The shipped extension registers one, but headless/direct embedders do
        // not — without this sink, executeRun()'s catch would abort before its
        // terminal persist and lease release.
        this.on("error", () => { });
        this.cwd = options.cwd ?? process.cwd();
        this.concurrency = options.concurrency ?? 8;
        this.loadSavedWorkflow = options.loadSavedWorkflow;
        this.agent = options.agent;
        this.mainModel = options.mainModel;
        this.modelRegistry = options.modelRegistry;
        this.sessionId = options.sessionId;
        this.defaultAgentTimeoutMs = options.defaultAgentTimeoutMs ?? null;
        this.defaultAgentRetries = options.defaultAgentRetries ?? 0;
        this.persistAgentSessions = options.persistAgentSessions ?? false;
        this.persistence = createRunPersistence(this.cwd);
        this.recoverStaleRuns();
    }
    /** Bind the manager to the current pi session, so new runs are tagged with it and
     * the navigator/task-panel show only this session's runs (set on session_start). */
    setSessionId(id) {
        this.sessionId = id;
    }
    /**
     * On startup, any persisted run still marked "running" belongs to a process
     * that died mid-run (this fresh manager has it nowhere in memory). Reconcile it
     * to "paused" — never "failed" — so its journal is preserved and resume() can
     * replay the completed prefix and finish the rest.
     */
    recoverStaleRuns() {
        try {
            for (const p of this.listAllRuns()) {
                if (p.status === "running" && !this.runs.has(p.runId)) {
                    const lease = this.persistence.acquireRunLease(p.runId);
                    if (!lease)
                        continue;
                    try {
                        this.persistence.save({ ...p, status: "paused" });
                    }
                    finally {
                        this.persistence.releaseRunLease(lease);
                    }
                }
            }
            this._invalidateListCache();
        }
        catch {
            // Recovery is best-effort; never let it block manager construction.
        }
    }
    /** Set the session's main model (provider/id). Used to auto-tier explore agents. */
    setMainModel(spec) {
        this.mainModel = spec;
    }
    /** Set the host session's model registry so subagents resolve models consistently. */
    setModelRegistry(registry) {
        this.modelRegistry = registry;
    }
    /**
     * The host session's model registry, when set. Read lazily (e.g. by the
     * workflow tool's model routing guideline) since `setModelRegistry` is called
     * from `session_start`, which runs after the tool is created — a snapshot
     * taken at tool-creation time would miss it.
     */
    getModelRegistry() {
        return this.modelRegistry;
    }
    /**
     * Start a workflow in the background.
     * Returns immediately with a run ID; the workflow executes asynchronously.
     */
    startInBackground(script, args, exec = {}) {
        const parsed = parseWorkflowScript(script);
        const slug = parsed.meta.name
            ? parsed.meta.name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 40) || "workflow"
            : "";
        const runId = slug ? `${slug}-${generateRunId()}` : generateRunId();
        const controller = new AbortController();
        const lease = this.persistence.acquireRunLease(runId);
        if (!lease)
            throw new Error(`Could not acquire workflow run lease for ${runId}`);
        const managed = {
            runId,
            status: "running",
            snapshot: {
                name: parsed.meta.name,
                description: parsed.meta.description,
                phases: parsed.meta.phases?.map((p) => p.title) ?? [],
                logs: [],
                agents: [],
                agentCount: 0,
                runningCount: 0,
                doneCount: 0,
                errorCount: 0,
            },
            controller,
            startedAt: new Date(),
            script,
            args,
            journal: [],
            background: true,
            lease,
        };
        this.runs.set(runId, managed);
        this.execOptions.set(runId, exec);
        this._invalidateListCache();
        try {
            // Persist initial state
            this.persistence.save({
                runId,
                workflowName: parsed.meta.name,
                script,
                args,
                sessionId: this.sessionId,
                status: "running",
                phases: managed.snapshot.phases,
                agents: [],
                logs: [],
                startedAt: managed.startedAt.toISOString(),
                updatedAt: managed.startedAt.toISOString(),
            });
        }
        catch (err) {
            this.releaseRunLease(managed);
            this.runs.delete(runId);
            throw err;
        }
        // Run workflow asynchronously.
        // Attach a side-channel catch to prevent Node.js unhandled-rejection crashes
        // when a workflow is aborted/paused/stopped — executeRun()'s catch block
        // already records status/event/persist, but the promise still rejects.
        // The original promise is returned so callers can await it in try/catch.
        const promise = this.executeRun(managed, script, args, exec);
        promise.catch(() => { });
        return { runId, promise };
    }
    /**
     * Execute a workflow synchronously (blocking) while still tracking it like a
     * background run, so the `/workflows` navigator and the live task panel see it.
     * `onProgress` fires on every progress event with the current snapshot, letting
     * a caller (e.g. the workflow tool) drive its own inline display.
     */
    async runSync(script, args, exec = {}) {
        const managed = this.createManaged(script, args);
        const lease = this.persistence.acquireRunLease(managed.runId);
        if (!lease)
            throw new Error(`Could not acquire workflow run lease for ${managed.runId}`);
        managed.lease = lease;
        this.runs.set(managed.runId, managed);
        this.execOptions.set(managed.runId, exec);
        this._invalidateListCache();
        // Persist the initial state immediately so listRuns()/the task panel can see
        // the run the moment it starts, not only after the first agent journals.
        this.persistRun(managed);
        return this.executeRun(managed, script, args, exec);
    }
    /** Build a fresh managed run with an empty snapshot. */
    createManaged(script, args) {
        const parsed = parseWorkflowScript(script);
        const slug = parsed.meta.name
            ? parsed.meta.name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "-")
                .replace(/^-+|-+$/g, "")
                .slice(0, 40) || "workflow"
            : "";
        const runId = slug ? `${slug}-${generateRunId()}` : generateRunId();
        return {
            runId,
            status: "running",
            snapshot: {
                name: parsed.meta.name,
                description: parsed.meta.description,
                phases: parsed.meta.phases?.map((p) => p.title) ?? [],
                logs: [],
                agents: [],
                agentCount: 0,
                runningCount: 0,
                doneCount: 0,
                errorCount: 0,
            },
            controller: new AbortController(),
            startedAt: new Date(),
            script,
            args,
            journal: [],
            background: false,
        };
    }
    async executeRun(managed, script, args, exec = {}) {
        const { resumeJournal, maxAgents, agentTimeoutMs, externalSignal, onProgress, tokenBudget, initialTokenUsage, concurrency, agentRetries, confirm, tools: execTools, onPhase: execOnPhase, } = exec;
        const resolvedAgentTimeoutMs = agentTimeoutMs !== undefined
            ? agentTimeoutMs
            : this.defaultAgentTimeoutMs;
        const resolvedConcurrency = concurrency ?? this.concurrency;
        const resolvedAgentRetries = agentRetries ?? this.defaultAgentRetries;
        const progress = () => onProgress?.(managed.snapshot);
        // Two concurrent agents may share a custom label (labels are recommended
        // unique, not enforced), so attribute end/history events by the deterministic
        // callIndex; fall back to the most recent running row for legacy events.
        const findRunningAgent = (event) => {
            const agents = managed.snapshot.agents;
            if (event.callIndex != null) {
                const byIndex = agents.find((a) => a.callIndex === event.callIndex);
                if (byIndex)
                    return byIndex;
            }
            for (let i = agents.length - 1; i >= 0; i--) {
                if (agents[i].label === event.label && agents[i].status === "running") {
                    return agents[i];
                }
            }
            return undefined;
        };
        // Per-run tools override: when the caller passed tools (e.g. web tools
        // for deep-research), build a dedicated agent runner scoped to this run.
        const resolvedAgent = execTools
            ? {
                run: (prompt, opts) => new WorkflowAgent({
                    tools: execTools,
                    mainModel: this.mainModel,
                    modelRegistry: this.modelRegistry,
                }).run(prompt, opts),
            }
            : this.agent;
        // Let a host abort (e.g. Esc during a blocking tool call) cancel this run.
        if (externalSignal) {
            if (externalSignal.aborted)
                managed.controller.abort();
            else
                externalSignal.addEventListener("abort", () => managed.controller.abort(), { once: true });
        }
        try {
            this.inflightRuns.add(managed.runId);
            const result = await runWorkflow(script, {
                cwd: this.cwd,
                runId: managed.runId,
                args,
                agent: resolvedAgent,
                mainModel: this.mainModel,
                modelRegistry: this.modelRegistry,
                persistAgentSessions: this.persistAgentSessions,
                signal: managed.controller.signal,
                concurrency: resolvedConcurrency,
                agentRetries: resolvedAgentRetries,
                maxAgents,
                agentTimeoutMs: resolvedAgentTimeoutMs,
                tokenBudget,
                initialTokenUsage,
                confirm,
                loadSavedWorkflow: this.loadSavedWorkflow,
                resumeJournal,
                resumeFromRunId: resumeJournal ? managed.runId : undefined,
                onAgentJournal: (entry) => {
                    // Append (crash-safe-ish): keep the latest entry per index, then persist.
                    managed.journal = managed.journal.filter((e) => e.index !== entry.index);
                    managed.journal.push(entry);
                    this.persistRun(managed);
                },
                onLog: (message) => {
                    managed.snapshot.logs.push(message);
                    this.emit("log", { runId: managed.runId, message });
                    progress();
                },
                onPhase: (title) => {
                    managed.snapshot.currentPhase = title;
                    if (!managed.snapshot.phases.includes(title)) {
                        managed.snapshot.phases.push(title);
                    }
                    this.emit("phase", { runId: managed.runId, title });
                    progress();
                    execOnPhase?.(title);
                },
                onAgentStart: (event) => {
                    managed.snapshot.agents.push({
                        id: managed.snapshot.agents.length + 1,
                        label: event.label,
                        phase: event.phase,
                        prompt: event.prompt,
                        status: "running",
                        model: event.model,
                        callIndex: event.callIndex,
                        startedAt: new Date(),
                    });
                    this.emit("agentStart", { runId: managed.runId, ...event });
                    progress();
                },
                onAgentEnd: (event) => {
                    const agent = findRunningAgent(event);
                    if (agent) {
                        agent.endedAt = new Date();
                        agent.status = event.result === null ? "error" : "done";
                        agent.resultPreview = preview(event.result);
                        agent.error = event.error;
                        agent.errorCode = event.errorCode;
                        agent.recoverable = event.recoverable;
                        agent.tokens = event.tokens;
                        if (event.model)
                            agent.model = event.model;
                    }
                    this.emit("agentEnd", { runId: managed.runId, ...event });
                    progress();
                },
                onAgentHistory: (event) => {
                    const agent = findRunningAgent(event);
                    if (agent) {
                        agent.history = event.history;
                    }
                    this.emit("agentHistory", { runId: managed.runId, ...event });
                    progress();
                },
                onTokenUsage: (usage) => {
                    managed.snapshot.tokenUsage = usage;
                    this.emit("tokenUsage", { runId: managed.runId, usage });
                    progress();
                },
            });
            managed.status = "completed";
            managed.result = result;
            this.emit("complete", { runId: managed.runId, result });
            return result;
        }
        catch (error) {
            const workflowError = error instanceof WorkflowError
                ? error
                : new WorkflowError(error instanceof Error ? error.message : String(error), WorkflowErrorCode.WORKFLOW_ABORTED, { recoverable: true });
            const usageLimitPaused = !managed.controller.signal.aborted &&
                workflowError.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT;
            if (managed.controller.signal.aborted) {
                // Intentional abort (pause/stop/Esc) — preserve status set by pause()/stop()
                if (managed.status === "running") {
                    managed.status = "aborted";
                }
            }
            else if (usageLimitPaused) {
                // Provider quota/usage limit: NOT a failure. Checkpoint the run as paused so
                // the persisted journal (completed agent results) is replayed by resume()
                // once the budget refills — instead of the user starting from scratch.
                managed.status = "paused";
            }
            else {
                managed.status = "failed";
            }
            managed.error = workflowError;
            if (usageLimitPaused) {
                this.emit("paused", {
                    runId: managed.runId,
                    reason: "usage_limit",
                    error: workflowError,
                    resetHint: workflowError.resetHint,
                });
            }
            else {
                this.emit("error", { runId: managed.runId, error: workflowError });
            }
            throw workflowError;
        }
        finally {
            // Terminal persist + lease release always run — including when an
            // emit() listener throws. The lease stays held until the aborted
            // execution settles, so resume() cannot start a second execution of
            // the same runId that the first one would then overwrite.
            this.persistRun(managed, true);
            this.releaseRunLease(managed);
            this.inflightRuns.delete(managed.runId);
        }
    }
    releaseRunLease(managed) {
        if (!managed.lease)
            return;
        this.persistence.releaseRunLease(managed.lease);
        managed.lease = undefined;
    }
    /**
     * Schedule a persist. Intermediate states are debounced (500ms trailing edge)
     * so bursts of per-agent events coalesce into a single write; terminal states
     * flush immediately. The captured `ManagedRun` reference is mutated in place
     * by the engine, so the delayed write naturally picks up all later mutations.
     */
    persistRun(managed, immediate = false) {
        const runId = managed.runId;
        if (immediate) {
            this._flushPersistTimer(runId);
            // Invalidate the summary cache so the live panel/navigator reflects the
            // terminal run transition (completed/failed/aborted/paused/stopped)
            // on the next getRenderSummaries() call — without this, stale
            // in-progress summaries persist until the next add/delete.
            this._summaryCache = null;
            this._writePersistedState(managed);
            return;
        }
        const existing = this._persistTimers.get(runId);
        if (existing)
            clearTimeout(existing);
        this._persistTimers.set(runId, setTimeout(() => {
            this._persistTimers.delete(runId);
            const live = this.runs.get(runId);
            if (live)
                this._writePersistedState(live);
        }, 500).unref());
    }
    /** Cancel a pending debounced write for `runId` without flushing. */
    _flushPersistTimer(runId) {
        const t = this._persistTimers.get(runId);
        if (t) {
            clearTimeout(t);
            this._persistTimers.delete(runId);
        }
    }
    // _flushPersist removed: was never called. The immediate path in persistRun()
    // calls _flushPersistTimer() + _writePersistedState() directly (same logic,
    // inlined). Keeping it once the inlining landed would only add a dead method.
    _writePersistedState(managed) {
        try {
            this.persistence.save(this._buildPersistedState(managed));
        }
        catch (err) {
            console.warn("[workflow-manager] Persist run failed:", err);
        }
    }
    /** Pure projection of a live managed run onto its persisted shape. */
    _buildPersistedState(managed) {
        const exec = this.execOptions.get(managed.runId);
        return {
            runId: managed.runId,
            workflowName: managed.snapshot.name,
            // Persist the real script + journal so the run can be resumed. Runs live
            // in workflow run storage — protect via directory permissions, not blanking.
            script: managed.script,
            args: managed.args,
            sessionId: this.sessionId,
            journal: managed.journal,
            status: managed.status,
            exec: exec
                ? {
                    maxAgents: exec.maxAgents,
                    agentTimeoutMs: exec.agentTimeoutMs,
                    tokenBudget: exec.tokenBudget,
                    concurrency: exec.concurrency,
                    agentRetries: exec.agentRetries,
                }
                : undefined,
            pauseReason: managed.status === "paused" &&
                managed.error?.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT
                ? "usage_limit"
                : undefined,
            resetHint: managed.status === "paused" &&
                managed.error?.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT
                ? managed.error.resetHint
                : undefined,
            phases: managed.snapshot.phases,
            currentPhase: managed.snapshot.currentPhase,
            agents: managed.snapshot.agents.map((a) => ({
                ...a,
                // startedAt/endedAt are Date objects set by onAgentEnd/onAgentStart —
                // preserve the agent's actual wall-clock, never overwrite with run-level.
                startedAt: a.startedAt instanceof Date ? a.startedAt.toISOString() : undefined,
                endedAt: a.endedAt instanceof Date ? a.endedAt.toISOString() : undefined,
            })),
            logs: managed.snapshot.logs,
            result: managed.result?.result,
            tokenUsage: managed.snapshot.tokenUsage
                ? {
                    input: managed.snapshot.tokenUsage.input,
                    output: managed.snapshot.tokenUsage.output,
                    total: managed.snapshot.tokenUsage.total,
                    cost: managed.snapshot.tokenUsage.cost,
                    cacheRead: managed.snapshot.tokenUsage.cacheRead,
                    cacheWrite: managed.snapshot.tokenUsage.cacheWrite,
                }
                : undefined,
            startedAt: managed.startedAt.toISOString(),
            updatedAt: new Date().toISOString(),
            completedAt: managed.status === "completed" ? new Date().toISOString() : undefined,
            durationMs: managed.result?.durationMs,
        };
    }
    /**
     * Pause a running workflow.
     */
    pause(runId) {
        const managed = this.runs.get(runId);
        if (managed?.status !== "running")
            return false;
        managed.controller.abort();
        managed.status = "paused";
        this.emit("paused", { runId });
        this.persistRun(managed, true);
        // The lease stays held until executeRun() settles (see its finally), so a
        // resume racing the abort cannot start a second execution immediately.
        return true;
    }
    /**
     * Resume an interrupted run: replay journaled results for the unchanged prefix
     * and run the rest live. Returns false if there is nothing resumable.
     */
    async resume(runId) {
        // Guard: refuse to resume a run that is already running, one whose previous
        // execution is still settling after an abort (pause/stop/Esc), or one that
        // was intentionally aborted. Paused and failed runs can restart.
        const active = this.runs.get(runId);
        if (active?.status === "running")
            return false;
        if (active?.status === "aborted")
            return false;
        if (this.inflightRuns.has(runId))
            return false;
        const persisted = this.persistence.load(runId);
        if (!persisted?.script ||
            persisted.status === "completed" ||
            persisted.status === "aborted")
            return false;
        const lease = this.persistence.acquireRunLease(runId);
        if (!lease)
            return false;
        const controller = new AbortController();
        const managed = {
            runId,
            status: "running",
            snapshot: {
                name: persisted.workflowName,
                phases: persisted.phases ?? [],
                logs: persisted.logs ?? [],
                agents: [],
                agentCount: 0,
                runningCount: 0,
                doneCount: 0,
                errorCount: 0,
            },
            controller,
            startedAt: new Date(),
            script: persisted.script,
            args: persisted.args,
            journal: persisted.journal ?? [],
            background: true,
            lease,
        };
        this.runs.set(runId, managed);
        this._invalidateListCache();
        const resumeJournal = new Map((persisted.journal ?? []).map((e) => [e.index, e]));
        // Replay the options captured at start. Tool definitions live only in
        // memory (functions don't survive JSON), so prefer the in-process copy;
        // the persisted serializable subset fills gaps after a process restart.
        // Callbacks and signals are deliberately NOT replayed — they belong to
        // the old turn and an aborted externalSignal would kill the resumed run.
        const storedExec = this.execOptions.get(runId);
        const exec = {
            tools: storedExec?.tools,
            maxAgents: storedExec?.maxAgents ?? persisted.exec?.maxAgents,
            agentTimeoutMs: storedExec?.agentTimeoutMs ?? persisted.exec?.agentTimeoutMs,
            tokenBudget: storedExec?.tokenBudget ?? persisted.exec?.tokenBudget,
            // Seed spend accrued before the resume so the run-wide budget holds.
            initialTokenUsage: persisted.tokenUsage,
            concurrency: storedExec?.concurrency ?? persisted.exec?.concurrency,
            agentRetries: storedExec?.agentRetries ?? persisted.exec?.agentRetries,
            resumeJournal,
        };
        this.execOptions.set(runId, exec);
        this.emit("resumed", { runId });
        // Run in the background; executeRun records status/errors on the managed run.
        void this.executeRun(managed, persisted.script, persisted.args, exec).catch(() => { });
        return true;
    }
    /**
     * Stop a running workflow.
     */
    stop(runId) {
        const managed = this.runs.get(runId);
        if (!managed ||
            (managed.status !== "running" && managed.status !== "paused"))
            return false;
        managed.controller.abort();
        managed.status = "aborted";
        this.emit("stopped", { runId });
        this.persistRun(managed, true);
        // Lease is released by executeRun()'s finally once this execution settles.
        return true;
    }
    /**
     * Get status of a specific run.
     */
    getRun(runId) {
        return this.runs.get(runId);
    }
    /**
     * Lightweight run summaries for UI rendering — serves from the manager's
     * in-memory run map + a cached projection of persisted runs, so the panel
     * and navigator never have to readdir/readFile/JSON.parse the full run files.
     * Returns the same shape as listRuns() (PersistedRunState) but with agents
     * capped at 0 for persisted-only runs (the UI only needs counts, not full
     * agent detail, for finished runs).
     */
    _summaryCache = null;
    _summaryCacheVersion = 0;
    _runListCacheVersion = 0;
    listRuns() {
        if (this._runListCache === null)
            this._runListCache = this.persistence.list();
        // Overlay live runs so a run tracked in memory reflects its current status
        // even when the cached disk list still shows it as running. The cache is
        // intentionally not invalidated on every save; this merge keeps direct
        // listRuns() consumers (/workflows list) correct without re-reading files.
        const byId = new Map(this._runListCache.map((r) => [r.runId, r]));
        for (const live of this.runs.values()) {
            byId.set(live.runId, this._buildPersistedState(live));
        }
        const all = [...byId.values()];
        return this.sessionId
            ? all.filter((r) => r.sessionId === this.sessionId)
            : all;
    }
    /** Snapshot version of listRuns() for the live panel/navigator — avoids
     * per-render readdir+JSON.parse by serving counts from the in-memory map
     * and a versioned cache for persisted-only runs. */
    getRunSummaries() {
        if (this._summaryCache !== null &&
            this._summaryCacheVersion === this._runListCacheVersion) {
            return this._summaryCache;
        }
        const persisted = this.listRuns();
        const inMemory = new Map(this.runs.entries());
        const merged = persisted.map((p) => {
            const live = inMemory.get(p.runId);
            if (live) {
                inMemory.delete(p.runId);
                return this._buildPersistedState(live);
            }
            return p;
        });
        for (const live of inMemory.values()) {
            merged.push(this._buildPersistedState(live));
        }
        this._summaryCache = merged;
        this._summaryCacheVersion = this._runListCacheVersion;
        return merged;
    }
    /** All persisted runs regardless of session (used by cross-session recovery). */
    listAllRuns() {
        if (this._runListCache === null)
            this._runListCache = this.persistence.list();
        return this._runListCache;
    }
    _invalidateListCache() {
        this._runListCache = null;
        this._summaryCache = null;
    }
    /**
     * Get snapshot of a run.
     */
    getSnapshot(runId) {
        return this.runs.get(runId)?.snapshot ?? null;
    }
    /**
     * Delete a persisted run. Refuses while the run's execution is still
     * settling: executeRun()'s finally persists terminal state, which would
     * resurrect a deleted run (and releasing the lease early would let a second
     * execution start while the first is still winding down).
     */
    deleteRun(runId) {
        const managed = this.runs.get(runId);
        if (managed?.status === "running" || this.inflightRuns.has(runId))
            return false;
        if (managed)
            this.releaseRunLease(managed);
        this.runs.delete(runId);
        this.execOptions.delete(runId);
        this._invalidateListCache();
        return this.persistence.delete(runId);
    }
    /**
     * Get the persistence layer (for saving workflows).
     */
    getPersistence() {
        return this.persistence;
    }
}
