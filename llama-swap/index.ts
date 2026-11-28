import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { discover, type Instance } from "./catalog.ts";

const closed = { additionalProperties: false };
const tokens = Type.Integer({ minimum: 1 });
const rate = Type.Number({ minimum: 0 });
const metadata = {
	contextWindow: Type.Optional(tokens), maxTokens: Type.Optional(tokens),
	input: Type.Optional(Type.Array(Type.Union([Type.Literal("text"), Type.Literal("image")]), { minItems: 1, uniqueItems: true })),
	reasoning: Type.Optional(Type.Boolean()),
	thinkingLevelMap: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
	compat: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
	cost: Type.Optional(Type.Object({ input: rate, output: rate, cacheRead: rate, cacheWrite: rate }, closed)),
};
const instanceSchema = Type.Object({
	provider: Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]*$" }),
	baseUrl: Type.String(), apiKeyEnv: Type.Optional(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" })),
	defaults: Type.Optional(Type.Object(metadata, closed)),
	modelOverrides: Type.Optional(Type.Record(Type.String(), Type.Object({ ...metadata, name: Type.Optional(Type.String()) }, closed))),
}, closed);

export default async function (pi: ExtensionAPI) {
	const path = join(getAgentDir(), "llama-swap.json");
	let raw: string;
	try { raw = await readFile(path, "utf8"); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	let config: unknown;
	try { config = JSON.parse(raw); } catch { throw new Error(`Invalid JSON in ${path}`); }
	if (!Check(Type.Object({ instances: Type.Array(instanceSchema) }, closed), config)) {
		throw new Error(`Invalid settings in ${path}; see llama-swap/README.md`);
	}
	const seen = new Set<string>();
	const instances = config.instances.map((instance): Instance => {
		if (seen.has(instance.provider)) throw new Error(`Duplicate provider ${instance.provider} in ${path}`);
		seen.add(instance.provider);
		const url = URL.parse(instance.baseUrl);
		if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
			throw new Error(`Invalid baseUrl for ${instance.provider} in ${path}`);
		}
		return { ...instance, baseUrl: url.href.replace(/\/+$/, "") };
	});
	// The factory seeds the catalog before startup model selection (including --list-models).
	// In offline mode, don't shadow any static models.json configuration.
	if (/^(1|true|yes|on)$/i.test(process.env.PI_OFFLINE ?? "")) return;
	await Promise.all(instances.map(async (instance) => {
		let models: Awaited<ReturnType<typeof discover>>;
		try { models = await discover(instance); } catch (error) {
			console.error(`[llama-swap] ${instance.provider}: ${(error as Error).message}. Check ${path} and /reload to retry.`);
			return;
		}
		pi.registerProvider(instance.provider, {
			baseUrl: instance.baseUrl, api: "openai-completions",
			apiKey: instance.apiKeyEnv ? `$${instance.apiKeyEnv}` : "llama-swap",
			authHeader: !!instance.apiKeyEnv, models,
			async refreshModels({ allowNetwork, signal }) {
				if (allowNetwork) {
					const next = await discover(instance, signal);
					signal.throwIfAborted();
					models = next;
				}
				return models;
			},
		});
	}));
}
