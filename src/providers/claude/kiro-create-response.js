import { StringDecoder } from 'node:string_decoder';
import { kiroIntegrityError, normalizeKiroStopReason } from './kiro-event-stream.js';
import { isKiroReasoningExtraction } from './kiro-response-metadata.js';

// Kiro inserts this between consecutive user turns, including the leading prompt turn.
const MISSING_ASSISTANT_TURN = '(No assistant response was recorded for the preceding turn. This placeholder was inserted automatically to preserve message alternation — it is not a reply the assistant produced.)';
const DOCUMENT_MIME_TYPES = {
    pdf: 'application/pdf', csv: 'text/csv', doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    html: 'text/html', txt: 'text/plain', md: 'text/markdown'
};

export function buildKiroCreateResponseBody(request, placeholderToolName, cacheSourceInfo) {
    const { conversationState: state, additionalModelRequestFields: fields } = request;
    const current = state.currentMessage.userInputMessage;
    const input = [];
    // One turn can expand to several input items. Keep its original block
    // boundaries out of the wire body, including for a tool-only current turn.
    if (cacheSourceInfo) cacheSourceInfo.turns = [];
    for (const entry of [...(state.history || []), state.currentMessage]) {
        if (entry.userInputMessage) {
            const { content, images, documents, userInputMessageContext: context } = entry.userInputMessage;
            for (const result of context?.toolResults || []) {
                input.push({ type: 'function_call_output', call_id: result.toolUseId,
                    output: result.content.map(part => part.text ?? '').join('\n') });
            }
            if (images?.length || documents?.length) {
                const parts = content ? [{ type: 'input_text', text: content }] : [];
                for (const image of images || []) {
                    parts.push({ type: 'input_image', image_url: `data:image/${image.format};base64,${image.source.bytes}` });
                }
                for (const document of documents || []) {
                    const mimeType = DOCUMENT_MIME_TYPES[document.format];
                    if (!mimeType || typeof document.source?.bytes !== 'string') continue;
                    parts.push({ type: 'input_file', filename: `${document.name}.${document.format}`,
                        file_data: `data:${mimeType};base64,${document.source.bytes}` });
                }
                input.push({ role: 'user', content: parts });
            } else if (content) {
                input.push({ role: 'user', content });
            }
        } else if (entry.assistantResponseMessage) {
            const { content, toolUses, reasoningItems } = entry.assistantResponseMessage;
            if (reasoningItems) input.push(...reasoningItems);
            if (content) input.push({ role: 'assistant', content });
            for (const tool of toolUses || []) {
                input.push({ type: 'function_call', call_id: tool.toolUseId, name: tool.name,
                    arguments: typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input ?? {}) });
            }
        }
        if (cacheSourceInfo) {
            const source = cacheSourceInfo.sourceFor(entry.userInputMessage || entry.assistantResponseMessage);
            cacheSourceInfo.turns.push({ end: input.length, content: source?.content });
        }
    }

    const tools = (current.userInputMessageContext?.tools || []).flatMap(({ toolSpecification: tool }) =>
        tool && tool.name !== placeholderToolName ? [{ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema.json }] : []);
    const reasoning = {
        type: fields?.thinking?.type,
        effort: fields?.output_config?.effort ?? fields?.reasoning?.effort,
        summary: fields?.thinking?.display
    };
    return {
        model: current.modelId,
        input,
        ...(request.instructions && { instructions: request.instructions }),
        ...(tools.length && { tools }),
        stream: true,
        origin: 'AI_EDITOR',
        ...(request.profileArn && { profileArn: request.profileArn }),
        metadata: {
            'kiro:agent_mode': 'default-v2',
            'kiro:conversation_id': state.conversationId,
            'kiro:root_conversation_id': state.rootConversationId ?? state.conversationId,
            ...(request.modeIdentifier && { 'kiro:mode_identifier': request.modeIdentifier }),
            ...(state.agentTaskType === 'spectask' && { 'kiro:agent_task_type': state.agentTaskType }),
            ...(state.agentContinuationId && { 'kiro:agent_continuation_id': state.agentContinuationId })
        },
        ...(Object.values(reasoning).some(value => value !== undefined) && {
            reasoning: Object.fromEntries(Object.entries(reasoning).filter(([, value]) => value !== undefined))
        })
    };
}

