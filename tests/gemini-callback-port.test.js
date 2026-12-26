import { EventEmitter } from 'node:events';
import http from 'http';
import { handleGeminiCliOAuth, handleGeminiAntigravityOAuth } from '../src/auth/gemini-oauth.js';
import { handleManualOAuthCallback } from '../src/ui-modules/oauth-api.js';

jest.mock('../src/utils/logger.js', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
}));
jest.mock('../src/services/ui-manager.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ autoLinkProviderConfigs: jest.fn() }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));
jest.mock('../src/utils/proxy-utils.js', () => ({ getGoogleAuthProxyConfig: jest.fn() }));
jest.mock('../src/auth/oauth-handlers.js', () => ({}));
jest.mock('../src/utils/common.js', () => ({ getRequestBody: async req => req.body }));

const initialPort = process.env.GEMINI_CALLBACK_PORT;
let server;

beforeEach(() => {
    delete process.env.GEMINI_CALLBACK_PORT;
    jest.useFakeTimers();
    server = new EventEmitter();
    server.listen = jest.fn((port, host, ready) => ready());
    server.close = done => done();
    jest.spyOn(http, 'createServer').mockReturnValue(server);
});

afterEach(() => {
    if (initialPort === undefined) delete process.env.GEMINI_CALLBACK_PORT;
    else process.env.GEMINI_CALLBACK_PORT = initialPort;
    jest.restoreAllMocks();
    jest.useRealTimers();
});

test.each([
    [undefined, {}, 8085, 8085],
    [undefined, { port: '28085' }, 28085, 28085],
    ['18085', {}, 18085, 8085],
    ['18085', { port: '28085' }, 28085, 8085]
])('Gemini mapping %s with UI options %j redirects to %i and listens on %i',
    async (published, options, external, internal) => {
        if (published) process.env.GEMINI_CALLBACK_PORT = published;
        const { authUrl, authInfo } = await handleGeminiCliOAuth({}, options);
        const uri = `http://localhost:${external}`;
        expect(new URL(authUrl).searchParams.get('redirect_uri')).toBe(uri);
        expect(authInfo.port).toBe(external);
        expect(authInfo.redirectUri).toBe(uri);
        expect(server.listen).toHaveBeenCalledWith(internal, '0.0.0.0', expect.any(Function));
    });

test('Gemini mapping leaves Antigravity on 8086', async () => {
    process.env.GEMINI_CALLBACK_PORT = '18085';
    const { authUrl } = await handleGeminiAntigravityOAuth({});
    expect(new URL(authUrl).searchParams.get('redirect_uri')).toBe('http://localhost:8086');
    expect(server.listen).toHaveBeenCalledWith(8086, '0.0.0.0', expect.any(Function));
});

test.each(['0', '65536', '18085/path'])('rejects invalid Gemini port %s', async port => {
    process.env.GEMINI_CALLBACK_PORT = port;
    await expect(handleGeminiCliOAuth({})).rejects.toThrow();
    expect(server.listen).not.toHaveBeenCalled();
});

test('invalid UI override cannot replace the configured Gemini callback port', async () => {
    process.env.GEMINI_CALLBACK_PORT = '18085';
    await expect(handleGeminiCliOAuth({}, { port: '18085/path' })).rejects.toThrow();
    expect(server.listen).not.toHaveBeenCalled();
});

test('manual Gemini callback uses the internal listener in Docker', async () => {
    process.env.GEMINI_CALLBACK_PORT = '18085';
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true });
    const body = { provider: 'gemini-cli-oauth', callbackUrl: 'http://localhost:18085/?code=sample' };
    await handleManualOAuthCallback({ body }, { writeHead: jest.fn(), end: jest.fn() });
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8085/?code=sample');
});
