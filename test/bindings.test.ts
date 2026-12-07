import assert from "node:assert/strict";
import { test } from "node:test";
import { BINDING_ENTRY_TYPE, type BindingRecord, BindingTracker } from "../src/bindings.ts";

const HASHES = ["", "h1", "h2", "h3", "h4"];

function record(overrides: Partial<BindingRecord>): BindingRecord {
	return { v: 1, pi: "pi-a", agy: "agy-1", count: 2, hash: "h2", instructions: "s", tools: "t", ...overrides };
}

function trackerWith(sessionId: string, records: BindingRecord[]): BindingTracker {
	const tracker = new BindingTracker();
	tracker.addSource({
		getSessionId: () => sessionId,
		getEntries: () => records.map((data) => ({ type: "custom", customType: BINDING_ENTRY_TYPE, data })),
	});
	return tracker;
}

test("continues the agy session whose recorded history is a prefix of Pi's", () => {
	const tracker = trackerWith("pi-a", [record({ count: 2, hash: "h2" })]);
	assert.deepEqual(tracker.plan("pi-a", HASHES), { kind: "continue", record: record({ count: 2, hash: "h2" }) });
});

test("replays when the recorded history differs from Pi's", () => {
	const tracker = trackerWith("pi-a", [record({ count: 2, hash: "other" })]);
	assert.deepEqual(tracker.plan("pi-a", HASHES), { kind: "replay" });
});

test("replays after a rewind, because the agy session has moved past the shared prefix", () => {
	const tracker = trackerWith("pi-a", [record({ count: 2, hash: "h2" }), record({ count: 4, hash: "other-branch" })]);
	assert.deepEqual(tracker.plan("pi-a", HASHES), { kind: "replay" });
});

test("replays when the agy session saw a reply that Pi did not keep", () => {
	const tracker = trackerWith("pi-a", [record({ count: 2, hash: "h2" }), record({ count: 3, hash: "h3", dirty: true })]);
	assert.deepEqual(tracker.plan("pi-a", HASHES), { kind: "replay" });
});

test("forks the agy session of the session a clone came from, when its state is known", () => {
	const source = record({ pi: "pi-a", count: 2, hash: "h2" });
	const tracker = trackerWith("pi-b", [source]);
	assert.deepEqual(tracker.plan("pi-b", HASHES), { kind: "replay" }, "state from the file alone is not trusted");
	tracker.record("response-1", source);
	assert.deepEqual(tracker.plan("pi-b", HASHES), { kind: "fork", record: source });
});
