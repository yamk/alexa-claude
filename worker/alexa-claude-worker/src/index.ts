// src/index.ts
// Alexa custom skill → Cloudflare Workers → Anthropic API (Claude) integration

// ----------------------------------------------------------------
// Configuration constants
// ----------------------------------------------------------------

// Change only this constant to switch models
// For the latest model IDs, see: https://docs.anthropic.com/en/docs/about-claude/models
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001';

// Number of messages to retain in conversation history (user + assistant combined; 2 = 1 exchange)
// Increasing this provides more context but raises input token usage
const MAX_HISTORY_MESSAGES = 10; // 5 exchanges

// ----------------------------------------------------------------
// Type definitions
// ----------------------------------------------------------------

// Type for environment variables injected by Cloudflare Workers (secrets and config values)
// Equivalent to a C struct — defines the "shape" of the object
interface Env {
	ANTHROPIC_API_KEY: string;
	ALEXA_APP_ID: string; // Set in wrangler.jsonc "vars" (for production security)
}

// Element type for the Anthropic API messages array
interface Message {
	role: 'user' | 'assistant';
	content: string;
}

// Alexa session attributes: holds cumulative token counts and conversation history for the session
interface SessionAttributes {
	totalInputTokens: number;
	totalOutputTokens: number;
	conversationHistory: Message[];
}

// Type for the full Alexa request body (only the fields we need)
interface AlexaRequest {
	version: string;
	session?: {
		// Session attributes: the sessionAttributes returned in the previous response arrive here
		attributes?: Partial<SessionAttributes>;
	};
	request: {
		type: 'LaunchRequest' | 'IntentRequest' | 'SessionEndedRequest';
		timestamp: string; // Used for timestamp validation to prevent replay attacks
		intent?: {
			name: string;
			slots?: {
				[key: string]: {
					name: string;
					value?: string;
				};
			};
		};
	};
	context: {
		System: {
			application: {
				applicationId: string; // Used for application ID validation
			};
		};
	};
}

// Anthropic API response type (only the fields we need)
interface AnthropicResponse {
	content: Array<{
		type: string;
		text: string;
	}>;
	usage: {
		input_tokens: number;
		output_tokens: number;
	};
}

// Return type of askClaude: the response text and token counts consumed in this request
interface ClaudeResult {
	text: string;
	inputTokens: number;
	outputTokens: number;
}

// ----------------------------------------------------------------
// Security validation function
// ----------------------------------------------------------------

/**
 * Validates the security of an Alexa request.
 * Returns an error message string on failure, or null on success.
 *
 * Validation steps:
 *   1. Application ID — rejects requests not from our own skill
 *   2. Timestamp     — rejects requests older than 150 seconds (replay attack prevention)
 *
 * Skipped when ALEXA_APP_ID is not set (for local development).
 */
function validateRequest(body: AlexaRequest, env: Env): string | null {
	// Skip if ALEXA_APP_ID is not set (local development)
	if (!env.ALEXA_APP_ID) return null;

	// 1. Application ID validation
	const appId = body.context?.System?.application?.applicationId;
	if (appId !== env.ALEXA_APP_ID) {
		return 'Forbidden: invalid application ID';
	}

	// 2. Timestamp validation (within 150 seconds)
	// Matches the official Alexa requirement; requests beyond this threshold are treated as replay attacks
	const requestTime = new Date(body.request.timestamp).getTime();
	const diffSeconds = Math.abs(Date.now() - requestTime) / 1000;
	if (diffSeconds > 150) {
		return 'Bad Request: timestamp expired';
	}

	return null;
}

// ----------------------------------------------------------------
// Alexa response helper function
// ----------------------------------------------------------------

/**
 * Builds an Alexa-formatted JSON response.
 *
 * @param text              Text for Alexa to speak
 * @param endSession        Set to true to end the session (default: false)
 * @param sessionAttributes Session attributes to carry into the next request (token counts, conversation history)
 */
function alexaResponse(
	text: string,
	endSession: boolean = false,
	sessionAttributes: SessionAttributes = { totalInputTokens: 0, totalOutputTokens: 0, conversationHistory: [] }
): Response {
	const body = {
		version: '1.0',
		sessionAttributes,
		response: {
			outputSpeech: {
				type: 'PlainText',
				text: text,
			},
			shouldEndSession: endSession,
		},
	};

	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { 'Content-Type': 'application/json' },
	});
}

