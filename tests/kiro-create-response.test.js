import { Readable } from 'node:stream';
import axios from 'axios';
import { jest } from '@jest/globals';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import logger from '../src/utils/logger.js';
import { KiroApiService } from '../src/providers/claude/claude-kiro.js';
import { KiroCreateResponseStream } from '../src/providers/claude/kiro-create-response.js';
import { collect, service } from './helpers/kiro-safety-fixtures.js';

const model = 'claude-opus-5.5';
const event = (type, fields) => ({ type, ...fields });
const sse = (...events) => Buffer.from(events.map(value => `data: ${JSON.stringify(value)}\r\n\r\n`).join(''));
const completed = event('response.completed', { response: { status: 'completed', usage: {
    input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 19
} } });

function backend(...events) {
    const value = service([], { KIRO_REQUEST_API: 'create-response', KIRO_REQUEST_TRACE: true, REQUEST_MAX_RETRIES: 0 });
    value.buildCodewhispererRequest = KiroApiService.prototype.buildCodewhispererRequest;
    delete value._requestWithBuilderEndpointRouting;
    const bytes = sse(...events);
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 7) chunks.push(bytes.subarray(offset, offset + 7));
    const adapter = jest.fn(async config => ({ status: 200, config, headers: { 'content-type': 'text/event-stream' }, data: Readable.from(chunks) }));
    value.axiosInstance = axios.create({ adapter, headers: { 'X-Amz-Target': 'LegacyTarget' } });
    value.profileArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/mock';
    return { value, adapter };
}

beforeEach(() => logger.info.mockClear());

test('OAuth sends CreateResponse with independent instructions, history, tools and effort', async () => {
    const { value, adapter } = backend(event('response.output_text.delta', { delta: '你好' }), completed);
    value.authMethod = 'builder-id';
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

test('surfaces explicit refusals and does not retry them', async () => {
    const { value, adapter } = backend(event('response.failed', { response: { error: { code: 'kiro:reasoning_extraction' } } }));
    const result = await value.generateContent(model, { messages: [{ role: 'user', content: 'mock only' }] });
    expect(result).toMatchObject({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'reasoning_extraction' } });
    expect(adapter).toHaveBeenCalledTimes(1);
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
