/**
 * Post-run dashboard — a self-contained text artifact summarizing a completed
 * workflow run: DAG-like phase view, per-agent metrics, token/cost breakdown,
 * and the final result. Mirrors OMA's renderTeamRunDashboard but as a compact
 * terminal-friendly report delivered into the conversation.
 */
import type { WorkflowSnapshot } from "./display.js";
import type { WorkflowRunResult } from "./workflow.js";
/** One agent's metrics in the report. */
interface AgentMetrics {
    label: string;
    phase: string;
    status: string;
    tokens: number;
    durationMs: number;
    model: string;
}
/** Aggregate token/cost summary. */
interface RunSummary {
    totalAgents: number;
    done: number;
    errors: number;
    totalTokens: number;
    totalCost: number;
    durationMs: number;
    agentsPerPhase: Map<string, AgentMetrics[]>;
}
/**
 * Build aggregate metrics from a workflow result + snapshot.
 */
export declare function buildRunSummary(result: WorkflowRunResult, snapshot: WorkflowSnapshot): RunSummary;
/**
 * Render the full post-run dashboard as a markdown string suitable for
 * display in the conversation.
 */
export declare function renderRunDashboard(result: WorkflowRunResult, snapshot: WorkflowSnapshot): string;
/**
 * Build a short one-line summary for use in compact displays.
 */
export declare function runSummaryLine(result: WorkflowRunResult): string;
export {};
