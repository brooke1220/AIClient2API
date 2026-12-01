import { Readable } from 'node:stream';
import axios from 'axios';
import { jest } from '@jest/globals';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import logger from '../src/utils/logger.js';
import { KiroApiService } from '../src/providers/claude/claude-kiro.js';
import { KiroCreateResponseStream } from '../src/providers/claude/kiro-create-response.js';
import { collect, service, systemFieldFeatureKey } from './helpers/kiro-safety-fixtures.js';

const model = 'claude-opus-5.5';
const event = (type, fields) => ({ type, ...fields });
const sse = (...events) => Buffer.from(events.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join(''));
const completed = event('response.completed', { response: { status: 'completed', usage: {
    input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 19
} } });
const instructionsDisabled = { type: 'invalid_request', code: 'unsupported_parameter', param: 'instructions',
    message: 'systemPrompt field is not enabled for this user.' };

function rejectUpstream(config, details, status = 400) {
    throw Object.assign(new Error('mock upstream rejection'), {
        response: { status, config, data: Readable.from([JSON.stringify({ error: details })]) }
    });
}

function backend(...events) {
    const value = service([], { KIRO_REQUEST_API: 'create-response', KIRO_REQUEST_TRACE: true, REQUEST_MAX_RETRIES: 0 });
    value.buildCodewhispererRequest = KiroApiService.prototype.buildCodewhispererRequest;
    delete value._requestWithBuilderEndpointRouting;
    const bytes = sse(...events);
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 7) chunks.push(bytes.subarray(offset, offset + 7));
    const adapter = jest.fn(async config => ({ status: 200, config, headers: { 'content-type': 'text/event-stream' }, data: Readable.from(chunks) }));
    const features = jest.fn(async config => ({ status: 200, config, data: { configuration: {} } }));
    value.axiosInstance = axios.create({ adapter: config => config.method === 'get' ? features(config) : adapter(config),
        headers: { 'X-Amz-Target': 'LegacyTarget' } });
    value.profileArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/mock';
    return { value, adapter, features };
}

const featureResponse = enabled => ({ status: 200, data: { configuration: { [systemFieldFeatureKey]: enabled } } });

beforeEach(() => logger.info.mockClear());

test('OAuth sends CreateResponse with independent instructions, history, tools and effort', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: '你好' }), completed);
    value.authMethod = 'builder-id';
    features.mockResolvedValue(featureResponse(true));
    const result = await value.generateContent(model, {
        system: [{ type: 'text', text: 'system-one' }, { type: 'text', text: 'system-two' }],
        thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' },
        messages: [{ role: 'user', content: 'read a file' }, { role: 'assistant', content: [
            { type: 'thinking', thinking: 'signed reasoning', signature: 'mock-signature' },
            { type: 'thinking', thinking: 'unsigned reasoning' },
            { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: '/tmp/test' } }
        ] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'tool output' }] }],
        tools: [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object' } }]
    });
    expect(result.content).toEqual([{ type: 'text', text: '你好' }]);
    expect(result.usage).toMatchObject({ input_tokens: 20, cache_read_input_tokens: 100, output_tokens: 19 });
    expect(features).toHaveBeenCalledTimes(1);
    const featureRequest = features.mock.calls[0][0];
    const featureUrl = new URL(featureRequest.url);
    expect(featureUrl.origin + featureUrl.pathname).toBe('https://runtime.us-east-1.kiro.dev/featureConfiguration');
    expect(featureUrl.searchParams.get('origin')).toBe('AI_EDITOR');
    expect(featureUrl.searchParams.get('version')).toMatch(/^\d+\.\d+\.\d+/);
    expect(featureRequest.headers.get('x-amzn-kiro-profile-arn')).toBe(value.profileArn);
    expect(featureRequest.headers.get('authorization')).toBe('Bearer mock-only');
    expect(featureRequest.headers.get('x-amz-target')).toBeNull();
    expect(adapter).toHaveBeenCalledTimes(1);
    const config = adapter.mock.calls[0][0];
    expect(config).toMatchObject({ url: 'https://runtime.us-east-1.kiro.dev/v1/responses', method: 'post', maxRedirects: 0, responseType: 'stream' });
    expect(config.headers.toJSON()).toMatchObject({ 'Content-Type': 'application/json', Accept: 'text/event-stream',
        'x-amzn-kiro-origin': 'AI_EDITOR', 'x-amzn-kiro-profile': value.profileArn });
    expect(config.headers.toJSON()).not.toHaveProperty('X-Amz-Target');
    expect(JSON.parse(config.data)).toEqual({ model, stream: true, origin: 'AI_EDITOR', profileArn: value.profileArn,
        instructions: 'system-one\n\nsystem-two', reasoning: { effort: 'xhigh' },
        metadata: { 'kiro:agent_mode': 'default-v2', 'kiro:conversation_id': expect.any(String) },
        input: [
            { role: 'user', content: 'read a file' },
            { type: 'reasoning', summary: [], encrypted_content: JSON.stringify({ reasoningText: { text: 'signed reasoning', signature: 'mock-signature' } }) },
            { type: 'function_call', call_id: 'toolu_1', name: 'Read', arguments: '{"path":"/tmp/test"}' },
            { type: 'function_call_output', call_id: 'toolu_1', output: 'tool output' }
        ],
        tools: [{ type: 'function', name: 'Read', description: 'Read a file', parameters: { type: 'object' } }]
    });
    const summary = logger.info.mock.calls.map(([line]) => line).find(line => typeof line === 'string' && line.startsWith('[Kiro Trace]'));
    expect(summary).toContain('"operation":"CreateResponse"');
    expect(summary).toContain('"wireEffort":"xhigh"');
    expect(summary).not.toContain('system-one');
    expect(summary).not.toContain('mock-signature');
});

