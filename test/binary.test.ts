import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSpawnSpec } from "../src/acp/binary.ts";

test("runs a Windows .cmd launcher through cmd.exe with every argument escaped once", () => {
	const spec = buildSpawnSpec(
		"C:\\Program Files\\agy\\agy.cmd",
		["acp", "--gemini-dir", "C:\\Users\\A B\\.gemini", '50% & "x"', "trailing\\"],
		{ COMSPEC: "C:\\Windows\\system32\\cmd.exe" },
		"win32",
	);
	assert.equal(spec.command, "C:\\Windows\\system32\\cmd.exe");
	assert.equal(spec.windowsVerbatimArguments, true);
	assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
	assert.equal(
		spec.args[3],
		'"C:\\Program^ Files\\agy\\agy.cmd ^"acp^" ^"--gemini-dir^" ^"C:\\Users\\A^ B\\.gemini^" ^"50^%^ ^&^ \\^"x\\^"^" ^"trailing\\\\^""',
	);
});

test("runs a native executable directly", () => {
	const spec = buildSpawnSpec("C:\\agy\\agy.exe", ["acp", "a b"], {}, "win32");
	assert.deepEqual(spec, { command: "C:\\agy\\agy.exe", args: ["acp", "a b"] });
});
