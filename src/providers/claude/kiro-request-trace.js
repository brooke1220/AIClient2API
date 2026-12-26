import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import logger from '../../utils/logger.js';
import { readKiroTokenUsage, readKiroMetering, kiroRefusalLogCategory } from './kiro-response-metadata.js';
import { getKiroMetadataStopReason } from './kiro-event-stream.js';
import { hasKiroToolArguments } from './kiro-tool-assembler.js';

const MAX_TRACED_TOOL_CALLS = 64;
const THINKING_TYPES = new Set(['adaptive', 'enabled', 'disabled']);
const EFFORT_LEVELS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

function traceEnum(value, allowed) {
    if (value == null) return null;
    if (typeof value !== 'string') return 'unrecognized';
    const normalized = value.trim().toLowerCase();
    if (!normalized) return null;
    return allowed.has(normalized) ? normalized : 'unrecognized';
}

function createResponseInputTextChars(input) {
    return input.reduce((total, item) => {
        if (typeof item.content === 'string') return total + item.content.length;
        if (Array.isArray(item.content)) {
            return total + item.content.reduce((sum, part) => sum
                + (['input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string' ? part.text.length : 0), 0);
        }
        if (item.type === 'function_call_output' && typeof item.output === 'string') return total + item.output.length;
        if (item.type === 'function_call' && typeof item.arguments === 'string') return total + item.arguments.length;
        return total;
    }, 0);
}

function summarizeRequestShape(input, wire) {
    const system = input.system;
    const modelFields = wire.additionalModelRequestFields;
    const responses = Array.isArray(wire.input);
    const shape = {
        systemBlocks: Array.isArray(system) ? system.length : typeof system === 'string' && system.length > 0 ? 1 : 0,
        signedThinkingBlocks: 0, redactedThinkingBlocks: 0, inputToolResults: 0,
        wireReasoningMessages: 0, wireHistoryToolResults: 0,
        wireCurrentToolResults: wire.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults?.length ?? 0,
        reasoning: {
            inputThinkingType: traceEnum(input.thinking?.type, THINKING_TYPES),
            inputReasoningEffort: traceEnum(input.reasoning_effort, EFFORT_LEVELS),
            inputOutputEffort: traceEnum(input.output_config?.effort, EFFORT_LEVELS),
            inputThinkingEffort: traceEnum(input.thinking?.effort, EFFORT_LEVELS),
            wireThinkingType: traceEnum(responses ? wire.reasoning?.type : modelFields?.thinking?.type, THINKING_TYPES),
            wireEffort: traceEnum(responses ? wire.reasoning?.effort
                : modelFields?.output_config?.effort ?? modelFields?.reasoning?.effort, EFFORT_LEVELS)
        }
    };
    for (const message of Array.isArray(input.messages) ? input.messages : []) {
        if (!Array.isArray(message?.content)) continue;
        for (const block of message.content) {
            if (message.role === 'assistant') {
                if (block?.type === 'thinking' && typeof block.signature === 'string' && block.signature.length) shape.signedThinkingBlocks++;
                if (block?.type === 'redacted_thinking') shape.redactedThinkingBlocks++;
            } else if (message.role === 'user' && block?.type === 'tool_result') {
                shape.inputToolResults++;
            }
        }
    }
    if (responses) {
        shape.wireInstructions = typeof wire.instructions === 'string' && wire.instructions.length > 0;
        shape.wireInstructionsChars = typeof wire.instructions === 'string' ? wire.instructions.length : 0;
        shape.wireInputTextChars = createResponseInputTextChars(wire.input);
        shape.wireInputItems = wire.input.length;
        shape.wireToolResults = wire.input.filter(item => item.type === 'function_call_output').length;
        shape.wireReasoningMessages = wire.input.filter(item => item.type === 'reasoning').length;
        delete shape.wireHistoryToolResults;
        delete shape.wireCurrentToolResults;
    }
    for (const entry of wire.conversationState?.history || []) {
        if (entry.assistantResponseMessage?.reasoningContent) shape.wireReasoningMessages++;
        shape.wireHistoryToolResults += entry.userInputMessage?.userInputMessageContext?.toolResults?.length ?? 0;
    }
    return shape;
}

/** One bounded JSON log per attempt. No credentials, prompts, tool arguments, or images. */
export function createKiroRequestTrace(service, model, options, placeholderToolName) {
    if (service.config.KIRO_REQUEST_TRACE !== true) return null;
    const timing = options.kiroTiming ||= {};
    timing.traceId ||= randomUUID();
    timing.attempt = (timing.attempt || 0) + 1;
    const started = performance.now();
    // Classified times share the request origin so they line up with the
    // downstream summary; firstEventMs/durationMs stay attempt-relative.
    const origin = Number.isFinite(timing.startedAt) ? timing.startedAt : started;
    const sinceOrigin = () => Math.round(performance.now() - origin);
    const record = { requestId: timing.traceId, attempt: timing.attempt, startedAt: new Date().toISOString(),
        messageId: options.kiroMessageId,
        account: createHash('sha256').update(String(service.uuid || 'standalone')).digest('hex').slice(0, 16),
        model: String(model).slice(0, 128), attemptStartMs: Math.round(started - origin) };
    const placeholderIds = new Set();
    let placeholderOpen = false;
    let finished = false;
    return {
        requestShape(input, wire, instructionsInInput = false) {
            record.operation = Array.isArray(wire.input) ? 'CreateResponse' : 'GenerateAssistantResponse';
            record.requestShape = summarizeRequestShape(input, wire);
            if (instructionsInInput) record.requestShape.wireInstructionsInInput = true;
        },
        instructionsRejected() { record.instructionsRejected = true; },
        featureCheck(status, start) {
            record.featureConfig = status;
            record.featureCheckMs = Math.round(performance.now() - start);
        },
        featureResult(outcome, start) {
            // The lookup can complete after the generation trace has been emitted.
            logger.info(`[Kiro Feature] ${JSON.stringify({ requestId: record.requestId, attempt: record.attempt,
                outcome, durationMs: Math.round(performance.now() - start) })}`);
        },
        dispatch(queuedAt, sentAt) {
            record.queueMs = Math.round(sentAt - queuedAt);
            record.dispatchMs = Math.round(sentAt - origin);
        },
        headers() { record.headersMs ??= sinceOrigin(); },
        accept(event) {
            if (['content', 'reasoning', 'toolUse'].includes(event.type)) record.firstEventMs ??= Math.round(performance.now() - started);
            // Legacy inline <thinking> text is still content here; only the generator can split it.
            if (event.type === 'reasoning' && (event.data || event.redactedContent)) record.firstReasoningMs ??= sinceOrigin();
            if (event.type === 'content' && event.data) record.firstContentMs ??= sinceOrigin();
            // Stop once both tool times are known. Until then the placeholder set
            // tracks the IDs the generator itself already holds, never more.
            if (['toolUse', 'toolUseInput', 'toolUseStop'].includes(event.type)
                && (record.firstToolMs === undefined || record.firstToolArgsMs === undefined)) {
                const { name, toolUseId, input, stop } = event.data || {};
                if (name === placeholderToolName) {
                    if (toolUseId) placeholderIds.add(toolUseId);
                    // Mirror the generator's ignoredLegacyTool: stay open until a
                    // subsequent id-less stop clears it, even if this event itself
                    // carries stop.  Otherwise a later id-less fragment slips through.
                    else placeholderOpen = true;
                } else if (toolUseId ? !placeholderIds.has(toolUseId) : name || !placeholderOpen) {
                    if (name) {
                        placeholderOpen = false;
                        record.firstToolMs ??= sinceOrigin();
                    }
                    // A name-only start is not a parameter; count the first real fragment.
                    if (hasKiroToolArguments(input)) record.firstToolArgsMs ??= sinceOrigin();
                } else if (!toolUseId && stop) {
                    placeholderOpen = false;
                }
            }
            if (event.type === 'metadata') {
                const usage = readKiroTokenUsage(event.data.tokenUsage);
                if (usage) record.usage = { ...record.usage, ...usage };
                if (record.operation === 'CreateResponse' && Number.isSafeInteger(event.data.usage?.inputTokens)) {
                    record.totalInputTokens = event.data.usage.inputTokens;
                }
                const reason = getKiroMetadataStopReason(event.data);
                if (reason === 'refusal') {
                    record.stopReason = 'refusal';
                    record.refusalCategory = kiroRefusalLogCategory(event.data, record.refusalCategory);
                } else if (record.stopReason !== 'refusal' && reason) {
                    record.stopReason = reason;
                }
            }
            if (event.type === 'metering') Object.assign(record, readKiroMetering({ usage: event.data.credit_usage,
                unit: event.data.credit_unit, unitPlural: event.data.credit_unit_plural }));
        },
        finish(error, complete = false) {
            if (finished) return;
            finished = true;
            record.durationMs = Math.round(performance.now() - started);
            record.transport = options._kiroTraceTransport || (options._transportContext?.kind === 'kiro-sidecar'
                ? options._transportContext.tlsSidecar ? 'kiro-sidecar+tls-sidecar' : 'kiro-sidecar' : 'direct');
            record.status = Number(error?.response?.status || error?.status || (error ? 502 : 200));
            record.outcome = options.signal?.aborted ? 'cancelled'
                : record.stopReason === 'refusal' ? 'refused'
                : error ? 'error' : complete ? 'completed' : 'interrupted';
            record.errorKind = error?.kiroErrorKind || error?.code;
            record.usageSource = record.usage || record.totalInputTokens !== undefined ? 'provider' : 'unreported';
            logger.info(`[Kiro Trace] ${JSON.stringify(record)}`);
        }
    };
}

/**
 * Per-call tool timing for one attempt, keyed by a local ordinal. Tool IDs and
 * arguments are never logged. All times share the request origin.
 */
export function logKiroToolTrace(timing, assembler) {
    if (!timing?.traceId || !assembler?.stats) return;
    const { stats, order } = assembler;
    if (!order.length && !stats.objectAfterString && !stats.emptyObjects) return;
    const firstNative = order.find(call => call.trace?.native);
    const calls = order.slice(0, MAX_TRACED_TOOL_CALLS).map(call => {
        const trace = call.trace || {};
        const waitMs = Number.isFinite(trace.firstWriteMs) && Number.isFinite(trace.firstArgsMs)
            ? trace.firstWriteMs - trace.firstArgsMs : undefined;
        // The batch-2 gate sample: first native call on a supported live stream
        // whose identity was ready, with no earlier open/emitted legacy tool
        // and no backpressure. Legacy-first responses keep validated output.
        const gateSample = timing.mode === 'stream' && timing.toolGate === true && call === firstNative
            && trace.identityReadyAtArgs === true && trace.priorOpenAtArgs === false
            && trace.priorLegacyEmitted !== true
            && trace.backpressure !== true && waitMs !== undefined;
        return { callKey: trace.callKey, native: trace.native, done: call.done === true, argumentBytes: call.argumentBytes,
            firstArgsMs: trace.firstArgsMs, identityMs: trace.identityMs, identityReadyAtArgs: trace.identityReadyAtArgs,
            priorOpenAtArgs: trace.priorOpenAtArgs, priorLegacyEmitted: trace.priorLegacyEmitted,
            validatedMs: trace.validatedMs, emittedMs: trace.emittedMs,
            firstWriteMs: trace.firstWriteMs, backpressure: trace.backpressure, waitMs, gateSample };
    });
    logger.info(`[Kiro Tool Trace] ${JSON.stringify({ requestId: timing.traceId, attempt: timing.attempt, mode: timing.mode,
        toolGate: timing.toolGate === true, toolStreamMode: timing.toolStreamMode || 'validated', snapshots: stats, callCount: order.length,
        truncated: Math.max(0, order.length - MAX_TRACED_TOOL_CALLS), calls })}`);
}
