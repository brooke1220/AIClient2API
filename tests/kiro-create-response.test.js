import { Readable } from 'node:stream';
import axios from 'axios';
import { jest } from '@jest/globals';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import logger from '../src/utils/logger.js';
import '../src/converters/register-converters.js';
import { convertData } from '../src/convert/convert.js';
import { KiroApiService } from '../src/providers/claude/claude-kiro.js';
import { ClaudeConverter } from '../src/converters/strategies/ClaudeConverter.js';
import { KiroCreateResponseStream, placeCreateResponseInstructionsInInput } from '../src/providers/claude/kiro-create-response.js';
import { KIRO_USAGE_DETAILS } from '../src/providers/claude/kiro-cache-usage.js';
import { createKiroSessionContext } from '../src/providers/claude/kiro-session.js';
import { bounded, collect, missingAssistantTurn, service, systemFieldFeatureKey, warmInstructionsFlag } from './helpers/kiro-safety-fixtures.js';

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
        headers: { 'X-Amz-Target': 'LegacyTarget', 'x-amzn-codewhisperer-optout': 'false' } });
    value.profileArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/mock';
    return { value, adapter, features };
}

const featureResponse = enabled => ({ status: 200, data: { configuration: { [systemFieldFeatureKey]: enabled } } });

beforeEach(() => logger.info.mockClear());

test('OAuth sends CreateResponse with independent instructions, history, tools and effort', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: '你好' }), completed);
    value.authMethod = 'builder-id';
    features.mockResolvedValue(featureResponse(true));
    await warmInstructionsFlag(value);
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
    expect(featureRequest.headers.get('x-amzn-codewhisperer-optout')).toBeNull();
    expect(adapter).toHaveBeenCalledTimes(1);
    const config = adapter.mock.calls[0][0];
    expect(config).toMatchObject({ url: 'https://runtime.us-east-1.kiro.dev/v1/responses', method: 'post', maxRedirects: 0, responseType: 'stream' });
    expect(config.headers.toJSON()).toMatchObject({ 'Content-Type': 'application/json', Accept: 'text/event-stream',
        'x-amzn-kiro-origin': 'AI_EDITOR', 'x-amzn-kiro-profile': value.profileArn,
        'x-amzn-codewhisperer-optout': 'true', 'user-agent': 'AIClient2API' });
    expect(config.headers.toJSON()).not.toHaveProperty('X-Amz-Target');
    const sent = JSON.parse(config.data);
    expect(sent.metadata['kiro:conversation_id']).toEqual(expect.any(String));
    expect(sent).toEqual({ model, stream: true, origin: 'AI_EDITOR', profileArn: value.profileArn,
        instructions: 'system-one\n\nsystem-two', reasoning: { effort: 'xhigh' },
        metadata: { 'kiro:agent_mode': 'default-v2', 'kiro:conversation_id': expect.any(String),
            'kiro:root_conversation_id': sent.metadata['kiro:conversation_id'] },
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
    expect(summary).toContain('"featureConfig":"hit"');
    expect(summary).toMatch(/"wireInstructionsChars":\d+/);
    expect(summary).toMatch(/"wireInputTextChars":\d+/);
    expect(summary).not.toContain('system-one');
    expect(summary).not.toContain('mock-signature');
});

test('CreateResponse converts supported Kiro document attachments into input_file items', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'read' }), completed);
    value.authMethod = 'builder-id';
    features.mockResolvedValue(featureResponse(true));
    await warmInstructionsFlag(value);
    const fileData = Buffer.from('document body').toString('base64');
    await value.generateContent(model, {
        messages: [{ role: 'user', content: [
            { type: 'text', text: 'Summarize this file' },
            { type: 'document', title: 'notes.md', source: { type: 'base64', media_type: 'text/markdown', data: fileData } }
        ] }]
    });
    const sent = JSON.parse(adapter.mock.calls[0][0].data);
    expect(sent.input).toEqual([{ role: 'user', content: [
        { type: 'input_text', text: 'Summarize this file' },
        { type: 'input_file', filename: 'notes.md', file_data: `data:text/markdown;base64,${fileData}` }
    ] }]);
});

