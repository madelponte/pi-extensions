import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { chatModels } from "./catalog.ts";

const instance = { provider: "local", baseUrl: "http://localhost/v1" };
test("map only chat models, prefer explicit settings, and never copy remote routing or headers", () => {
	const models = chatModels({ data: [null, {}, { id: " " },
		{ id: "Q", capabilities: { vision: true }, context_window: 20, max_output_tokens: 12, supported_parameters: ["reasoning_effort"] },
		{ id: "Q" }, { id: "new", architecture: { input_modalities: ["text"] }, baseUrl: "http://wrong", headers: { X: "wrong" } },
		{ id: "speech", architecture: { input_modalities: ["audio"] } },
		{ id: "embed", architecture: { output_modalities: ["embedding"] } },
	] }, { ...instance, defaults: { contextWindow: 100, maxTokens: 200, compat: { supportsDeveloperRole: false } },
		modelOverrides: { Q: { name: "Q custom", contextWindow: 80, maxTokens: 40, thinkingLevelMap: { high: "medium", max: null } } } });
	assert.deepEqual(models.map(m => m.id), ["Q", "new"]);
	assert.deepEqual(models[0], {
		id: "Q", name: "Q custom", input: ["text", "image"], reasoning: true, contextWindow: 80, maxTokens: 40,
		thinkingLevelMap: { high: "medium", max: null }, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		compat: { supportsDeveloperRole: false, supportsReasoningEffort: true, maxTokensField: "max_tokens" },
	});
	assert.equal(models[1].maxTokens, 100);
	assert.equal(models[1].baseUrl, undefined);
	assert.equal(models[1].headers, undefined);
	assert.deepEqual(models[1].input, ["text"]);
	assert.throws(() => chatModels({}, instance), /data array/);
});

test("server effort lists control Pi's picker and enable the request field over an instance fallback", () => {
	const row = (id: string, reasoning: unknown) => ({ id, meta: { llamaswap: { reasoning } } });
	const ink = { efforts: ["minimal", "low", "medium", "high", "xhigh"] };
	const qwen = { efforts: ["none", "low", "medium", "xhigh"], thinkingLevelMap: { high: "medium", minimal: null } };
	const [i, q, pinned, malformed] = chatModels({ data: [
		row("ink", ink), row("q", qwen), row("pinned", ink), row("bad", { efforts: ["bogus", {}, null] }),
	] }, { ...instance, defaults: { compat: { supportsReasoningEffort: false } },
		modelOverrides: { pinned: { reasoning: false, thinkingLevelMap: { low: null }, compat: { supportsReasoningEffort: false } } } });
	assert.equal(i.reasoning, true);
	assert.equal(i.compat?.supportsReasoningEffort, true);
	assert.deepEqual(i.thinkingLevelMap, { off: null, minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: null });
	assert.deepEqual(q.thinkingLevelMap, { off: "none", minimal: null, low: "low", medium: "medium", high: "medium", xhigh: "xhigh", max: null });
	assert.equal(pinned.reasoning, false);
	assert.deepEqual(pinned.thinkingLevelMap, { low: null });
	assert.equal(pinned.compat?.supportsReasoningEffort, false);
	assert.equal(malformed.reasoning, false);
	assert.equal(malformed.thinkingLevelMap, undefined);
});

// Exercise Pi's real loader and model runtime with no user configuration or external network requests.
test("per-instance auth and refresh, failure isolation, and offline startup", async (t) => {
	const packageRoot = process.argv[2];
	assert.ok(packageRoot, "Pass the installed Pi package directory");
	const { ModelRuntime } = await import(pathToFileURL(resolve(packageRoot, "dist/index.js")).href);
	const { loadExtensions } = await import(pathToFileURL(resolve(packageRoot, "dist/core/extensions/loader.js")).href);
	const dir = await mkdtemp(join(tmpdir(), "pi-llama-swap-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.PI_OFFLINE = "0";
	process.env.SWAP_TEST_KEY = "test-only";
	let ids = ["old"];
	let requests = 0;
	let down = false;
	const server = createServer((req, res) => {
		requests++;
		const ok = req.url === "/one/v1/models" && req.headers.authorization === "Bearer test-only" ||
			req.url === "/two/v1/models" && !req.headers.authorization;
		res.writeHead(ok && !down ? 200 : 401);
		res.end(JSON.stringify({ data: ids.map(id => ({ id, context_length: 1000, max_tokens: 60 })) }));
	});
	await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	t.after(() => server.close());
	const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	await writeFile(join(dir, "llama-swap.json"), JSON.stringify({ instances: [
		{ provider: "one", baseUrl: `${origin}/one/v1/`, apiKeyEnv: "SWAP_TEST_KEY" },
		{ provider: "two", baseUrl: `${origin}/two/v1` }, { provider: "broken", baseUrl: `${origin}/wrong` },
	] }));
	const load = () => loadExtensions([join(import.meta.dirname, "index.ts")], dir);
	const loaded = await load();
	assert.deepEqual(loaded.errors, []);
	const registrations = loaded.runtime.pendingProviderRegistrations;
	assert.deepEqual(registrations.map(r => r.name).sort(), ["one", "two"]);
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(dir, "models-store.json"),
		refreshOnCreate: false,
	});
	for (const { name, config } of registrations) runtime.registerProvider(name, config);
	assert.equal(runtime.getProvider("broken"), undefined);
	const model = runtime.getModel("one", "old");
	assert.ok(model);
	assert.equal(model.contextWindow, 1000);
	assert.equal(model.maxTokens, 60);
	assert.equal((await runtime.getAuth("one"))?.auth?.apiKey, "test-only");
	assert.equal((await runtime.getAvailable("two"))[0]?.id, "old");

	const modelIds = () => runtime.getModels("one").map((model) => model.id);
	const refresh = (allowNetwork: boolean) => runtime.refresh({
		providers: ["one"], allowNetwork, force: true, signal: AbortSignal.timeout(5000),
	});
	ids = ["new"];
	assert.equal((await refresh(false)).errors.size, 0);
	assert.deepEqual(modelIds(), ["old"]);
	assert.equal((await refresh(true)).errors.size, 0);
	assert.deepEqual(modelIds(), ["new"]);
	down = true;
	assert.match((await refresh(true)).errors.get("one")?.message ?? "", /HTTP 401/);
	assert.deepEqual(modelIds(), ["new"]);
	assert.equal((await refresh(false)).errors.size, 0);
	assert.deepEqual(modelIds(), ["new"]);
	process.env.PI_OFFLINE = "1";
	const offline = await load();
	assert.deepEqual(offline.errors, []);
	assert.deepEqual(offline.runtime.pendingProviderRegistrations, []);
	assert.equal(requests, 5);
});
