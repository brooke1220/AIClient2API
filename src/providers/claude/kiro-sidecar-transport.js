import axios from 'axios';
import { getKiroSidecar } from '../../utils/kiro-sidecar.js';
import { isTLSSidecarEnabledForProvider, resolveProxyUrlForProvider } from '../../utils/proxy-utils.js';
import { getTLSSidecar } from '../../utils/tls-sidecar.js';
import { getNormalizedErrorResponseText, isRetryableNetworkError } from '../../utils/common.js';

const SIDECAR_PHASES = new Set(['local', 'auth', 'proxy', 'dns', 'connect', 'tls', 'headers', 'response']);
const PROXY_DIAL_PHASE = { CONNECT_TIMEOUT: 'connect', PROXY_CONNECT_ERROR: 'proxy', DNS_ERROR: 'dns' };

export function markKiroSidecarError(error, code = 'SIDECAR_TRANSPORT_ERROR', retryable = false) {
    error.isKiroSidecarError = true;
    error.skipErrorCount = true;
    error.shouldSwitchCredential = false;
    error.isRetryableUpstreamResponseFailure = false;
    error.retryable = retryable;
    error.code = code;
    return error;
}

/** Pin both hops once, so retries never silently change the outbound transport. */
export function selectKiroSidecarTransport(config, sidecar = getKiroSidecar()) {
    if (!config.KIRO_SIDECAR_ENABLED || !sidecar.isReady()) return { kind: 'default' };
    const context = sidecar.getTransportContext();
    if (!context) return { kind: 'default' };
    const tlsSidecar = isTLSSidecarEnabledForProvider(config, config.MODEL_PROVIDER || 'claude-kiro-oauth')
        && getTLSSidecar().supportsKiroRelay();
    return tlsSidecar ? Object.freeze({ ...context, tlsSidecar: true }) : context;
}

/** Match Axios's flattening of common, method-level and top-level headers. */
function outboundHeaders(instance, routed) {
    const merged = axios.mergeConfig(instance?.defaults || {}, routed);
    const headers = { ...merged.headers };
    const method = (routed.method || 'post').toLowerCase();
    const defaults = axios.AxiosHeaders.concat(headers.common, headers[method]);
    for (const key of ['common', 'delete', 'get', 'head', 'post', 'put', 'patch', 'options']) delete headers[key];
    return axios.AxiosHeaders.concat(defaults, headers);
}

function prepareRequest(instance, routed, config, context, route) {
    const headers = outboundHeaders(instance, routed);
    const proxy = route?.proxyUrl ?? resolveProxyUrlForProvider(config, config.MODEL_PROVIDER || 'claude-kiro-oauth', { forSidecar: 'kiro' });
    const data = Buffer.isBuffer(routed.data) ? routed.data
        : Buffer.from((typeof routed.data === 'string' ? routed.data : JSON.stringify(routed.data)) ?? '');
    const limit = Number(config.KIRO_MAX_PAYLOAD_BYTES) > 0 ? Number(config.KIRO_MAX_PAYLOAD_BYTES) : 10 * 1024 * 1024;
    if (data.length > limit) {
        const error = markKiroSidecarError(new Error('Final Kiro request exceeds the payload limit'), 'REQUEST_TOO_LARGE');
        error.status = 413;
        throw error;
    }
    const connectionHeaders = String(headers.get('connection') || '').split(',').map(name => name.trim()).filter(Boolean);
    for (const name of [...connectionHeaders, 'host', 'content-length', 'connection', 'transfer-encoding', 'keep-alive', 'upgrade',
        'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'x-target-url', 'x-proxy-url',
        'x-kiro-sidecar-token', 'x-kiro-protocol-version', 'x-kiro-use-tls-sidecar']) headers.delete(name);
    headers.setContentType('application/json', false);
    headers.set('X-Kiro-Sidecar-Token', context.localToken);
    headers.set('X-Kiro-Protocol-Version', '1');
    headers.set('X-Target-Url', routed.url);
    if (proxy) headers.set('X-Proxy-Url', proxy);
    if (context.tlsSidecar) headers.set('X-Kiro-Use-TLS-Sidecar', '1');
    return { headers, data };
}

