import { Readable } from 'node:stream';
import { jest } from '@jest/globals';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
import { bounded, collect, frame, model, openStream, request, service, text, response, tool } from './helpers/kiro-safety-fixtures.js';
import { ClaudeConverter } from '../src/converters/strategies/ClaudeConverter.js';
import { getRateLimitCooldownRecoveryTime, handleError } from '../src/utils/common.js';

const metadata = data => frame('metadataEvent', data);
const native = { uncachedInputTokens: 101, outputTokens: 23, cacheReadInputTokens: 300, cacheWriteInputTokens: 40 };
const usage = { input_tokens: 101, output_tokens: 23, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 };

describe('Kiro native protocol metadata', () => {
    test.each(['generateContentStream', 'generateContentStreamBuffered'])('%s uses the latest native snapshot, with cache counts', async method => {
        const backend = service([text('answer'), metadata({ tokenUsage: { ...native, outputTokens: 1 } }),
            metadata({ tokenUsage: native, stopReason: 'end_turn' }), metadata({ tokenUsage: { outputTokens: -1 } })]);
        const events = await collect(backend[method](model, request()));
        expect(events.find(e => e.type === 'message_delta').usage).toEqual(usage);
        if (method.endsWith('Buffered')) expect(events[0].message.usage).toMatchObject({ ...usage, output_tokens: 0 });
    });

    test('partial native snapshots retain known counts and estimated missing fields', async () => {
        const events = await collect(service([text('answer'), metadata({ tokenUsage: { cacheReadInputTokens: 30 } }),
            metadata({ tokenUsage: { outputTokens: 7 } })]).generateContentStream(model, request()));
        expect(events.find(e => e.type === 'message_delta').usage).toEqual({ input_tokens: 12, output_tokens: 7,
            cache_read_input_tokens: 30, cache_creation_input_tokens: 0 });
    });

    test('complete native counts avoid tokenizing the entire completed output again', async () => {
        const backend = service([text('answer'), metadata({ tokenUsage: native })]);
        backend.countTextTokens = jest.fn(() => { throw new Error('Unexpected full-output tokenization'); });
        expect((await backend.generateContent(model, request())).usage).toEqual(usage);
        expect(backend.countTextTokens).not.toHaveBeenCalled();
    });

    test('nullable optional reasoning fields do not corrupt a valid signed block', async () => {
        const result = await service([frame('reasoningContentEvent', { text: 'reason', signature: null, redactedContent: null }),
            frame('reasoningContentEvent', { text: null, signature: 'sig' }), text('answer')]).generateContent(model, request());
        expect(result.content[0]).toEqual({ type: 'thinking', thinking: 'reason', signature: 'sig' });
    });

    test.each(['generateContentStream', 'generateContentStreamBuffered', 'generateContent'])('%s preserves literal backslash-n in native signed thinking', async method => {
        const first = String.raw`JSON example: {"value":"a\nb"}`;
        const second = '\nNext line.';
        const backend = service([frame('reasoningContentEvent', { text: first }),
            frame('reasoningContentEvent', { text: second }), frame('reasoningContentEvent', { signature: 'synthetic-signature' }),
            text('answer'), metadata({ stopReason: 'END_TURN' })]);
        if (method === 'generateContent') {
            expect((await backend[method](model, request())).content[0]).toEqual({ type: 'thinking',
                thinking: first + second, signature: 'synthetic-signature' });
        } else {
            const events = await collect(backend[method](model, request()));
            const deltas = events.filter(e => e.type === 'content_block_delta').map(e => e.delta);
            expect(deltas.filter(d => d.type === 'thinking_delta').map(d => d.thinking).join('')).toBe(first + second);
            expect(deltas.filter(d => d.type === 'signature_delta')).toEqual([{ type: 'signature_delta', signature: 'synthetic-signature' }]);
        }
    });

    test('nonstream preserves native thinking signatures, redacted data, and usage', async () => {
        const result = await service([frame('reasoningContentEvent', { text: 'reason' }),
            frame('reasoningContentEvent', { signature: 'opaque-signature' }),
            frame('reasoningContentEvent', { redactedContent: 'opaque-redacted' }), text('answer'),
            metadata({ tokenUsage: native, stopReason: 'end_turn' })]).generateContent(model, request());
        expect(result.content).toEqual([{ type: 'thinking', thinking: 'reason', signature: 'opaque-signature' },
            { type: 'redacted_thinking', data: 'opaque-redacted' }, { type: 'text', text: 'answer' }]);
        expect(result.usage).toEqual(usage);
        const converted = new ClaudeConverter().convertResponse(result, 'openai');
        expect(converted.usage).toMatchObject({ prompt_tokens: 441, completion_tokens: 23, total_tokens: 464,
            prompt_tokens_details: { cached_tokens: 300 } });
    });

    test.each(['generateContentStream', 'generateContentStreamBuffered', 'generateContent'])('%s surfaces one refusal without synthesizing assistant text', async method => {
        const details = { type: 'refusal', category: 'policy', explanation: 'Cannot answer' };
        const backend = service([metadata({ stopReason: 'CONTENT_FILTERED', stopDetails: { refusal: details } })]);
        const output = backend[method](model, request());
        const converter = new ClaudeConverter();
        if (method === 'generateContent') {
            const result = await output;
            expect(result).toMatchObject({ content: [], stop_reason: 'refusal', stop_sequence: null, stop_details: details });
            expect(converter.convertResponse(result, 'openai').choices[0].finish_reason).toBe('content_filter');
            expect(converter.convertResponse(result, 'openaiResponses').incomplete_details).toEqual({ reason: 'content_filter' });
        } else {
            const events = await collect(output);
            expect(events.map(event => event.type)).toEqual(['message_start', 'message_delta', 'message_stop']);
            expect(events[1].delta).toEqual({ stop_reason: 'refusal', stop_sequence: null, stop_details: details });
            const finishes = events.map(event => converter.convertStreamChunk(event, 'openai', model, method)?.choices[0]?.finish_reason).filter(Boolean);
            expect(finishes).toEqual(['content_filter']);
        }
        expect(backend._requestWithBuilderEndpointRouting).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['metadata stop reason', metadata({ stopReason: 'REASONING_EXTRACTION' }), null],
        ['compact metadata stop reason', metadata({ stopReason: 'REASONINGEXTRACTION' }), null],
        ['padded snake-case metadata stop reason', metadata({ stop_reason: ' REASONING_EXTRACTION ' }), null],
        ['invalid-state event', frame('invalidStateEvent', { reason: 'REASONING_EXTRACTION', message: 'Conversation cannot continue' }), 'Conversation cannot continue'],
        ['structured stop details', metadata({ stopReason: 'UNRECOGNIZED_REASON', stopDetails: { refusal: { category: 'reasoning_extraction' } } }), null]
    ])('keeps reasoning extraction from %s terminal even with later metadata', async (_, refusal, explanation) => {
        const backend = service([refusal, refusal, metadata({ stopReason: 'end_turn', stopSequence: 'unexpected', tokenUsage: native }), text('late text')],
            { KIRO_REQUIRE_STOP_REASON: true });
        expect(await backend.generateContent(model, request())).toMatchObject({ content: [], stop_reason: 'refusal',
            stop_sequence: null, stop_details: { type: 'refusal', category: 'reasoning_extraction', explanation }, usage });
        expect(backend._requestWithBuilderEndpointRouting).toHaveBeenCalledTimes(1);
    });

    test('a specific refusal code survives generic categories in subsequent metadata', async () => {
        const backend = service([metadata({ stopReason: 'REASONING_EXTRACTION', stopDetails: { refusal: { category: 'policy' } } }),
            metadata({ stopReason: 'CONTENT_FILTERED', stopDetails: { refusal: { category: 'other', explanation: 'Completion stopped' } } })]);
        const result = await backend.generateContent(model, request());
        expect(result).toMatchObject({ stop_reason: 'refusal', stop_details: {
            type: 'refusal', category: 'reasoning_extraction', explanation: 'Completion stopped'
        } });
        expect(backend._requestWithBuilderEndpointRouting).toHaveBeenCalledTimes(1);
    });

    test('a transport reset after explicit refusal metadata does not replay the request', async () => {
        const backend = service();
        const upstream = Readable.from((async function* () {
            yield metadata({ stopReason: 'REASONING_EXTRACTION' });
            throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
        })());
        backend._requestWithBuilderEndpointRouting.mockResolvedValue({ data: upstream });
        await expect(backend.generateContent(model, request())).resolves.toMatchObject({ stop_reason: 'refusal' });
        expect(backend._requestWithBuilderEndpointRouting).toHaveBeenCalledTimes(1);
    });

    test('a refusal clears the first-event deadline while trailing usage arrives', async () => {
        const backend = service([], { KIRO_FIRST_EVENT_TIMEOUT_MS: 15 });
        const upstream = openStream();
        upstream.push(metadata({ stopReason: 'REASONING_EXTRACTION' }));
        backend._requestWithBuilderEndpointRouting.mockResolvedValue({ data: upstream });
        const events = backend.streamApiReal('', model, request());
        try {
            await expect(events.next()).resolves.toMatchObject({ value: { type: 'metadata', stopReason: 'refusal' } });
            const tail = collect(events);
            await new Promise(resolve => setTimeout(resolve, 30));
            upstream.push(metadata({ tokenUsage: native }));
            upstream.push(null);
            await expect(bounded(tail)).resolves.toEqual([{ type: 'metadata', data: { tokenUsage: native }, stopReason: null }]);
        } finally {
            upstream.destroy();
            await events.return();
        }
    });

    test('a refusal keeps preceding signed thinking and visible text without appending another message', async () => {
        const backend = service([frame('reasoningContentEvent', { text: 'reason', signature: 'sig' }), text('partial answer'),
            metadata({ stop_reason: 'refusal', stop_details: { type: 'refusal', explanation: 'Cannot finish' } })]);
        const result = await backend.generateContent(model, request());
        expect(result.content).toEqual([{ type: 'thinking', thinking: 'reason', signature: 'sig' }, { type: 'text', text: 'partial answer' }]);
        expect(result.stop_details).toEqual({ type: 'refusal', category: null, explanation: 'Cannot finish' });
    });

    test.each([
        tool({ toolUseId: 't', name: 'read', input: '{"path":' }),
        text('[Called read with args: {"path":')
    ])('a refusal discards unfinished tool arguments before returning a validated response', async pending => {
        const backend = service([pending, metadata({ stopReason: 'REASONING_EXTRACTION' })]);
        const body = { ...request(), tools: [{ name: 'read', input_schema: { type: 'object' } }] };
        expect(await backend.generateContent(model, body)).toMatchObject({ content: [], stop_reason: 'refusal' });
        expect(backend._requestWithBuilderEndpointRouting).toHaveBeenCalledTimes(1);
    });

    test('metering is a separate credit snapshot, accepts zero, and does not sum repeated totals', async () => {
        const result = await service([text('answer'), frame('meteringEvent', { usage: 0, unit: 'credit' }),
            frame('meteringEvent', { usage: 0.125, unit: 'credit' }),
            frame('meteringEvent', { usage: 0.125, unit: 'credit' }),
            frame('meteringEvent', { usage: -5, unit: 'credit' }), metadata({ tokenUsage: native })]).generateContent(model, request());
        expect(result.usage).toMatchObject({ ...usage, credit_usage: 0.125, credit_unit: 'credit' });
        const converter = new ClaudeConverter();
        for (const protocol of ['openai', 'openaiResponses']) {
            expect(converter.convertResponse(result, protocol).usage).toMatchObject({ credit_usage: 0.125, credit_unit: 'credit' });
            const events = await collect(service([text('answer'), metadata({ tokenUsage: native }),
                frame('meteringEvent', { usage: 0.125, unit: 'credit' })]).generateContentStream(model, request()));
            const chunks = events.flatMap(event => {
                const chunk = converter.convertStreamChunk(event, protocol, model, `metering-${protocol}`);
                return chunk ? Array.isArray(chunk) ? chunk : [chunk] : [];
            });
            const finalUsage = chunks.findLast(chunk => chunk.usage || chunk.response?.usage);
            expect(finalUsage.usage || finalUsage.response.usage).toMatchObject({ credit_usage: 0.125, credit_unit: 'credit' });
        }
    });

    test('a bounded buffered response fails before downstream output and closes upstream', async () => {
        const upstream = Readable.from([text('x'.repeat(1024))]);
        const backend = service([], { KIRO_MAX_BUFFERED_RESPONSE_BYTES: 800 });
        backend._requestWithBuilderEndpointRouting.mockResolvedValue({ data: upstream });
        await expect(backend.generateContentStreamBuffered(model, request()).next()).rejects.toMatchObject({ code: 'KIRO_BUFFER_LIMIT', skipErrorCount: true });
        expect(upstream.destroyed).toBe(true);
    });
});