test.each([0, 11])('CreateResponse reasoning usage %s is forwarded when reported', async reasoningTokens => {
    const withReasoning = event('response.completed', { response: { status: 'completed', usage: {
        input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 19,
        output_tokens_details: { reasoning_tokens: reasoningTokens }
    } } });
    const { value } = backend(event('response.output_text.delta', { delta: 'answer' }), withReasoning);
    const request = { messages: [{ role: 'user', content: 'hello' }] };
    const result = await value.generateContent(model, request);
    expect(result.usage[KIRO_USAGE_DETAILS]).toMatchObject({ reasoningTokens });
    expect(result.usage).not.toHaveProperty('reasoning_tokens');

    const converter = new ClaudeConverter();
    expect(converter.convertResponse(result, 'openaiResponses', model).usage.output_tokens_details)
        .toEqual({ reasoning_tokens: reasoningTokens });
    expect(converter.convertResponse(result, 'openai', model).usage.completion_tokens_details)
        .toEqual({ reasoning_tokens: reasoningTokens });

    const stream = await collect(value.generateContentStream(model, request));
    const chunks = stream.flatMap(chunk => {
        const converted = converter.convertStreamChunk(chunk, 'openaiResponses', model, 'reasoning-usage');
        return converted ? Array.isArray(converted) ? converted : [converted] : [];
    });
    expect(chunks.find(chunk => chunk.type === 'response.completed')?.response.usage.output_tokens_details)
        .toEqual({ reasoning_tokens: reasoningTokens });
});

test('CreateResponse does not fabricate a zero reasoning count when upstream omits it', async () => {
    const { value } = backend(event('response.output_text.delta', { delta: 'answer' }), completed);
    const result = await value.generateContent(model, { messages: [{ role: 'user', content: 'hello' }] });
    expect(result.usage[KIRO_USAGE_DETAILS]).not.toHaveProperty('reasoningTokens');
    const converted = new ClaudeConverter().convertResponse(result, 'openaiResponses', model);
    expect(converted.usage).not.toHaveProperty('output_tokens_details');
});

test.each([
    ['claude-sonnet-5', 'disabled', 'xhigh', { type: 'disabled', effort: 'high' }],
    ['claude-sonnet-5', 'disabled', 'max', { type: 'disabled', effort: 'high' }],
    ['claude-sonnet-5', 'disabled', 'low', { type: 'disabled', effort: 'low' }],
    ['claude-sonnet-5', 'disabled', undefined, { type: 'disabled' }],
    ['claude-sonnet-5', 'adaptive', 'max', { type: 'adaptive', effort: 'max' }],
    [model, 'disabled', 'xhigh', { effort: 'xhigh' }],
    ['grok-4.7', 'adaptive', 'xhigh', { effort: 'xhigh' }]
])('maps CreateResponse reasoning for %s, %s, %s', async (name, type, effort, reasoning) => {
    const { value, adapter } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    await value.generateContent(name, {
        messages: [{ role: 'user', content: 'hello' }],
        thinking: { type },
        ...(effort !== undefined && { output_config: { effort } })
    });
    expect(JSON.parse(adapter.mock.lastCall[0].data).reasoning).toEqual(reasoning);
});

