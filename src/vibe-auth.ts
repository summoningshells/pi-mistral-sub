/**
 * Mistral Vibe browser sign-in (PKCE device-polling flow).
 *
 * Mirrors Mistral's official Vibe CLI (`mistralai/mistral-vibe`, `vibe/setup/auth/`):
 *  1. POST https://console.mistral.ai/api/vibe/sign-in
 *     { code_challenge, code_challenge_method: "S256" }
 *     -> { process_id, sign_in_url, poll_url, expires_at }
 *  2. User approves in browser at `sign_in_url`; poll `poll_url` until
 *     { status: "completed", exchange_token }
 *  3. POST https://console.mistral.ai/api/vibe/sign-in/{process_id}/exchange
 *     { exchange_token, code_verifier } -> { api_key }
 *
 * The returned key is bound to the user's Mistral Vibe subscription quota
 * rather than pay-as-you-go API billing.
 */

export const CONSOLE_ORIGIN = "https://console.mistral.ai";
const API_PATH = "/api";
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const MAX_CONSECUTIVE_POLL_FAILURES = 3;
const MAX_RETRY_AFTER_MS = 30_000;
const WORKSPACE_DENIED_ERROR_CODE = 9004;

export interface OAuthAuthInfo {
	url: string;
	instructions?: string;
}

export interface OAuthLoginCallbacks {
	onAuth(info: OAuthAuthInfo): void;
	onProgress?(message: string): void;
	signal?: AbortSignal;
	fetch?: typeof fetch;
}

export interface VibeSignInOptions {
	consoleOrigin?: string;
	pollIntervalMs?: number;
	requestTimeoutMs?: number;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface PkcePair {
	verifier: string;
	challenge: string;
}

interface StartResponse {
	process_id: string;
	sign_in_url: string;
	poll_url: string;
	expires_at: string;
}

interface PollResponse {
	status: string;
	exchange_token?: string;
	message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function throwIfCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new Error("Mistral Vibe sign-in cancelled");
	}
}

function combineSignals(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeout = AbortSignal.timeout(timeoutMs);
	return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function toBase64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

export async function generatePkce(): Promise<PkcePair> {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	const verifier = toBase64Url(bytes);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return { verifier, challenge: toBase64Url(new Uint8Array(digest)) };
}

export function validateConsoleUrl(rawUrl: string, consoleOrigin: string, basePath: string, context: string): string {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`${context}: invalid URL "${rawUrl}"`);
	}
	if (parsed.origin !== consoleOrigin) {
		throw new Error(`${context}: unexpected origin "${parsed.origin}"`);
	}
	if (basePath && parsed.pathname !== basePath && !parsed.pathname.startsWith(`${basePath}/`)) {
		throw new Error(`${context}: unexpected path "${parsed.pathname}"`);
	}
	return parsed.href;
}

export function parseRetryAfterMs(headers: Headers): number | undefined {
	const value = headers.get("retry-after")?.trim();
	if (!value) return undefined;
	if (/^\d+$/.test(value)) {
		return Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS);
	}
	const dateMs = Date.parse(value);
	if (Number.isNaN(dateMs)) return undefined;
	return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_AFTER_MS);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) {
		throwIfCancelled(signal);
		return Promise.resolve();
	}
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Mistral Vibe sign-in cancelled"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Mistral Vibe sign-in cancelled"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function postJson(
	url: string,
	body: Record<string, string>,
	fetchImpl: typeof fetch,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<{ response: Response; payload: unknown }> {
	throwIfCancelled(signal);
	let response: Response | undefined;
	try {
		response = await fetchImpl(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify(body),
			signal: combineSignals(signal, timeoutMs),
		});
		const payload = await response.json().catch(() => undefined);
		throwIfCancelled(signal);
		return { response, payload };
	} catch (error) {
		throwIfCancelled(signal);
		if (!response) throw error;
		return { response, payload: undefined };
	}
}

function parseStartResponse(payload: unknown): StartResponse {
	if (
		!isRecord(payload) ||
		!isNonEmptyString(payload.process_id) ||
		!isNonEmptyString(payload.sign_in_url) ||
		!isNonEmptyString(payload.poll_url) ||
		!isNonEmptyString(payload.expires_at)
	) {
		throw new Error("Failed to start Mistral Vibe sign-in: malformed console response");
	}
	return {
		process_id: payload.process_id,
		sign_in_url: payload.sign_in_url,
		poll_url: payload.poll_url,
		expires_at: payload.expires_at,
	};
}

function parsePollResponse(payload: unknown): PollResponse | undefined {
	if (!isRecord(payload) || !isNonEmptyString(payload.status)) return undefined;
	return {
		status: payload.status,
		exchange_token: typeof payload.exchange_token === "string" ? payload.exchange_token : undefined,
		message: typeof payload.message === "string" ? payload.message : undefined,
	};
}

