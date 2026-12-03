import type { APIConfig } from '@/components/ai-tools/api-profiles';
import { embeddedCategory, type LLMErrorCategory } from './errors';
import type {
    ChatCompletionMessage,
    ProviderProtocol,
    SamplingParams,
    StructuredOutputSchema,
    ToolChoiceOption,
    ToolDefinition,
} from './types';

export interface ProviderRequestInput {
    config: APIConfig;
    messages: ChatCompletionMessage[];
    params?: SamplingParams;
    stream: boolean;
    responseSchema?: StructuredOutputSchema;
    tools?: ToolDefinition[];
    toolChoice?: ToolChoiceOption;
    parallelToolCalls?: boolean;
}

export interface ProviderHttpRequest {
    url: string;
    method: 'POST';
    headers: Record<string, string>;
    body: Record<string, unknown>;
}

export interface ParsedToolCall {
    id: string;
    name: string;
    arguments: string;
}

export interface ParsedTokenUsage {
    input: number;
    output: number;
}

export interface ParsedCompletionJson {
    text: string;
    truncated: boolean;
    blocked?: boolean;
    error?: LLMErrorCategory;
    assistantText?: string;
    toolCalls?: ParsedToolCall[];
    geminiParts?: ChatCompletionMessage['geminiParts'];
    usage?: ParsedTokenUsage;
    rawUsage?: unknown;
}

export interface ParsedStreamChunk {
    delta?: string;
    done?: boolean;
    truncated?: boolean;
    blocked?: boolean;
    finished?: boolean;
    error?: LLMErrorCategory;
    malformed?: boolean;
    ignored?: boolean;
}

export interface ProviderModelsRequest {
    url: string;
    headers: Record<string, string>;
}

export interface ProviderAdapter {
    readonly protocol: ProviderProtocol;
    buildRequest(input: ProviderRequestInput): ProviderHttpRequest;
    parseJsonResponse(data: unknown): ParsedCompletionJson;
    parseStreamEvent(event: { event?: string; data: string }): ParsedStreamChunk;
    buildModelsRequest(baseUrl: string, apiKey: string): ProviderModelsRequest;
    parseModelsResponse(data: unknown): string[] | null;
}

const ANTHROPIC_VERSION = '2023-06-01';
const GEMINI_BLOCKED_FINISH_REASONS = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);

function asObject(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function detectProviderProtocol(config: Pick<APIConfig, 'apiUrl' | 'protocol'>): ProviderProtocol {
    if (config.protocol === 'openai' || config.protocol === 'anthropic' || config.protocol === 'gemini') {
        return config.protocol;
    }
    try {
        const parsed = new URL(config.apiUrl);
        const host = parsed.hostname.toLowerCase();
        const path = parsed.pathname.toLowerCase();
        if (host === 'api.anthropic.com' || /\/v\d+\/messages\/?$/.test(path)) {
            return 'anthropic';
        }
        if (
            host === 'generativelanguage.googleapis.com'
            || /:(?:stream)?generatecontent\/?$/.test(path)
            || /\/v1(?:beta|alpha)?\/models(?:\/|$)/.test(path) && host.includes('googleapis.com')
        ) {
            return 'gemini';
        }
    } catch {
        // Invalid URLs fall back to default OpenAI adapter; caller validates URL separately.
    }
    return 'openai';
}

function buildGeminiEndpoint(apiUrl: string, model: string, stream: boolean): string {
    const parsed = new URL(apiUrl);
    const trimmedModel = model.trim().replace(/^models\//, '');
    const action = stream ? 'streamGenerateContent' : 'generateContent';
    if (/:(?:stream)?generateContent\/?$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/:(?:stream)?generateContent\/?$/i, `:${action}`);
    } else if (/\/models\/?$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, '') + `/${encodeURIComponent(trimmedModel)}:${action}`;
    } else if (/\/v1(?:beta|alpha)?\/?$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, '') + `/models/${encodeURIComponent(trimmedModel)}:${action}`;
    } else if (/\/models\/[^/:]+\/?$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, '') + `:${action}`;
    }
    // Never propagate API keys via URL query strings.
    parsed.searchParams.delete('key');
    if (stream) {
        parsed.searchParams.set('alt', 'sse');
    } else {
        parsed.searchParams.delete('alt');
    }
    return parsed.toString();
}