test.each(['before', 'after'])('Grok tool streaming preserves follow-up context with text %s the call', async position => {
    const item = { id: 'fc_1', type: 'function_call', call_id: 'call_read', name: 'Read', arguments: '' };
    const prose = event('response.output_text.delta', { delta: 'Reading' });
    const replay = async mode => {
        const { value, adapter } = backend(
            event('response.reasoning_text.delta', { delta: 'plan' }),
            event('response.output_item.done', { item: { type: 'reasoning', encrypted_content: '{"reasoningText":{"signature":"mock"}}' } }),
            ...(position === 'before' ? [prose] : []),
            event('response.output_item.added', { item }),
            event('response.function_call_arguments.delta', { item_id: item.id, delta: '{"path":' }),
            event('response.function_call_arguments.delta', { item_id: item.id, delta: '"项目.txt"}' }),
            event('response.function_call_arguments.done', { item_id: item.id, arguments: '{"path":"项目.txt"}' }),
            ...(position === 'after' ? [prose] : []),
            completed);
        value.config.KIRO_TOOL_STREAM_MODE = mode;
        const body = {
            system: 'Use the project files.', thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' },
            messages: [{ role: 'user', content: 'Read the file' }],
            tools: [{ name: 'Read', description: 'Read file', input_schema: { type: 'object' } }]
        };
        const run = messages => collect(value.generateContentStream('grok-4.7', { ...body, messages },
            { kiroTiming: { toolGate: true, startedAt: performance.now() } }));
        const events = await run(body.messages);
        const text = events.map(e => e.delta?.text).join('');
        const thinking = events.map(e => e.delta?.thinking).join('');
        const signature = events.map(e => e.delta?.signature).join('');
        expect({ text, thinking, signature }).toEqual({ text: 'Reading', thinking: 'plan', signature: 'mock' });
        const fragments = events.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json);
        expect(fragments).toHaveLength(mode === 'incremental' ? 2 : 1);
        const input = JSON.parse(fragments.join(''));
        expect(input).toEqual({ path: '项目.txt' });
        expect(events.at(-2).delta.stop_reason).toBe('tool_use');
        const blocks = { thinking: { thinking, signature }, text: { text }, tool_use: { input } };
        const content = events.filter(e => e.content_block).map(({ content_block: block }) => ({ ...block, ...blocks[block.type] }));
        expect(content.map(block => block.type)).toEqual(position === 'before'
            ? ['thinking', 'text', 'tool_use'] : ['thinking', 'tool_use', 'text']);
        const tool = content.find(block => block.type === 'tool_use');
        adapter.mockImplementationOnce(async config => ({ status: 200, config, headers: { 'content-type': 'text/event-stream' },
            data: Readable.from([sse(event('response.output_text.delta', { delta: '已读取' }), completed)]) }));
        const reply = await run([...body.messages, { role: 'assistant', content },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool.id, content: 'file contents' }] }]);
        expect(reply.map(e => e.delta?.text).join('')).toBe('已读取');
        expect(reply.at(-2).delta.stop_reason).toBe('end_turn');
        const requests = adapter.mock.calls.map(([config]) => JSON.parse(config.data));
        expect(requests[0]).toMatchObject({ model: 'grok-4.7', reasoning: { effort: 'xhigh' } });
        expect(requests[1].input).toEqual(expect.arrayContaining([
            { type: 'reasoning', summary: [], encrypted_content: JSON.stringify({ reasoningText: { text: thinking, signature } }) },
            { role: 'assistant', content: text },
            { type: 'function_call', call_id: item.call_id, name: item.name, arguments: JSON.stringify(input) },
            { type: 'function_call_output', call_id: item.call_id, output: 'file contents' }
        ]));
        return { requests, tool, usage: events.at(-2).usage };
    };
    expect(await replay('incremental')).toEqual(await replay('validated'));
});