// ----------------------------------------------------------------
// Anthropic API call function
// ----------------------------------------------------------------

/**
 * Queries Claude and returns the response text. Includes a 6-second timeout.
 * Passes the conversation history (messages) as-is to maintain context.
 *
 * @param messages Array containing conversation history plus the current query
 * @param apiKey   Anthropic API key
 * @returns Claude's response text and token counts
 * @throws Error("TIMEOUT") on timeout; other errors propagate as-is
 */
async function askClaude(messages: Message[], apiKey: string): Promise<ClaudeResult> {
	// Timeout implemented with AbortController.
	// Since Alexa's limit is 8 seconds, we cancel at 6 seconds
	// to leave time to return an error message.
	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), 6000);

	try {
		const response = await fetch('https://api.anthropic.com/v1/messages', {
			method: 'POST',
			headers: {
				'x-api-key': apiKey,
				'anthropic-version': '2023-06-01',
				'content-type': 'application/json',
			},
			body: JSON.stringify({
				model: CLAUDE_MODEL,
				max_tokens: 300,
				// System prompt: encourages short, symbol-free responses suitable for text-to-speech
				// Including the current date (Japan time) enables answers to "what day is it?" queries
				system:
					`あなたは Anthropic が開発した AI アシスタントの Claude です。現在使用しているモデルは ${CLAUDE_MODEL} です。Amazon Alexa のカスタムスキルを通じてユーザーと会話しています。` +
					`今日の日付は${new Date().toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' })}です。` +
					'回答は簡潔に、3文以内でまとめてください。' +
					'箇条書きや記号（*、#、- など）は使わず、自然な話し言葉で答えてください。',
				messages,
			}),
			signal: controller.signal,
		});

		clearTimeout(timeoutId);

		if (!response.ok) {
			const errorText = await response.text();
			throw new Error(`Anthropic API error: ${response.status} ${errorText}`);
		}

		const data = (await response.json()) as AnthropicResponse;

		if (!data.content || data.content.length === 0) {
			throw new Error('Anthropic API returned empty content');
		}

		return {
			text: data.content[0].text,
			inputTokens: data.usage.input_tokens,
			outputTokens: data.usage.output_tokens,
		};
	} catch (error) {
		clearTimeout(timeoutId);
		// AbortError means the request timed out
		if (error instanceof Error && error.name === 'AbortError') {
			throw new Error('TIMEOUT');
		}
		throw error;
	}
}

// ----------------------------------------------------------------
// Worker main handler
// ----------------------------------------------------------------

