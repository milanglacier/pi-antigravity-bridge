import assert from "node:assert/strict";
import { test } from "node:test";
import { CacheShare, type TokenCounts, TurnUsage } from "../src/usage.ts";

function total(counts: TokenCounts): number {
	return counts.input + counts.cacheRead + counts.cacheWrite + counts.output;
}

function sum(messages: TokenCounts[], key: "input" | "cacheRead" | "cacheWrite" | "output"): number {
	return messages.reduce((acc, counts) => acc + counts[key], 0);
}

test("messages of a turn add up to agy's totals, and each one to its own context", () => {
	const share = new CacheShare();
	share.value = 0.8;
	const usage = new TurnUsage(share);
	const messages: TokenCounts[] = [];

	// A model call that asks for two tools yields two messages.
	usage.addCall(11157, 0);
	messages.push(usage.toolCallCounts(), usage.toolCallCounts());
	usage.addCall(11318, 11157);
	messages.push(usage.toolCallCounts());
	usage.addCall(11415, 11318);
	usage.addResult({ inputTokens: 15453, cachedReadTokens: 18025, cachedWriteTokens: 0, outputTokens: 412, thoughtTokens: 238 });
	messages.push(usage.finalCounts());

	assert.deepEqual(messages.map(total), [11157, 0, 11318, 11415]);
	assert.equal(sum(messages, "input"), 15453);
	assert.equal(sum(messages, "cacheRead"), 18025);
	assert.equal(sum(messages, "output"), 412);
	assert.equal(messages.at(-1)?.reasoning, 238);
	assert.ok(messages.every((counts) => Object.values(counts).every((value) => value >= 0)));
});

test("usage of a steered turn adds up every prompt request", () => {
	const usage = new TurnUsage(new CacheShare());
	usage.addCall(11222, 0);
	const first = usage.toolCallCounts();
	usage.addResult({ inputTokens: 10929, cachedReadTokens: 0, outputTokens: 293 });
	usage.addCall(11481, 11222);
	const second = usage.toolCallCounts();
	usage.addCall(11635, 11481);
	usage.addResult({ inputTokens: 4687, cachedReadTokens: 18173, outputTokens: 256 });
	const last = usage.finalCounts();

	const messages = [first, second, last];
	assert.equal(total(last), 11635);
	assert.equal(sum(messages, "input") + sum(messages, "cacheRead") + sum(messages, "output"), 11222 + 11481 + 11635);
	assert.equal(sum(messages, "output"), 293 + 256);
});