test.each(['validated', 'incremental'])('%s keeps the signature on the reasoning after the Grok tool call', async mode => {
    const item = { id: 'fc_1', type: 'function_call', call_id: 'call_read', name: 'Read', arguments: '' };
    const { value, adapter } = backend(
        event('response.reasoning_text.delta', { delta: 'before' }),
        event('response.output_item.done', { item: { type: 'reasoning' } }),
        event('response.output_item.added', { item }),
        event('response.function_call_arguments.delta', { item_id: item.id, delta: '{"path":"inventory.json"}' }),
        event('response.function_call_arguments.done', { item_id: item.id, arguments: '{"path":"inventory.json"}' }),
        event('response.output_item.done', { item: { ...item, arguments: '{"path":"inventory.json"}' } }),
        event('response.reasoning_text.delta', { delta: 'after' }),
        event('response.output_item.done', { item: { type: 'reasoning', encrypted_content: '{"reasoningText":{"signature":"mock"}}' } }),
        completed);
    value.config.KIRO_TOOL_STREAM_MODE = mode;
    const body = { messages: [{ role: 'user', content: 'Read the file' }] };
    const events = await collect(value.generateContentStream('grok-4.7', body, { kiroTiming: { toolGate: true } }));
    const content = events.filter(e => e.content_block).map(e => ({ ...e.content_block }));
    for (const { index, delta } of events) {
        if (delta?.type === 'thinking_delta') content[index].thinking += delta.thinking;
        if (delta?.type === 'signature_delta') content[index].signature = delta.signature;
        if (delta?.type === 'input_json_delta') content[index].input = JSON.parse(delta.partial_json);
    }
    expect(content).toEqual([
        { type: 'thinking', thinking: 'before' },
        { type: 'tool_use', name: 'Read', id: 'call_read', input: { path: 'inventory.json' } },
        { type: 'thinking', thinking: 'after', signature: 'mock' }
    ]);
    await value.generateContent('grok-4.7', { messages: [...body.messages, { role: 'assistant', content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: item.call_id, content: 'rows' }] }] });
    const history = JSON.parse(adapter.mock.lastCall[0].data).input;
    expect(history.filter(block => block.type === 'reasoning')).toEqual([
        { type: 'reasoning', summary: [], encrypted_content: '{"reasoningText":{"text":"after","signature":"mock"}}' }
    ]);
});

test('validated does not release a queued tool if CreateResponse later refuses the response', async () => {
    const item = { id: 'fc_1', type: 'function_call', call_id: 'call_read', name: 'Read', arguments: '' };
    const { value } = backend(
        event('response.output_item.added', { item }),
        event('response.function_call_arguments.done', { item_id: item.id, arguments: '{"path":"inventory.json"}' }),
        event('response.output_text.delta', { delta: 'queued' }),
        event('response.incomplete', { response: { incomplete_details: { reason: 'content_filter' } } }));
    const events = await collect(value.generateContentStream('grok-4.7', { messages: [{ role: 'user', content: 'read' }] }));
    expect(events.filter(e => e.content_block).map(e => e.content_block.type)).toEqual(['text']);
    expect(events.map(e => e.delta?.text).join('')).toBe('queued');
    expect(events.at(-2).delta.stop_reason).toBe('refusal');
});

test('CreateResponse keeps Grok 4.7 as the exact upstream model ID', async () => {
    const { value, adapter } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    await value.generateContent('grok-4.7', {
        messages: [{ role: 'user', content: 'hello' }],
        thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' }
    });
    expect(JSON.parse(adapter.mock.lastCall[0].data)).toMatchObject({
        model: 'grok-4.7', reasoning: { effort: 'xhigh' }, stream: true
    });
});

test('Grok discovery, system instructions and Responses attachments reach their separate endpoints', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    value.config.KIRO_DYNAMIC_MODELS = true;
    const original = value.axiosInstance.defaults.adapter;
    const management = jest.fn(async config => ({ status: 200, config, data: { models: [{
        modelId: 'grok-4.7', additionalModelRequestFieldsSchema: { properties: {
            reasoning: { properties: { effort: { enum: ['medium', 'low'], default: 'low' } } }
        } }
    }] } }));
    value.axiosInstance.defaults.adapter = config => config.url.startsWith('https://management.') ? management(config) : original(config);
    features.mockResolvedValue(featureResponse(true));
    await warmInstructionsFlag(value);
    const file = { type: 'input_file', filename: 'index.html', file_data: 'data:text/html;base64,SGVsbG8=' };
    const body = convertData({ model: 'grok-4.7', reasoning: { effort: 'max' }, instructions: 'user rules',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'read this' }, file] }]
    }, 'request', 'openaiResponses-custom', 'claude-kiro-oauth');
    await value.generateContent(body.model, body);
    expect(management).toHaveBeenCalledTimes(1);
    const [lookup] = management.mock.calls[0];
    expect(lookup.headers.get('x-amz-target')).toBe('KiroControlPlaneBearerService.ListAvailableModels');
    expect(lookup.headers.get('x-amzn-codewhisperer-optout')).toBeNull();
    expect(JSON.parse(lookup.data)).toMatchObject({ origin: 'AI_EDITOR', profileArn: value.profileArn });
    const [generation] = adapter.mock.calls[0];
    expect(generation.url).toBe('https://runtime.us-east-1.kiro.dev/v1/responses');
    expect(generation.headers.get('x-amz-target')).toBeNull();
    expect(generation.headers.get('x-amzn-kiro-origin')).toBe('AI_EDITOR');
    expect(JSON.parse(generation.data)).toMatchObject({
        model: 'grok-4.7', instructions: 'user rules', reasoning: { effort: 'medium' },
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'read this' }, file] }]
    });
    expect(JSON.stringify(logger.info.mock.calls)).not.toMatch(/SGVsbG8|user rules|mock-only/);
});