function buildGeminiModelsUrl(baseUrl: string): string {
    const parsed = new URL(baseUrl);
    parsed.searchParams.delete('key');
    parsed.searchParams.delete('alt');
    if (/\/models\/.+$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/models\/.+$/i, '/models');
    } else if (/\/v1(?:beta|alpha)?\/?$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, '') + '/models';
    } else if (!/\/models\/?$/i.test(parsed.pathname)) {
        parsed.pathname = parsed.pathname.replace(/\/+$/, '') + '/v1beta/models';
    }
    return parsed.toString();
}

/**
 * Extract only leading contiguous `system` messages into top-level system prompt;
 * preserve mid/post-conversation `system` blocks (@depth worldbook / post-history instructions)
 * in-place as `user` messages so their relative depth order is not inverted.
 */
function splitLeadingSystemMessages(
    messages: ChatCompletionMessage[],
    options: { requireLeadingUser?: boolean } = {},
): {
    systemText: string;
    conversation: ChatCompletionMessage[];
} {
    const systemParts: string[] = [];
    const conversation: ChatCompletionMessage[] = [];
    let seenConversation = false;
    for (const message of messages) {
        if (message.role === 'system' && !seenConversation) {
            if (message.content) systemParts.push(message.content);
        } else if (message.role === 'system') {
            if (message.content) conversation.push({ role: 'user', content: message.content });
        } else {
            seenConversation = true;
            conversation.push(message);
        }
    }
    if (options.requireLeadingUser && conversation.length > 0 && conversation[0].role === 'assistant') {
        conversation.unshift({ role: 'user', content: '[对话开始]' });
    }
    return { systemText: systemParts.join('\n\n'), conversation };
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw as Record<string, unknown>;
    }
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return parsed as Record<string, unknown>;
            }
        } catch {
            // Fall back to empty object for malformed tool call arguments.
        }
    }
    return {};
}

function toGeminiFunctionResponse(content: string): Record<string, unknown> {
    try {
        const parsed = JSON.parse(content);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
        return { result: parsed };
    } catch {
        return { result: content };
    }
}

function sanitizeGeminiSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sanitizeGeminiSchema);
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'additionalProperties' || key === '$schema') continue;
        out[key] = sanitizeGeminiSchema(field);
    }
    return out;
}

function buildAnthropicToolChoice(
    toolChoice?: ToolChoiceOption,
    parallelToolCalls?: boolean,
): Record<string, unknown> | undefined {
    const disableParallel = parallelToolCalls === false;
    if (!toolChoice) {
        return disableParallel ? { type: 'auto', disable_parallel_tool_use: true } : undefined;
    }
    if (toolChoice === 'none') return { type: 'none' };
    if (toolChoice === 'auto') {
        return { type: 'auto', ...(disableParallel ? { disable_parallel_tool_use: true } : {}) };
    }
    if (toolChoice === 'required' || toolChoice === 'any') {
        return { type: 'any', ...(disableParallel ? { disable_parallel_tool_use: true } : {}) };
    }
    if (typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name) {
        return {
            type: 'tool',
            name: toolChoice.function.name,
            ...(disableParallel ? { disable_parallel_tool_use: true } : {}),
        };
    }
    return undefined;
}

function buildGeminiToolConfig(toolChoice?: ToolChoiceOption): Record<string, unknown> | undefined {
    if (!toolChoice) return undefined;
    if (toolChoice === 'auto') return { functionCallingConfig: { mode: 'AUTO' } };
    if (toolChoice === 'none') return { functionCallingConfig: { mode: 'NONE' } };
    if (toolChoice === 'required' || toolChoice === 'any') return { functionCallingConfig: { mode: 'ANY' } };
    if (typeof toolChoice === 'object' && toolChoice.type === 'function' && toolChoice.function?.name) {
        return {
            functionCallingConfig: {
                mode: 'ANY',
                allowedFunctionNames: [toolChoice.function.name],
            },
        };
    }
    return undefined;
}

