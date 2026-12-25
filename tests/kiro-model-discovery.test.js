import { jest } from '@jest/globals';
jest.mock('open', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
import { service, tick, collect, model, request } from './helpers/kiro-safety-fixtures.js';
import { KiroModelCache, kiroModelCapabilityScope } from '../src/providers/claude/kiro-model-cache.js';
import * as serviceManager from '../src/services/service-manager.js';

describe('opt-in, isolated model capability discovery', () => {
    afterEach(() => jest.restoreAllMocks());
    test('discovery is disabled by default and does not contact upstream', async () => {
        const backend = service(); backend.axiosInstance = { request: jest.fn() };
        expect((await backend.listModels()).models.length).toBeGreaterThan(0); expect(backend.axiosInstance.request).not.toHaveBeenCalled();
    });
    test('TTL caching deduplicates concurrent reads, keeps metadata, and does not expose mutable cache state', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true });
        backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'new-model', tokenLimits: { maxInputTokens: 1000, maxOutputTokens: 100 } }] } })) };
        const [first, second] = await Promise.all([backend.listModels(), backend.listModels()]);
        expect(backend.axiosInstance.request).toHaveBeenCalledTimes(1); expect(second.models[0].name).toBe('new-model');
        first.models[0].name = 'mutated'; expect((await backend.listModels()).models[0].name).toBe('new-model');
    });
    test.each([
        ['create-response', 'AI_EDITOR'], ['generate-assistant-response', 'KIRO_CLI']
    ])('uses the control-plane RPC and matching origin for %s', async (api, origin) => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true, KIRO_REQUEST_API: api });
        backend.profileArn = 'arn:aws:codewhisperer:us-east-1:123:profile/test';
        backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'schema-model' }] } })) };
        await backend.listModels();
        const [request] = backend.axiosInstance.request.mock.calls[0];
        expect(request.method).toBe('post');
        expect(request.url).toBe('https://management.us-east-1.kiro.dev/');
        expect(request.data).toEqual({ origin, maxResults: 50, profileArn: backend.profileArn });
        expect(request.maxRedirects).toBe(0);
        expect(request.headers).toMatchObject({
            Authorization: 'Bearer mock-only',
            'Content-Type': 'application/x-amz-json-1.0',
            'x-amz-target': 'KiroControlPlaneBearerService.ListAvailableModels'
        });
    });
    test('keeps configured REST list endpoints on GET and separates their pagination from RPC', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true, KIRO_MODELS_URL: 'https://example.invalid/models?custom=1' });
        backend.accessToken = 'ksk_mock';
        backend.axiosInstance = { request: jest.fn()
            .mockResolvedValueOnce({ data: { models: [{ modelId: 'a' }], nextToken: 'page2' } })
            .mockResolvedValueOnce({ data: { models: [{ modelId: 'b' }] } }) };
        expect((await backend.listModels()).models.map(item => item.name)).toEqual(['a', 'b']);
        const [second] = backend.axiosInstance.request.mock.calls[1];
        expect(second).toMatchObject({ method: 'get', headers: { tokentype: 'API_KEY', 'x-amz-target': null } });
        expect(second.data).toBeUndefined();
        expect(Object.fromEntries(new URL(second.url).searchParams)).toEqual({
            custom: '1', origin: 'AI_EDITOR', maxResults: '50', nextToken: 'page2'
        });
    });
    test('keeps the configured management path and isolates capabilities by origin', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true, KIRO_CONTROL_PLANE_URL: 'https://mock.invalid/management/' });
        backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'x' }] } })) };
        await backend.listModels();
        backend.config.KIRO_REQUEST_API = 'create-response';
        await backend.listModels();
        expect(backend.axiosInstance.request.mock.calls.map(([config]) => [config.url, config.data.origin])).toEqual([
            ['https://mock.invalid/management/', 'KIRO_CLI'], ['https://mock.invalid/management/', 'AI_EDITOR']
        ]);
    });
    test.each(['accessToken', 'region', 'profileArn'])('changed %s cannot reuse another identity cache entry', async key => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true }); backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'x' }] } })) };
        await backend.listModels();
        backend[key] = key === 'region' ? 'eu-west-1' : 'changed';
        await backend.listModels();
        expect(backend.axiosInstance.request).toHaveBeenCalledTimes(2);
    });
    test('does not build a management URL for an invalid region', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true });
        backend.region = 'invalid/region';
        backend.axiosInstance = { request: jest.fn() };
        expect((await backend.listModels()).models.map(item => item.name)).toContain('grok-4.7');
        expect(backend.axiosInstance.request).not.toHaveBeenCalled();
    });
    test('pagination loops fail safely to the configured list without changing account health', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true }); backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'x' }], nextToken: 'same' } })) };
        const result = await backend.listModels(); expect(result.models[0].name).not.toBe('x'); expect(backend.axiosInstance.request).toHaveBeenCalledTimes(2);
    });
    test('a canceled metadata caller does not cancel a concurrent shared read', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true }); let resolve;
        backend.axiosInstance = { request: jest.fn(() => new Promise(done => { resolve = done; })) };
        const controller = new AbortController(); const first = backend.listModels({ signal: controller.signal }); const second = backend.listModels();
        await tick(); controller.abort(); await expect(first).rejects.toBe(controller.signal.reason);
        resolve({ data: { models: [{ modelId: 'x' }] } }); expect((await second).models[0].name).toBe('x');
        expect(backend.axiosInstance.request).toHaveBeenCalledTimes(1);
    });
    test('discovery cannot advertise an explicitly excluded model', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true, notSupportedModels: ['blocked'] });
        backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'blocked' }, { modelId: 'allowed' }] } })) };
        expect((await backend.listModels()).models.map(item => item.name)).toEqual(['allowed']);
    });
    test('model discovery exposes only model metadata, not arbitrary upstream fields', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true });
        backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: 'x', description: 'model', upstream_secret: 'do not expose' }] } })) };
        const discovered = await backend.listModels();
        expect(discovered.models[0].description).toBe('model'); expect(discovered.models[0].upstream_secret).toBeUndefined();
    });
    test('invalid discovery configuration falls back without failing generation', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true, KIRO_MODELS_URL: 'http://[invalid' });
        expect((await backend.listModels()).models.length).toBeGreaterThan(0);
    });
    test('a discovered output limit rejects an oversized max_tokens before generation', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true }); backend.axiosInstance = { request: jest.fn(async () => ({ data: { models: [{ modelId: model, tokenLimits: { maxOutputTokens: 10 } }] } })) };
        await expect(collect(backend.generateContentStream(model, { ...request(), max_tokens: 11 }))).rejects.toMatchObject({ status: 400, skipErrorCount: true });
        expect(backend._requestWithBuilderEndpointRouting).not.toHaveBeenCalled();
    });
    test('pagination keeps the authentication captured by its cache key', async () => {
        const backend = service([], { KIRO_DYNAMIC_MODELS: true });
        backend.profileArn = 'original-profile';
        backend.authMethod = 'enterprise';
        backend.axiosInstance = { request: jest.fn(async config => {
            if (!config.data.nextToken) {
                backend.accessToken = 'rotated';
                backend.profileArn = 'new-profile';
                backend.authMethod = 'social';
                return { data: { models: [{ modelId: 'a' }], nextToken: 'next' } };
            }
            return { data: { models: [{ modelId: 'b' }] } };
        }) };
        await backend.listModels();
        expect(backend.axiosInstance.request.mock.calls.map(([config]) => config.headers.Authorization)).toEqual(['Bearer mock-only', 'Bearer mock-only']);
        expect(backend.axiosInstance.request.mock.calls.map(([config]) => config.data.nextToken)).toEqual([undefined, 'next']);
        expect(backend.axiosInstance.request.mock.calls[1][0]).toMatchObject({
            data: { profileArn: 'original-profile' }, headers: { tokentype: 'EXTERNAL_IDP' }
        });
    });
    test('an in-flight discovery publishes its original configuration scope after a configuration edit', async () => {
        const manager = { updateKiroModelCapabilities: jest.fn() };
        jest.spyOn(serviceManager, 'getProviderPoolManager').mockReturnValue(manager);
        const backend = service([], { KIRO_DYNAMIC_MODELS: true, KIRO_OAUTH_CREDS_FILE_PATH: '/mock/old.json' });
        backend.uuid = 'account-a';
        const originalScope = kiroModelCapabilityScope(backend.config);
        let release;
        backend.axiosInstance = { request: jest.fn(() => new Promise(resolve => { release = resolve; })) };
        const pending = backend.listModels();
        await tick();
        backend.config.KIRO_OAUTH_CREDS_FILE_PATH = '/mock/new.json';
        release({ data: { models: [{ modelId: 'old-model' }] } });
        await pending;
        expect(manager.updateKiroModelCapabilities).toHaveBeenCalledWith(
            'claude-kiro-oauth', 'account-a', ['old-model'], 300000, originalScope);
        expect(originalScope).not.toBe(kiroModelCapabilityScope(backend.config));
    });
    test('metadata caches have a bounded entry count and expired entries refresh', async () => {
        const cache = new KiroModelCache(2); const loader = jest.fn(async () => ({ models: [] }));
        for (const key of ['a', 'b', 'c']) await cache.get(key, loader, {}, 0);
        expect(cache.entries.size).toBe(2); await cache.get('c', loader, {}, 0); expect(loader).toHaveBeenCalledTimes(4);
    });
});
