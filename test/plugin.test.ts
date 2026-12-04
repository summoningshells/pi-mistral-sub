import { describe, expect, it } from "bun:test";
import mistralVibeExtension, { PROVIDER_ID, type ProviderRegistrationConfig } from "../src/index";
import { FALLBACK_MODELS, fetchMistralVibeModels, mapMistralApiModel, MISTRAL_API_BASE_URL } from "../src/models";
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

	it("filters non-chat models, maps capabilities, and sets zero subscription cost", async () => {
		const mockFetch = (async () =>
			jsonResponse({
				data: [
					{
						id: "mistral-embed",
						capabilities: { completion_chat: false },
						max_context_length: 8192,
					},
					{
						id: "mistral-large-4",
						capabilities: { completion_chat: true, vision: true, reasoning: true },
						max_context_length: 1_000_000,
					},
					{
						id: "mistral-vibe-cli-latest",
						name: "mistral-medium-latest",
						capabilities: { completion_chat: true, vision: true },
						max_context_length: 256_000,
					},
					{
						id: "devstral-custom-2605",
						capabilities: { completion_chat: true, vision: false, reasoning: true },
						max_context_length: 131_072,
					},
				],
			})) as typeof fetch;

		const models = await fetchMistralVibeModels("vibe-key", { fetch: mockFetch });
		expect(models.map(m => m.id)).toEqual([
			"mistral-vibe-cli-latest",
			"mistral-large-4",
			"devstral-custom-2605",
		]);
		expect(models[1]).toMatchObject({
			id: "mistral-large-4",
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
		});
		expect(models[2]).toMatchObject({
			id: "devstral-custom-2605",
			reasoning: true,
			input: ["text"],
			contextWindow: 131_072,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		});
	});

	it("skips invalid model rows cleanly", () => {
		expect(mapMistralApiModel({ id: "" })).toBeNull();
		expect(mapMistralApiModel({ id: "ocr-latest", capabilities: { completion_chat: false } })).toBeNull();
	});

	it("keeps snapshot IDs distinct and respects explicit vision=false", () => {
		const mapped = mapMistralApiModel({
			id: "mistral-large-4-2603",
			aliases: ["mistral-large-4"],
			capabilities: { completion_chat: true, vision: false },
			max_context_length: 1_000_000,
		});
		expect(mapped).toMatchObject({
			id: "mistral-large-4-2603",
			name: "mistral-large-4-2603",
			input: ["text"],
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "medium", "high"] },
			maxTokens: 65_536,
		});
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