test('streams signed reasoning and tool arguments once, using call ID instead of the SSE item ID', async () => {
    const item = { id: 'fc_1', type: 'function_call', call_id: 'toolu_result', name: 'Read', arguments: '' };
    const { value, adapter } = backend(event('response.reasoning_text.delta', { delta: 'thinking' }),
        event('response.output_item.done', { item: { type: 'reasoning', encrypted_content: '{"reasoningText":{"signature":"mock"}}' } }),
        event('response.output_item.added', { item }), event('response.function_call_arguments.delta', { item_id: item.id, delta: '{"path":' }),
        event('response.function_call_arguments.delta', { item_id: item.id, delta: '"/tmp/test"}' }),
        event('response.output_item.done', { item: { ...item, arguments: '{"path":"/tmp/test"}' } }), completed);
    const result = await value.generateContent(model, { messages: [{ role: 'user', content: 'read' }], thinking: { type: 'adaptive' } });
    expect(result.stop_reason).toBe('tool_use');
    expect(result.content).toEqual([
        { type: 'thinking', thinking: 'thinking', signature: 'mock' },
        { type: 'tool_use', id: 'toolu_result', name: 'Read', input: { path: '/tmp/test' } }
    ]);
    expect(JSON.parse(adapter.mock.calls[0][0].data)).not.toHaveProperty('tools');
});

test('recovers from disabled instructions without dropping prompt, tool history or effort, scoped to the credential', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    features.mockResolvedValue(featureResponse(true));
    adapter.mockImplementationOnce(config => rejectUpstream(config, instructionsDisabled));
    const body = {
        system: 'system context', thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' },
        messages: [{ role: 'user', content: 'read a file' }, { role: 'assistant', content: [
            { type: 'tool_use', id: 'tool_1', name: 'Read', input: {} }
        ] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_1', content: 'result' }] }],
        tools: [{ name: 'Read', input_schema: { type: 'object' } }]
    };
    expect((await value.generateContent(model, body)).content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(adapter).toHaveBeenCalledTimes(2);
    const [initial, retry] = adapter.mock.calls.map(([config]) => JSON.parse(config.data));
    const { instructions, ...original } = initial;
    expect(instructions).toBe('system context');
    expect(retry).toEqual({ ...original, input: [{ role: 'user', content: 'system context\n\nread a file' }, ...original.input.slice(1)] });
    expect(retry.reasoning).toEqual({ effort: 'xhigh' });
    expect(body.messages[0].content).toBe('read a file');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 11 * 60 * 1000);
    try {
        await value.generateContent(model, body);
    } finally {
        clock.mockRestore();
    }
    expect(adapter).toHaveBeenCalledTimes(3);
    expect(features).toHaveBeenCalledTimes(1);
    expect(JSON.parse(adapter.mock.calls[2][0].data)).not.toHaveProperty('instructions');

    const trace = logger.info.mock.calls.map(([line]) => line).find(line => line.startsWith('[Kiro Trace]'));
    expect(trace).toContain('"instructionsRejected":true');
    expect(trace).toContain('"wireInstructionsInInput":true');
    expect(trace).not.toContain('system context');

    value.accessToken = 'different-credential';
    await value.generateContent(model, body);
    expect(features).toHaveBeenCalledTimes(2);
    expect(JSON.parse(adapter.mock.calls[3][0].data).instructions).toBe('system context');
});

test.each([undefined, false, 'true'])('uses the compatible CreateResponse body when the upstream flag is %p', async enabled => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    if (enabled !== undefined) features.mockResolvedValue(featureResponse(enabled));
    await value.generateContent(model, {
        system: 'system context', messages: [{ role: 'user', content: 'hello' }],
        thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' }
    });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(features).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(adapter.mock.calls[0][0].data);
    expect(sent).not.toHaveProperty('instructions');
    expect(sent).toMatchObject({ input: [{ role: 'user', content: 'system context\n\nhello' }], reasoning: { effort: 'xhigh' } });
    const trace = logger.info.mock.calls.map(([line]) => line).find(line => line.startsWith('[Kiro Trace]'));
    expect(trace).toContain('"wireInstructionsInInput":true');
    expect(trace).not.toContain('"instructionsRejected"');
});

