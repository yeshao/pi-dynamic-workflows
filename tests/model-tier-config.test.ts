import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDefaultTierConfig } from "../src/model-tier-config.js";

// Regression: capabilityScore used substring matching, so "gemini" matched the
// "mini" hint and a Pro model was ranked below neutral models — inverting the
// documented small/medium/big guarantee in buildDefaultTierConfig.
test("buildDefaultTierConfig does not score gemini as a small model", () => {
	const { tiers } = buildDefaultTierConfig(undefined, [
		"google/gemini-2.5-pro",
		"xai/grok-4",
		"anthropic/claude-sonnet-4",
	]);
	assert.notEqual(tiers.small, "google/gemini-2.5-pro");
	assert.equal(tiers.big, "google/gemini-2.5-pro");
});

test("buildDefaultTierConfig still ranks boundary-matched mini/flash hints lowest", () => {
	const { tiers } = buildDefaultTierConfig(undefined, [
		"openai/gpt-4.1",
		"openai/gpt-4.1-mini",
		"google/gemini-2.5-flash",
	]);
	assert.equal(tiers.small, "openai/gpt-4.1-mini");
	assert.equal(tiers.medium, "google/gemini-2.5-flash");
	assert.equal(tiers.big, "openai/gpt-4.1");
});
