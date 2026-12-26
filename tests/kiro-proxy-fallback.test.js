import { Readable } from 'node:stream';
import axios from 'axios';
import { jest } from '@jest/globals';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({
    __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
}));

import logger from '../src/utils/logger.js';
import { KiroApiService } from '../src/providers/claude/claude-kiro.js';
import { KiroProxyCircuits, kiroProxyCircuits } from '../src/providers/claude/kiro-proxy-fallback.js';
import { createKiroSessionContext } from '../src/providers/claude/kiro-session.js';
import { collect, service, model, request, text, frame, openStream, systemFieldFeatureKey, warmInstructionsFlag } from './helpers/kiro-safety-fixtures.js';

const node = 'socks5://acct:node-secret@proxy.invalid:1080';
const backup = 'http://alternate:backup-secret@global.invalid:8080';
const config = { NODE_PROXY_URL: node, PROXY_URL: backup, KIRO_PROXY_FALLBACK_ENABLED: true };
const context = Object.freeze({ kind: 'kiro-sidecar', baseUrl: 'http://127.0.0.1:9091', localToken: 'local-secret' });
const options = Object.freeze({ _transportContext: context });
const headers = source => ({ 'x-kiro-response-source': source, 'x-kiro-protocol-version': '1' });
const errorResponse = (fields = {}) => ({
    status: 502, headers: headers('sidecar'),
    data: Readable.from([JSON.stringify({ source: 'sidecar', code: 'CONNECT_TIMEOUT', phase: 'connect',
        retryable: true, beforeSend: true, ...fields })])
});
const upstream = (status = 200, data = Readable.from([text('answer'), frame('metadataEvent', { stopReason: 'end_turn' })])) =>
    ({ status, headers: headers('upstream'), data });
function backend(overrides) {
    const value = service([], { ...config, ...overrides });
    delete value._requestWithBuilderEndpointRouting;
    value.axiosInstance = axios.create({ adapter: async () => ({ status: 200, data: { configuration: {} } }) });
    return value;
}
const run = (value, opts = options) => collect(value.streamApiReal('', model, request(), false, 0, opts));
const urls = send => send.mock.calls.map(([call]) => call.headers.get('X-Proxy-Url'));

beforeEach(() => {
    jest.clearAllMocks();
    kiroProxyCircuits.entries.clear();
});
afterEach(() => jest.restoreAllMocks());

test('shares failures, allows a single probe, ignores stale results and recovers on primary headers', () => {
    let now = 0;
    const circuits = new KiroProxyCircuits({ now: () => now });
    const select = (uuid, overrides) => circuits.select({ ...config, uuid, ...overrides });
    const late = select('late');
    for (const id of ['A', 'B', 'C']) {
        const route = select(id);
        expect(route.kind).toBe('node');
        route.finish('failed');
    }
    late.finish('connected');
    now = 29999;
    expect(select('D').proxyUrl).toBe(backup);
    expect(select('E', { NODE_PROXY_URL: node.replace('node-secret', 'other') }).kind).toBe('node');
    expect(select('F', { NODE_PROXY_URL: node.replace('1080', '1081') }).kind).toBe('node');
    expect(select('G', { KIRO_PROXY_FALLBACK_DISABLED: true })).toBeNull();
    now++;
    const probe = select('B');
    expect(probe.kind).toBe('probe');
    expect(Array.from({ length: 19 }, (_, i) => select(i).kind)).toEqual(Array(19).fill('global'));
    probe.finish('failed');
    expect(select('A').kind).toBe('global');
    now += 30000;
    select('A').finish(); // cancelled probe does not block recovery
    const retry = select('B');
    expect(retry.kind).toBe('probe');
    retry.finish('connected');
    expect(select('C').kind).toBe('node');
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('reason=recovered'));
    expect(JSON.stringify([...circuits.entries])).not.toMatch(/secret|invalid/);
});

test('uses only the root proxy and the global switch even if node fields override them', () => {
    const circuits = new KiroProxyCircuits();
    expect(circuits.select(config, { ...config, KIRO_PROXY_FALLBACK_ENABLED: false })).toBeNull();
    expect(circuits.select({ ...config, PROXY_URL: node }, config).fallback.proxyUrl).toBe(backup);
    expect(circuits.select(config, { ...config, PROXY_URL: null })).toBeNull();
    const global = { ...config, PROXY_URL: 'socks5h://proxy.example:1080' };
    expect(circuits.select(config, global).fallback.proxyUrl).toBe(global.PROXY_URL);
    expect(circuits.select({ ...config, NODE_PROXY_URL: null, ipNodeProxy: { getProxyUrl: () => node } })).toBeNull();
});

