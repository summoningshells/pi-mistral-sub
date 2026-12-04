/**
 * Mistral Vibe model definitions and live `/v1/models` discovery.
 *
 * Costs are set to 0 because requests authenticate with a Vibe subscription
 * credential (monthly plan quota rather than pay-as-you-go API billing).
 */

export const MISTRAL_API_BASE_URL = "https://api.mistral.ai/v1";
const MODELS_FETCH_TIMEOUT_MS = 12_000;
const SUBSCRIPTION_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

export interface MistralModelConfig {
	id: string;
	name: string;
	reasoning?: boolean;
	thinking?: {
		mode: "effort";
		efforts: readonly ("minimal" | "low" | "medium" | "high" | "xhigh")[];
	};
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
}

interface MistralApiModel {
	id?: unknown;
	name?: unknown;
	aliases?: unknown;
	max_context_length?: unknown;
	capabilities?: {
		completion_chat?: unknown;
		vision?: unknown;
		reasoning?: unknown;
	};
}

const LARGE_4_THINKING: MistralModelConfig["thinking"] = {
	mode: "effort",
	efforts: ["low", "medium", "high"],
};

export const FALLBACK_MODELS: readonly MistralModelConfig[] = [
	{
		id: "mistral-vibe-cli-latest",
		name: "Mistral Vibe CLI (Latest)",
		input: ["text", "image"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 256_000,
		maxTokens: 32_768,
	},
	{
		id: "mistral-large-4",
		name: "Mistral Large 4",
		reasoning: true,
		thinking: LARGE_4_THINKING,
		input: ["text", "image"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
	{
		id: "devstral-medium-latest",
		name: "Devstral Medium (Latest)",
		input: ["text"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 256_000,
		maxTokens: 32_768,
	},
	{
		id: "devstral-small-latest",
		name: "Devstral Small (Latest)",
		input: ["text"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 128_000,
		maxTokens: 32_768,
	},
	{
		id: "mistral-medium-latest",
		name: "Mistral Medium (Latest)",
		input: ["text", "image"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 128_000,
		maxTokens: 32_768,
	},
	{
		id: "mistral-small-latest",
		name: "Mistral Small (Latest)",
		input: ["text", "image"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 128_000,
		maxTokens: 32_768,
	},
	{
		id: "codestral-latest",
		name: "Codestral (Latest)",
		input: ["text"],
		cost: { ...SUBSCRIPTION_COST },
		contextWindow: 256_000,
		maxTokens: 32_768,
	},
];

const FALLBACK_BY_ID = new Map<string, MistralModelConfig>(FALLBACK_MODELS.map(model => [model.id, model]));

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMistralLarge4(id: string): boolean {
	return id === "mistral-large-4" || id.startsWith("mistral-large-4-");
}

function findReference(entry: MistralApiModel, id: string): MistralModelConfig | undefined {
	const direct = FALLBACK_BY_ID.get(id);
	if (direct) return direct;
	const candidates: unknown[] = [entry.name, ...(Array.isArray(entry.aliases) ? entry.aliases : [])];
	for (const candidate of candidates) {
		if (typeof candidate !== "string") continue;
		const matched = FALLBACK_BY_ID.get(candidate);
		if (matched) return matched;
	}
	return undefined;
}

function modelRank(id: string): number {
	if (id === "mistral-vibe-cli-latest") return 0;
	if (isMistralLarge4(id)) return 1;
	if (id.startsWith("devstral")) return 2;
	if (id.startsWith("mistral-medium")) return 3;
	if (id.startsWith("mistral-small")) return 4;
	if (id.startsWith("codestral")) return 5;
	return 6;
}

export function mapMistralApiModel(entry: MistralApiModel): MistralModelConfig | null {
	if (typeof entry.id !== "string" || entry.id.trim().length === 0) return null;
	const id = entry.id.trim();

	// Mistral's /v1/models includes embeddings, OCR, moderation, speech, etc.
	// Only chat-capable models work on /v1/chat/completions.
	const capabilities = isRecord(entry.capabilities) ? entry.capabilities : undefined;
	if (capabilities && capabilities.completion_chat !== true) return null;

	const ref = findReference(entry, id);
	const contextWindow =
		typeof entry.max_context_length === "number" && entry.max_context_length > 0
			? entry.max_context_length
			: (ref?.contextWindow ?? 128_000);

	const hasVision =
		typeof capabilities?.vision === "boolean" ? capabilities.vision : (ref?.input.includes("image") ?? false);
	const input: ("text" | "image")[] = hasVision ? ["text", "image"] : ["text"];
	const reasoning =
		ref?.reasoning === true ? true : typeof capabilities?.reasoning === "boolean" ? capabilities.reasoning : undefined;
	const thinking = isMistralLarge4(id) ? LARGE_4_THINKING : ref?.thinking;

	return {
		id,
		name: ref && id === ref.id ? ref.name : id,
		...(reasoning !== undefined && { reasoning }),
		...(thinking !== undefined && { thinking }),
		input,
		cost: { ...SUBSCRIPTION_COST },
		contextWindow,
		maxTokens: ref?.maxTokens ?? 32_768,
	};
}

export async function fetchMistralVibeModels(
	apiKey: string | undefined,
	options: { baseUrl?: string; fetch?: typeof fetch } = {},
): Promise<readonly MistralModelConfig[]> {
	if (!apiKey) return FALLBACK_MODELS;

	const baseUrl = (options.baseUrl ?? MISTRAL_API_BASE_URL).replace(/\/+$/, "");
	const fetchImpl = options.fetch ?? fetch;
	const response = await fetchImpl(`${baseUrl}/models`, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${apiKey}`,
			Accept: "application/json",
		},
		signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new Error(`Failed to fetch Mistral models: HTTP ${response.status}`);
	}

	const payload = (await response.json()) as { data?: unknown };
	const rows = Array.isArray(payload?.data) ? payload.data : [];
	const seen = new Set<string>();
	const discovered: MistralModelConfig[] = [];

	for (const row of rows) {
		if (!isRecord(row)) continue;
		const mapped = mapMistralApiModel(row as MistralApiModel);
		if (!mapped || seen.has(mapped.id)) continue;
		seen.add(mapped.id);
		discovered.push(mapped);
	}

	if (discovered.length === 0) return FALLBACK_MODELS;

	return discovered.sort((a, b) => {
		const rankDiff = modelRank(a.id) - modelRank(b.id);
		return rankDiff !== 0 ? rankDiff : a.id.localeCompare(b.id);
	});
}
