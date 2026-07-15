import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_AGENT_TIMEOUT_MS } from "../src/config.js";

// Fix 2a: DEFAULT_AGENT_TIMEOUT_MS changed from null (no hard timeout) to a
// finite 10-minute value so a stalled subagent can't sit in the panel forever.
test("DEFAULT_AGENT_TIMEOUT_MS is a finite number (not null)", () => {
	assert.equal(DEFAULT_AGENT_TIMEOUT_MS, 600_000);
});

test("DEFAULT_AGENT_TIMEOUT_MS is 10 minutes in milliseconds", () => {
	assert.equal(DEFAULT_AGENT_TIMEOUT_MS, 10 * 60 * 1000);
});

test("DEFAULT_AGENT_TIMEOUT_MS is a safe integer", () => {
	assert.equal(Number.isSafeInteger(DEFAULT_AGENT_TIMEOUT_MS), true);
});