function buildAnthropicMessages(conversation: ChatCompletionMessage[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const msg of conversation) {
        if (msg.role === 'assistant' && msg.tool_calls?.length) {
            const blocks: Record<string, unknown>[] = [];
            if (msg.content) blocks.push({ type: 'text', text: msg.content });
            for (const call of msg.tool_calls) {
                blocks.push({
                    type: 'tool_use',
                    id: call.id,
                    name: call.function.name,
                    input: parseJsonObject(call.function.arguments),
                });
            }
            out.push({ role: 'assistant', content: blocks });
            continue;
        }
        if (msg.role === 'tool') {
            const block = {
                type: 'tool_result',
                tool_use_id: msg.tool_call_id ?? '',
                content: msg.content,
            };
            const prev = out[out.length - 1];
            if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
                (prev.content as Record<string, unknown>[]).push(block);
            } else {
                out.push({ role: 'user', content: [block] });
            }
            continue;
        }
        if (msg.role === 'user') {
            const prev = out[out.length - 1];
            if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
                (prev.content as Record<string, unknown>[]).push({ type: 'text', text: msg.content });
            } else {
                out.push({ role: 'user', content: msg.content });
            }
            continue;
        }
        out.push({ role: 'assistant', content: msg.content });
    }
    return out;
}

function buildGeminiContents(conversation: ChatCompletionMessage[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const callIdToName = new Map<string, string>();
    const nativeIds = new Map<string, string>();
    for (const msg of conversation) {
        if (msg.role === 'assistant' && msg.tool_calls?.length) {
            if (msg.geminiParts) {
                const calls = msg.geminiParts.map(part => asObject(part.functionCall)).filter(call => typeof call?.name === 'string');
                msg.tool_calls.forEach((call, index) => {
                    callIdToName.set(call.id, call.function.name);
                    const nativeId = calls[index]?.id;
                    if (typeof nativeId === 'string') nativeIds.set(call.id, nativeId);
                });
                out.push({ role: 'model', parts: msg.geminiParts });
                continue;
            }
            const parts: Record<string, unknown>[] = [];
            if (msg.content) parts.push({ text: msg.content });
            for (const call of msg.tool_calls) {
                if (call.id) callIdToName.set(call.id, call.function.name);
                parts.push({
                    functionCall: {
                        name: call.function.name,
                        args: parseJsonObject(call.function.arguments),
                    },
                });
            }
            out.push({ role: 'model', parts });
            continue;
        }
        if (msg.role === 'tool') {
            const name = msg.name || callIdToName.get(msg.tool_call_id ?? '') || 'unknown_tool';
            const nativeId = nativeIds.get(msg.tool_call_id ?? '');
            const part = {
                functionResponse: {
                    ...(nativeId ? { id: nativeId } : {}),
                    name,
                    response: toGeminiFunctionResponse(msg.content),
                },
            };
            const prev = out[out.length - 1];
            const prevParts = prev?.role === 'user' && Array.isArray(prev.parts)
                ? prev.parts as Record<string, unknown>[]
                : null;
            if (prevParts && prevParts.some(item => 'functionResponse' in item)) {
                prevParts.push(part);
            } else {
                out.push({ role: 'user', parts: [part] });
            }
            continue;
        }
        out.push({
            role: msg.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: msg.content }],
        });
    }
    return out;
}