test.each([
    ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
])('Grok Chat Completions preserves raw %s files and explicit disabled thinking', async (ext, mime) => {
    const { value, adapter } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    const body = convertData({
        model: 'grok-4.7', messages: [{ role: 'user', content: [
            { type: 'file', file: { filename: `input.${ext}`, file_data: 'SGVsbG8=' } }
        ] }], extra_body: { anthropic: { thinking: { type: 'disabled' } } }
    }, 'request', 'openai-custom', 'claude-kiro-oauth-secondary');
    await collect(value.generateContentStream(body.model, body));
    const sent = JSON.parse(adapter.mock.calls[0][0].data);
    expect(sent.reasoning).toEqual({ effort: 'none' });
    expect(sent.input).toEqual([{ role: 'user', content: [
        { type: 'input_file', filename: `input.${ext}`, file_data: `data:${mime};base64,SGVsbG8=` }
    ] }]);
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
    await warmInstructionsFlag(value);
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
    expect(retry).toEqual({ ...original, input: [
        { role: 'user', content: 'system context' }, { role: 'assistant', content: missingAssistantTurn }, ...original.input
    ] });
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
    await value._kiroCreateResponseInstructions.pending;
    await value.generateContent(model, body);
    expect(features).toHaveBeenCalledTimes(2);
    expect(JSON.parse(adapter.mock.lastCall[0].data).instructions).toBe('system context');
});

test.each([undefined, false, 'true'])('uses the compatible CreateResponse body when the upstream flag is %p', async enabled => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    if (enabled !== undefined) features.mockResolvedValue(featureResponse(enabled));
    await warmInstructionsFlag(value);
    await value.generateContent(model, {
        system: 'system context', messages: [{ role: 'user', content: 'hello' }],
        thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' }
    });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(features).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(adapter.mock.calls[0][0].data);
    expect(sent).not.toHaveProperty('instructions');
    expect(sent).toMatchObject({ input: [
        { role: 'user', content: 'system context' }, { role: 'assistant', content: missingAssistantTurn },
        { role: 'user', content: 'hello' }
    ], reasoning: { effort: 'xhigh' } });
    const trace = logger.info.mock.calls.map(([line]) => line).find(line => line.startsWith('[Kiro Trace]'));
    expect(trace).toContain('"wireInstructionsInInput":true');
    expect(trace).not.toContain('"instructionsRejected"');
});

