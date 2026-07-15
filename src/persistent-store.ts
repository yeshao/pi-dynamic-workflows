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

import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { SharedStore } from "./shared-store.js";

export interface PersistentStoreOptions {
	/** Directory for the store file. Defaults to ~/.pi/workflows/memory. */
	dir?: string;
	/** File name. Defaults to shared-memory.json. */
	filename?: string;
}

export class PersistentStore extends SharedStore {
	private readonly filePath: string;
	private writeQueue: Promise<void> = Promise.resolve();

	constructor(options: PersistentStoreOptions = {}) {
		super();
		const dir = options.dir ?? defaultMemoryDir();
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		this.filePath = join(dir, options.filename ?? "shared-memory.json");
		this.load();
	}

	/** Load all entries from disk into the in-memory store. */
	load(): void {
		try {
			if (!existsSync(this.filePath)) return;
			const data = JSON.parse(readFileSync(this.filePath, "utf-8")) as Record<
				string,
				unknown
			>;
			for (const [k, v] of Object.entries(data)) {
				// Bypass the override's put() to avoid triggering a write on load.
				super.put(k, v);
			}
		} catch {
			// Corrupt file — start fresh, backup the old one.
			try {
				if (existsSync(this.filePath)) {
					renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
				}
			} catch {
				// ignore
			}
		}
	}

	/** Persist the current state to disk atomically. */
	private async flush(): Promise<void> {
		const snapshot = this.snapshot();
		const json = JSON.stringify(snapshot, null, 2);
		const tmp = `${this.filePath}.tmp`;
		writeFileSync(tmp, json);
		renameSync(tmp, this.filePath);
	}

	/** Serialize writes so concurrent puts don't clobber each other. */
	private async persist(): Promise<void> {
		this.writeQueue = this.writeQueue.then(() => this.flush()).catch(() => {});
		return this.writeQueue;
	}

	/** Wait for all pending writes to complete. Useful for tests. */
	async flushPending(): Promise<void> {
		await this.writeQueue;
	}

	// Overrides that persist after each mutation.

	override put(key: string, value: unknown): void {
		super.put(key, value);
		void this.persist();
	}

	override trackPut(key: string, value: unknown, deltaKey: string): void {
		super.trackPut(key, value, deltaKey);
		void this.persist();
	}

	override restore(snap: Record<string, unknown>): void {
		super.restore(snap);
		void this.persist();
	}

	override applyDelta(delta: Record<string, unknown>): void {
		super.applyDelta(delta);
		void this.persist();
	}

	/** Delete a key and persist. */
	delete(key: string): boolean {
		const had = this.has(key);
		if (had) {
			// Access the underlying map via snapshot + restore.
			const snap = this.snapshot();
			delete snap[key];
			super.restore(snap);
			void this.persist();
		}
		return had;
	}

	/** Destroy the store and remove the backing file. */
	override dispose(): void {
		super.dispose();
		try {
			if (existsSync(this.filePath)) {
				unlinkSync(this.filePath);
			}
		} catch {
			// ignore
		}
	}
}

function defaultMemoryDir(): string {
	const home = process.env.HOME ?? process.env.USERPROFILE ?? "~";
	return join(home, ".pi", "workflows", "memory");
}
