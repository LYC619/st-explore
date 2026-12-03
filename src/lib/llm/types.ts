export type ProviderProtocol = 'openai' | 'anthropic' | 'gemini';

export interface ToolDefinition {
    type: 'function';
    function: {
        name: string;
        description?: string;
        parameters?: Record<string, unknown>;
    };
}

export type ToolChoiceOption =
    | 'auto'
    | 'none'
    | 'required'
    | 'any'
    | { type: 'function'; function: { name: string } };

export interface ToolCallMessageItem {
    id: string;
    type?: 'function';
    function: {
        name: string;
        arguments: string;
    };
}

export interface ChatCompletionMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    name?: string;
    tool_call_id?: string;
    tool_calls?: ToolCallMessageItem[];
    geminiParts?: Record<string, unknown>[];
}
export interface SamplingParams {
    temperature?: number;
    top_p?: number;
    frequency_penalty?: number;
    presence_penalty?: number;
    max_tokens?: number;
}
export interface StructuredOutputSchema {
    name: string;
    strict?: boolean;
    schema: Record<string, unknown>;
}
export type CompletionWarning = 'truncated';
export const COMPLETION_WARNING = '回复因长度限制被截断，已保留收到的内容；保存前请检查。';
export interface CallOptions {
    onChunk?: (text: string) => void;
    onWarning?: (warning: CompletionWarning) => void;
    signal?: AbortSignal;
    params?: SamplingParams;
    responseSchema?: StructuredOutputSchema;
    purpose?: 'probe';
    maxRetries?: number;
    firstByteMs?: number;
    idleMs?: number;
    totalMs?: number;
}
export interface CompletionResult {
    text: string;
    truncated: boolean;
    attempts: number;
    status: number;
    malformedLines: number;
}
export type FetchTransport = (url: string, init: RequestInit) => Promise<Response>;
