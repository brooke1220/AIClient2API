import { createHash } from 'node:crypto';
import { v5 as uuidv5 } from 'uuid';
const digest = value => createHash('sha256').update(value).digest('hex');
const isSessionId = value => typeof value === 'string' && value.length <= 1024 && value.trim().length > 0;
const sessionKey = (scope, id) => digest(JSON.stringify([scope, id]));
const SPEC_MODES = new Set(['spec', 'quick-spec', 'bug-fix']);

/** Session identifiers are always hashed with the authenticated downstream scope. */
export function createKiroSessionContext(body = {}, scope = 'standalone') {
    const { metadata } = body;
    let user = metadata?.user_id;
    if (typeof user === 'string' && user.length < 4096) {
        try { user = JSON.parse(user); } catch { /* Claude Code also sends user_…_session_UUID */ }
    }
    let session = metadata?.session_id || user?.session_id || body.session_id || body.conversation_id;
    if (!session && typeof user === 'string') session = user.match(/(?:^|_)session_([a-zA-Z0-9-]{8,128})(?:$|_)/)?.[1];
    if (!isSessionId(session)) session = null;
    if (!session) {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const contents = Array.isArray(body.contents) ? body.contents : [];
        const input = Array.isArray(body.input) ? body.input : [];
        const first = messages.find(item => item?.role === 'user') || contents.find(item => item?.role === 'user')
            || (Array.isArray(body.input) ? body.input.find(item => item?.role === 'user') : body.input);
        if (!first) return null;
        const systemMessages = [...messages, ...input].filter(item => ['system', 'developer'].includes(item?.role || item?.type));
        const system = body.system || body.instructions || body.systemInstruction || body.system_instruction || systemMessages;
        session = JSON.stringify([system, first]);
    }
    const key = sessionKey(scope, session);
    const conversationId = uuidv5(key, uuidv5.URL);
    const root = metadata?.['kiro:root_conversation_id'];
    const continuation = metadata?.['kiro:agent_continuation_id'];
    const mode = metadata?.['kiro:mode_identifier'];
    const result = { key, conversationId };
    if (isSessionId(root)) result.rootConversationId = uuidv5(sessionKey(scope, root), uuidv5.URL);
    if (isSessionId(continuation)) result.agentContinuationId = uuidv5(continuation, conversationId);
    if (mode === 'vibe' || SPEC_MODES.has(mode)) result.modeIdentifier = mode;
    if (SPEC_MODES.has(mode) || metadata?.['kiro:agent_task_type'] === 'spectask') result.agentTaskType = 'spectask';
    return result;
}

export function kiroClientScope(req, authConfig = {}) {
    const headers = req?.headers || {};
    const url = new URL(req?.url || '/', 'http://localhost');
    // The auth layer has already accepted the request. Never persist raw keys.
    const bearer = typeof headers.authorization === 'string' ? headers.authorization.replace(/^Bearer\s+/i, '') : '';
    const candidates = [bearer, headers['x-api-key'], headers['x-goog-api-key'], url.searchParams.get('key')].filter(Boolean);
    const authenticated = authConfig.potluckApiKey || candidates.find(key => key === authConfig.REQUIRED_API_KEY);
    return digest(String(authenticated || candidates[0] || 'anonymous'));
}

/** Bounded, expiring bindings. Values are retained account-state objects, not rotating UUIDs. */
export class KiroSessionAffinity {
    constructor({ maxEntries = 8192, ttlMs = 60 * 60 * 1000 } = {}) {
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        this.entries = new Map();
    }
    get(key, now = Date.now()) {
        const entry = this.entries.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= now) { this.entries.delete(key); return null; }
        return entry.state;
    }
    bind(key, state, now = Date.now()) {
        if (!key || !state) return;
        this.entries.delete(key);
        this.entries.set(key, { state, expiresAt: now + this.ttlMs });
        while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    }
}