// Match the editor's prompt placement when its system field is disabled.
export function placeCreateResponseInstructionsInInput(request) {
    const { instructions, input, ...fields } = request;
    const prefix = [{ role: 'user', content: instructions }];
    if (input[0]?.role === 'user') prefix.push({ role: 'assistant', content: MISSING_ASSISTANT_TURN });
    const compatible = { ...fields, input: [...prefix, ...input] };
    if (request._kiroCacheSourceInfo) Object.defineProperty(compatible, '_kiroCacheSourceInfo', {
        value: { ...request._kiroCacheSourceInfo, prefixLength: prefix.length }
    });
    return compatible;
}

export function isCreateResponseInstructionsDisabled(body) {
    let response;
    try { response = typeof body === 'string' ? JSON.parse(body) : body; } catch { return false; }
    const error = response?.error;
    return error?.type === 'invalid_request' && error.code === 'unsupported_parameter' && error.param === 'instructions'
        && typeof error.message === 'string' && /^systemPrompt field is not enabled for this user\.?$/i.test(error.message.trim());
}

/** Preserve only provider-signed or opaque redacted history, never unsigned thinking text. */
export function buildCreateResponseReasoningItems(content) {
    if (!Array.isArray(content)) return [];
    return content.flatMap(block => {
        let envelope;
        if (block?.type === 'thinking' && typeof block.signature === 'string' && block.signature
            && typeof block.thinking === 'string') {
            envelope = { reasoningText: { text: block.thinking, signature: block.signature } };
        } else if (block?.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
            envelope = { redactedContent: block.data };
        }
        return envelope ? [{ type: 'reasoning', summary: [], encrypted_content: JSON.stringify(envelope) }] : [];
    });
}

function streamError(details) {
    const code = typeof details?.code === 'string' ? details.code : '';
    const type = typeof details?.type === 'string' ? details.type.toLowerCase() : '';
    const reason = code.replace(/^kiro:/i, '').toUpperCase();
    const statuses = {
        context_length_exceeded: 413, model_not_found: 404, rate_limit_exceeded: 429,
        credit_balance_exhausted: 402, access_denied: 403, feature_not_supported: 403,
        model_requires_user_opt_in: 403, server_is_overloaded: 503
    };
    const typeStatuses = { invalid_request: 400, not_found: 404, too_many_requests: 429, insufficient_quota: 402, access_denied: 403 };
    const status = (Object.hasOwn(statuses, reason.toLowerCase()) && statuses[reason.toLowerCase()])
        || (Object.hasOwn(typeStatuses, type) && typeStatuses[type]) || 500;
    const message = typeof details?.message === 'string' ? details.message : 'Kiro CreateResponse stream failed';
    const error = new Error(message);
    error.response = { status, data: { message, reason: reason || type,
        retryAfterMilliseconds: details?.retryAfterMilliseconds } };
    return error;
}

function readUsage(usage) {
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const inputTokens = count(usage?.input_tokens);
    // Responses input_tokens is inclusive. Leave the uncached component
    // unknown until the final split, even when just one cache field is missing.
    return {
        ...(inputTokens !== undefined && { usage: { inputTokens } }),
        tokenUsage: {
            outputTokens: count(usage?.output_tokens),
            cacheReadInputTokens: count(usage?.input_tokens_details?.cached_tokens),
            cacheWriteInputTokens: count(usage?.input_tokens_details?.cache_creation_tokens)
        }
    };
}

/** Normalize CreateResponse SSE into the events already consumed by Kiro's stream pipeline. */
export class KiroCreateResponseStream {
    constructor(maxFrameBytes) {
        this.maxFrameBytes = maxFrameBytes ?? 4 * 1024 * 1024;
        this.decoder = new StringDecoder('utf8');
        this.pending = '';
        this.calls = new Map();
        this.terminal = false;
        this.refused = false;
    }

    *push(chunk) {
        const lines = (this.pending + this.decoder.write(Buffer.from(chunk))).split('\n');
        this.pending = lines.pop();
        for (const line of lines) yield* this.readLine(line);
        this.checkSize(this.pending);
    }

    *finish() {
        yield* this.readLine(this.pending + this.decoder.end());
        if (!this.terminal) throw kiroIntegrityError('CreateResponse stream ended without a terminal event');
    }

    checkSize(line) {
        if (Buffer.byteLength(line) > this.maxFrameBytes) throw kiroIntegrityError('CreateResponse SSE line exceeds the frame limit');
    }

    *readLine(line) {
        this.checkSize(line);
        if (!line.startsWith('data:') || this.terminal) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let event;
        try { event = JSON.parse(payload); }
        catch { throw kiroIntegrityError('invalid CreateResponse SSE JSON'); }
        if (!event || typeof event !== 'object') throw kiroIntegrityError('invalid CreateResponse SSE event');
        yield* this.mapEvent(event);
    }