test('twenty concurrent generations after cooldown send only one probe and keep a fixed account isolated', async () => {
    let now = 0;
    jest.spyOn(kiroProxyCircuits, 'now').mockImplementation(() => now);
    const settings = { KIRO_PROXY_FAILURE_THRESHOLD: 1, KIRO_PROXY_COOLDOWN_MS: 80 };
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const send = jest.spyOn(axios, 'request').mockResolvedValueOnce(errorResponse())
        .mockResolvedValueOnce(upstream()).mockResolvedValueOnce(upstream())
        .mockImplementationOnce(() => pending).mockImplementation(async () => upstream());
    await run(backend(settings));
    now = 79;
    await run(backend(settings));
    expect(urls(send)).toEqual([node, backup, backup]);
    now++;
    const jobs = Array.from({ length: 20 }, (_, i) => run(backend({ ...settings, uuid: String(i) })));
    await new Promise(resolve => setImmediate(resolve));
    try {
        expect(urls(send).slice(3)).toEqual([node, ...Array(19).fill(backup)]);
        await run(backend({ ...settings, KIRO_PROXY_FALLBACK_DISABLED: true }));
        expect(urls(send).at(-1)).toBe(node);
    } finally {
        release(upstream());
        await Promise.all(jobs);
    }
    await run(backend(settings));
    expect(urls(send).at(-1)).toBe(node);
});

test.each([
    { KIRO_PROXY_FALLBACK_ENABLED: false }, { KIRO_PROXY_FALLBACK_DISABLED: true },
    { KIRO_PROXY_FALLBACK_DISABLED: 'true' }, { PROXY_URL: '' }, { PROXY_URL: 'socks5://:1' },
    { PROXY_URL: 'http://bad:0' }, { PROXY_URL: 'http://bad/path' }, { PROXY_URL: 'ftp://bad' },
    { PROXY_URL: node }, { PROXY_URL: 'socks5://acct:node-secret@PROXY.invalid/' }
])('keeps the original route for disabled, invalid or equivalent settings %j', async overrides => {
    const send = jest.spyOn(axios, 'request').mockImplementation(async () => errorResponse());
    await expect(run(backend(overrides))).rejects.toMatchObject({ code: 'CONNECT_TIMEOUT' });
    expect(urls(send)).toEqual([node, node]);
    expect(kiroProxyCircuits.entries.size).toBe(0);
});

test.each([['CONNECT_TIMEOUT', 'connect'], ['DNS_ERROR', 'dns'], ['PROXY_CONNECT_ERROR', 'proxy']])(
    'uses the global URL once on verified %s with both budgets enforced', async (code, phase) => {
        const send = jest.spyOn(axios, 'request').mockImplementation(async () => errorResponse({ code, phase }));
        await expect(run(backend({ REQUEST_MAX_RETRIES: 4, KIRO_SIDECAR_CONNECT_MAX_RETRIES: 4 })))
            .rejects.toMatchObject({ code, skipErrorCount: true, shouldSwitchCredential: false, kiroSidecarPhase: phase });
        expect(urls(send)).toEqual([node, backup]);
        expect(JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls]))
            .not.toMatch(/secret|proxy\.invalid|global\.invalid|mock-only/);
    });

test.each([{ REQUEST_MAX_RETRIES: 0 }, { KIRO_SIDECAR_CONNECT_MAX_RETRIES: 0 }])(
    'respects zero retries %j', async cfg => {
        const send = jest.spyOn(axios, 'request').mockImplementation(async () => errorResponse());
        await expect(run(backend(cfg))).rejects.toMatchObject({ code: 'CONNECT_TIMEOUT' });
        expect(urls(send)).toEqual([node]);
    });

