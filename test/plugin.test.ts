import { describe, expect, it } from "bun:test";
import mistralVibeExtension, { PROVIDER_ID, type ProviderRegistrationConfig } from "../src/index";
import {
	buildModelCatalogUrl,
	FALLBACK_MODELS,
	fetchMistralVibeModels,
	mapMistralCatalogModel,
	MISTRAL_API_BASE_URL,
} from "../src/models";
import { CONSOLE_ORIGIN, generatePkce, loginMistralVibe, parseRetryAfterMs, validateConsoleUrl } from "../src/vibe-auth";

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}

describe("generatePkce", () => {
	it("generates a valid base64url verifier and matching S256 challenge", async () => {
		const { verifier, challenge } = await generatePkce();
		expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);

		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
		expect(challenge).toBe(Buffer.from(digest).toString("base64url"));
	});
});

describe("validateConsoleUrl", () => {
	it("accepts console URLs under expected base path", () => {
		expect(
			validateConsoleUrl(`${CONSOLE_ORIGIN}/codestral/cli/authenticate?process_id=1`, CONSOLE_ORIGIN, "", "test"),
		).toBe(`${CONSOLE_ORIGIN}/codestral/cli/authenticate?process_id=1`);
		expect(validateConsoleUrl(`${CONSOLE_ORIGIN}/api/vibe/sign-in/poll/abc`, CONSOLE_ORIGIN, "/api", "test")).toBe(
			`${CONSOLE_ORIGIN}/api/vibe/sign-in/poll/abc`,
		);
	});

	it("rejects mismatched origins and sneaky prefix paths", () => {
		expect(() => validateConsoleUrl("https://evil.example/api/poll", CONSOLE_ORIGIN, "/api", "test")).toThrow(
			/unexpected origin/,
		);
		expect(() => validateConsoleUrl(`${CONSOLE_ORIGIN}/api-evil/poll`, CONSOLE_ORIGIN, "/api", "test")).toThrow(
			/unexpected path/,
		);
	});
});

describe("parseRetryAfterMs", () => {
	it("parses delta-seconds and caps at 30s", () => {
		expect(parseRetryAfterMs(new Headers({ "Retry-After": "4" }))).toBe(4_000);
		expect(parseRetryAfterMs(new Headers({ "Retry-After": "120" }))).toBe(30_000);
		expect(parseRetryAfterMs(new Headers())).toBeUndefined();
	});
});

describe("loginMistralVibe", () => {
	it("completes the full PKCE sign-in, polling, 429 backoff, and exchange flow", async () => {
		const requests: Array<{ url: string; method: string; body?: unknown }> = [];
		const sleeps: number[] = [];
		let pollCount = 0;

		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			requests.push({ url, method, body });

			if (url === `${CONSOLE_ORIGIN}/api/vibe/sign-in`) {
				return jsonResponse({
					process_id: "proc-123",
					sign_in_url: `${CONSOLE_ORIGIN}/codestral/cli/authenticate?process_id=proc-123`,
					poll_url: `${CONSOLE_ORIGIN}/api/vibe/sign-in/poll/tok-abc`,
					expires_at: new Date(Date.now() + 60_000).toISOString(),
				});
			}
			if (url === `${CONSOLE_ORIGIN}/api/vibe/sign-in/poll/tok-abc`) {
				pollCount++;
				if (pollCount === 1) return jsonResponse({ status: "pending" });
				if (pollCount === 2) return jsonResponse({}, 429, { "Retry-After": "7" });
				return jsonResponse({ status: "completed", exchange_token: "exch-xyz" });
			}
			if (url === `${CONSOLE_ORIGIN}/api/vibe/sign-in/proc-123/exchange`) {
				return jsonResponse({ api_key: "vibe-key-secret" });
			}
			throw new Error(`Unexpected URL: ${url}`);
		}) as typeof fetch;

		let authUrl = "";
		const progress: string[] = [];

		const key = await loginMistralVibe(
			{
				fetch: mockFetch,
				onAuth: info => {
					authUrl = info.url;
				},
				onProgress: msg => progress.push(msg),
			},
			{
				pollIntervalMs: 100,
				sleep: async ms => {
					sleeps.push(ms);
				},
			},
		);

		expect(key).toBe("vibe-key-secret");
		expect(authUrl).toBe(`${CONSOLE_ORIGIN}/codestral/cli/authenticate?process_id=proc-123`);
		expect(progress.length).toBeGreaterThanOrEqual(2);
		expect(sleeps).toEqual([100, 100, 7_000]);

		// Verify S256 challenge matches verifier sent at exchange
		const startBody = requests[0]?.body as { code_challenge: string; code_challenge_method: string };
		const exchangeBody = requests[requests.length - 1]?.body as { exchange_token: string; code_verifier: string };
		expect(startBody.code_challenge_method).toBe("S256");
		expect(exchangeBody.exchange_token).toBe("exch-xyz");
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(exchangeBody.code_verifier));
		expect(startBody.code_challenge).toBe(Buffer.from(digest).toString("base64url"));
	});

	it("surfaces workspace entitlement error (403 / 9004) clearly", async () => {
		const mockFetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/api/vibe/sign-in")) {
				return jsonResponse({
					process_id: "proc-403",
					sign_in_url: `${CONSOLE_ORIGIN}/codestral/cli/authenticate?process_id=proc-403`,
					poll_url: `${CONSOLE_ORIGIN}/api/vibe/sign-in/poll/p`,
					expires_at: new Date(Date.now() + 60_000).toISOString(),
				});
			}
			if (url.includes("/poll/")) {
				return jsonResponse({ status: "completed", exchange_token: "exch-1" });
			}
			return jsonResponse({ error_code: 9004 }, 403);
		}) as typeof fetch;

		await expect(
			loginMistralVibe(
				{ fetch: mockFetch, onAuth: () => {} },
				{ pollIntervalMs: 0, sleep: async () => {} },
			),
		).rejects.toThrow(/not eligible for Mistral Vibe/);
	});

	it("handles HTTP 410 expiry and denied states", async () => {
		const makeFetch = (pollResponse: Response) =>
			(async (input: string | URL | Request) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				if (url.endsWith("/api/vibe/sign-in")) {
					return jsonResponse({
						process_id: "proc-1",
						sign_in_url: `${CONSOLE_ORIGIN}/codestral/cli/authenticate`,
						poll_url: `${CONSOLE_ORIGIN}/api/vibe/sign-in/poll/p`,
						expires_at: new Date(Date.now() + 60_000).toISOString(),
					});
				}
				return pollResponse;
			}) as typeof fetch;

		await expect(
			loginMistralVibe(
				{ fetch: makeFetch(jsonResponse({}, 410)), onAuth: () => {} },
				{ pollIntervalMs: 0, sleep: async () => {} },
			),
		).rejects.toThrow(/expired/);

		await expect(
			loginMistralVibe(
				{ fetch: makeFetch(jsonResponse({ status: "denied" })), onAuth: () => {} },
				{ pollIntervalMs: 0, sleep: async () => {} },
			),
		).rejects.toThrow(/denied/);
	});

	it("cancels cleanly via AbortSignal", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(
			loginMistralVibe({ onAuth: () => {}, signal: controller.signal }),
		).rejects.toThrow(/cancelled/);
	});
});