export async function requestViaKiroSidecar(instance, routed, config, context, route) {
    context ||= getKiroSidecar().getTransportContext();
    if (!context?.baseUrl || !context.localToken) {
        throw markKiroSidecarError(new Error('Kiro sidecar instance is unavailable'), 'SIDECAR_UNAVAILABLE', true);
    }
    let prepared;
    try { prepared = prepareRequest(instance, routed, config, context, route); }
    catch (error) {
        if (error.isKiroSidecarError) throw error;
        throw markKiroSidecarError(new Error('Invalid Kiro sidecar request configuration'), 'SIDECAR_REQUEST_ERROR');
    }

    let response;
    try {
        response = await axios.request({
            method: 'post', url: `${context.baseUrl}/stream`, baseURL: undefined,
            ...prepared, responseType: 'stream', timeout: 0, signal: routed.signal,
            httpAgent: context.agent, httpsAgent: undefined, proxy: false, maxRedirects: 0,
            validateStatus: () => true, decompress: instance?.defaults?.decompress ?? true,
        });
    } catch (error) {
        throw markKiroSidecarError(error, 'SIDECAR_CONNECTION_ERROR', isRetryableNetworkError(error));
    }
    const source = response.headers['x-kiro-response-source'];
    const version = response.headers['x-kiro-protocol-version'];
    if (version !== '1' || !['sidecar', 'upstream'].includes(source)) {
        response.data.destroy();
        throw markKiroSidecarError(new Error('Invalid Kiro sidecar response protocol'), 'SIDECAR_PROTOCOL_ERROR');
    }
    if (source === 'sidecar') {
        let detail;
        try {
            const raw = await getNormalizedErrorResponseText({ response }, {
                signal: routed.signal, rawBody: true, maxBytes: 64 * 1024, timeoutMs: 3000,
            });
            detail = JSON.parse(raw);
        } catch (error) {
            routed.signal?.throwIfAborted();
            throw markKiroSidecarError(new Error('Invalid Kiro sidecar error body'), 'SIDECAR_PROTOCOL_ERROR');
        }
        const valid = response.status >= 400 && detail?.source === 'sidecar'
            && typeof detail.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(detail.code) && typeof detail.retryable === 'boolean';
        const error = new Error(valid ? `Kiro sidecar ${detail.code}` : 'Invalid Kiro sidecar error body');
        error.response = response;
        if (valid && SIDECAR_PHASES.has(detail.phase)) {
            error.kiroSidecarPhase = detail.phase;
            // A timeout or an old relay's proxy error alone is not proof that
            // the upstream has not already received the generation request.
            error.kiroBeforeSend = response.status === 502 && detail.beforeSend === true
                && detail.retryable && PROXY_DIAL_PHASE[detail.code] === detail.phase;
        }
        // Report only the scheme used by this attempt, never the URL or credentials.
        const proxy = prepared.headers.get('X-Proxy-Url');
        error.kiroProxyType = proxy ? /^(https?|socks(?:4a?|5h?)?):/i.exec(proxy)?.[1].toLowerCase() ?? 'other' : 'none';
        throw markKiroSidecarError(error, valid ? detail.code : 'SIDECAR_PROTOCOL_ERROR', valid && detail.retryable);
    }
    // A genuine upstream HTTP error also proves that the proxy connected.
    if (!routed.signal?.aborted) route?.finish?.('connected');
    delete response.headers['x-kiro-response-source'];
    delete response.headers['x-kiro-protocol-version'];
    if (response.status < 200 || response.status >= 300) {
        throw new axios.AxiosError(`Request failed with status code ${response.status}`, 'ERR_BAD_RESPONSE',
            response.config, response.request, response);
    }
    response.data.on('error', error => {
        // destroy(signal.reason) re-emits the application's own deadline error.
        // Do not turn it into a retryable Sidecar failure.
        if (routed.signal?.aborted && error === routed.signal.reason) return;
        markKiroSidecarError(error, 'SIDECAR_STREAM_ERROR', true);
        if (!response.data.destroyed) response.data.destroy(error);
    });
    return response;
}