export default {
	/**
	 * Cloudflare Workers entry point.
	 * Called on every POST request from Alexa.
	 *
	 * @param request Incoming HTTP request
	 * @param env     Environment variables and secrets (ANTHROPIC_API_KEY, etc.)
	 */
	async fetch(request: Request, env: Env): Promise<Response> {
		// Alexa always sends POST; reject anything else
		if (request.method !== 'POST') {
			return new Response('Method Not Allowed', { status: 405 });
		}

		let alexaReq: AlexaRequest;
		try {
			alexaReq = (await request.json()) as AlexaRequest;
		} catch {
			return new Response('Bad Request: invalid JSON', { status: 400 });
		}

		// Security validation (production: application ID + timestamp)
		const validationError = validateRequest(alexaReq, env);
		if (validationError) {
			return new Response(validationError, { status: 400 });
		}

		const requestType = alexaReq.request.type;
		// Request receive log (used for freeze diagnosis via wrangler tail)
		console.log(`[REQUEST] type=${requestType} intent=${alexaReq.request.intent?.name ?? '-'} ts=${alexaReq.request.timestamp}`);

		// Restore token counts and conversation history from session attributes (defaults to 0 / empty array on first request)
		const attrs: SessionAttributes = {
			totalInputTokens: alexaReq.session?.attributes?.totalInputTokens ?? 0,
			totalOutputTokens: alexaReq.session?.attributes?.totalOutputTokens ?? 0,
			conversationHistory: alexaReq.session?.attributes?.conversationHistory ?? [],
		};

		// ----------------------------------------------------------------
		// LaunchRequest: skill launched (e.g. user says "open Claude")
		// ----------------------------------------------------------------
		if (requestType === 'LaunchRequest') {
			return alexaResponse('クロードに接続しました。何でも聞いてください。', false, attrs);
		}

		// ----------------------------------------------------------------
		// IntentRequest: user said something
		// ----------------------------------------------------------------
		if (requestType === 'IntentRequest') {
			const intent = alexaReq.request.intent;

			// Session-end intents ("stop", "cancel") — read out cumulative token count then end session
			if (intent?.name === 'AMAZON.StopIntent' || intent?.name === 'AMAZON.CancelIntent') {
				console.log('[STOP] intent=' + intent?.name + ' attrs=' + JSON.stringify(attrs) + ' session=' + JSON.stringify(alexaReq.session));
				const total = attrs.totalInputTokens + attrs.totalOutputTokens;
				const farewellText =
					total > 0
						? `クロードを終了します。今回のセッションは合計${total}トークンでした。`
						: 'クロードを終了します。';
				return alexaResponse(farewellText, true);
			}

			// Help intent
			if (intent?.name === 'AMAZON.HelpIntent') {
				return alexaResponse(
					'クロードは何でも質問に答えます。たとえば「富士山の高さを教えて」のように話しかけてください。',
					false,
					attrs
				);
			}

			// Main intent: AskClaudeIntent
			if (intent?.name === 'AskClaudeIntent') {
				// The user's spoken input is in intent?.slots?.["query"]?.value
				// ?. (optional chaining): safely accesses properties that may be undefined
				const userInput = intent?.slots?.['query']?.value;

				if (!userInput) {
					return alexaResponse('うまく聞き取れませんでした。もう一度話しかけてください。', false, attrs);
				}

				// Token count query phrase (e.g. "トークン数を教えて")
				if (/トークン/.test(userInput)) {
					const total = attrs.totalInputTokens + attrs.totalOutputTokens;
					const tokenText = total > 0
						? `今回のセッションはここまで合計${total}トークンです。入力が${attrs.totalInputTokens}、出力が${attrs.totalOutputTokens}トークンです。`
						: 'まだトークンは消費していません。';
					return alexaResponse(tokenText, false, attrs);
				}

				// Append current query to conversation history and send to Claude
				const messages: Message[] = [
					...attrs.conversationHistory,
					{ role: 'user', content: userInput },
				];

				const callStart = Date.now();
				try {
					const result = await askClaude(messages, env.ANTHROPIC_API_KEY);
					console.log('[CLAUDE OK] elapsed=' + (Date.now() - callStart) + 'ms input=' + result.inputTokens + ' output=' + result.outputTokens);

					// Update conversation history: append this exchange and trim oldest entries if over the limit
					const updatedHistory = [
						...attrs.conversationHistory,
						{ role: 'user' as const, content: userInput },
						{ role: 'assistant' as const, content: result.text },
					].slice(-MAX_HISTORY_MESSAGES);

					const updatedAttrs: SessionAttributes = {
						totalInputTokens: attrs.totalInputTokens + result.inputTokens,
						totalOutputTokens: attrs.totalOutputTokens + result.outputTokens,
						conversationHistory: updatedHistory,
					};
					return alexaResponse(result.text, false, updatedAttrs);
				} catch (error) {
					if (error instanceof Error && error.message === 'TIMEOUT') {
						console.warn('[CLAUDE TIMEOUT] elapsed=' + (Date.now() - callStart) + 'ms query=' + userInput.slice(0, 50));
						return alexaResponse('少し時間がかかりすぎました。もう少し短い質問で試してみてください。', false, attrs);
					}
					console.error('[CLAUDE ERROR] elapsed=' + (Date.now() - callStart) + 'ms', error);
					return alexaResponse('申し訳ありません、エラーが発生しました。しばらくしてからもう一度お試しください。', false, attrs);
				}
			}

			return alexaResponse('その操作には対応していません。何か質問はありますか？', false, attrs);
		}

		// ----------------------------------------------------------------
		// SessionEndedRequest: session ended (notification from Alexa only)
		// No response body required, but must return 200 OK
		// ----------------------------------------------------------------
		if (requestType === 'SessionEndedRequest') {
			return alexaResponse('');
		}

		return new Response('Unknown request type', { status: 400 });
	},
};