    *mapEvent(event) {
        const { type, item, delta, response } = event;
        if (type === 'response.output_text.delta' && typeof delta === 'string') {
            yield { type: 'content', data: delta };
        } else if (['response.reasoning_text.delta', 'response.reasoning.delta', 'response.reasoning_summary_text.delta'].includes(type) && typeof delta === 'string') {
            yield { type: 'reasoning', data: delta };
        } else if (type === 'response.output_item.done' && item?.type === 'reasoning' && typeof item.encrypted_content === 'string') {
            // Native envelopes carry signatures or redacted bytes. Do not recover text from them.
            let envelope;
            try { envelope = JSON.parse(item.encrypted_content); } catch { return; }
            const signature = envelope?.reasoningText?.signature;
            const redactedContent = envelope?.redactedContent;
            if (typeof redactedContent === 'string' && redactedContent) yield { type: 'reasoning', redactedContent };
            else if (typeof signature === 'string' && signature) yield { type: 'reasoning', signature };
        } else if (type === 'response.refusal.delta' || type === 'response.refusal.done') {
            this.refused = true;
            yield { type: 'metadata', data: { stopReason: 'refusal' } };
        } else if (type === 'response.output_item.added' && item?.type === 'function_call') {
            const key = item.id ?? event.output_index;
            const toolUseId = item.call_id ?? item.id;
            if (key == null || !toolUseId || !item.name || this.calls.has(key)) return;
            const input = item.arguments || '';
            this.calls.set(key, { toolUseId, hasInput: !!input });
            yield { type: 'toolUse', data: { toolUseId, name: item.name, input, stop: false } };
        } else if (type === 'response.function_call_arguments.delta' && typeof delta === 'string') {
            const call = this.calls.get(event.item_id ?? event.output_index);
            if (!call) return;
            call.hasInput ||= !!delta;
            yield { type: 'toolUseInput', data: { toolUseId: call.toolUseId, input: delta, stop: false } };
        } else if (type === 'response.function_call_arguments.done' || (type === 'response.output_item.done' && item?.type === 'function_call')) {
            const call = this.calls.get(item?.id ?? event.item_id ?? event.output_index);
            if (!call) return;
            if (item?.status === 'incomplete') call.incomplete = true;
            const args = item?.arguments ?? event.arguments;
            if (!call.hasInput && typeof args === 'string' && args) {
                call.hasInput = true;
                yield { type: 'toolUseInput', data: { toolUseId: call.toolUseId, input: args, stop: false } };
            }
        } else if (type === 'error' || type === 'response.failed') {
            const error = response?.error ?? event.error ?? event;
            const reason = typeof error.code === 'string' ? error.code.replace(/^kiro:/i, '') : error.reason;
            if (!isKiroReasoningExtraction(reason)) throw streamError(error);
            this.terminal = true;
            yield { type: 'metadata', data: { stopReason: 'refusal', stopDetails: { type: 'refusal', category: reason } } };
        } else if (type === 'response.completed' || type === 'response.incomplete') {
            this.terminal = true;
            const incomplete = type === 'response.incomplete' || response?.status === 'incomplete';
            const details = response?.incomplete_details;
            const reason = details?.reason ?? response?.stop_reason;
            const refusalCategory = details?.category ?? response?.stop_details?.refusal?.category;
            const refused = this.refused || reason === 'content_filter' || isKiroReasoningExtraction(refusalCategory);
            const stopReason = (refused && 'refusal') || normalizeKiroStopReason(reason)
                || (incomplete ? 'max_tokens' : this.calls.size ? 'tool_use' : 'end_turn');
            if (!incomplete && stopReason !== 'refusal') {
                for (const call of this.calls.values()) {
                    if (!call.incomplete) yield { type: 'toolUseStop', data: { toolUseId: call.toolUseId, stop: true } };
                }
            }
            yield { type: 'metadata', data: { stopReason,
                ...(stopReason === 'refusal' && { stopDetails: { type: 'refusal', category: refusalCategory ?? reason } }),
                ...readUsage(response?.usage) } };
            const contextUsagePercentage = response?.usage?.['kiro:context_usage_percentage'];
            if (Number.isFinite(contextUsagePercentage)) yield { type: 'contextUsage', data: { contextUsagePercentage } };
            const credits = response?.usage?.['kiro:credits'];
            if (Number.isFinite(credits?.value)) yield { type: 'metering', data: { usage: credits.value, unit: credits.unit, unitPlural: credits.unit_plural } };
        }
    }
}