test.each([
    { beforeSend: undefined }, { beforeSend: 'true' }, { beforeSend: false }, { phase: undefined },
    { phase: 'headers' }, { phase: 'bad\nphase=connect' }, { code: 'TLS_ERROR' },
    { code: 'PROXY_CONNECT_ERROR', phase: 'proxy', beforeSend: undefined },
    { code: 'UPSTREAM_HEADERS_ERROR', phase: 'headers', beforeSend: undefined },
    { code: 'UPSTREAM_STREAM_REFUSED', phase: 'proxy' },
    { code: 'PROXY_AUTH_FAILED', phase: 'proxy', retryable: false },
    { code: 'INVALID_PROXY', phase: 'proxy', retryable: false }
])('never switches or counts failures without verified dial metadata %j', async fields => {
    const value = backend({ KIRO_PROXY_FAILURE_THRESHOLD: 1 });
    const send = jest.spyOn(axios, 'request').mockImplementation(async () => errorResponse(fields));
    await expect(run(value)).rejects.toMatchObject({ isKiroSidecarError: true });
    send.mockImplementation(async () => upstream());
    await run(value);
    expect(urls(send)).toEqual([node, node]);
    expect(JSON.stringify([logger.warn.mock.calls, logger.error.mock.calls])).not.toContain('bad');
});

test('an ambiguous local connection reset cannot replay or fall through to a later dial error', async () => {
    const send = jest.spyOn(axios, 'request').mockRejectedValueOnce(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))
        .mockResolvedValueOnce(errorResponse()).mockResolvedValueOnce(upstream());
    await expect(run(backend({ REQUEST_MAX_RETRIES: 3 }))).rejects.toMatchObject({ code: 'SIDECAR_CONNECTION_ERROR' });
    expect(urls(send)).toEqual([node]);
});

test.each([
    { KIRO_PROXY_FALLBACK_ENABLED: false }, { KIRO_PROXY_FALLBACK_DISABLED: true }, { PROXY_URL: node }
])('an unmarked proxy failure from an older relay cannot replay a possibly delivered POST %j', async settings => {
    const send = jest.spyOn(axios, 'request').mockImplementation(async () =>
        errorResponse({ code: 'PROXY_CONNECT_ERROR', phase: 'proxy', beforeSend: undefined }));
    await expect(run(backend(settings))).rejects.toMatchObject({ code: 'PROXY_CONNECT_ERROR' });
    expect(urls(send)).toEqual([node]);
});

test.each([['SIDECAR_BUSY', 'local'], ['UPSTREAM_STREAM_REFUSED', 'headers']])(
    '%s can be retried without tripping the proxy', async (code, phase) => {
        const send = jest.spyOn(axios, 'request')
            .mockResolvedValueOnce(errorResponse({ code, phase, beforeSend: undefined }))
            .mockResolvedValueOnce(upstream());
        await run(backend({ KIRO_PROXY_FAILURE_THRESHOLD: 1 }));
        expect(urls(send)).toEqual([node, node]);
    });

test('the compatible request after an explicit instructions rejection can still fail over before send', async () => {
    const value = backend({ KIRO_REQUEST_API: 'create-response', KIRO_PROXY_FAILURE_THRESHOLD: 1 });
    value.buildCodewhispererRequest = KiroApiService.prototype.buildCodewhispererRequest;
    value.axiosInstance.request = jest.fn(async () => ({ data: { configuration: { [systemFieldFeatureKey]: true } } }));
    await warmInstructionsFlag(value);
    const rejection = { error: { type: 'invalid_request', code: 'unsupported_parameter', param: 'instructions',
        message: 'systemPrompt field is not enabled for this user.' } };
    const sse = 'data: {"type":"response.output_text.delta","delta":"ok"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
    const send = jest.spyOn(axios, 'request')
        .mockResolvedValueOnce(upstream(400, Readable.from([JSON.stringify(rejection)])))
        .mockResolvedValueOnce(errorResponse()).mockResolvedValueOnce(upstream(200, Readable.from([Buffer.from(sse)])));
    await collect(value.streamApiReal('', model, { ...request(), system: 'context' }, false, 0, options));
    expect(urls(send)).toEqual([node, node, backup]);
    expect(kiroProxyCircuits.select(config).kind).toBe('global');
    expect(send.mock.calls.map(([call]) => JSON.parse(call.data).instructions)).toEqual(['context', undefined, undefined]);
});

