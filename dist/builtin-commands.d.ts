/**
 * Bundled workflow commands: `/deep-research`, `/adversarial-review`,
 * `/multi-perspective`, `/code-review`, and `/codebase-audit`.
 * They run a generated workflow script in the background and deliver the
 * final report back into the conversation when done — without blocking the
 * TUI while the workflow runs.
 */
import { type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowManager } from "./workflow-manager.js";
export declare function registerBuiltinWorkflows(pi: ExtensionAPI, opts: {
    cwd: string;
    manager: WorkflowManager;
}): void;
