import { EventEmitter } from 'node:events';
import http from 'http';
import axios from 'axios';
import { handleCodexOAuth } from '../src/auth/codex-oauth.js';

jest.mock('open', () => jest.fn());
jest.mock('axios', () => ({ create: jest.fn() }));
jest.mock('../src/utils/logger.js', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
}));
jest.mock('../src/services/ui-manager.js', () => ({ broadcastEvent: jest.fn() }));
jest.mock('../src/services/service-manager.js', () => ({ autoLinkProviderConfigs: jest.fn() }));
jest.mock('../src/core/config-manager.js', () => ({ CONFIG: {} }));
jest.mock('../src/utils/proxy-utils.js', () => ({ getProxyConfigForProvider: jest.fn() }));

const originalPort = process.env.CODEX_CALLBACK_PORT;
const post = jest.fn();
let server;

beforeEach(() => {
    jest.useFakeTimers();
    delete process.env.CODEX_CALLBACK_PORT;
    server = new EventEmitter();
    server.listen = jest.fn((port, ready) => ready());
    server.close = done => done();
    jest.spyOn(http, 'createServer').mockReturnValue(server);
    axios.create.mockReturnValue({ post });
    post.mockResolvedValue({ data: {} });
});

afterEach(() => {
    if (originalPort === undefined) delete process.env.CODEX_CALLBACK_PORT;
    else process.env.CODEX_CALLBACK_PORT = originalPort;
    global.codexOAuthSessions?.clear();
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.useRealTimers();
});

test.each([
    [undefined, {}, 1455],
    ['11455', {}, 11455],
    ['11455', { port: '1455' }, 1455]
])('Codex host port %s and UI options %j use redirect port %i', async (published, options, port) => {
    if (published) process.env.CODEX_CALLBACK_PORT = published;
    const result = await handleCodexOAuth({}, options);
    const uri = `http://localhost:${port}/auth/callback`;
    expect(result.success).toBe(true);
    expect(server.listen).toHaveBeenCalledWith(1455, expect.any(Function));
    expect(result.authInfo).toMatchObject({ port, redirectUri: uri });
    expect(new URL(result.authUrl).searchParams.get('redirect_uri')).toBe(uri);

    const { auth } = global.codexOAuthSessions.get(result.authInfo.sessionId);
    await auth.exchangeCodeForTokens('test-code', 'test-verifier');
    expect(new URLSearchParams(post.mock.calls[0][1]).get('redirect_uri')).toBe(uri);
});

test.each(['0', '65536', '11455/path', '-1', '1e3'])('rejects invalid port %s before listening', async port => {
    process.env.CODEX_CALLBACK_PORT = port;
    const result = await handleCodexOAuth({});
    expect(result.success).toBe(false);
    expect(server.listen).not.toHaveBeenCalled();
});
