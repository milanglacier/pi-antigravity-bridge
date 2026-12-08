import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, test } from "node:test";
import type { ModelsPublication } from "@earendil-works/pi-ai";
import { BindingTracker } from "../src/bindings.ts";
import { makeModel } from "../src/catalog.ts";
import { createAntigravityProvider, ProviderState } from "../src/provider.ts";
import { AgyRuntime } from "../src/runtime.ts";
import { createStream } from "../src/stream.ts";
import { createFakeAgy, isAlive, waitFor } from "./helpers.ts";

const fake = createFakeAgy();
// `agy` and this extension find `~/.gemini` through HOME. Point it at the fake
// directory for this whole test process so no test touches the real one.
const home = path.join(fake.dir, "home");
process.env.HOME = home;
process.env.USERPROFILE = home;
const geminiDir = path.join(home, ".gemini");
after(() => fake.cleanup());

function env(): Record<string, string | undefined> {
	return { ...process.env, PI_AGY_BIN: fake.binary };
}

function starts() {
	return fake.events().filter((event) => event.type === "start");
}

const savedSignIn = path.join(fake.dir, "sign-in.json");

async function stateWithFakeAgy(): Promise<ProviderState> {
	const state = new ProviderState(() => savedSignIn);
	await state.loadProviderEnv({
		env: async (name) => env()[name],
		fileExists: async () => false,
	});
	return state;
}

async function refresh(state: ProviderState, checkedAt: number | undefined) {
	const provider = createAntigravityProvider(state, createStream({
		runtime: new AgyRuntime({ binary: () => undefined, env, fileDir: () => fake.dir }),
		tracker: new BindingTracker(),
		cwd: () => fake.dir,
		fileDir: () => fake.dir,
	}));
	const stored = checkedAt === undefined ? undefined : { models: [makeModel("stored", "Stored", [])], checkedAt };
	const publications: ModelsPublication[] = [];
	await provider.refreshModels?.({
		stored,
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async (publication) => {
			publications.push(publication);
			publication.update?.();
			return true;
		},
	});
	return { provider, publications };
}

test("uses a stored model list younger than a day without starting agy", async () => {
	const before = starts().length;
	const { provider } = await refresh(await stateWithFakeAgy(), Date.now() - 60_000);
	assert.equal(starts().length, before);
	assert.deepEqual(provider.getModels().map((model) => model.id), ["stored"]);
});

test("reads the model list from a short-lived agy whose process tree is gone afterwards", async () => {
	const before = starts().length;
	const { provider, publications } = await refresh(await stateWithFakeAgy(), Date.now() - 2 * 24 * 60 * 60_000);
	const probe = starts()[before];
	assert.ok(probe, "agy was not started");
	assert.ok(!isAlive(probe.pid), "the probe process is still running");
	assert.ok(await waitFor(() => !isAlive(probe.childPid)), "a child of the probe process is still running");
	const fakeModel = provider.getModels().find((model) => model.id === "fake");
	assert.ok(fakeModel, "the probed model was not published");
	assert.equal(fakeModel.thinkingLevelMap?.low, "low");
	assert.equal(fakeModel.thinkingLevelMap?.high, "high");
	assert.ok(publications.some((publication) => publication.persist?.checkedAt));
});

test("deletes the conversation files of the probe session", async () => {
	const conversations = path.join(geminiDir, "antigravity-cli", "conversations");
	fs.mkdirSync(conversations, { recursive: true });
	const leftover = path.join(conversations, "fake-session-1.db");
	fs.writeFileSync(leftover, "");
	await refresh(await stateWithFakeAgy(), undefined);
	assert.ok(!fs.existsSync(leftover));
});

test("reports a signed-in agy from its sign-in file without starting agy", async () => {
	const file = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, "");
	try {
		const before = starts().length;
		assert.deepEqual(await (await stateWithFakeAgy()).signInStatus(), { signedIn: true });
		assert.equal(starts().length, before);
	} finally {
		fs.rmSync(file);
	}
});

test("a later Pi process reuses the saved sign-in without starting agy", async () => {
	fs.rmSync(savedSignIn, { force: true });
	assert.deepEqual(await (await stateWithFakeAgy()).signInStatus(), { signedIn: true });
	const before = starts().length;
	assert.deepEqual(await (await stateWithFakeAgy()).signInStatus(), { signedIn: true });
	assert.equal(starts().length, before);
});

test("an old saved sign-in answers at once and is forgotten when agy asks to sign in", async () => {
	const state = await stateWithFakeAgy();
	fs.writeFileSync(savedSignIn, JSON.stringify({ binary: state.binary(), checkedAt: 0 }));
	process.env.FAKE_AGY_SIGNED_OUT = "1";
	try {
		assert.deepEqual(await state.signInStatus(), { signedIn: true });
		assert.ok(await waitFor(() => !fs.existsSync(savedSignIn)), "the saved sign-in was kept");
		assert.equal((await state.signInStatus()).signedIn, false);
	} finally {
		delete process.env.FAKE_AGY_SIGNED_OUT;
	}
});