describe('explicit Kiro failures do not churn accounts', () => {
    test.each([
        [500, { reason: 'MODEL_TEMPORARILY_UNAVAILABLE' }, 503, 'KIRO_MODEL_UNAVAILABLE'],
        [500, { message: 'Invalid request: messages must alternate' }, 400, 'KIRO_REQUEST_INVALID'],
        [524, 'gateway timeout', 504, 'KIRO_GATEWAY_TIMEOUT'],
        [429, { reason: 'CAPACITY_EXCEEDED' }, 429, 'KIRO_CAPACITY_THROTTLED'],
        [400, { reason: 'CONTENT_LENGTH_EXCEEDS_THRESHOLD' }, 413, 'KIRO_PAYLOAD_TOO_LARGE']
    ])('classifies %s %j before retry/failover', async (status, body, expected, code) => {
        const backend = service();
        const error = Object.assign(new Error('Upstream rejected request'), { response: {
            status, data: Readable.from([JSON.stringify(body)]), headers: { 'retry-after': '17' }
        } });
        backend._requestWithBuilderEndpointRouting.mockRejectedValue(error);
        await expect(collect(backend.generateContentStream(model, request()))).rejects.toMatchObject({
            status: expected, code, skipErrorCount: true, shouldSwitchCredential: false
        });
        expect(backend._requestWithBuilderEndpointRouting).toHaveBeenCalledTimes(1);
        const res = response();
        handleError(res, error, null, 'claude');
        expect(res.writeHead).toHaveBeenCalledWith(expected, expect.objectContaining({ 'Retry-After': '17' }));
    });

    test('an explicit account throttle schedules cooldown even when generic cooldown is disabled', async () => {
        const backend = service();
        const error = Object.assign(new Error('limited'), { response: { status: 429,
            data: { reason: 'SERVICE_REQUEST_RATE_EXCEEDED' }, headers: { 'retry-after': '12' } } });
        backend._requestWithBuilderEndpointRouting.mockRejectedValue(error);
        await expect(collect(backend.generateContentStream(model, request()))).rejects.toMatchObject({ kiroAccountRateLimited: true, shouldSwitchCredential: true });
        expect(getRateLimitCooldownRecoveryTime(error, { RATE_LIMIT_COOLDOWN_ENABLED: false }, 1000, 'claude-kiro-oauth').getTime()).toBe(13000);
    });

    test('capacity throttling never quarantines an account, even with generic cooldown enabled', async () => {
        const backend = service();
        const error = Object.assign(new Error('capacity'), { response: { status: 429,
            data: { reason: 'INSUFFICIENT_MODEL_CAPACITY' }, headers: { 'retry-after': '12' } } });
        backend._requestWithBuilderEndpointRouting.mockRejectedValue(error);
        await expect(collect(backend.generateContentStream(model, request()))).rejects.toMatchObject({ shouldSwitchCredential: false });
        expect(getRateLimitCooldownRecoveryTime(error, { RATE_LIMIT_COOLDOWN_ENABLED: true }, 1000, 'claude-kiro-oauth')).toBeNull();
    });
});
