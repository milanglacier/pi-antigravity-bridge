import assert from "node:assert/strict";
import { test } from "node:test";
import { NoticeFilter } from "../src/notices.ts";

function run(chunks: string[]): { text: string; error?: string } {
	const filter = new NoticeFilter();
	const text = chunks.map((chunk) => filter.push(chunk)).join("") + filter.flush();
	return { text, error: filter.error };
}

test("keeps reply lines that only mention sign-in or rate limits", () => {
	const reply = "⚠️ You must sign in to npm first.\n⚠ Note: this API has a rate limit of 100 requests per second.\nDone.";
	assert.deepEqual(run([reply.slice(0, 7), reply.slice(7)]), { text: reply, error: undefined });
});

test("ends the reply on agy's quota notice and drops its retry notices", () => {
	const result = run([
		"Working",
		"\n⚠ API error (attempt 1): stream reading error: unexpected EOF\n",
		"\n⚠ Individual quota reached. Resets in 48m20s.\n",
		"more text",
	]);
	assert.equal(result.error, "Individual quota reached. Resets in 48m20s.");
	assert.equal(result.text, "Working\n\n");
});
