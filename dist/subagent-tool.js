/**
 * Direct subagent tool — mirrors Claude Code's `Agent` tool.
 *
 * Lets the assistant spawn a single isolated subagent without writing a full
 * workflow script. The subagent gets a specific role, an assignment, optional
 * extra context, and an optional model/tier override. It runs in an in-memory
 * session (no parent history leakage) and returns its result inline.
 */
import { defineTool, } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { listAvailableModelSpecs, WorkflowAgent } from "./agent.js";
import { resolveAgentType } from "./agent-registry.js";
import { WorkflowError, WorkflowErrorCode } from "./errors.js";
const subagentToolSchema = Type.Object({
    assignment: Type.String({
        description: "The task for the subagent to perform. Be specific and self-contained.",
    }),
    role: Type.Optional(Type.String({
        description: "Short role label (e.g. 'researcher', 'code-reviewer', 'explorer'). Used as a display label and to look up a named agentType definition.",
    })),
    context: Type.Optional(Type.String({
        description: "Additional context the subagent needs (file paths, prior findings, constraints). Appended to the assignment.",
    })),
    model: Type.Optional(Type.String({
        description: "Model override as `provider/modelId` or bare `modelId`. Takes precedence over tier and the session default.",
    })),
    tier: Type.Optional(Type.String({
        description: "Coarse model tier ('small' | 'medium' | 'big'), resolved from the user's /workflows-models config. An explicit model takes precedence.",
    })),
    tools: Type.Optional(Type.Array(Type.String(), {
        description: "Tool allowlist — restrict this subagent to these coding-tool names. When omitted, the subagent gets all coding tools (or the agentType definition's allowlist).",
    })),
    agentType: Type.Optional(Type.String({
        description: "Name of a registered subagent definition (.pi/agents/<name>.md). Binds that definition's tools, model, and role prompt to this agent. An explicit model still overrides the definition's model.",
    })),
});
export function createSubagentTool(options = {}) {
    const cwd = options.cwd ?? process.cwd();
    const mainModel = options.mainModel;
    const modelRegistry = options.modelRegistry;
    return defineTool({
        name: "workflow-subagent",
        label: "Workflow Subagent",
        description: "Dispatch a task to an isolated workflow subagent session with a specific role. Returns the subagent's result inline. Use for focused, single-step tasks (research, review, exploration) without a full workflow.",
        promptSnippet: "Spawn an isolated workflow subagent for a focused task.",
        promptGuidelines: [
            "Use workflow-subagent for a SINGLE focused task: one research question, one code review, one file exploration, one analysis.",
            "For workflow-subagent, `assignment` is required and must be self-contained — the workflow-subagent sees ONLY its role prompt, this assignment, and any `context` you provide. It does NOT see the conversation history.",
            "For workflow-subagent, prefer `role` (e.g. 'researcher', 'code-reviewer') for common roles. Use `agentType` to route to a reusable .pi/agents/<name>.md definition that binds tools + model + prompt.",
            "For workflow-subagent, use `tools` to restrict what the workflow-subagent can do (e.g. ['read', 'grep', 'find']) for read-only research agents.",
            "For workflow-subagent, use `model` or `tier` when the task needs a specific capability level: 'small' for quick exploration, 'big' for deep analysis.",
            "Do NOT use workflow-subagent for multi-step workflows — use the `workflow` tool instead. Do NOT use workflow-subagent to spawn agents that then spawn more agents.",
            `Available models: ${listAvailableModelSpecs(modelRegistry).join(", ") || "(none configured)"}`,
        ].filter(Boolean),
        parameters: subagentToolSchema,
        prepareArguments(args) {
            if (!args || typeof args !== "object")
                throw new Error("workflow-subagent requires an object argument");
            const value = args;
            if (typeof value.assignment !== "string" || !value.assignment.trim()) {
                throw new Error("workflow-subagent requires a non-empty `assignment` string");
            }
            return {
                ...value,
                assignment: value.assignment.trim(),
            };
        },
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            const input = params;
            // Resolve a named agentType to its bound definition (tools/model/prompt).
            const agentDef = input.agentType
                ? (options.loadAgentType?.(input.agentType) ??
                    resolveAgentType(input.agentType, loadAgentRegistrySafe(cwd)))
                : undefined;
            if (input.agentType && !agentDef) {
                console.warn(`[workflow-subagent] unknown agentType "${input.agentType}"; using default tools/model`);
            }
            // Model precedence: explicit model > agentType.model > tier > session default.
            const effectiveModel = input.model ?? agentDef?.model;
            const effectiveTier = input.tier;
            // Tool policy: explicit tools > agentType.tools > all coding tools.
            const toolNames = input.tools ?? agentDef?.tools;
            // Build the system prompt: agentType body (if any) + role label + context.
            const promptParts = [];
            if (agentDef?.prompt)
                promptParts.push(agentDef.prompt);
            if (input.role)
                promptParts.push(`Role: ${input.role}`);
            if (input.context)
                promptParts.push(`## Context\n${input.context}`);
            promptParts.push(`## Assignment\n${input.assignment}`);
            const fullPrompt = promptParts.join("\n\n");
            const agent = new WorkflowAgent({
                cwd,
                tools: createCodingTools(cwd),
                mainModel,
                modelRegistry,
            });
            try {
                const result = await agent.run(fullPrompt, {
                    label: input.role ?? input.agentType ?? "workflow-subagent",
                    model: effectiveModel,
                    tier: effectiveTier,
                    toolNames,
                    disallowedToolNames: agentDef?.disallowedTools,
                    signal,
                    onHistory: (history) => {
                        // Forward progress via onUpdate for live display.
                        const lastAssistant = [...history]
                            .reverse()
                            .find((h) => h.role === "assistant");
                        if (lastAssistant?.kind === "text") {
                            onUpdate?.({
                                content: [{ type: "text", text: lastAssistant.text }],
                                details: undefined,
                            });
                        }
                    },
                });
                // Format the result.
                const resultText = typeof result === "string" ? result : JSON.stringify(result, null, 2);
                const truncated = resultText.length > 5000
                    ? `${resultText.slice(0, 5000)}\n... (truncated)`
                    : resultText;
                return {
                    content: [{ type: "text", text: truncated }],
                    details: {
                        role: input.role ?? input.agentType ?? "workflow-subagent",
                        model: effectiveModel ?? mainModel ?? "(session default)",
                        agentType: input.agentType ?? null,
                        assignment: input.assignment,
                        result: resultText,
                    },
                };
            }
            catch (error) {
                const message = error instanceof WorkflowError
                    ? error.message
                    : error instanceof Error
                        ? error.message
                        : String(error);
                throw new WorkflowError(`Workflow-subagent failed: ${message}`, error instanceof WorkflowError
                    ? error.code
                    : WorkflowErrorCode.AGENT_EMPTY_OUTPUT, { recoverable: true });
            }
        },
        renderCall(_args, theme) {
            return new Text(theme.fg("toolTitle", theme.bold("workflow-subagent")), 0, 0);
        },
        renderResult(result, { isPartial }, theme) {
            const text = result.content?.[0];
            const raw = text?.type === "text" ? text.text : theme.fg("muted", "workflow-subagent");
            const clean = raw
                .replace(/\*\*/g, "")
                .replace(/```[a-z]*\n/g, "")
                .replace(/```/g, "")
                .replace(/^##+\s*/gm, "")
                .trim();
            return new Text(clean || theme.fg("muted", "workflow-subagent"), 0, 0);
        },
    });
}
// Helper to avoid circular imports.
import { createCodingTools } from "@earendil-works/pi-coding-agent";
import { loadAgentRegistry } from "./agent-registry.js";
function loadAgentRegistrySafe(cwd) {
    try {
        return loadAgentRegistry(cwd);
    }
    catch {
        return new Map();
    }
}