test('only consecutive primary failures count and a genuine upstream HTTP response proves connectivity', async () => {
    const value = backend({ KIRO_PROXY_FAILURE_THRESHOLD: 2 });
    const send = jest.spyOn(axios, 'request')
        .mockResolvedValueOnce(errorResponse()).mockResolvedValueOnce(upstream())
        .mockResolvedValueOnce(upstream(502, Readable.from(['busy'])))
        .mockResolvedValueOnce(errorResponse()).mockResolvedValueOnce(upstream())
        .mockResolvedValueOnce(errorResponse()).mockResolvedValueOnce(upstream())
        .mockResolvedValueOnce(upstream());
    await run(value);
    await expect(run(value)).rejects.toMatchObject({ response: { status: 502 } });
    await run(value);
    await run(value);
    await run(backend({ uuid: 'B' }));
    expect(urls(send)).toEqual([node, backup, node, node, backup, node, backup, backup]);
});

test('an aborted request cannot trip the circuit or switch routes', async () => {
    const abort = new AbortController();
    const value = backend({ KIRO_PROXY_FAILURE_THRESHOLD: 1 });
    const send = jest.spyOn(axios, 'request').mockImplementationOnce(async () => {
        abort.abort();
        return errorResponse();
    }).mockResolvedValueOnce(upstream());
    await expect(run(value, { ...options, signal: abort.signal })).rejects.toBeDefined();
    await run(value);
    expect(urls(send)).toEqual([node, node]);
});

test.each([
    ['content', text('partial')],
    ['reasoning', frame('reasoningContentEvent', { text: 'thinking' })],
    ['toolUse', frame('toolUseEvent', { name: 'lookup', toolUseId: 'tool-1', input: '{"q":' })]
])('a reset after partial %s output never replays the request', async (type, event) => {
    const body = openStream();
    const send = jest.spyOn(axios, 'request').mockResolvedValueOnce(upstream(200, body));
    const stream = backend().streamApiReal('', model, request(), false, 0, options);
    body.push(event);
    expect((await stream.next()).value.type).toBe(type);
    body.destroy(new Error('reset'));
    await expect(stream.next()).rejects.toMatchObject({ code: 'SIDECAR_STREAM_ERROR' });
    expect(urls(send)).toEqual([node]);
});

test('a first-event timeout does not mark the proxy as failed or switch routes', async () => {
    const send = jest.spyOn(axios, 'request').mockResolvedValueOnce(upstream(200, openStream()))
        .mockResolvedValueOnce(upstream());
    const value = backend({ KIRO_PROXY_FAILURE_THRESHOLD: 1, KIRO_FIRST_EVENT_TIMEOUT_MS: 30 });
    await expect(run(value)).rejects.toMatchObject({ code: 'KIRO_STREAM_INTEGRITY' });
    await run(value);
    expect(urls(send)).toEqual([node, node]);
});

test.each([['grok-4.7', true], ['grok-4.7', false], [model, true], [model, false]])(
    '%s generation preserves model, session and account on fallback (stream=%s)', async (id, stream) => {
        const grok = id === 'grok-4.7';
        const value = backend({ KIRO_REQUEST_API: grok ? 'create-response' : 'generate-assistant-response' });
        value.buildCodewhispererRequest = KiroApiService.prototype.buildCodewhispererRequest;
        value.profileArn = 'arn:aws:codewhisperer:us-east-1:123456789012:profile/mock';
        const sse = 'data: {"type":"response.output_text.delta","delta":"answer"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
        const send = jest.spyOn(axios, 'request').mockResolvedValueOnce(errorResponse())
            .mockResolvedValueOnce(grok ? upstream(200, Readable.from([Buffer.from(sse)])) : upstream());
        const opts = Object.freeze({ ...options, kiroSession: createKiroSessionContext(request()) });
        const result = stream ? await collect(value.generateContentStream(id, request(), opts))
            : (await value.generateContent(id, request(), opts)).content;
        expect(JSON.stringify(result)).toContain('answer');
        expect(urls(send)).toEqual([node, backup]);
        const [first, second] = send.mock.calls.map(([call]) => {
            expect(call.headers.get('Authorization')).toBe('Bearer mock-only');
            expect(call.headers.get('X-Kiro-Sidecar-Token')).toBe(context.localToken);
            return JSON.parse(call.data);
        });
        expect(grok ? second.model : second.conversationState.currentMessage.userInputMessage.modelId).toBe(
            grok ? first.model : first.conversationState.currentMessage.userInputMessage.modelId);
        const session = body => grok ? body.metadata?.['kiro:conversation_id'] : body.conversationState.conversationId;
        expect(session(first)).toBe(opts.kiroSession.conversationId);
        expect(session(second)).toBe(session(first));
        expect(value.config.NODE_PROXY_URL).toBe(node);
    });