describe("models", () => {
	it("builds the Vibe Code model catalog URL cleanly", () => {
		expect(buildModelCatalogUrl()).toBe("https://api.mistral.ai/v1/model-catalog?surface=vibe-code");
		expect(buildModelCatalogUrl("https://api.eu.mistral.ai/v1/")).toBe(
			"https://api.eu.mistral.ai/v1/model-catalog?surface=vibe-code",
		);
	});

	it("returns fallback models when unauthenticated without network calls", async () => {
		let called = false;
		const models = await fetchMistralVibeModels(undefined, {
			fetch: (async () => {
				called = true;
				return jsonResponse({});
			}) as typeof fetch,
		});
		expect(called).toBe(false);
		expect(models).toEqual(FALLBACK_MODELS);
	});

	it("fetches /model-catalog?surface=vibe-code, filters plan-locked/non-runnable models, and preserves order with recommended first", async () => {
		let requestedUrl = "";
		let requestedHeaders: Record<string, string> | undefined;

		const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
			requestedUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			requestedHeaders = init?.headers as Record<string, string> | undefined;
			return jsonResponse({
				models: [
					{
						id: "mistral-vibe-cli-latest",
						label: "Mistral Medium 3.5",
						recommended: false,
						max_context_length: 262_144,
						parameters: { reasoning: ["none", "high"] },
						capabilities: { function_calling: true, vision: true },
						provider: "mistral",
						requires: null,
					},
					{
						id: "zai-glm-5-4",
						label: "GLM 5.4",
						max_context_length: 200_000,
						capabilities: { completion_chat: true, function_calling: true, vision: true },
						requires: { kind: "higher_plan", plan: ["team"] },
					},
					{
						id: "gateway-only-model",
						label: "Gateway Model",
						max_context_length: 128_000,
						capabilities: { completion_chat: true, function_calling: true },
						provider: "internal-ai-gateway",
					},
					{
						id: "mistral-embed",
						label: "Mistral Embed",
						max_context_length: 8192,
						capabilities: { completion_chat: false, function_calling: false },
					},
					{
						id: "chat-without-tools",
						label: "No Tools",
						max_context_length: 128_000,
						capabilities: { completion_chat: true, function_calling: false },
					},
					{
						id: "mistral-large-4-0",
						label: "Mistral Large 4",
						recommended: true,
						max_context_length: 1_048_576,
						parameters: { reasoning: ["high", "low", "medium"] },
						capabilities: { completion_chat: true, function_calling: true, vision: true },
					},
					{
						id: "devstral-2",
						label: "Devstral 2",
						max_context_length: 262_144,
						parameters: { reasoning: [] },
						capabilities: { function_calling: true, vision: false },
					},
				],
			});
		}) as typeof fetch;

		const models = await fetchMistralVibeModels("vibe-key", {
			fetch: mockFetch,
			userAgent: "mistral-client-python/Mistral-Vibe/3.2.1",
		});

		expect(requestedUrl).toBe("https://api.mistral.ai/v1/model-catalog?surface=vibe-code");
		expect(requestedHeaders).toMatchObject({
			Authorization: "Bearer vibe-key",
			Accept: "application/json",
			"User-Agent": "mistral-client-python/Mistral-Vibe/3.2.1",
		});
		expect(models.map(m => m.id)).toEqual(["mistral-large-4-0", "mistral-vibe-cli-latest", "devstral-2"]);
		expect(models[0]).toEqual({
			id: "mistral-large-4-0",
			name: "Mistral Large 4",
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 65_536,
		});
		expect(models[1]).toEqual({
			id: "mistral-vibe-cli-latest",
			name: "Mistral Medium 3.5",
			reasoning: true,
			thinking: { mode: "effort", efforts: ["high"] },
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 262_144,
			maxTokens: 32_768,
		});
		expect(models[2]).toEqual({
			id: "devstral-2",
			name: "Devstral 2",
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 262_144,
			maxTokens: 32_768,
		});
	});

	it("skips invalid, plan-gated, and non-runnable catalog entries cleanly", () => {
		expect(mapMistralCatalogModel({ id: "" })).toBeNull();
		expect(
			mapMistralCatalogModel({
				id: "ocr-latest",
				capabilities: { completion_chat: false, function_calling: true },
			}),
		).toBeNull();
		expect(
			mapMistralCatalogModel({
				id: "no-caps",
				label: "No Caps",
			}),
		).toBeNull();
		expect(
			mapMistralCatalogModel({
				id: "locked-model",
				label: "Locked",
				requires: { kind: "higher_plan" },
				capabilities: { function_calling: true },
			}),
		).toBeNull();
		expect(
			mapMistralCatalogModel({
				id: "other-provider",
				label: "Other",
				provider: "bedrock",
				capabilities: { function_calling: true },
			}),
		).toBeNull();
	});

	it("maps catalog labels, explicit vision=false, explicit empty reasoning, and max_output_tokens", () => {
		const mapped = mapMistralCatalogModel({
			id: "mistral-large-4-2603",
			label: "Mistral Large 4 (Preview)",
			aliases: ["mistral-large-4-0"],
			capabilities: { function_calling: true, vision: false },
			max_context_length: 1_000_000,
			parameters: { reasoning: ["off", "high", "low", "high"], max_output_tokens: 81_920 },
		});
		expect(mapped).toEqual({
			id: "mistral-large-4-2603",
			name: "Mistral Large 4 (Preview)",
			input: ["text"],
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "high"] },
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_000_000,
			maxTokens: 81_920,
		});

		const explicitlyNoReasoning = mapMistralCatalogModel({
			id: "mistral-large-4-0",
			label: "Mistral Large 4 (Fast)",
			capabilities: { function_calling: true, vision: true },
			parameters: { reasoning: ["none"] },
		});
		expect(explicitlyNoReasoning?.reasoning).toBeUndefined();
		expect(explicitlyNoReasoning?.thinking).toBeUndefined();
	});

	it("falls back to FALLBACK_MODELS on empty or malformed catalog payloads and throws on HTTP errors", async () => {
		const emptyModels = await fetchMistralVibeModels("vibe-key", {
			fetch: (async () => jsonResponse({ models: [] })) as typeof fetch,
		});
		expect(emptyModels).toEqual(FALLBACK_MODELS);

		const malformed = await fetchMistralVibeModels("vibe-key", {
			fetch: (async () => jsonResponse({ data: [] })) as typeof fetch,
		});
		expect(malformed).toEqual(FALLBACK_MODELS);

		await expect(
			fetchMistralVibeModels("vibe-key", {
				fetch: (async () => jsonResponse({ detail: "unauthorized" }, 401)) as typeof fetch,
			}),
		).rejects.toThrow(/HTTP 401/);
	});
});

