import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { extractValidated } from "../src/agent.js";

// Regression: structured-output recovery used to return the FIRST balanced
// {...}/[...] span in the prose. A markdown link `[x](url)`, a bracketed note
// `[1]`, or a stray brace before the JSON made JSON.parse fail and a valid JSON
// object later in the text was never tried.

const schema = Type.Object({ ok: Type.Boolean() });

test("extractValidated recovers JSON after a markdown link", () => {
	const value = extractValidated<{ ok: boolean }>(
		'Sure! [link](https://example.com) then {"ok": true}',
		schema,
	);
	assert.deepEqual(value, { ok: true });
});

test("extractValidated recovers JSON after a bracketed note", () => {
	const value = extractValidated<{ ok: boolean }>(
		'note [1] and {"ok": true}',
		schema,
	);
	assert.deepEqual(value, { ok: true });
});

test("extractValidated skips a non-JSON brace span before the JSON", () => {
	const value = extractValidated<{ ok: boolean }>(
		'prefix {not json} then {"ok": true}',
		schema,
	);
	assert.deepEqual(value, { ok: true });
});

test("extractValidated recovers JSON when prose contains a quoted brace", () => {
	const value = extractValidated<{ ok: boolean }>(
		'He said "{" and then {"ok": true}',
		schema,
	);
	assert.deepEqual(value, { ok: true });
});

test("extractValidated still prefers a fenced JSON block", () => {
	const value = extractValidated<{ ok: boolean }>(
		'Here you go:\n```json\n{"ok": true}\n```',
		schema,
	);
	assert.deepEqual(value, { ok: true });
});

test("extractValidated returns undefined when no candidate validates", () => {
	assert.equal(extractValidated("no json here [link](url)", schema), undefined);
	assert.equal(extractValidated('{"ok": "not-a-boolean"}', schema), undefined);
	assert.equal(extractValidated("{broken", schema), undefined);
});

// Regression: the balanced-span scanner counted every brace/bracket,
// including delimiters inside quoted JSON strings, truncating valid JSON and
// making structured output in prose look like SCHEMA_NONCOMPLIANCE.
test("extractValidated ignores closing braces/brackets inside string values", () => {
	const urlSchema = Type.Object({ url: Type.String(), n: Type.Number() });
	assert.deepEqual(
		extractValidated('here {"url": "http://x.com/a}b", "n": 1}', urlSchema),
		{ url: "http://x.com/a}b", n: 1 },
	);
	assert.deepEqual(
		extractValidated('{"a": "}"}', Type.Object({ a: Type.String() })),
		{ a: "}" },
	);
	assert.deepEqual(
		extractValidated('{"a": "]"}', Type.Object({ a: Type.String() })),
		{ a: "]" },
	);
});

test("extractValidated handles escaped quotes inside string values", () => {
	const schema = Type.Object({ a: Type.String(), b: Type.Number() });
	assert.deepEqual(
		extractValidated('{"a": "he said \\"hi\\"", "b": 2}', schema),
		{ a: 'he said "hi"', b: 2 },
	);
});
