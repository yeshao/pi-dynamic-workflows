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
export function buildRunSummary(
	result: WorkflowRunResult,
	snapshot: WorkflowSnapshot,
): RunSummary {
	const agents = snapshot.agents;
	const done = agents.filter((a) => a.status === "done").length;
	const errors = agents.filter((a) => a.status === "error").length;

	const agentsPerPhase = new Map<string, AgentMetrics[]>();
	for (const agent of agents) {
		const key = agent.phase || "(no phase)";
		const list = agentsPerPhase.get(key) ?? [];
		list.push({
			label: agent.label,
			phase: key,
			status: agent.status,
			tokens: agent.tokens ?? 0,
			durationMs:
				agent.endedAt && agent.startedAt
					? agent.endedAt.getTime() - agent.startedAt.getTime()
					: 0,
			model: agent.model ?? "",
		});
		agentsPerPhase.set(key, list);
	}

	return {
		totalAgents: agents.length,
		done,
		errors,
		totalTokens: result.tokenUsage?.total ?? 0,
		totalCost: result.tokenUsage?.cost ?? 0,
		durationMs: result.durationMs,
		agentsPerPhase,
	};
}

/** Format a duration as seconds. */
function fmtDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	return `${(ms / 1000).toFixed(1)}s`;
}

/** Format tokens compactly: 980, 12.4K, 1.3M. */
function fmtTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1000) return `${Math.round(n)}`;
	if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * Render the full post-run dashboard as a markdown string suitable for
 * display in the conversation.
 */
export function renderRunDashboard(
	result: WorkflowRunResult,
	snapshot: WorkflowSnapshot,
): string {
	const summary = buildRunSummary(result, snapshot);
	const lines: string[] = [];

	// Header
	lines.push(`## ◆ Workflow complete: ${result.meta.name}`);
	lines.push("");
	lines.push(result.meta.description);
	lines.push("");

	// Summary line
	const statusStr =
		summary.errors > 0
			? `${summary.done}/${summary.totalAgents} done, ${summary.errors} errors`
			: `${summary.done}/${summary.totalAgents} done`;
	const costStr =
		summary.totalCost > 0 ? ` · $${summary.totalCost.toFixed(4)}` : "";
	lines.push(
		`**${statusStr}** · ${fmtTokens(summary.totalTokens)} tokens${costStr} · ${fmtDuration(summary.durationMs)}`,
	);
	lines.push("");

	// Phase breakdown
	if (summary.agentsPerPhase.size > 0) {
		lines.push("### Phases");
		for (const [phase, agents] of summary.agentsPerPhase) {
			const phaseTokens = agents.reduce((s, a) => s + a.tokens, 0);
			const phaseDuration = agents.reduce((s, a) => s + a.durationMs, 0);
			const phaseDone = agents.filter((a) => a.status === "done").length;
			lines.push(
				`  **${phase}** — ${phaseDone}/${agents.length} done · ${fmtTokens(phaseTokens)} tok · ${fmtDuration(phaseDuration)}`,
			);
		}
		lines.push("");
	}

	// Per-agent table (compact)
	lines.push("### Agents");
	lines.push("| # | Phase | Agent | Status | Tokens | Duration |");
	lines.push("|---|-------|-------|--------|--------|----------|");
	for (const agent of snapshot.agents.slice(0, 50)) {
		const tokens = agent.tokens ? fmtTokens(agent.tokens) : "—";
		const dur =
			agent.endedAt && agent.startedAt
				? fmtDuration(agent.endedAt.getTime() - agent.startedAt.getTime())
				: "—";
		const statusIcon =
			agent.status === "done" ? "✓" : agent.status === "error" ? "✗" : "·";
		lines.push(
			`| ${agent.id} | ${agent.phase || "—"} | ${agent.label.slice(0, 30)} | ${statusIcon} ${agent.status} | ${tokens} | ${dur} |`,
		);
	}
	if (snapshot.agents.length > 50) {
		lines.push(`| ... | | ${snapshot.agents.length - 50} more agents | | | |`);
	}
	lines.push("");

	// Final result preview
	if (result.result !== undefined && result.result !== null) {
		const resultStr =
			typeof result.result === "string"
				? result.result
				: JSON.stringify(result.result, null, 2);
		const truncated =
			resultStr.length > 2000
				? `${resultStr.slice(0, 2000)}\n... (truncated, ${resultStr.length} chars total)`
				: resultStr;
		lines.push("### Result");
		lines.push("```json");
		lines.push(truncated);
		lines.push("```");
	}

	return lines.join("\n");
}

/**
 * Build a short one-line summary for use in compact displays.
 */
export function runSummaryLine(result: WorkflowRunResult): string {
	const tokens = result.tokenUsage?.total ?? 0;
	const cost = result.tokenUsage?.cost ?? 0;
	const costStr = cost > 0 ? `, $${cost.toFixed(4)}` : "";
	return `${result.meta.name}: ${result.agentCount} agents, ${fmtTokens(tokens)} tok${costStr}, ${(result.durationMs / 1000).toFixed(1)}s`;
}