test('does not replay a different unsupported parameter or an in-stream failure', async () => {
    const body = { system: 'system context', messages: [{ role: 'user', content: 'hello' }] };
    const { value, adapter, features } = backend(event('error', { error: instructionsDisabled }));
    features.mockResolvedValue(featureResponse(true));
    adapter.mockImplementationOnce(config => rejectUpstream(config, { ...instructionsDisabled, param: 'reasoning' }));
    await expect(value.generateContent(model, body)).rejects.toMatchObject({ response: { status: 400 } });
    expect(adapter).toHaveBeenCalledTimes(1);
    await expect(value.generateContent(model, body)).rejects.toMatchObject({ response: { status: 400 } });
    expect(adapter).toHaveBeenCalledTimes(2);
});

test('uses the compatible request while feature configuration is unavailable and retries discovery after backoff', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    features.mockRejectedValueOnce(new Error('mock feature endpoint unavailable')).mockResolvedValue(featureResponse(true));
    const body = { system: 'system context', messages: [{ role: 'user', content: 'hello' }] };
    await value.generateContent(model, body);
    await value.generateContent(model, body);
    expect(features).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls.every(([request]) => !JSON.parse(request.data).instructions)).toBe(true);

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    try { await value.generateContent(model, body); }
    finally { clock.mockRestore(); }
    expect(features).toHaveBeenCalledTimes(2);
    expect(JSON.parse(adapter.mock.lastCall[0].data).instructions).toBe('system context');
});

test('shares the lookup between concurrent requests and discards an old profile result', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    const body = { system: 'system context', messages: [{ role: 'user', content: 'hello' }] };
    let release, started;
    const pending = new Promise(resolve => { release = resolve; });
    const fetching = new Promise(resolve => { started = resolve; });
    features.mockImplementationOnce(() => { started(); return pending; }).mockResolvedValue(featureResponse(false));
    const first = value.generateContent(model, body);
    await fetching;
    const second = value.generateContent(model, body);
    await new Promise(resolve => setImmediate(resolve));
    expect(features).toHaveBeenCalledTimes(1);
    expect(adapter).not.toHaveBeenCalled();

    value.profileArn += '-other';
    await value.generateContent(model, body);
    release(featureResponse(true));
    await Promise.all([first, second]);
    expect(features).toHaveBeenCalledTimes(2);
    expect(adapter).toHaveBeenCalledTimes(3);
    expect(adapter.mock.calls.every(([request]) => !JSON.parse(request.data).instructions)).toBe(true);
});

test('surfaces explicit refusals and skips feature discovery for requests without instructions', async () => {
    const { value, adapter, features } = backend(event('response.failed', { response: { error: { code: 'kiro:reasoning_extraction' } } }));
    const result = await value.generateContent(model, { messages: [{ role: 'user', content: 'mock only' }] });
    expect(result).toMatchObject({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'reasoning_extraction' } });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(features).not.toHaveBeenCalled();
});

test('rejects a disconnected stream after text, and validates SSE errors and frame limits', async () => {
    const { value, adapter } = backend(event('response.output_text.delta', { delta: 'partial' }));
    await expect(collect(value.generateContentStream(model, { messages: [{ role: 'user', content: 'read' }] }))).rejects.toMatchObject({
        code: 'KIRO_STREAM_INTEGRITY'
    });
    expect(adapter).toHaveBeenCalledTimes(1);
    const parser = new KiroCreateResponseStream();
    expect(() => [...parser.push(sse(event('error', { code: 'kiro:feature_not_supported', message: 'Unavailable' })))]).toThrow('Unavailable');
    expect(() => [...new KiroCreateResponseStream(16).push(sse(completed))]).toThrow('exceeds the frame limit');
});

test('selects the legacy operation for explicit rollback and existing API keys', () => {
    const { value } = backend(completed);
    expect(value._usesCreateResponse()).toBe(true);
    value.accessToken = 'ksk_mock';
    expect(value._usesCreateResponse()).toBe(false);
    value.accessToken = 'mock-oauth';
    value.config.KIRO_REQUEST_API = 'generate-assistant-response';
    expect(value._usesCreateResponse()).toBe(false);
});
