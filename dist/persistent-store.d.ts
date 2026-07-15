/**
 * Persistent shared memory — extends the per-run SharedStore with disk-backed
 * persistence so state survives across runs and can be shared between
 * different workflow executions. Mirrors OMA's MemoryStore + FileStore.
 *
 * Keys are namespaced by agent name (e.g. `researcher/findings`) to avoid
 * collisions. The store is a flat JSON object persisted atomically (temp file
 * + rename) on every write.
 *
 * Use cases:
 *   - Round-N agents build on round-(N-1)'s persisted findings without
 *     re-passing everything through the script.
 *   - A `/deep-research` run saves findings; a later `/code-review` run reads
 *     them as context.
 *   - Iterative workflows that checkpoint progress and resume after a crash.
 */
import { SharedStore } from "./shared-store.js";
export interface PersistentStoreOptions {
    /** Directory for the store file. Defaults to ~/.pi/workflows/memory. */
    dir?: string;
    /** File name. Defaults to shared-memory.json. */
    filename?: string;
}
export declare class PersistentStore extends SharedStore {
    private readonly filePath;
    private writeQueue;
    constructor(options?: PersistentStoreOptions);
    /** Load all entries from disk into the in-memory store. */
    load(): void;
    /** Persist the current state to disk atomically. */
    private flush;
    /** Serialize writes so concurrent puts don't clobber each other. */
    private persist;
    /** Wait for all pending writes to complete. Useful for tests. */
    flushPending(): Promise<void>;
    put(key: string, value: unknown): void;
    trackPut(key: string, value: unknown, deltaKey: string): void;
    restore(snap: Record<string, unknown>): void;
    applyDelta(delta: Record<string, unknown>): void;
    /** Delete a key and persist. */
    delete(key: string): boolean;
    /** Destroy the store and remove the backing file. */
    dispose(): void;
}