export async function loginMistralVibe(
	callbacks: OAuthLoginCallbacks,
	options: VibeSignInOptions = {},
): Promise<string> {
	const fetchImpl = callbacks.fetch ?? fetch;
	const consoleOrigin = options.consoleOrigin ?? CONSOLE_ORIGIN;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const sleep = options.sleep ?? defaultSleep;
	const signal = callbacks.signal;

	const { verifier, challenge } = await generatePkce();

	// 1. Initiate browser sign-in
	const startRes = await postJson(
		`${consoleOrigin}${API_PATH}/vibe/sign-in`,
		{ code_challenge: challenge, code_challenge_method: "S256" },
		fetchImpl,
		requestTimeoutMs,
		signal,
	);
	if (!startRes.response.ok) {
		throw new Error(`Failed to start Mistral Vibe sign-in: HTTP ${startRes.response.status}`);
	}
	const started = parseStartResponse(startRes.payload);
	const expiresAtMs = Date.parse(started.expires_at);
	if (Number.isNaN(expiresAtMs)) {
		throw new Error("Failed to start Mistral Vibe sign-in: invalid expires_at timestamp");
	}
	const signInUrl = validateConsoleUrl(started.sign_in_url, consoleOrigin, "", "Failed to start Mistral Vibe sign-in");
	const pollUrl = validateConsoleUrl(started.poll_url, consoleOrigin, API_PATH, "Failed to start Mistral Vibe sign-in");

	// 2. Prompt user to approve in browser
	callbacks.onAuth({
		url: signInUrl,
		instructions: "Sign in with your Mistral account and approve Mistral Vibe access, then return here.",
	});
	callbacks.onProgress?.("Waiting for Mistral Vibe sign-in to complete...");

	// 3. Poll until approved, denied, or expired
	let consecutiveFailures = 0;
	let nextDelayMs = pollIntervalMs;
	let exchangeToken: string | undefined;

	while (Date.now() < expiresAtMs) {
		const remainingMs = expiresAtMs - Date.now();
		await sleep(Math.min(nextDelayMs, Math.max(0, remainingMs)), signal);
		if (Date.now() >= expiresAtMs) break;

		nextDelayMs = pollIntervalMs;

		let response: Response | undefined;
		let payload: unknown;
		try {
			response = await fetchImpl(pollUrl, {
				method: "GET",
				headers: { Accept: "application/json" },
				signal: combineSignals(signal, requestTimeoutMs),
			});
			payload = await response.json().catch(() => undefined);
			throwIfCancelled(signal);
		} catch (error) {
			throwIfCancelled(signal);
			if (++consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
				throw new Error(
					`Mistral Vibe sign-in status unavailable: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			continue;
		}

		if (response.status === 410) {
			throw new Error("Mistral Vibe sign-in expired; run /login mistral-vibe again");
		}
		if (response.status === 429) {
			consecutiveFailures = 0;
			nextDelayMs = parseRetryAfterMs(response.headers) ?? Math.min(pollIntervalMs * 2, MAX_RETRY_AFTER_MS);
			continue;
		}

		const parsed = response.ok ? parsePollResponse(payload) : undefined;
		if (!parsed) {
			if (++consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
				const reason = response.ok ? "malformed response" : `HTTP ${response.status}`;
				throw new Error(`Mistral Vibe sign-in status unavailable: ${reason}`);
			}
			continue;
		}
		consecutiveFailures = 0;

		switch (parsed.status) {
			case "pending":
				continue;
			case "completed":
				if (!isNonEmptyString(parsed.exchange_token)) {
					throw new Error("Mistral Vibe sign-in completed without an exchange token");
				}
				exchangeToken = parsed.exchange_token;
				break;
			case "expired":
				throw new Error("Mistral Vibe sign-in expired; run /login mistral-vibe again");
			case "denied":
				throw new Error("Mistral Vibe sign-in was denied");
			case "error":
				throw new Error(parsed.message || "Mistral Vibe sign-in failed");
			default:
				throw new Error(`Mistral Vibe sign-in returned unknown state "${parsed.status}"`);
		}
		if (exchangeToken) break;
	}

	if (!exchangeToken) {
		throw new Error("Mistral Vibe sign-in expired; run /login mistral-vibe again");
	}

	// 4. Exchange verification token + PKCE verifier for the subscription-bound key
	callbacks.onProgress?.("Exchanging sign-in for Mistral Vibe credentials...");
	const exchangeRes = await postJson(
		`${consoleOrigin}${API_PATH}/vibe/sign-in/${encodeURIComponent(started.process_id)}/exchange`,
		{ exchange_token: exchangeToken, code_verifier: verifier },
		fetchImpl,
		requestTimeoutMs,
		signal,
	);
	if (
		exchangeRes.response.status === 403 &&
		isRecord(exchangeRes.payload) &&
		exchangeRes.payload.error_code === WORKSPACE_DENIED_ERROR_CODE
	) {
		throw new Error(
			"Your Mistral workspace is not eligible for Mistral Vibe; re-run /login mistral-vibe and select a workspace with a Vibe subscription",
		);
	}
	if (!exchangeRes.response.ok) {
		throw new Error(`Failed to exchange Mistral Vibe sign-in: HTTP ${exchangeRes.response.status}`);
	}
	if (!isRecord(exchangeRes.payload) || !isNonEmptyString(exchangeRes.payload.api_key)) {
		throw new Error("Failed to exchange Mistral Vibe sign-in: response missing api_key");
	}
	return exchangeRes.payload.api_key;
}