describe("mistralVibeExtension", () => {
	it("registers the mistral-vibe provider with OAuth login, Vibe CLI wire identity, and no static API key fallback", () => {
		let registeredName = "";
		let registeredConfig: ProviderRegistrationConfig | undefined;

		mistralVibeExtension({
			registerProvider(name, config) {
				registeredName = name;
				registeredConfig = config;
			},
		});

		expect(registeredName).toBe(PROVIDER_ID);
		expect(registeredConfig?.baseUrl).toBe(MISTRAL_API_BASE_URL);
		expect(registeredConfig?.api).toBe("openai-completions");
		expect(registeredConfig?.authHeader).toBe(true);
		expect(registeredConfig?.headers["User-Agent"]).toBe("mistral-client-python/Mistral-Vibe/3.2.1");
		expect(registeredConfig?.rules["extra-body"]).toEqual({
			metadata: {
				call_source: "vibe_code",
				host_kind: "local",
				call_type: "main_call",
				client_name: "vibe_cli",
				agent_entrypoint: "cli",
			},
		});
		expect(registeredConfig?.oauth.name).toBe("Mistral Vibe (Subscription)");
		expect(registeredConfig?.models.length).toBeGreaterThan(0);
		expect("apiKey" in (registeredConfig ?? {})).toBe(false);
	});
});
