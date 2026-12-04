/**
 * Mistral Vibe model definitions and live `/v1/model-catalog?surface=vibe-code` discovery.
 *
 * Uses the same Vibe Code model catalog endpoint as Mistral's official Vibe CLI
 * (`mistralai/mistral-vibe`, `vibe/core/model_catalog/`) so the picker only shows
 * models actually runnable on the user's Vibe subscription plan — excluding
 * Studio-only models (e.g. `zai-glm-5-4` when unavailable under `APIKeyScope.vibe`),
 * plan-gated upsell entries (`requires != null`), non-Mistral providers, and
 * models without tool calling.
 *
 * Costs are set to 0 because requests authenticate with a Vibe subscription
 * credential (monthly plan quota rather than pay-as-you-go API billing).
 */

export const MISTRAL_API_BASE_URL = "https://api.mistral.ai/v1";
export const MODEL_CATALOG_PATH = "/model-catalog";
export const MODEL_CATALOG_SURFACE = "vibe-code";

const MODELS_FETCH_TIMEOUT_MS = 12_000;
const SUBSCRIPTION_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;
const CATALOG_MISTRAL_PROVIDER = "mistral";
const THINKING_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh"] as const;

export type ThinkingEffort = (typeof THINKING_EFFORT_ORDER)[number];

