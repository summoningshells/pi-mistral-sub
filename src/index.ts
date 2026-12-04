/**
 * Lean OMP plugin for Mistral Vibe subscription authentication.
 *
 * Registers an isolated `mistral-vibe` provider authenticated exclusively via
 * Mistral Vibe browser sign-in (`/login mistral-vibe` or `omp login mistral-vibe`),
 * never falling back to `MISTRAL_API_KEY`.
 */

import { FALLBACK_MODELS, fetchMistralVibeModels, MISTRAL_API_BASE_URL, type MistralModelConfig } from "./models";
import { loginMistralVibe, type OAuthLoginCallbacks } from "./vibe-auth";

/**
 * Wire identity of Mistral's Vibe CLI (mistralai/mistral-vibe v3.2.1). Mistral
 * bills a request against the Vibe Code quota, not pay-as-you-go API credit,
 * only when it carries both this User-Agent and `VIBE_REQUEST_METADATA` as the
 * request-body `metadata`.
 */
export const VIBE_USER_AGENT = "mistral-client-python/Mistral-Vibe/3.2.1";
export const VIBE_REQUEST_METADATA = {
	call_source: "vibe_code",
	host_kind: "local",
	call_type: "main_call",
	client_name: "vibe_cli",
	agent_entrypoint: "cli",
} as const;

export const PROVIDER_ID = "mistral-vibe";

export interface ProviderRegistrationConfig {
	baseUrl: string;
	api: "openai-completions";
	authHeader: boolean;
	headers: Record<string, string>;
	compat: Record<string, unknown>;
	rules: Readonly<Record<string, unknown>>;
	models: MistralModelConfig[];
	oauth: {
		name: string;
		login(callbacks: OAuthLoginCallbacks): Promise<string>;
	};
	fetchDynamicModels(apiKey: string | undefined): Promise<readonly MistralModelConfig[]>;
}

export interface ExtensionAPI {
	registerProvider(name: string, config: ProviderRegistrationConfig): void;
}

export default function mistralVibeExtension(pi: ExtensionAPI): void {
	pi.registerProvider(PROVIDER_ID, {
		baseUrl: MISTRAL_API_BASE_URL,
		api: "openai-completions",
		authHeader: true,
		headers: { "User-Agent": VIBE_USER_AGENT },
		compat: {
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsMultipleSystemMessages: true,
			maxTokensField: "max_tokens",
			requiresToolResultName: true,
			requiresAssistantAfterToolResult: true,
			requiresThinkingAsText: true,
			requiresMistralToolIds: true,
			mistralReasoningContentParts: true,
			requiresReasoningContentForToolCalls: false,
			requiresReasoningContentForAllAssistantTurns: false,
		},
		rules: {
			"supports-prompt-cache-key": true,
			"mistral-reasoning-content-parts": true,
			"requires-reasoning-content-for-tool-calls": false,
			"requires-reasoning-content-for-all-assistant-turns": false,
			// The host merges `extra-body` into every chat-completions request body.
			"extra-body": { metadata: VIBE_REQUEST_METADATA },
		},
		models: [...FALLBACK_MODELS],
		oauth: {
			name: "Mistral Vibe (Subscription)",
			login: loginMistralVibe,
		},
		fetchDynamicModels: apiKey => fetchMistralVibeModels(apiKey, { userAgent: VIBE_USER_AGENT }),
	});
}