test('keeps the first multimodal user item intact when the system text becomes its own turn', () => {
    const first = { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,mock' }] };
    const result = placeCreateResponseInstructionsInInput({ instructions: 'rules', input: [first] });
    expect(result).toEqual({ input: [
        { role: 'user', content: 'rules' }, { role: 'assistant', content: missingAssistantTurn }, first
    ] });
    expect(result.input[2]).toBe(first);
});

test('projects explicit Kiro metadata with stable, client-scoped conversation identifiers', async () => {
    const { value, adapter } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    const body = {
        model, messages: [{ role: 'user', content: 'hello' }],
        metadata: { session_id: 'demo-branch', 'kiro:root_conversation_id': 'demo-root',
            'kiro:mode_identifier': 'quick-spec', 'kiro:agent_continuation_id': 'demo-continuation' }
    };
    const session = createKiroSessionContext(body, 'client-a');
    const secondClient = createKiroSessionContext(body, 'client-b');
    expect(secondClient.rootConversationId).not.toBe(session.rootConversationId);
    expect(secondClient.agentContinuationId).not.toBe(session.agentContinuationId);
    expect(session.rootConversationId).toBe(createKiroSessionContext({ session_id: 'demo-root' }, 'client-a').conversationId);

    await value.generateContent(model, body, { kiroSession: session });
    const metadata = JSON.parse(adapter.mock.lastCall[0].data).metadata;
    expect(metadata).toEqual({ 'kiro:agent_mode': 'default-v2', 'kiro:conversation_id': session.conversationId,
        'kiro:root_conversation_id': session.rootConversationId, 'kiro:mode_identifier': 'quick-spec',
        'kiro:agent_task_type': 'spectask', 'kiro:agent_continuation_id': session.agentContinuationId });

    const legacy = await value.buildCodewhispererRequest(body.messages, model, null, null, null, null, null,
        body, { kiroSession: session, kiroCreateResponse: false });
    expect(legacy).not.toHaveProperty('metadata');
    expect(legacy.conversationState).toMatchObject({ conversationId: session.conversationId, agentTaskType: 'vibe' });
    expect(legacy.conversationState).not.toHaveProperty('rootConversationId');
    expect(legacy.conversationState).not.toHaveProperty('agentContinuationId');
});

test('only enables content collection for CreateResponse when explicitly configured', () => {
    const { value } = backend(completed);
    const optout = createResponse => value._buildGenerationHttpRequest(model, { origin: 'AI_EDITOR' }, 0, 1,
        createResponse).headers['x-amzn-codewhisperer-optout'];
    expect(optout(true)).toBe('true');
    expect(optout(false)).toBe('false');
    value.config.KIRO_CONTENT_COLLECTION_ENABLED = true;
    expect(optout(true)).toBe('false');
    expect(optout(false)).toBe('false');
});

test('does not replay a different unsupported parameter or an in-stream failure', async () => {
    const body = { system: 'system context', messages: [{ role: 'user', content: 'hello' }] };
    const { value, adapter, features } = backend(event('error', { error: instructionsDisabled }));
    features.mockResolvedValue(featureResponse(true));
    await warmInstructionsFlag(value);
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
    await value._kiroCreateResponseInstructions.pending;
    await value.generateContent(model, body);
    expect(features).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls.every(([request]) => !JSON.parse(request.data).instructions)).toBe(true);
    expect(logger.info.mock.calls.flat().join(' ')).toContain('"featureConfig":"backoff"');

    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    try {
        await value.generateContent(model, body);
        await value._kiroCreateResponseInstructions.pending;
        await value.generateContent(model, body);
    } finally { clock.mockRestore(); }
    expect(features).toHaveBeenCalledTimes(2);
    expect(JSON.parse(adapter.mock.lastCall[0].data).instructions).toBe('system context');
});

