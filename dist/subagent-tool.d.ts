/**
 * Direct subagent tool — mirrors Claude Code's `Agent` tool.
 *
 * Lets the assistant spawn a single isolated subagent without writing a full
 * workflow script. The subagent gets a specific role, an assignment, optional
 * extra context, and an optional model/tier override. It runs in an in-memory
 * session (no parent history leakage) and returns its result inline.
 */
import { type ModelRegistry, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveAgentType } from "./agent-registry.js";
declare const subagentToolSchema: Type.TObject<{
    assignment: Type.TString;
    role: Type.TOptional<Type.TString>;
    context: Type.TOptional<Type.TString>;
    model: Type.TOptional<Type.TString>;
    tier: Type.TOptional<Type.TString>;
    tools: Type.TOptional<Type.TArray<Type.TString>>;
    agentType: Type.TOptional<Type.TString>;
}>;
export type SubagentToolInput = {
    assignment: string;
    role?: string;
    context?: string;
    model?: string;
    tier?: string;
    tools?: string[];
    agentType?: string;
};
export interface SubagentToolOptions {
    cwd?: string;
    /** The session's main model (provider/id), used as a fallback for tier resolution. */
    mainModel?: string;
    /** Shared model registry from the host Pi session. */
    modelRegistry?: ModelRegistry;
    /** Resolve a named agentType to its definition (tools/model/prompt). */
    loadAgentType?: (name: string) => ReturnType<typeof resolveAgentType>;
}
export declare function createSubagentTool(options?: SubagentToolOptions): ToolDefinition<typeof subagentToolSchema, any>;
export {};
