import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

type Chat = Extract<ProviderModelConfig, { reasoning: boolean }>;
export type Metadata = Partial<Pick<Chat, "name" | "input" | "reasoning" | "thinkingLevelMap" | "compat" | "contextWindow" | "maxTokens" | "cost">>;
export interface Instance {
	provider: string;
	baseUrl: string;
	apiKeyEnv?: string;
	defaults?: Metadata;
	modelOverrides?: Record<string, Metadata>;
}

function record(value: unknown): Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function advertisedThinkingLevels(meta: unknown): Chat["thinkingLevelMap"] {
	const reasoning = record(record(record(meta).llamaswap).reasoning);
	if (!Array.isArray(reasoning.efforts)) return undefined;
	const efforts = new Set(reasoning.efforts.filter((effort): effort is string => typeof effort === "string" && !!effort.trim()));
	const declared = record(reasoning.thinkingLevelMap);
	const map: NonNullable<Chat["thinkingLevelMap"]> = {};
	for (const level of thinkingLevels) {
		const implied = level === "off" && efforts.has("none") ? "none" : level;
		const effort = Object.hasOwn(declared, level) ? declared[level] : implied;
		// Pi supplies its own defaults for omitted keys. Use null to hide unadvertised levels.
		map[level] = typeof effort === "string" && efforts.has(effort) ? effort : null;
	}
	return Object.values(map).some(effort => effort !== null) ? map : undefined;
}

export function chatModels(payload: unknown, instance: Instance): Chat[] {
	const { data } = record(payload);
	if (!Array.isArray(data)) throw new Error("Expected a /models response with a data array");
	const models = new Map<string, Chat>();
	for (const entry of data) {
		const row = record(entry);
		const id = row.id;
		if (typeof id !== "string" || !id.trim() || /[\x00-\x1f\x7f]/.test(id) || models.has(id)) continue;
		const { input_modalities: inputs, output_modalities: outputs } = record(row.architecture);
		if (Array.isArray(inputs) && !inputs.includes("text")) continue;
		if (Array.isArray(outputs) && !outputs.includes("text")) continue;
		const caps = record(row.capabilities);
		const params = Array.isArray(row.supported_parameters) ? row.supported_parameters : [];
		const defaults = instance.defaults ?? {};
		const overrides = instance.modelOverrides;
		const override = overrides && Object.hasOwn(overrides, id) ? overrides[id] : {};
		const contextWindow = override.contextWindow ?? positive(row.context_window) ?? positive(row.context_length) ??
			positive(record(row.meta).n_ctx) ?? defaults.contextWindow ?? 32768;
		const hasVision = Array.isArray(inputs) ? inputs.includes("image") : caps.vision;
		const advertised = advertisedThinkingLevels(row.meta);
		const hasReasoning = typeof caps.reasoning === "boolean" ? caps.reasoning :
			params.includes("reasoning_effort") || params.includes("reasoning") || undefined;
		models.set(id, {
			id, name: override.name ?? (typeof row.name === "string" && row.name.trim() ? row.name : id),
			input: override.input ?? (hasVision === true ? ["text", "image"] : hasVision === false ? ["text"] : defaults.input ?? ["text"]),
			reasoning: override.reasoning ?? (advertised ? true : hasReasoning) ?? defaults.reasoning ?? false,
			thinkingLevelMap: override.thinkingLevelMap ?? advertised ?? defaults.thinkingLevelMap,
			contextWindow,
			maxTokens: Math.min(contextWindow, override.maxTokens ?? positive(row.max_output_tokens) ?? positive(row.max_tokens) ?? defaults.maxTokens ?? 4096),
			cost: override.cost ?? defaults.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: {
				supportsDeveloperRole: false, supportsReasoningEffort: params.includes("reasoning_effort"), maxTokensField: "max_tokens",
				...defaults.compat,
				...(advertised && { supportsReasoningEffort: true }),
				...override.compat,
			},
		});
	}
	return [...models.values()];
}

export async function discover(instance: Instance, signal?: AbortSignal) {
	const key = instance.apiKeyEnv && process.env[instance.apiKeyEnv];
	if (instance.apiKeyEnv && !key) throw new Error(`Set ${instance.apiKeyEnv} in Pi's environment`);
	const timeout = AbortSignal.timeout(5000);
	let response: Response;
	try {
		response = await fetch(`${instance.baseUrl}/models`, {
			headers: key ? { Authorization: `Bearer ${key}` } : {},
			redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} catch {
		signal?.throwIfAborted();
		throw new Error(timeout.aborted ? "GET /models timed out" : "GET /models failed (check URL, TLS and connectivity)");
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`GET /models returned HTTP ${response.status}`);
	}
	let payload: unknown;
	try { payload = await response.json(); } catch { throw new Error("Could not read JSON from /models"); }
	return chatModels(payload, instance);
}