test('concurrent generations finish before a shared lookup and discard an old profile result', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    const body = { system: 'system context', messages: [{ role: 'user', content: 'hello' }] };
    let release, started;
    const pending = new Promise(resolve => { release = resolve; });
    const fetching = new Promise(resolve => { started = resolve; });
    features.mockImplementationOnce(() => { started(); return pending; }).mockResolvedValue(featureResponse(false));
    const first = value.generateContent(model, body);
    await fetching;
    const lookup = value._kiroCreateResponseInstructions.pending;
    const second = collect(value.generateContentStream(model, body));
    const [unary, stream] = await bounded(Promise.all([first, second]));
    expect(unary.content[0].text).toBe('ok');
    expect(stream.some(chunk => chunk.delta?.text === 'ok')).toBe(true);
    expect(features).toHaveBeenCalledTimes(1);
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(JSON.parse(adapter.mock.calls[0][0].data).input[0]).toEqual({ role: 'user', content: body.system });
    const records = prefix => logger.info.mock.calls.flat().filter(line => line.startsWith(prefix))
        .map(line => JSON.parse(line.slice(prefix.length)));
    const traces = records('[Kiro Trace] ');
    expect(traces.map(trace => trace.featureConfig).sort()).toEqual(['miss', 'pending']);
    expect(traces[0]).toMatchObject({ featureCheckMs: expect.any(Number), queueMs: expect.any(Number),
        dispatchMs: expect.any(Number), requestShape: { wireInstructionsInInput: true } });
    expect(records('[Kiro Feature] ')).toEqual([]);

    value.profileArn += '-other';
    await value.generateContent(model, body);
    await value._kiroCreateResponseInstructions.pending;
    release(featureResponse(true));
    await lookup;
    await value.generateContent(model, body);
    expect(features).toHaveBeenCalledTimes(2);
    expect(adapter).toHaveBeenCalledTimes(4);
    expect(adapter.mock.calls.every(([request]) => !JSON.parse(request.data).instructions)).toBe(true);
    const result = records('[Kiro Feature] ').find(entry => entry.outcome === 'enabled');
    expect(result).toEqual({ requestId: traces.find(trace => trace.featureConfig === 'miss').requestId,
        attempt: 1, outcome: 'enabled', durationMs: expect.any(Number) });
});

test('refreshes before TTL, never using an expired positive flag while the refresh is pending', async () => {
    const { value, adapter, features } = backend(event('response.output_text.delta', { delta: 'ok' }), completed);
    const body = { system: 'system context', messages: [{ role: 'user', content: 'hello' }] };
    let release;
    features.mockResolvedValueOnce(featureResponse(true)).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await warmInstructionsFlag(value);
    const expiry = value._kiroCreateResponseInstructions.expiresAt;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(expiry - 30000);
    try {
        await bounded(value.generateContent(model, body));
        expect(features).toHaveBeenCalledTimes(2);
        expect(JSON.parse(adapter.mock.lastCall[0].data).instructions).toBe(body.system);
        clock.mockReturnValue(expiry);
        await bounded(value.generateContent(model, body));
        expect(JSON.parse(adapter.mock.lastCall[0].data)).not.toHaveProperty('instructions');
        release(featureResponse(true));
        await value._kiroCreateResponseInstructions.pending;
        await value.generateContent(model, body);
        expect(JSON.parse(adapter.mock.lastCall[0].data).instructions).toBe(body.system);
        expect(features).toHaveBeenCalledTimes(2);
    } finally {
        clock.mockRestore();
    }
});

test('surfaces explicit refusals and skips feature discovery for requests without instructions', async () => {
    const { value, adapter, features } = backend(event('response.failed', { response: { error: { code: 'kiro:reasoning_extraction' } } }));
    const result = await value.generateContent(model, { messages: [{ role: 'user', content: 'mock only' }] });
    expect(result).toMatchObject({ stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'reasoning_extraction' } });
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(features).not.toHaveBeenCalled();
});

test.each([
    ['content_filter', 'content_filter'],
    ['policy', 'policy'],
    ['private-category', 'other']
])('logs only recognized refusal categories for %s', async (category, expected) => {
    const { value } = backend(event('response.refusal.done', { refusal: 'private-text' }),
        event('response.incomplete', { response: { incomplete_details: { reason: 'content_filter', category } } }));
    const result = await value.generateContent(model, { messages: [{ role: 'user', content: 'mock only' }] });
    expect(result.stop_reason).toBe('refusal');
    const logs = logger.info.mock.calls.flat().filter(line => /^\[Kiro (Trace\]|Stream\] Upstream refusal)/.test(line));
    expect(logs.join(' ')).toContain(`"refusalCategory":"${expected}"`);
    expect(logs.join(' ')).toContain(`category=${expected}`);
    expect(logs.join(' ')).not.toMatch(/private-/);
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
