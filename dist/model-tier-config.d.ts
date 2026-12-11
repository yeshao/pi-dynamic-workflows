/**
 * Model tier configuration for workflow subagent model routing.
 *
 * A tier is a named slot (small/medium/big) holding exactly ONE model spec
 * string (e.g. "openai/gpt-4.1-mini" or "openai-codex/gpt-5.5:xhigh").
 * When an agent() call specifies opts.tier, that single model is resolved with
 * Pi CLI-style parsing and used as the subagent's model/thinking level (unless
 * an explicit opts.model is given, which always wins — see agent.ts).
 *
 * This augments the phase-pattern routing in model-routing.ts: phase routing
 * maps workflow phases → models via the script's meta; tiers give scripts a
 * coarse, user-configurable small/medium/big knob that is independent of any
 * concrete provider/model id.
 */
/**
 * Model tier configuration. Maps tier names (e.g. "small", "medium", "big")
 * to a single model spec string (e.g. "gpt-4.1-mini", "openai/gpt-4.1-mini",
 * or "openai-codex/gpt-5.5:xhigh").
 */
export interface ModelTierConfig {
    tiers: Record<string, string>;
}
/** Path to the model tiers JSON config file (~/.pi/workflows/model-tiers.json). */
export declare function getModelTierConfigPath(): string;
/**
 * Boundary-matched hints that identify small/cheap models (case-insensitive).
 * Used by `rankByCapability` to rank models lowest so a mini/flash/haiku model
 * never lands in a higher tier than a model without this hint. Hints match on
 * non-letter boundaries so "gemini" (which contains "mini") is not scored
 * small.
 */
export declare const SMALL_MODEL_HINTS: readonly ["mini", "flash", "haiku", "nano", "small"];
/**
 * Boundary-matched hints that identify large/capable models (case-insensitive).
 * Used by `rankByCapability` to rank models highest so they are preferred for
 * the big tier over models without this hint.
 */
export declare const BIG_MODEL_HINTS: readonly ["opus", "pro", "ultra", "large", "plus"];
/**
 * Build a default tier config. When the available model registry is known,
 * spread it across tiers so small/medium/big routing is meaningful out of the
 * box. When the registry is empty or unavailable, fall back to the current Pi
 * model so fresh installs still get usable tier values.
 *
 * Models are first ranked least → most capable via `rankByCapability` (which
 * consults `SMALL_MODEL_HINTS` / `BIG_MODEL_HINTS`, falling back to registry
 * order for models that match neither). Tiers are then assigned from this
 * single ranked pool with exclusion — each model is used for at most one
 * tier — so distinct tiers never collapse onto the same model and a
 * mini/flash/haiku model can never outrank a bigger one (no inversion):
 *
 *   - big    = the most capable model (last in the ranking)
 *   - small  = the least capable model (first in the ranking)
 *   - medium = the middle-ranked model
 *
 * When fewer than 3 distinct models are available, this degrades gracefully
 * by reusing the *strongest* available model for the higher tier(s) — it
 * never reuses a weaker model for a higher tier than a stronger one:
 *
 *   - 2 models: small = weaker, medium = big = stronger
 *   - 1 model / 0 models: small = medium = big = that model (or the current
 *     model / "" fallback)
 *
 * `_availableModels` is injectable for testing and for callers that already
 * fetched the registry. When omitted, this reads from the live registry
 * regardless of whether `currentModelSpec` was also provided, so the
 * default-argument path always goes through the same corrected logic instead
 * of silently reproducing the original single-tier collapse.
 */
export declare function buildDefaultTierConfig(currentModelSpec?: string, _availableModels?: string[]): ModelTierConfig;
/**
 * Load the model tier config from disk. Returns null if the file does not
 * exist or is unparseable (callers fall back to a default).
 */
export declare function loadModelTierConfig(configPath?: string): ModelTierConfig | null;
/**
 * Save a model tier config to disk. Creates parent directories if needed.
 */
export declare function saveModelTierConfig(config: ModelTierConfig, configPath?: string): void;
/**
 * Resolve a tier name to its configured model spec, or undefined if the tier
 * is not configured.
 */
export declare function resolveTierModel(tier: string, config: ModelTierConfig): string | undefined;
/** Return all tier names sorted: small < medium < big, then alphabetically. */
export declare function sortedTierNames(config: ModelTierConfig): string[];
