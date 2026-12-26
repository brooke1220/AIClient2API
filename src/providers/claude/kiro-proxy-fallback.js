import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import logger from '../../utils/logger.js';
import { normalizeNodeProxyUrl } from '../../utils/node-proxy-config.js';

// Compare the actual proxy configuration, including credentials, without retaining
// addresses or credentials in the shared circuit table.
function proxyKey(value, isGlobal = false) {
    try {
        // The Sidecar accepts socks5h for the global proxy; the account field
        // retains its narrower set of supported protocols.
        const raw = isGlobal && typeof value === 'string' && /^socks5h:\/\//i.test(value.trim())
            ? value.trim() : normalizeNodeProxyUrl(value);
        if (!raw || /[^!-~]|[?#\\]/.test(raw)) return null;
        const url = new URL(raw);
        if (!url.hostname || url.port === '0' || (url.pathname && url.pathname !== '/')) return null;
        const user = decodeURIComponent(url.username);
        const password = decodeURIComponent(url.password);
        const socks = url.protocol === 'socks5:' || url.protocol === 'socks5h:';
        if (socks && (Buffer.byteLength(user) > 255 || Buffer.byteLength(password) > 255)) return null;
        return createHash('sha256').update(JSON.stringify([
            url.protocol, url.hostname.toLowerCase(), url.port || (socks ? '1080' : ''), user, password
        ])).digest('hex');
    } catch {
        // The primary still goes through the normal validation path. Never
        // reinterpret an invalid explicit proxy as permission to go direct.
        return null;
    }
}

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
    const n = typeof value === 'string' ? Number(value) : value;
    return Number.isSafeInteger(n) && n > 0 && n <= max ? n : fallback;
}

/** One circuit per node proxy, shared by Kiro accounts in this process. */
export class KiroProxyCircuits {
    constructor({ now = () => performance.now(), maxEntries = 8192 } = {}) {
        this.now = now;
        this.maxEntries = maxEntries;
        this.entries = new Map();
    }

    select(config, globalConfig = config) {
        const disabled = config.KIRO_PROXY_FALLBACK_DISABLED;
        if (globalConfig.KIRO_PROXY_FALLBACK_ENABLED !== true ||
            (disabled != null && disabled !== false && disabled !== 'false')) return null;
        const key = proxyKey(config.NODE_PROXY_URL);
        if (!key) return null;
        const backupKey = proxyKey(globalConfig.PROXY_URL, true);
        if (!backupKey || key === backupKey) return null;

        const fallback = { kind: 'global', proxyUrl: globalConfig.PROXY_URL.trim() };
        const now = this.now();
        let state = this.entries.get(key);
        if (!state) {
            if (this.entries.size >= this.maxEntries) {
                // Never evict a live probe or let two requests probe together.
                for (const [candidate, entry] of this.entries) {
                    if (!entry.probing && entry.until <= now) {
                        this.entries.delete(candidate);
                        break;
                    }
                }
                if (this.entries.size >= this.maxEntries) return null;
            }
            state = { failures: 0, until: 0, probing: false };
        }
        this.entries.delete(key);
        this.entries.set(key, state);
        if (state.probing || state.until > now) {
            logger.info(`[Kiro Proxy] route=global reason=${state.probing ? 'probe_in_progress' : 'cooldown'}`);
            return fallback;
        }

        const probe = state.until > 0;
        if (probe) {
            state.probing = true;
            logger.info('[Kiro Proxy] route=node reason=probe');
        }
        const threshold = positiveInt(globalConfig.KIRO_PROXY_FAILURE_THRESHOLD, 3);
        const cooldown = positiveInt(globalConfig.KIRO_PROXY_COOLDOWN_MS, 30000, 2147483647);
        let settled = false;
        const finish = outcome => {
            if (settled) return false;
            settled = true;
            // A late result from before a trip cannot reopen or close a newer circuit.
            if (this.entries.get(key) !== state) return true;
            state.probing = false;
            if (outcome === 'connected') {
                state.failures = 0;
                state.until = 0;
                if (probe) logger.info('[Kiro Proxy] route=node reason=recovered');
            } else if (outcome === 'failed') {
                state.failures++;
                if (probe || state.failures >= threshold) {
                    this.entries.set(key, { failures: 0, until: this.now() + cooldown, probing: false });
                    logger.warn(`[Kiro Proxy] state=cooldown reason=${probe ? 'probe_failed' : 'threshold'} cooldownMs=${cooldown}`);
                }
            }
            return true;
        };
        return { kind: probe ? 'probe' : 'node', proxyUrl: config.NODE_PROXY_URL.trim(), fallback, finish };
    }
}

export const kiroProxyCircuits = new KiroProxyCircuits();