export const openaiAdapter: ProviderAdapter = {
    protocol: 'openai',
    buildRequest({ config, messages, params, stream, responseSchema, tools, toolChoice, parallelToolCalls }) {
        const body: Record<string, unknown> = {
            model: config.model,
            messages,
            temperature: params?.temperature ?? 0.7,
        };
        for (const key of ['top_p', 'frequency_penalty', 'presence_penalty', 'max_tokens'] as const) {
            if (params?.[key] !== undefined) body[key] = params[key];
        }
        if (stream) body.stream = true;
        if (tools?.length) {
            body.tools = tools;
            if (toolChoice !== undefined) body.tool_choice = toolChoice;
            if (parallelToolCalls !== undefined) body.parallel_tool_calls = parallelToolCalls;
        }
        if (responseSchema) {
            body.response_format = {
                type: 'json_schema',
                json_schema: {
                    name: responseSchema.name,
                    strict: responseSchema.strict ?? true,
                    schema: responseSchema.schema,
                },
            };
        }
        return {
            url: config.apiUrl,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
            },
            body,
        };
    },
    parseJsonResponse(raw) {
        const data = asObject(raw);
        if (!data) return { text: '', truncated: false, error: 'parse' };
        if (data.error) return { text: '', truncated: false, error: embeddedCategory(data.error) };
        const rawUsage = asObject(data.usage);
        const usage = typeof rawUsage?.prompt_tokens === 'number' && typeof rawUsage?.completion_tokens === 'number'
            ? { input: rawUsage.prompt_tokens, output: rawUsage.completion_tokens }
            : undefined;
        const choice = (data.choices as Array<{
            message?: { content?: unknown; refusal?: unknown; tool_calls?: unknown };
            finish_reason?: unknown;
            error?: unknown;
        }> | undefined)?.[0];
        if (choice?.error) return { text: '', truncated: false, error: embeddedCategory(choice.error) };
        if (choice?.finish_reason === 'content_filter' || choice?.message?.refusal) {
            return { text: '', truncated: false, blocked: true, ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
        }
        const content = choice?.message?.content;
        if (content != null && typeof content !== 'string') {
            return { text: '', truncated: false, error: 'parse', ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
        }
        const rawCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
        const toolCalls: ParsedToolCall[] = [];
        for (let i = 0; i < rawCalls.length; i++) {
            const call = asObject(rawCalls[i]);
            const fn = asObject(call?.function);
            if (!call || !fn || typeof fn.name !== 'string' || !fn.name) continue;
            const args = typeof fn.arguments === 'string'
                ? fn.arguments
                : JSON.stringify(fn.arguments ?? {});
            const id = typeof call.id === 'string' && call.id ? call.id : `call_${i + 1}`;
            toolCalls.push({ id, name: fn.name, arguments: args });
        }
        const text = typeof content === 'string' ? content : '';
        return {
            text,
            truncated: choice?.finish_reason === 'length',
            ...(text ? { assistantText: text } : {}),
            ...(toolCalls.length ? { toolCalls } : {}),
            ...(usage ? { usage } : {}),
            ...(rawUsage ? { rawUsage } : {}),
        };
    },
    parseStreamEvent({ data: payload }) {
        if (payload === '[DONE]') return { done: true };
        let parsed: unknown;
        try { parsed = JSON.parse(payload); } catch { return { malformed: true }; }
        const data = asObject(parsed);
        if (!data) return { malformed: true };
        if (data.error) return { error: embeddedCategory(data.error) };
        const choice = (data.choices as Array<{
            delta?: { content?: unknown; refusal?: unknown };
            finish_reason?: unknown;
            error?: unknown;
        }> | undefined)?.[0];
        if (choice?.error) return { error: embeddedCategory(choice.error) };
        if (choice?.finish_reason === 'content_filter' || choice?.delta?.refusal) {
            return { blocked: true };
        }
        const content = choice?.delta?.content;
        if (content != null && typeof content !== 'string') return { error: 'parse' };
        const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined;
        return {
            delta: typeof content === 'string' && content ? content : undefined,
            finished: finishReason !== undefined,
            truncated: finishReason === 'length',
        };
    },
    buildModelsRequest(baseUrl, apiKey) {
        const headers: Record<string, string> = {};
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        return {
            url: baseUrl.replace(/\/v1\/chat\/completions\/?$/, '/v1/models'),
            headers,
        };
    },
    parseModelsResponse(raw) {
        const data = asObject(raw);
        if (!data || !Array.isArray(data.data)) return null;
        return [...new Set<string>(data.data.flatMap((item: { id?: unknown }) =>
            typeof item?.id === 'string' && item.id.trim() ? [item.id] : []))].sort();
    },
};

export const anthropicAdapter: ProviderAdapter = {
    protocol: 'anthropic',
    buildRequest({ config, messages, params, stream, responseSchema, tools, toolChoice, parallelToolCalls }) {
        const { systemText, conversation } = splitLeadingSystemMessages(messages, { requireLeadingUser: true });
        const converted = conversation.length ? buildAnthropicMessages(conversation) : [{ role: 'user', content: systemText || '' }];
        const body: Record<string, unknown> = {
            model: config.model,
            max_tokens: params?.max_tokens ?? 4096,
            messages: converted,
        };
        if (systemText && conversation.length) body.system = systemText;
        if (params?.temperature !== undefined) body.temperature = params.temperature;
        if (params?.top_p !== undefined) body.top_p = params.top_p;
        if (stream) body.stream = true;
        if (tools?.length) {
            body.tools = tools.map(tool => ({
                name: tool.function.name,
                ...(tool.function.description ? { description: tool.function.description } : {}),
                input_schema: tool.function.parameters ?? { type: 'object', properties: {} },
            }));
            const choice = buildAnthropicToolChoice(toolChoice, parallelToolCalls);
            if (choice) body.tool_choice = choice;
        }
        if (responseSchema) {
            body.output_config = {
                format: {
                    type: 'json_schema',
                    schema: responseSchema.schema,
                },
            };
        }
        return {
            url: config.apiUrl,
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'anthropic-version': ANTHROPIC_VERSION,
                ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}),
            },
            body,
        };
    },
    parseJsonResponse(raw) {
        const data = asObject(raw);
        if (!data) return { text: '', truncated: false, error: 'parse' };
        if (data.type === 'error' || data.error) {
            return { text: '', truncated: false, error: embeddedCategory(data.error ?? data) };
        }
        const rawUsage = asObject(data.usage);
        const usage = typeof rawUsage?.input_tokens === 'number' && typeof rawUsage?.output_tokens === 'number'
            ? { input: rawUsage.input_tokens, output: rawUsage.output_tokens }
            : undefined;
        if (data.stop_reason === 'refusal') {
            return { text: '', truncated: false, blocked: true, ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
        }
        if (!Array.isArray(data.content)) {
            return { text: '', truncated: false, error: 'parse', ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
        }
        let text = '';
        let assistantText = '';
        const toolCalls: ParsedToolCall[] = [];
        for (let i = 0; i < data.content.length; i++) {
            const block = asObject(data.content[i]);
            if (!block) return { text: '', truncated: false, error: 'parse', ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
            if (block.type === 'text') {
                if (typeof block.text !== 'string') {
                    return { text: '', truncated: false, error: 'parse', ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
                }
                text += block.text;
                assistantText += block.text;
            } else if (block.type === 'tool_use') {
                if (typeof block.name === 'string' && block.name) {
                    const id = typeof block.id === 'string' && block.id ? block.id : `toolu_${i + 1}`;
                    const args = typeof block.input === 'string'
                        ? block.input
                        : JSON.stringify(block.input ?? {});
                    toolCalls.push({ id, name: block.name, arguments: args });
                }
                if (block.input !== undefined) {
                    text += JSON.stringify(block.input);
                }
            }
        }
        return {
            text,
            truncated: data.stop_reason === 'max_tokens',
            ...(assistantText ? { assistantText } : {}),
            ...(toolCalls.length ? { toolCalls } : {}),
            ...(usage ? { usage } : {}),
            ...(rawUsage ? { rawUsage } : {}),
        };
    },
    parseStreamEvent({ event, data: payload }) {
        let parsed: unknown;
        try { parsed = JSON.parse(payload); } catch { return { malformed: true }; }
        const data = asObject(parsed);
        if (!data) return { malformed: true };
        const type = typeof data.type === 'string' ? data.type : event;
        if (type === 'error' || data.error) {
            return { error: embeddedCategory(data.error ?? data) };
        }
        if (type === 'message_stop') return { done: true, finished: true };
        if (type === 'content_block_delta') {
            const delta = asObject(data.delta);
            if (!delta) return { error: 'parse' };
            if (delta.type === 'text_delta') {
                if (typeof delta.text !== 'string') return { error: 'parse' };
                return { delta: delta.text || undefined };
            }
            if (delta.type === 'input_json_delta') {
                if (typeof delta.partial_json !== 'string') return { error: 'parse' };
                return { delta: delta.partial_json || undefined };
            }
            return { ignored: true };
        }
        if (type === 'message_delta') {
            const delta = asObject(data.delta);
            const stopReason = typeof delta?.stop_reason === 'string' ? delta.stop_reason : undefined;
            if (stopReason === 'refusal') return { blocked: true };
            if (stopReason) return { finished: true, truncated: stopReason === 'max_tokens' };
            return { ignored: true };
        }
        if (type === 'message_start' || type === 'content_block_start' || type === 'content_block_stop' || type === 'ping') {
            return { ignored: true };
        }
        return { ignored: true };
    },
    buildModelsRequest(baseUrl, apiKey) {
        return {
            url: baseUrl.replace(/\/v1\/messages\/?$/, '/v1/models'),
            headers: {
                'anthropic-version': ANTHROPIC_VERSION,
                ...(apiKey ? { 'x-api-key': apiKey } : {}),
            },
        };
    },
    parseModelsResponse(raw) {
        const data = asObject(raw);
        if (!data || !Array.isArray(data.data)) return null;
        return [...new Set<string>(data.data.flatMap((item: { id?: unknown }) =>
            typeof item?.id === 'string' && item.id.trim() ? [item.id] : []))].sort();
    },
};

export const geminiAdapter: ProviderAdapter = {
    protocol: 'gemini',
    buildRequest({ config, messages, params, stream, responseSchema, tools, toolChoice }) {
        const { systemText, conversation } = splitLeadingSystemMessages(messages);
        const contents = conversation.length
            ? buildGeminiContents(conversation)
            : [{ role: 'user', parts: [{ text: systemText || '' }] }];
        const generationConfig: Record<string, unknown> = {};
        if (params?.temperature !== undefined) generationConfig.temperature = params.temperature;
        if (params?.top_p !== undefined) generationConfig.topP = params.top_p;
        if (params?.max_tokens !== undefined) generationConfig.maxOutputTokens = params.max_tokens;
        if (responseSchema) {
            generationConfig.responseMimeType = 'application/json';
            generationConfig.responseSchema = responseSchema.schema;
        }
        const body: Record<string, unknown> = { contents };
        if (systemText && conversation.length) {
            body.systemInstruction = { parts: [{ text: systemText }] };
        }
        if (Object.keys(generationConfig).length) {
            body.generationConfig = generationConfig;
        }
        if (tools?.length) {
            body.tools = [{
                functionDeclarations: tools.map(tool => ({
                    name: tool.function.name,
                    ...(tool.function.description ? { description: tool.function.description } : {}),
                    ...(tool.function.parameters ? { parameters: sanitizeGeminiSchema(tool.function.parameters) } : {}),
                })),
            }];
            const toolConfig = buildGeminiToolConfig(toolChoice);
            if (toolConfig) body.toolConfig = toolConfig;
        }
        return {
            url: buildGeminiEndpoint(config.apiUrl, config.model, stream),
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(config.apiKey ? { 'x-goog-api-key': config.apiKey } : {}),
            },
            body,
        };
    },
    parseJsonResponse(raw) {
        const data = asObject(raw);
        if (!data) return { text: '', truncated: false, error: 'parse' };
        if (data.error) return { text: '', truncated: false, error: embeddedCategory(data.error) };
        const rawUsage = asObject(data.usageMetadata);
        const usage = typeof rawUsage?.promptTokenCount === 'number' && typeof rawUsage?.candidatesTokenCount === 'number'
            ? { input: rawUsage.promptTokenCount, output: rawUsage.candidatesTokenCount }
            : undefined;
        const feedback = asObject(data.promptFeedback);
        if (typeof feedback?.blockReason === 'string' && feedback.blockReason) {
            return { text: '', truncated: false, blocked: true, ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
        }
        const candidate = Array.isArray(data.candidates) ? asObject(data.candidates[0]) : null;
        const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined;
        if (finishReason && GEMINI_BLOCKED_FINISH_REASONS.has(finishReason)) {
            return { text: '', truncated: false, blocked: true, ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
        }
        const content = asObject(candidate?.content);
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        let text = '';
        const toolCalls: ParsedToolCall[] = [];
        for (let i = 0; i < parts.length; i++) {
            const part = asObject(parts[i]);
            if (!part) return { text: '', truncated: false, error: 'parse', ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
            if (part.thought === true) continue;
            if (part.text !== undefined) {
                if (typeof part.text !== 'string') {
                    return { text: '', truncated: false, error: 'parse', ...(usage ? { usage } : {}), ...(rawUsage ? { rawUsage } : {}) };
                }
                text += part.text;
            }
            const fc = asObject(part.functionCall);
            if (fc && typeof fc.name === 'string' && fc.name) {
                const id = typeof fc.id === 'string' && fc.id ? fc.id : `gemini_call_${i + 1}`;
                const args = typeof fc.args === 'string'
                    ? fc.args
                    : JSON.stringify(fc.args ?? {});
                toolCalls.push({ id, name: fc.name, arguments: args });
            }
        }
        return {
            text,
            truncated: finishReason === 'MAX_TOKENS',
            ...(text ? { assistantText: text } : {}),
            ...(toolCalls.length ? { toolCalls, geminiParts: parts } : {}),
            ...(usage ? { usage } : {}),
            ...(rawUsage ? { rawUsage } : {}),
        };
    },
    parseStreamEvent({ data: payload }) {
        if (payload === '[DONE]') return { done: true };
        let parsed: unknown;
        try { parsed = JSON.parse(payload); } catch { return { malformed: true }; }
        const data = asObject(parsed);
        if (!data) return { malformed: true };
        if (data.error) return { error: embeddedCategory(data.error) };
        const feedback = asObject(data.promptFeedback);
        if (typeof feedback?.blockReason === 'string' && feedback.blockReason) {
            return { blocked: true };
        }
        const candidate = Array.isArray(data.candidates) ? asObject(data.candidates[0]) : null;
        const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : undefined;
        if (finishReason && GEMINI_BLOCKED_FINISH_REASONS.has(finishReason)) {
            return { blocked: true };
        }
        const content = asObject(candidate?.content);
        const parts = Array.isArray(content?.parts) ? content.parts : [];
        let delta = '';
        for (const item of parts) {
            const part = asObject(item);
            if (!part) return { error: 'parse' };
            if (part.thought === true) continue;
            if (part.text !== undefined) {
                if (typeof part.text !== 'string') return { error: 'parse' };
                delta += part.text;
            }
        }
        return {
            delta: delta || undefined,
            finished: finishReason !== undefined && finishReason !== 'FINISH_REASON_UNSPECIFIED',
            truncated: finishReason === 'MAX_TOKENS',
        };
    },
    buildModelsRequest(baseUrl, apiKey) {
        const headers: Record<string, string> = {};
        if (apiKey) headers['x-goog-api-key'] = apiKey;
        return {
            url: buildGeminiModelsUrl(baseUrl),
            headers,
        };
    },
    parseModelsResponse(raw) {
        const data = asObject(raw);
        if (!data || !Array.isArray(data.models)) return null;
        return [...new Set<string>(data.models.flatMap((item: { name?: unknown }) =>
            typeof item?.name === 'string' && item.name.trim() ? [item.name.trim().replace(/^models\//, '')] : []))].sort();
    },
};

export function resolveProviderAdapter(config: Pick<APIConfig, 'apiUrl' | 'protocol'>): ProviderAdapter {
    const protocol = detectProviderProtocol(config);
    if (protocol === 'anthropic') return anthropicAdapter;
    if (protocol === 'gemini') return geminiAdapter;
    return openaiAdapter;
}