export interface MistralModelConfig {
	id: string;
	name: string;
	reasoning?: boolean;
	thinking?: {
		mode: "effort";
		efforts: readonly ThinkingEffort[];
	};
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

export interface MistralCatalogModel {
	id?: unknown;
	label?: unknown;
	aliases?: unknown;
	recommended?: unknown;
	max_context_length?: unknown;
	max_output_tokens?: unknown;
	parameters?: {
		reasoning?: unknown;
		max_output_tokens?: unknown;
	};
	capabilities?: {
		completion_chat?: unknown;
		function_calling?: unknown;
		vision?: unknown;
	};
	requires?: unknown;
	provider?: unknown;
}

const LARGE_4_THINKING: MistralModelConfig["thinking"] = {
	mode: "effort",
	efforts: ["low", "medium", "high"],
};

const MEDIUM_3_5_THINKING: MistralModelConfig["thinking"] = {
	mode: "effort",
	efforts: ["high"],
};

/**
 * Offline/unauthenticated fallback models, mirroring `DEFAULT_MODELS` in
 * `mistralai/mistral-vibe` (`vibe/core/config/vibe_schema.py`).
 */
export const FALLBACK_MODELS: readonly MistralModelConfig[] = [
	{
		id: "mistral-large-4-0",
		name: "Mistral Large 4",
		reasoning: true,
		thinking: LARGE_4_THINKING,
		input: ["text", "image"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	},
	{
		id: "mistral-vibe-cli-latest",
		name: "Mistral Medium 3.5",
		reasoning: true,
		thinking: MEDIUM_3_5_THINKING,
		input: ["text", "image"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 262_144,
		maxTokens: 32_768,
	},
];

const FALLBACK_BY_ID = new Map<string, MistralModelConfig>(FALLBACK_MODELS.map(model => [model.id, model]));

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isMistralLarge4(id: string): boolean {
	return id === "mistral-large-4" || id.startsWith("mistral-large-4-");
}

function findReference(entry: MistralCatalogModel, id: string): MistralModelConfig | undefined {
	const direct = FALLBACK_BY_ID.get(id);
	if (direct) return direct;
	if (isMistralLarge4(id)) return FALLBACK_BY_ID.get("mistral-large-4-0");
	if (Array.isArray(entry.aliases)) {
		for (const alias of entry.aliases) {
			if (typeof alias !== "string") continue;
			const matched = FALLBACK_BY_ID.get(alias);
			if (matched) return matched;
		}
	}
	return undefined;
}

function parseReasoning(
	raw: unknown,
): { specified: false } | { specified: true; reasoning?: true; thinking?: MistralModelConfig["thinking"] } {
	if (raw === undefined || raw === null || !Array.isArray(raw)) {
		return { specified: false };
	}

	const normalized = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const level = item.trim().toLowerCase();
		if (!level || level === "none" || level === "off") continue;
		normalized.add(level);
	}

	if (normalized.size === 0) {
		return { specified: true };
	}

	const efforts = THINKING_EFFORT_ORDER.filter(level => normalized.has(level));
	if (efforts.length > 0) {
		return {
			specified: true,
			reasoning: true,
			thinking: { mode: "effort", efforts },
		};
	}

	return { specified: true, reasoning: true };
}

export function buildModelCatalogUrl(baseUrl = MISTRAL_API_BASE_URL): string {
	const normalized = baseUrl.trim().replace(/\/+$/, "");
	return `${normalized}${MODEL_CATALOG_PATH}?surface=${MODEL_CATALOG_SURFACE}`;
}

export function mapMistralCatalogModel(entry: MistralCatalogModel): MistralModelConfig | null {
	if (typeof entry.id !== "string" || entry.id.trim().length === 0) return null;
	const id = entry.id.trim();

	// Entries with `requires` (e.g. `{ kind: "higher_plan" }`) cannot run on the
	// user's current plan — Vibe only lists them as upsell locks.
	if (entry.requires !== undefined && entry.requires !== null) return null;

	// Only models served by Mistral's API are reachable through this provider.
	if (entry.provider !== undefined && entry.provider !== null && entry.provider !== CATALOG_MISTRAL_PROVIDER) {
		return null;
	}

	// Coding agents require chat + function calling.
	const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
	if (!capabilities || capabilities.function_calling !== true || capabilities.completion_chat === false) {
		return null;
	}

	const parameters = isRecord(entry.parameters) ? entry.parameters : undefined;
	const ref = findReference(entry, id);
	const label = typeof entry.label === "string" ? entry.label.trim() : "";

	const contextWindow = isPositiveNumber(entry.max_context_length)
		? entry.max_context_length
		: (ref?.contextWindow ?? 128_000);

	const maxTokens = isPositiveNumber(parameters?.max_output_tokens)
		? parameters.max_output_tokens
		: isPositiveNumber(entry.max_output_tokens)
			? entry.max_output_tokens
			: (ref?.maxTokens ?? (isMistralLarge4(id) ? 65_536 : 32_768));

	const hasVision =
		typeof capabilities.vision === "boolean" ? capabilities.vision : (ref?.input.includes("image") ?? false);
	const input: ("text" | "image")[] = hasVision ? ["text", "image"] : ["text"];

	const parsedReasoning = parseReasoning(parameters?.reasoning);
	const reasoning = parsedReasoning.specified ? parsedReasoning.reasoning : ref?.reasoning;
	const thinking = parsedReasoning.specified ? parsedReasoning.thinking : ref?.thinking;

	return {
		id,
		name: label.length > 0 ? label : ref && id === ref.id ? ref.name : id,
		...(reasoning !== undefined && { reasoning }),
		...(thinking !== undefined && { thinking }),
		input,
		cost: { ...SUBSCRIPTION_COST },
		contextWindow,
		maxTokens,
	};
}

export async function fetchMistralVibeModels(
	apiKey: string | undefined,
	options: { baseUrl?: string; fetch?: typeof fetch; userAgent?: string } = {},
): Promise<readonly MistralModelConfig[]> {
	if (!apiKey) return FALLBACK_MODELS;

	const url = buildModelCatalogUrl(options.baseUrl ?? MISTRAL_API_BASE_URL);
	const fetchImpl = options.fetch ?? fetch;
	const headers: Record<string, string> = {
		Authorization: `Bearer ${apiKey}`,
		Accept: "application/json",
	};
	if (options.userAgent) {
		headers["User-Agent"] = options.userAgent;
	}

	const response = await fetchImpl(url, {
		method: "GET",
		headers,
		signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`Failed to fetch Mistral Vibe model catalog: HTTP ${response.status}`);
	}

	const payload = await response.json().catch(() => undefined);
	if (!isRecord(payload) || !Array.isArray(payload.models)) {
		return FALLBACK_MODELS;
	}

	const seen = new Set<string>();
	const recommended: MistralModelConfig[] = [];
	const regular: MistralModelConfig[] = [];

	for (const row of payload.models) {
		if (!isRecord(row)) continue;
		const mapped = mapMistralCatalogModel(row as MistralCatalogModel);
		if (!mapped || seen.has(mapped.id)) continue;
		seen.add(mapped.id);
		if (row.recommended === true) {
			recommended.push(mapped);
		} else {
			regular.push(mapped);
		}
	}

	const discovered = [...recommended, ...regular];
	return discovered.length > 0 ? discovered : FALLBACK_MODELS;
}
