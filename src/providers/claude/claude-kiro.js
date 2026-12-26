import { buildCreateResponseReasoningItems, buildKiroCreateResponseBody, isCreateResponseInstructionsDisabled,
    KiroCreateResponseStream, placeCreateResponseInstructionsInInput } from './kiro-create-response.js';
import { KiroModelCache, kiroModelCapabilityScope } from './kiro-model-cache.js';
import { parseKiroModelCapabilities } from './kiro-model-capabilities.js';
import { readKiroTokenUsage, readKiroMetering, readKiroRefusalDetails, isKiroReasoningExtraction, kiroRefusalLogCategory } from './kiro-response-metadata.js';
import { applyKiroErrorPolicy, kiroErrorReason, kiroThrottleLogDetail } from './kiro-error-policy.js';
import { normalizeKiroImages } from './kiro-images.js';
import { createKiroSessionContext } from './kiro-session.js';
import { kiroAccountBudget, kiroBudgetKey } from './kiro-account-budget.js';
import { kiroProxyCircuits } from './kiro-proxy-fallback.js';
import { createKiroRequestTrace, logKiroToolTrace } from './kiro-request-trace.js';
import { appendKiroPromptAdditions, flattenKiroSystemPrompt, getKiroIdentityPrompt, prepareKiroToolDescription, shouldUseKiroThinkingPrompt } from './kiro-prompt-policy.js';
import { KiroTruncationRecovery } from './kiro-truncation-recovery.js';
import { convertKiroUserContent, getKiroHistoryImageMessageWindow, getKiroImagePayloadStats } from './kiro-message-content.js';
import { buildKiroInferenceConfig, guardKiroPayload, inlineOrphanToolResults, reconcileKiroToolResults, validateKiroGenerationRequest } from './kiro-request-guards.js';
import { decodeKiroFrames, getKiroMetadataStopReason, kiroIntegrityError } from './kiro-event-stream.js';
import { KiroFrameBuffer } from './kiro-frame-buffer.js';
import { KiroToolAssembler } from './kiro-tool-assembler.js';
import { KiroToolStream, resolveKiroToolStreamMode } from './kiro-tool-stream.js';
import { captureKiroCacheSources } from './kiro-cache-profile.js';
import { kiroCacheMode, prepareKiroCacheAttempt } from './kiro-cache-meter.js';
import { copyKiroUsageDetails, resolveKiroCacheUsage } from './kiro-cache-usage.js';
import { KiroBracketToolParser } from './kiro-bracket-tools.js';
import { getKiroRemainingCredits, KIRO_CREDIT_EPSILON } from './kiro-usage-credits.js';
import { KIRO_MODEL_MAPPING, kiroUpstreamModelId } from './kiro-model-mapping.js';
import { markKiroSidecarError, requestViaKiroSidecar, selectKiroSidecarTransport } from './kiro-sidecar-transport.js';
import { atomicWriteFile } from '../../utils/file-lock.js';
import axios from 'axios';
import logger from '../../utils/logger.js';
import { v4 as uuidv4 } from 'uuid';
import { promises as fs, readFileSync } from 'node:fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import * as http from 'http';
import * as https from 'https';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { estimateInputTokensAsync as estimateInputTokensAsyncUtil, countTextsTokensAsync as countTextsTokensAsyncUtil } from '../../utils/token-counter.js';
import { getProviderModels } from '../provider-models.js';
import { 
    countTextTokens as countTextTokensUtil, 
    estimateInputTokens as estimateInputTokensUtil, 
    countTokensAnthropic as countTokensUtil,
    processContent as processContentUtil,
    getContentText as getContentTextUtil
} from '../../utils/token-utils.js';
import { configureAxiosProxy, configureTLSSidecar, isTLSSidecarEnabledForProvider, resolveProxyUrlForProvider } from '../../utils/proxy-utils.js';
import { isRetryableNetworkError, MODEL_PROVIDER, formatExpiryLog, getNormalizedErrorResponseText, buildHttpErrorReason, normalizeProviderErrorMessage, createEmptyUpstreamResponseError } from '../../utils/common.js';
import { getProviderPoolManager } from '../../services/service-manager.js';
import { getKiroRefreshAheadMs, kiroCredentialFingerprint, kiroRefreshError, waitForKiroRefresh } from '../kiro-credential-refresh.js';
import { buildKiroAdditionalModelRequestFields, resolveKiroRequestedEffort } from './kiro-effort.js';
import {
    extractRegionFromKiroProfileArn,
    resolveKiroRequestProfileArn,
    resolveKiroTokenTypeHeader,
    shouldDiscoverKiroProfile,
    shouldRouteBuilderToCodeWhisperer
} from './kiro-profile.js';

const KIRO_THINKING = {
    MIN_BUDGET_TOKENS: 1024,
    MAX_BUDGET_TOKENS: 24576,
    DEFAULT_BUDGET_TOKENS: 20000,
    START_TAG: '<thinking>',
    END_TAG: '</thinking>',
    MODE_TAG: '<thinking_mode>',
    MAX_LEN_TAG: '<max_thinking_length>',
    EFFORT_TAG: '<thinking_effort>',
};

const KIRO_VERSION = '3.5.0';
const FEATURE_CONFIG_CLIENT_VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
// The Kiro Runtime experiment response indexes flags by a salted SHA-256 key.
const SYSTEM_FIELD_FEATURE_KEY = crypto.createHash('sha256')
    .update('kiro-feature-config-key-salt-3e9b1d7a').update('system_field_injection').digest('hex');
const FEATURE_CONFIG_TTL_MS = 15 * 60 * 1000;
const FEATURE_CONFIG_REFRESH_AHEAD_MS = 60 * 1000;
const FEATURE_CONFIG_BACKOFF_MS = 60 * 1000;
const FEATURE_CONFIG_TIMEOUT_MS = 5000;

const KIRO_CONSTANTS = {
    REFRESH_URL: 'https://prod.{{region}}.auth.desktop.kiro.dev/refreshToken',
    REFRESH_IDC_URL: 'https://oidc.{{region}}.amazonaws.com/token',
    BASE_URL: 'https://q.{{region}}.amazonaws.com/',
    BASE_RUNTIME_URL: 'https://q.{{region}}.amazonaws.com/',
    CONTROL_PLANE_BASE_URL: 'https://management.{{region}}.kiro.dev/',
    CODEWHISPERER_BASE_URL: 'https://codewhisperer.{{region}}.amazonaws.com/',
    // 兼容旧路径回退
    LIST_PROFILES_URL: 'https://codewhisperer.{{region}}.amazonaws.com/ListAvailableProfiles',
    DEFAULT_MODEL_NAME: 'claude-sonnet-4-5',
    AXIOS_TIMEOUT: 120000, // 2 minutes timeout for normal requests
    TOKEN_REFRESH_TIMEOUT: 15000, // 15 seconds timeout for token refresh (shorter to avoid blocking)
    LIST_PROFILES_TIMEOUT: 10000, // 凭证装载期同步 await，不能久等
    KIRO_VERSION,
    USER_AGENT: `aws-sdk-rust/1.6.0 ua/2.1 api/codewhispererruntime/0.1.19636 os/linux lang/rust/1.94.1 md/appVersion-${KIRO_VERSION} app/KiroCLI`,
    X_AMZ_USER_AGENT: 'aws-sdk-rust/1.6.0 ua/2.1 api/codewhispererruntime/0.1.19636 os/linux lang/rust/1.94.1 m/F app/KiroCLI',
    CONTROL_PLANE_USER_AGENT: `aws-sdk-rust/1.6.0 ua/2.1 api/kirocontrolplanebearer/0.1.0 os/linux lang/rust/1.94.1 md/appVersion-${KIRO_VERSION} app/KiroCLI`,
    CONTROL_PLANE_X_AMZ_USER_AGENT: 'aws-sdk-rust/1.6.0 ua/2.1 api/kirocontrolplanebearer/0.1.0 os/linux lang/rust/1.94.1 m/F app/KiroCLI',
    CONTENT_TYPE_JSON: 'application/json',
    CONTENT_TYPE_AMZ_JSON: 'application/x-amz-json-1.0',
    ACCEPT_JSON: 'application/json',
    ACCEPT_ANY: '*/*',
    ACCEPT_EVENT_STREAM: 'application/vnd.amazon.eventstream',
    TARGET_GENERATE_ASSISTANT_RESPONSE: 'AmazonCodeWhispererStreamingService.GenerateAssistantResponse',
    TARGET_GET_PROFILE: 'AmazonCodeWhispererService.GetProfile',
    TARGET_LIST_AVAILABLE_PROFILES: 'AmazonCodeWhispererService.ListAvailableProfiles',
    TARGET_GET_USAGE_LIMITS: 'AmazonCodeWhispererService.GetUsageLimits',
    TARGET_LIST_AVAILABLE_MODELS: 'KiroControlPlaneBearerService.ListAvailableModels',
    AUTH_METHOD_SOCIAL: 'social',
    CHAT_TRIGGER_TYPE_MANUAL: 'MANUAL',
    ORIGIN_AI_EDITOR: 'AI_EDITOR',
    ORIGIN_KIRO_CLI: 'KIRO_CLI',
    TOTAL_CONTEXT_TOKENS: 200000, // Claude Sonnet 4.5 actual context is 200K
};

// Node's global agent drops idle sockets after 5s, shorter than a typical tool
// run between agent turns, so each turn paid a new TCP+TLS handshake. The
// timeout only reclaims idle sockets; it never cuts an active stream.
export const KIRO_HTTPS_AGENT = new https.Agent({ keepAlive: true, timeout: 30000, scheduling: 'lifo' });

const KIRO_MAX_TOOL_NAME_LENGTH = 64;
let kiroThrottleQueue = Promise.resolve();
let kiroLastRequestStartedAt = 0;

function shortenKiroToolName(name) {
    const rawName = String(name || '');
    if (rawName.length <= KIRO_MAX_TOOL_NAME_LENGTH) {
        return rawName;
    }

    const hash = crypto.createHash('sha256').update(rawName).digest('hex').slice(0, 12);
    const prefixLength = KIRO_MAX_TOOL_NAME_LENGTH - hash.length - 1;
    return `${rawName.slice(0, prefixLength)}_${hash}`;
}

// Kiro/CodeWhisperer 的 generateAssistantResponse 在 tools 列表为空时会报 API 错误，
// 因此客户端没有提供任何可用工具时，注入这个占位工具来满足 API 要求。
// 描述里明确禁止调用它：否则模型（尤其被 agentic system prompt 引导时）会先说一句
// "我来读取文件…" 的开场白再去调用这个空操作工具，导致本轮在没有实质内容的情况下结束。
const KIRO_PLACEHOLDER_TOOL_NAME = 'no_tool_available';

// 判断一个 Anthropic 消息是否"实质为空"：没有非空文本，也没有工具调用/工具结果/图片/思考内容。
// 这类空轮次通常是客户端的占位或流式残留，塞进 Kiro 历史里既会撑大请求体、又可能触发 400，
// 之前的做法是填充 "Continue"，反而污染了上下文。
function isMeaningfulContentPart(part) {
    if (!part || typeof part !== 'object') return false;
    if (part.type === 'text') {
        return typeof part.text === 'string' && part.text.trim() !== '';
    }
    // tool_use / tool_result / image / thinking / redacted_thinking 及其它未知类型都视为有意义，避免误删数据
    return true;
}

function isEmptyAnthropicMessage(message) {
    if (!message) return true;
    const content = message.content;
    if (content == null) return true;
    if (typeof content === 'string') return content.trim() === '';
    if (Array.isArray(content)) {
        return content.length === 0 || !content.some(isMeaningfulContentPart);
    }
    return false;
}

function buildKiroPlaceholderTool() {
    return {
        toolSpecification: {
            name: KIRO_PLACEHOLDER_TOOL_NAME,
            description: 'Internal no-op placeholder. Never call this tool (or any tool) in this turn. Do not announce or promise actions such as reading files or running commands. Instead, write your full and complete answer directly as natural-language text in this single reply, based on the information already available to you.',
            inputSchema: {
                json: {
                    type: "object",
                    properties: {}
                }
            }
        }
    };
}

function buildKiroToolNameMaps(tools) {
    const aliasToOriginal = new Map();
    const originalToAlias = new Map();

    if (Array.isArray(tools)) {
        for (const tool of tools) {
            const originalName = tool?.name;
            if (!originalName) continue;
            const aliasName = shortenKiroToolName(originalName);
            originalToAlias.set(originalName, aliasName);
            if (aliasName !== originalName) {
                aliasToOriginal.set(aliasName, originalName);
            }
        }
    }

    return {
        aliasToOriginal,
        toKiroName: (name) => originalToAlias.get(name) || shortenKiroToolName(name),
        fromKiroName: (name) => aliasToOriginal.get(name) || name
    };
}

function restoreKiroToolCallNames(toolCalls, toolNameMaps) {
    if (!toolCalls || !toolNameMaps?.fromKiroName) {
        return toolCalls;
    }

    return toolCalls.map(toolCall => ({
        ...toolCall,
        function: {
            ...toolCall.function,
            name: toolNameMaps.fromKiroName(toolCall.function?.name)
        }
    }));
}

function getKiroRequestMinIntervalMs(config) {
    const value = Number(config?.KIRO_REQUEST_MIN_INTERVAL_MS);
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

// Stop waiting promptly without cancelling shared initialization/auth work.
async function waitForKiroOperation(operation, signal) {
    if (!signal) return await operation;

    let onAbort;
    try {
        return await new Promise((resolve, reject) => {
            onAbort = () => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            Promise.resolve(operation).then(resolve, reject);
            if (signal.aborted) onAbort();
        });
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

async function waitForKiroRequestSlot(config, signal) {
    signal?.throwIfAborted();
    const minIntervalMs = getKiroRequestMinIntervalMs(config);
    if (minIntervalMs <= 0) return;

    // Serialize start-time reservations, not the lifetime of responses. A stream
    // or retry must never hold this queue while waiting for another reservation.
    const reservation = kiroThrottleQueue.then(async () => {
        signal?.throwIfAborted();
        const waitMs = Math.max(0, minIntervalMs - (Date.now() - kiroLastRequestStartedAt));
        if (waitMs > 0) await sleep(waitMs, undefined, { signal });
        signal?.throwIfAborted();
        kiroLastRequestStartedAt = Date.now();
    });
    // Failed/cancelled reservations must not poison subsequent requests.
    kiroThrottleQueue = reservation.catch(() => {});
    await waitForKiroOperation(reservation, signal);
}

function normalizeKiroToolInput(input) {
    if (input === undefined || input === null) {
        return '';
    }
    if (typeof input === 'string') {
        return input;
    }
    if (typeof input === 'object') {
        try {
            return JSON.stringify(input);
        } catch (e) {
            return String(input);
        }
    }
    return String(input);
}

// Per-model context window sizes for accurate token estimation; values follow
// Kiro List-Available-Models tokenLimits.maxInputTokens.
const MODEL_CONTEXT_TOKENS = {
    "gpt-5.6-sol": 986000,
    "gpt-5.6-terra": 986000,
    "gpt-5.6-luna": 986000,
    // Local model-spec value; Kiro's upstream context limit has not been verified.
    "grok-4.7": 500000,
    "claude-opus-5-5": 1000000,
    "claude-sonnet-5-5": 1000000,
    "claude-sonnet-5": 1000000,
    "claude-opus-5": 1000000,
    "claude-opus-4-8": 1000000,
    "claude-opus-4-7": 1000000,
    "claude-opus-4-6": 1000000,
    "claude-opus-4-5": 200000,
    "claude-opus-4-5-20251101": 200000,
    "claude-sonnet-4-6": 1000000,
    "claude-sonnet-4-5": 200000,
    "claude-sonnet-4-5-20250929": 200000,
    "claude-haiku-4-5": 200000,
    "claude-haiku-4-5-20251001": 200000,
};

function normalizeContextLength(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }

    const numericValue = Number(value);
    return Number.isFinite(numericValue) && numericValue > 0 ? numericValue : null;
}

function findCustomModelConfigForModel(model, config = {}) {
    const targetModel = typeof model === 'string'
        ? model.replace(/^[^:]+:/, '')
        : '';
    if (!targetModel) {
        return null;
    }

    const customModels = Array.isArray(config?.customModels) ? config.customModels : [];
    return customModels.find(({ id, alias, actualModel } = {}) =>
        id === targetModel || alias === targetModel || actualModel === targetModel
    ) || null;
}

function getContextTokensForModel(model, config = {}, fallbackModel = null) {
    const customModelConfig = findCustomModelConfigForModel(model, config) ||
        findCustomModelConfigForModel(fallbackModel, config);
    const configuredModelContextLength = normalizeContextLength(customModelConfig?.contextLength);
    if (configuredModelContextLength !== null) {
        return configuredModelContextLength;
    }

    return (Object.hasOwn(MODEL_CONTEXT_TOKENS, model) ? MODEL_CONTEXT_TOKENS[model] : null) ||
        (Object.hasOwn(MODEL_CONTEXT_TOKENS, fallbackModel) ? MODEL_CONTEXT_TOKENS[fallbackModel] : null) || KIRO_CONSTANTS.TOTAL_CONTEXT_TOKENS;
}
// 从 provider-models.js 获取支持的模型列表
const KIRO_MODELS = getProviderModels(MODEL_PROVIDER.KIRO_API);

// 只保留 KIRO_MODELS 中存在的模型映射，用于对外列出别名（完整映射表见 kiro-model-mapping.js）
const MODEL_MAPPING = Object.fromEntries(
    Object.entries(KIRO_MODEL_MAPPING).filter(([key]) => KIRO_MODELS.includes(key))
);

function resolveKiroModel(model, config = {}) {
    // 与号池的 (账号, 模型) 拒绝记录共用同一个解析，保证记录的就是实际发往上游的模型。
    if (Object.hasOwn(KIRO_MODEL_MAPPING, model)) {
        return kiroUpstreamModelId(model);
    }

    if (findCustomModelConfigForModel(model, config)) {
        return model;
    }

    if (config.MODEL_FALLBACK_ENABLED === false) {
        throw new Error(`[Kiro] 模型不存在: ${model}`);
    }

    return model;
}

const KIRO_AUTH_TOKEN_FILE = "kiro-auth-token.json";

/**
 * Kiro API Service - Node.js implementation based on the Python ki2api
 * Provides OpenAI-compatible API for Claude Sonnet 4 via Kiro/CodeWhisperer
 */

// Helper functions for tool calls and JSON parsing

function isQuoteCharAt(text, index) {
    if (index < 0 || index >= text.length) return false;
    const ch = text[index];
    return ch === '"' || ch === "'" || ch === '`';
}

function findRealTag(text, tag, startIndex = 0) {
    let searchStart = Math.max(0, startIndex);
    while (true) {
        const pos = text.indexOf(tag, searchStart);
        if (pos === -1) return -1;
        
        const hasQuoteBefore = isQuoteCharAt(text, pos - 1);
        const hasQuoteAfter = isQuoteCharAt(text, pos + tag.length);
        if (!hasQuoteBefore && !hasQuoteAfter) {
            return pos;
        }
        
        searchStart = pos + 1;
    }
}

// `\n` escapes are decoded one delta at a time, so a delta must not end inside
// a run of backslashes: the escape can continue in the next wire event.
function escapeSafeLength(text, end = text.length) {
    while (end > 0 && text[end - 1] === '\\') end--;
    return end;
}

// Retain only a possible split tag, plus its quote context. Reserving a full
// tag's length on every delta stalls short replies until EOF in thinking mode.
function safeThinkingTextLength(text, tag) {
    let keep = 0;
    for (let length = 1; length < tag.length; length++) {
        if (text.endsWith(tag.slice(0, length))) keep = length;
    }
    let end = text.length - keep;
    if (isQuoteCharAt(text, end - 1)) end--;
    return escapeSafeLength(text, end);
}

function isWhitespaceOnly(text) {
    if (text === null || text === undefined) return true;
    return String(text).trim().length === 0;
}

/**
 * Find a "real" thinking end tag followed by an LF or CRLF blank line.
 * This avoids prematurely closing a thinking block when the model mentions `</thinking>`
 * inside the thinking content.
 */
function findRealThinkingEndTag(buffer, startIndex = 0) {
    let searchStart = Math.max(0, startIndex);
    while (true) {
        const pos = findRealTag(buffer, KIRO_THINKING.END_TAG, searchStart);
        if (pos === -1) return -1;
        const after = buffer.slice(pos + KIRO_THINKING.END_TAG.length);
        if (after.startsWith('\n\n') || after.startsWith('\r\n\r\n')) return pos;
        searchStart = pos + 1;
    }
}

/**
 * Find a "real" thinking end tag only when it is at the buffer end (after it is whitespace only).
 * This is used for boundary-event scenarios (tool_use starts immediately after thinking, or stream end).
 */
function findRealThinkingEndTagAtBufferEnd(buffer, startIndex = 0) {
    let searchStart = Math.max(0, startIndex);
    while (true) {
        const pos = findRealTag(buffer, KIRO_THINKING.END_TAG, searchStart);
        if (pos === -1) return -1;
        const after = buffer.slice(pos + KIRO_THINKING.END_TAG.length);
        if (isWhitespaceOnly(after)) return pos;
        searchStart = pos + 1;
    }
}

/**
 * 通用的括号匹配函数 - 支持多种括号类型
 * @param {string} text - 要搜索的文本
 * @param {number} startPos - 起始位置
 * @param {string} openChar - 开括号字符 (默认 '[')
 * @param {string} closeChar - 闭括号字符 (默认 ']')
 * @returns {number} 匹配的闭括号位置，未找到返回 -1
 */
function findMatchingBracket(text, startPos, openChar = '[', closeChar = ']') {
    if (!text || startPos >= text.length || text[startPos] !== openChar) {
        return -1;
    }

    let bracketCount = 1;
    let inString = false;
    let escapeNext = false;

    for (let i = startPos + 1; i < text.length; i++) {
        const char = text[i];

        if (escapeNext) {
            escapeNext = false;
            continue;
        }

        if (char === '\\' && inString) {
            escapeNext = true;
            continue;
        }

        if (char === '"' && !escapeNext) {
            inString = !inString;
            continue;
        }

        if (!inString) {
            if (char === openChar) {
                bracketCount++;
            } else if (char === closeChar) {
                bracketCount--;
                if (bracketCount === 0) {
                    return i;
                }
            }
        }
    }
    return -1;
}


/**
 * 尝试修复常见的 JSON 格式问题
 * @param {string} jsonStr - 可能有问题的 JSON 字符串
 * @returns {string} 修复后的 JSON 字符串
 */
function repairJson(jsonStr) {
    let repaired = jsonStr;
    // 移除尾部逗号
    repaired = repaired.replace(/,\s*([}\]])/g, '$1');
    // 为未引用的键添加引号
    repaired = repaired.replace(/([{,]\s*)([a-zA-Z0-9_]+?)\s*:/g, '$1"$2":');
    // 确保字符串值被正确引用
    repaired = repaired.replace(/:\s*([a-zA-Z0-9_]+)(?=[,\}\]])/g, ':"$1"');
    return repaired;
}

/**
 * 从损坏的 JSON 中提取关键凭证字段
 * 当标准 JSON 解析和 repairJson 都失败时使用
 * @param {string} content - 文件内容
 * @returns {Object|null} 提取的凭证对象或 null
 */
function extractCredentialsFromCorruptedJson(content) {
    const extracted = {};

    // 定义需要提取的关键字段及其正则模式
    const fieldPatterns = {
        refreshToken: /"refreshToken"\s*:\s*"([^"]+)"/,
        accessToken: /"accessToken"\s*:\s*"([^"]+)"/,
        clientId: /"clientId"\s*:\s*"([^"]+)"/,
        clientSecret: /"clientSecret"\s*:\s*"([^"]+)"/,
        profileArn: /"profileArn"\s*:\s*"([^"]+)"/,
        region: /"region"\s*:\s*"([^"]+)"/,
        authMethod: /"authMethod"\s*:\s*"([^"]+)"/,
        expiresAt: /"expiresAt"\s*:\s*"([^"]+)"/,
        startUrl: /"startUrl"\s*:\s*"([^"]+)"/,
    };

    for (const [field, pattern] of Object.entries(fieldPatterns)) {
        const match = content.match(pattern);
        if (match && match[1]) {
            extracted[field] = match[1];
        }
    }

    // 至少需要 refreshToken 或 accessToken 才算有效
    if (extracted.refreshToken || extracted.accessToken) {
        logger.info(`[Kiro Auth] Extracted ${Object.keys(extracted).length} fields from corrupted JSON: ${Object.keys(extracted).join(', ')}`);
        return extracted;
    }

    return null;
}

/**
 * 解析单个工具调用文本
 * @param {string} toolCallText - 工具调用文本
 * @returns {Object|null} 解析后的工具调用对象或 null
 */
function parseSingleToolCall(toolCallText) {
    const namePattern = /\[Called\s+(\w+)\s+with\s+args:/i;
    const nameMatch = toolCallText.match(namePattern);

    if (!nameMatch) {
        return null;
    }

    const functionName = nameMatch[1].trim();
    const argsStartMarker = "with args:";
    const argsStartPos = toolCallText.toLowerCase().indexOf(argsStartMarker.toLowerCase());

    if (argsStartPos === -1) {
        return null;
    }

    const argsStart = argsStartPos + argsStartMarker.length;
    const argsEnd = toolCallText.lastIndexOf(']');

    if (argsEnd <= argsStart) {
        return null;
    }

    const jsonCandidate = toolCallText.substring(argsStart, argsEnd).trim();

    try {
        const repairedJson = repairJson(jsonCandidate);
        const argumentsObj = JSON.parse(repairedJson);

        if (typeof argumentsObj !== 'object' || argumentsObj === null) {
            return null;
        }

        const toolCallId = `call_${uuidv4().replace(/-/g, '').substring(0, 8)}`;
        return {
            id: toolCallId,
            type: "function",
            function: {
                name: functionName,
                arguments: JSON.stringify(argumentsObj)
            }
        };
    } catch (e) {
        logger.error(`Failed to parse tool call arguments: ${e.message}`, jsonCandidate);
        return null;
    }
}

function parseBracketToolCalls(responseText) {
    if (!responseText || !responseText.includes("[Called")) {
        return null;
    }

    const toolCalls = [];
    const callPositions = [];
    let start = 0;
    while (true) {
        const pos = responseText.indexOf("[Called", start);
        if (pos === -1) {
            break;
        }
        callPositions.push(pos);
        start = pos + 1;
    }

    for (let i = 0; i < callPositions.length; i++) {
        const startPos = callPositions[i];
        let endSearchLimit;
        if (i + 1 < callPositions.length) {
            endSearchLimit = callPositions[i + 1];
        } else {
            endSearchLimit = responseText.length;
        }

        const segment = responseText.substring(startPos, endSearchLimit);
        const bracketEnd = findMatchingBracket(segment, 0);

        let toolCallText;
        if (bracketEnd !== -1) {
            toolCallText = segment.substring(0, bracketEnd + 1);
        } else {
            // Fallback: if no matching bracket, try to find the last ']' in the segment
            const lastBracket = segment.lastIndexOf(']');
            if (lastBracket !== -1) {
                toolCallText = segment.substring(0, lastBracket + 1);
            } else {
                continue; // Skip this one if no closing bracket found
            }
        }
        
        const parsedCall = parseSingleToolCall(toolCallText);
        if (parsedCall) {
            toolCalls.push(parsedCall);
        }
    }
    return toolCalls.length > 0 ? toolCalls : null;
}

function deduplicateToolCalls(toolCalls) {
    const seen = new Set();
    const uniqueToolCalls = [];

    for (const tc of toolCalls) {
        const key = `${tc.function.name}-${tc.function.arguments}`;
        if (!seen.has(key)) {
            seen.add(key);
            uniqueToolCalls.push(tc);
        } else {
            logger.info(`Skipping duplicate tool call: ${tc.function.name}`);
        }
    }
    return uniqueToolCalls;
}

/**
 * Kiro 上游返回了 HTTP 200 但内容完全为空（无文本、无工具调用、无思考内容）时使用的错误。
 * 复用 common.js 中通用的 createEmptyUpstreamResponseError（error.isEmptyUpstreamResponse），
 * 以便与 handleStreamRequest / handleUnaryRequest 里 provider 无关的空响应重试分支对接。
 * 标记为可切换凭证重试，且不计入凭证错误次数（这不是凭证本身的问题，可能是历史/会话导致 Kiro 静默无输出）。
 */
function createKiroEmptyResponseError() {
    return createEmptyUpstreamResponseError('Kiro');
}

function canRetryKiroSidecar(error, route) {
    if (!error.retryable || route?.kind === 'global') return false;
    // A peer's HTTP/2 REFUSED_STREAM permits retry on the same route only.
    if (error.code === 'UPSTREAM_STREAM_REFUSED') return error.kiroSidecarPhase === 'headers' && error.response?.status === 502;
    if (error.kiroBeforeSend || ['SIDECAR_BUSY', 'SIDECAR_UNAVAILABLE', 'TLS_SIDECAR_UNAVAILABLE'].includes(error.code)) return true;
    // Without fallback, retain normal dial retries for direct and legacy
    // transports. Older Go relays also used PROXY_CONNECT_ERROR for post-send EOF.
    return !route && ['CONNECT_ERROR', 'CONNECT_TIMEOUT', 'DNS_ERROR'].includes(error.code);
}

function selectKiroProxyRoute(config) {
    return kiroProxyCircuits.select(config, getProviderPoolManager()?.globalConfig ?? config);
}

function kiroRetryBudget(value, fallback = 3) {
    if ((typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && value.trim() === '')) return fallback;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

const KIRO_CREDENTIAL_FIELDS = ['accessToken', 'refreshToken', 'clientId', 'clientSecret', 'clientIdHash',
    'authMethod', 'expiresAt', 'profileArn', 'region', 'idcRegion'];

async function getKiroErrorResponsePreview(error, maxLength = 500, options = {}) {
    try {
        const responseText = await getNormalizedErrorResponseText(error, options);
        return String(responseText || '').substring(0, maxLength);
    } catch (previewError) {
        options.signal?.throwIfAborted();
        // 错误日志绝不能覆盖真正的请求异常；无法格式化时只记录摘要失败。
        logger.warn(`[Kiro] Failed to format error response body: ${previewError?.message || 'unknown error'}`);
        return '';
    }
}

export class KiroApiService {
    constructor(config = {}) {
        this.isInitialized = false;
        this.config = config;
        this.credPath = config.KIRO_OAUTH_CREDS_DIR_PATH || path.join(os.homedir(), ".aws", "sso", "cache");
        this.credsBase64 = config.KIRO_OAUTH_CREDS_BASE64;
        this.apiKey = config.KIRO_API_KEY || (typeof process !== 'undefined' ? process.env.KIRO_API_KEY : null);
        this.useSystemProxy = config?.USE_SYSTEM_PROXY_KIRO ?? false;
        this.uuid = config?.uuid; // 获取多节点配置的 uuid
        logger.info(`[Kiro] System proxy ${this.useSystemProxy ? 'enabled' : 'disabled'}`);
        // this.accessToken = config.KIRO_ACCESS_TOKEN;
        // this.refreshToken = config.KIRO_REFRESH_TOKEN;
        // this.clientId = config.KIRO_CLIENT_ID;
        // this.clientSecret = config.KIRO_CLIENT_SECRET;
        // this.authMethod = KIRO_CONSTANTS.AUTH_METHOD_SOCIAL;
        // this.refreshUrl = KIRO_CONSTANTS.REFRESH_URL;
        // this.refreshIDCUrl = KIRO_CONSTANTS.REFRESH_IDC_URL;
        // this.baseUrl = KIRO_CONSTANTS.BASE_URL;

        // Add kiro-oauth-creds-base64 and kiro-oauth-creds-file to config
        if (config.KIRO_OAUTH_CREDS_BASE64) {
            try {
                const decodedCreds = Buffer.from(config.KIRO_OAUTH_CREDS_BASE64, 'base64').toString('utf8');
                const parsedCreds = JSON.parse(decodedCreds);
                // Store parsedCreds to be merged in initializeAuth
                this.base64Creds = parsedCreds;
                // Stable across pool UUID changes, isolated from every other account.
                const fingerprint = crypto.createHash('sha256').update(config.KIRO_OAUTH_CREDS_BASE64).digest('hex');
                this.credsFilePath = path.join(this.credPath, '.kiro-base64', `${fingerprint}.json`);
                logger.info('[Kiro] Successfully decoded Base64 credentials in constructor.');
            } catch (error) {
                logger.error(`[Kiro] Failed to parse Base64 credentials in constructor: ${error.message}`);
            }
        } else if (config.KIRO_OAUTH_CREDS_FILE_PATH) {
            this.credsFilePath = config.KIRO_OAUTH_CREDS_FILE_PATH;
        }

        this.modelName = KIRO_CONSTANTS.DEFAULT_MODEL_NAME;
        this.axiosInstance = null; // Initialize later in async method
        this.axiosSocialRefreshInstance = null;
        this._tokenRefreshPromise = null;
    }
 
    async initialize() {
        if (this.isInitialized) return;
        if (this._initializationPromise) return await this._initializationPromise;
        const operation = this._initialize();
        this._initializationPromise = operation;
        try { await operation; }
        finally { if (this._initializationPromise === operation) this._initializationPromise = null; }
    }

    async _initialize() {
        if (this.isInitialized) return;
        logger.info('[Kiro] Initializing Kiro API Service...');
        // 注意：V2 读写分离架构下，初始化不再执行同步认证/刷新逻辑
        // 仅执行基础的凭证加载
        await this.loadCredentials();

        const axiosConfig = {
            timeout: KIRO_CONSTANTS.AXIOS_TIMEOUT,
            // One shared pool for every account; proxy/sidecar routing can still
            // override it per request without creating account pools.
            httpAgent: http.globalAgent,
            httpsAgent: KIRO_HTTPS_AGENT,
            headers: {
                'Content-Type': KIRO_CONSTANTS.CONTENT_TYPE_AMZ_JSON,
                'Accept': KIRO_CONSTANTS.ACCEPT_ANY,
                'amz-sdk-invocation-id': uuidv4(),
                'amz-sdk-request': 'attempt=1; max=3',
                'x-amzn-codewhisperer-optout': 'false',
                'x-amz-target': KIRO_CONSTANTS.TARGET_GENERATE_ASSISTANT_RESPONSE,
                'x-amz-user-agent': KIRO_CONSTANTS.X_AMZ_USER_AGENT,
                'user-agent': KIRO_CONSTANTS.USER_AGENT
            },
        };
        
        this.axiosInstance = axios.create(axiosConfig);

        axiosConfig.headers = new Headers();
        axiosConfig.headers.set('Content-Type', KIRO_CONSTANTS.CONTENT_TYPE_JSON);
        this.axiosSocialRefreshInstance = axios.create(axiosConfig);
        this.isInitialized = true;
    }

    _applySidecar(axiosConfig) {
        return configureTLSSidecar(axiosConfig, this.config, this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API);
    }

    _isApiKeyAuth(token = this.accessToken) {
        return !!(token && (token.startsWith('ksk_') || (this.apiKey && token === this.apiKey)));
    }

    _buildCommonAmzHeaders({
        target,
        token = this.accessToken,
        accept = KIRO_CONSTANTS.ACCEPT_ANY,
        attempt = 1,
        maxAttempts = 3,
        isControlPlane = false,
        agentMode = null,
        profileArn = null
    } = {}) {
        const headers = {
            'Content-Type': KIRO_CONSTANTS.CONTENT_TYPE_AMZ_JSON,
            'Accept': accept,
            'Authorization': `Bearer ${token}`,
            'amz-sdk-invocation-id': uuidv4(),
            'amz-sdk-request': `attempt=${attempt}; max=${maxAttempts}`,
            'x-amzn-codewhisperer-optout': 'false',
            'x-amz-user-agent': isControlPlane ? KIRO_CONSTANTS.CONTROL_PLANE_X_AMZ_USER_AGENT : KIRO_CONSTANTS.X_AMZ_USER_AGENT,
            'user-agent': isControlPlane ? KIRO_CONSTANTS.CONTROL_PLANE_USER_AGENT : KIRO_CONSTANTS.USER_AGENT
        };
        if (target) {
            headers['x-amz-target'] = target;
        }
        const tokenType = resolveKiroTokenTypeHeader({
            accessToken: token,
            apiKey: this.apiKey,
            authMethod: this.authMethod,
            identityProvider: this.identityProvider
        });
        if (tokenType) {
            headers['tokentype'] = tokenType;
        }
        if (agentMode) {
            headers['x-amzn-kiro-agent-mode'] = agentMode;
        }
        if (typeof profileArn === 'string' && profileArn.trim() !== '') {
            headers['x-amzn-kiro-profile-arn'] = profileArn;
        }
        return headers;
    }

    _updateEndpointsForRegion() {
        const arnRegion = extractRegionFromKiroProfileArn(this.profileArn);
        if (arnRegion && arnRegion !== this.region) {
            logger.info(`[Kiro Auth] Updating region from profileArn: ${this.region} -> ${arnRegion}`);
            this.region = arnRegion;
        }
        if (!this.region) {
            this.region = this.idcRegion || 'us-east-1';
        }
        if (!this.idcRegion) {
            this.idcRegion = this.region;
        }

        const hasIdcClientCredentials = !!(this.clientId && this.clientSecret);
        const isSocialAuth = this.authMethod === KIRO_CONSTANTS.AUTH_METHOD_SOCIAL ||
            (!this.authMethod && !hasIdcClientCredentials && !this._isApiKeyAuth());

        let defaultBaseUrl = KIRO_CONSTANTS.BASE_URL;
        if (isSocialAuth) {
            defaultBaseUrl = KIRO_CONSTANTS.BASE_RUNTIME_URL;
        }

        this.refreshUrl = (this.config.KIRO_REFRESH_URL || KIRO_CONSTANTS.REFRESH_URL).replace("{{region}}", this.region);
        this.refreshIDCUrl = (this.config.KIRO_REFRESH_IDC_URL || KIRO_CONSTANTS.REFRESH_IDC_URL).replace("{{region}}", this.idcRegion);
        this.baseUrl = (this.config.KIRO_BASE_URL || defaultBaseUrl).replace("{{region}}", this.region);
        this.controlPlaneUrl = (this.config.KIRO_CONTROL_PLANE_URL || KIRO_CONSTANTS.CONTROL_PLANE_BASE_URL).replace("{{region}}", this.region);
        this.codewhispererBaseUrl = KIRO_CONSTANTS.CODEWHISPERER_BASE_URL.replace("{{region}}", this.region);
        this.amazonQUrl = this.baseUrl;
    }

    _usesCreateResponse() {
        return this.config.KIRO_REQUEST_API === 'create-response' && !this._isApiKeyAuth();
    }

    _createResponseInstructionsScope(axiosConfig, requestData) {
        return JSON.stringify([this.uuid, kiroCredentialFingerprint(this.accessToken), this.authMethod,
            this.identityProvider, this.region, this.profileArn, requestData.profileArn, requestData.origin, axiosConfig.url]);
    }

    _prefetchCreateResponseInstructions(axiosConfig, requestData, options, trace) {
        if (!options.kiroCreateResponse || !requestData.instructions || !this.accessToken || this._isApiKeyAuth()
            || (this.profileArn || undefined) !== requestData.profileArn) return null;

        options.signal?.throwIfAborted();
        const started = performance.now();
        const scope = this._createResponseInstructionsScope(axiosConfig, requestData);
        let state = this._kiroCreateResponseInstructions;
        if (state?.scope !== scope) {
            state = { scope, enabled: false, rejected: false, expiresAt: 0, retryAt: 0, pending: null };
            this._kiroCreateResponseInstructions = state;
        }
        const now = Date.now();
        const status = state.rejected ? 'rejected' : state.pending ? 'pending' : state.retryAt > now ? 'backoff'
            : state.expiresAt > now + FEATURE_CONFIG_REFRESH_AHEAD_MS ? 'hit'
            : state.expiresAt > now ? 'refresh' : 'miss';
        if (status === 'miss' || status === 'refresh') {
            // A shared lookup owns its deadline. Generation can use a result that
            // arrives while queued, but never waits for the feature endpoint.
            state.pending = this._fetchCreateResponseInstructionsFlag(axiosConfig, requestData)
                .then(enabled => {
                    state.enabled = enabled;
                    state.expiresAt = Date.now() + FEATURE_CONFIG_TTL_MS;
                    state.retryAt = 0;
                    trace?.featureResult(enabled ? 'enabled' : 'disabled', started);
                }, () => {
                    state.retryAt = Date.now() + FEATURE_CONFIG_BACKOFF_MS;
                    trace?.featureResult('unavailable', started);
                    logger.debug('[Kiro] Feature configuration unavailable, backing off');
                })
                .finally(() => { state.pending = null; });
        }
        trace?.featureCheck(status, started);
        return state;
    }

    async _fetchCreateResponseInstructionsFlag(axiosConfig, requestData) {
        // The runtime schema uses query parameters for origin/version and a header for the profile.
        const url = new URL('/featureConfiguration', axiosConfig.url);
        url.searchParams.set('origin', requestData.origin);
        url.searchParams.set('version', FEATURE_CONFIG_CLIENT_VERSION);
        const headers = this._buildCommonAmzHeaders({ maxAttempts: 1, profileArn: requestData.profileArn });
        const signal = AbortSignal.timeout(FEATURE_CONFIG_TIMEOUT_MS);
        const request = {
            method: 'get', url: url.href, responseType: 'json', signal, timeout: FEATURE_CONFIG_TIMEOUT_MS,
            maxRedirects: 0, maxContentLength: 1024 * 1024,
            headers: {
                Authorization: headers.Authorization, tokentype: headers.tokentype,
                'x-amzn-kiro-profile-arn': headers['x-amzn-kiro-profile-arn'],
                Accept: 'application/json', 'user-agent': 'AIClient2API',
                'Content-Type': null, 'x-amz-target': null, 'x-amz-user-agent': null, 'x-amzn-codewhisperer-optout': null,
                'amz-sdk-invocation-id': null, 'amz-sdk-request': null
            }
        };
        this._applySidecar(request);
        const response = await waitForKiroOperation(this.axiosInstance.request(request), signal);
        const configuration = response.data?.configuration;
        if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
            throw new Error('Invalid Kiro feature configuration');
        }
        return Object.hasOwn(configuration, SYSTEM_FIELD_FEATURE_KEY) && configuration[SYSTEM_FIELD_FEATURE_KEY] === true;
    }

    async _requestGeneration(axiosConfig, requestData, options, instructions, trace, body) {
        const dispatch = (wire, instructionsInInput = false) => {
            if (instructionsInInput) trace?.requestShape(body, wire, true);
            return this._requestWithBuilderEndpointRouting({ ...axiosConfig, data: wire }, wire, options);
        };
        if (!options.kiroCreateResponse || !requestData.instructions) return dispatch(requestData);

        const withoutInstructions = () => guardKiroPayload(placeCreateResponseInstructionsInInput(requestData), this.config);
        const isCurrent = () => instructions && instructions === this._kiroCreateResponseInstructions
            && instructions.scope === this._createResponseInstructionsScope(axiosConfig, requestData);
        if (!isCurrent() || !instructions.enabled || instructions.rejected || instructions.expiresAt <= Date.now()) {
            return dispatch(withoutInstructions(), true);
        }

        try {
            return await dispatch(requestData);
        } catch (error) {
            if (error.response?.status !== 400 || error.isKiroSidecarError) throw error;
            const { signal } = axiosConfig;
            const data = error.response.data;
            const raw = Buffer.isBuffer(data) ? data.toString('utf8') : typeof data?.read === 'function'
                ? await getNormalizedErrorResponseText(error, { rawBody: true, signal }) : data;
            if (raw !== data) error.response.data = raw;
            if (!isCreateResponseInstructionsDisabled(raw)) throw error;

            signal?.throwIfAborted();
            if (isCurrent() && !options._kiroIsStaleCredentialAttempt?.()) {
                instructions.rejected = true;
            }
            trace?.instructionsRejected();
            const compatible = withoutInstructions();
            await kiroAccountBudget.reserve(kiroBudgetKey(this), this.config, signal,
                () => waitForKiroRequestSlot(this.config, signal));
            signal?.throwIfAborted();
            // The 400 already settled the primary's connection. Account for
            // the compatible POST separately, but never leave a chosen backup.
            if (options._kiroProxyRoute?.finish) options._kiroProxyRoute = selectKiroProxyRoute(this.config);
            return dispatch(compatible, true);
        }
    }

    _buildGenerationHttpRequest(model, requestData, retryCount, maxRetries, createResponse) {
        const headers = this._buildCommonAmzHeaders({
            target: KIRO_CONSTANTS.TARGET_GENERATE_ASSISTANT_RESPONSE,
            accept: KIRO_CONSTANTS.ACCEPT_EVENT_STREAM,
            attempt: retryCount + 1,
            maxAttempts: maxRetries,
            agentMode: 'agent',
            profileArn: requestData.profileArn
        });
        if (createResponse) {
            const region = this.region || 'us-east-1';
            if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) {
                throw new Error('Invalid region for Kiro CreateResponse');
            }
            const url = `https://runtime.${region}.kiro.dev/v1/responses`;
            return {
                method: 'post', url, data: requestData, maxRedirects: 0,
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream',
                    Authorization: headers.Authorization,
                    tokentype: headers.tokentype,
                    'x-amzn-kiro-origin': requestData.origin,
                    'x-amzn-codewhisperer-optout': this.config.KIRO_CONTENT_COLLECTION_ENABLED === true ? 'false' : 'true',
                    ...(requestData.profileArn && { 'x-amzn-kiro-profile': requestData.profileArn }),
                    'x-amz-target': null,
                    'x-amz-user-agent': null,
                    'amz-sdk-invocation-id': null,
                    'amz-sdk-request': null,
                    'user-agent': 'AIClient2API'
                }
            };
        }
        const url = model.startsWith('amazonq') ? (this.amazonQUrl || this.baseUrl) : this.baseUrl;
        return { method: 'post', url, data: requestData, headers };
    }

    /**
     * Apply business routing (Builder ID / API Key runtime) to produce
     * the final URL, headers, and body — without sending the request.
     * Returns a new config object; does not mutate the input.
     */
    _buildRoutedRequest(axiosConfig, requestData) {
        let routedConfig = { ...axiosConfig, headers: { ...axiosConfig.headers } };
        let routedData = requestData;

        if (shouldRouteBuilderToCodeWhisperer({ authMethod: this.authMethod, profileArn: this.profileArn, requestUrl: axiosConfig.url })) {
            routedData = { ...requestData };
            delete routedData.profileArn;
            routedConfig = { ...routedConfig, url: this.codewhispererBaseUrl, data: routedData };
            logger.info('[Kiro] Routing profileless Builder ID request through CodeWhisperer.');
        }

        if (this._isApiKeyAuth() && (this.config.KIRO_API_KEY_RUNTIME_ENABLED === true || this.config.KIRO_API_KEY_BASE_URL)) {
            routedData = { ...requestData, conversationState: { ...requestData.conversationState } };
            delete routedData.profileArn;
            routedData.conversationState.currentMessage = { ...routedData.conversationState.currentMessage,
                userInputMessage: { ...routedData.conversationState.currentMessage?.userInputMessage, origin: 'CLI' } };
            routedConfig = { ...routedConfig, url: this.config.KIRO_API_KEY_BASE_URL || `https://runtime.${this.region || 'us-east-1'}.kiro.dev/`, data: routedData };
            routedConfig.headers['Content-Type'] = 'application/x-amz-json-1.0';
            delete routedConfig.headers.tokentype;
            routedConfig.headers.TokenType = 'API_KEY';
            routedConfig.headers['x-amzn-codewhisperer-optout'] = 'false';
        }

        if (!routedConfig.data) {
            routedConfig.data = requestData;
        }

        return routedConfig;
    }

    async _requestWithBuilderEndpointRouting(axiosConfig, requestData, options = {}) {
        const routedConfig = options.kiroCreateResponse
            ? { ...axiosConfig, headers: { ...axiosConfig.headers } }
            : this._buildRoutedRequest(axiosConfig, requestData);
        // A shared refresh may finish while this attempt waits for its start slot.
        if (routedConfig.headers.Authorization && this.accessToken) routedConfig.headers.Authorization = `Bearer ${this.accessToken}`;
        options._kiroIsStaleCredentialAttempt = getProviderPoolManager()?.captureKiroCredentialAttempt?.(
            this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, this.uuid, this.accessToken
        );

        // Cache identity uses the business endpoint even when the transport
        // wrapper rewrites the URL to a local relay. Availability is checked
        // after transport setup, immediately before accounting and dispatch.
        const businessRequest = { url: routedConfig.url, data: routedConfig.data };
        const prepareCache = () => {
            if (options.kiroCacheAccounting) options.kiroCacheAccounting.attempt = prepareKiroCacheAttempt(
                this, businessRequest, requestData._kiroCacheSourceInfo, options.kiroSession?.key);
        };

        // Kiro sidecar transport path (only when explicitly enabled for this request)
        if (options.allowKiroSidecar && options._transportContext?.kind === 'kiro-sidecar') {
            options._kiroTraceTransport = options._transportContext.tlsSidecar ? 'kiro-sidecar+tls-sidecar' : 'kiro-sidecar';
            this._assertKiroAccountAvailable(options);
            prepareCache();
            return await this._requestViaKiroSidecar(routedConfig, options._transportContext, options._kiroProxyRoute);
        }

        // Existing path: tls-sidecar / direct
        this._applySidecar(routedConfig);
        options._kiroTraceTransport = routedConfig.headers?.['X-Target-Url'] ? 'tls-sidecar' : 'direct';
        this._assertKiroAccountAvailable(options);
        prepareCache();
        return await this.axiosInstance.request(routedConfig);
    }

    _assertKiroAccountAvailable(options) {
        const availability = { allowUnhealthy: options.kiroHealthCheck === true, manualRecovery: options.kiroManualRecovery === true };
        if (options.kiroAccountLease?.assertUsable) options.kiroAccountLease.assertUsable(availability);
        else getProviderPoolManager()?.assertProviderAvailable?.(this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, this.uuid, availability);
    }

    /**
     * Send a request through kiro-sidecar. Returns an Axios-compatible response.
     * Only handles the local transport — the response is a raw stream just like
     * the existing axios path. On sidecar self-errors (X-Kiro-Response-Source: sidecar),
     * throws with isKiroSidecarError=true so error handlers don't confuse it with AWS failures.
     */
    async _requestViaKiroSidecar(routedConfig, context, route) {
        return requestViaKiroSidecar(this.axiosInstance, routedConfig, this.config, context, route);
    }

/**
 * 加载凭证信息（不执行刷新）
 */
async loadCredentials() {
    // 获取凭证文件路径
    const tokenFilePath = this.credsFilePath || path.join(this.credPath, KIRO_AUTH_TOKEN_FILE);

    // Helper to load credentials from a file
    const loadCredentialsFromFile = async (filePath) => {
        try {
            const fileContent = await fs.readFile(filePath, 'utf8');
            try {
                return JSON.parse(fileContent);
            } catch (parseError) {
                logger.warn('[Kiro Auth] JSON parse failed, attempting repair...');
                try {
                    const repaired = repairJson(fileContent);
                    const result = JSON.parse(repaired);
                    logger.info('[Kiro Auth] JSON repair successful');
                    return result;
                } catch (repairError) {
                    logger.warn('[Kiro Auth] JSON repair failed, attempting field extraction...');
                    // 尝试从损坏的 JSON 中提取关键字段
                    const extracted = extractCredentialsFromCorruptedJson(fileContent);
                    if (extracted) {
                        logger.info('[Kiro Auth] Field extraction successful, credentials recovered');
                        return extracted;
                    }
                    logger.error('[Kiro Auth] All recovery methods failed:', repairError.message);
                    return null;
                }
            }
        } catch (error) {
            if (error.code === 'ENOENT') {
                logger.debug(`[Kiro Auth] Credential file not found: ${filePath}`);
            } else {
                logger.warn(`[Kiro Auth] Failed to read credential file ${filePath}: ${error.message}`);
            }
            return null;
        }
    };

    try {
        let mergedCredentials = {};

        if (this._credentialsDirty) {
            // A refresh token may have been consumed before persistence failed.
            // Reloading an older snapshot would replay that consumed token.
            for (const field of KIRO_CREDENTIAL_FIELDS) mergedCredentials[field] = this[field];
        } else {
            mergedCredentials = await loadCredentialsFromFile(tokenFilePath) || this.base64Creds || {};
        }

        // Read only the matching IdC registration, never merge sibling accounts.
        const hash = mergedCredentials.clientIdHash;
        if ((!mergedCredentials.clientId || !mergedCredentials.clientSecret) && typeof hash === 'string' && /^[a-zA-Z0-9_-]+$/.test(hash)) {
            const directories = new Set([path.dirname(tokenFilePath), this.credPath]);
            for (const directory of directories) {
                const registration = await loadCredentialsFromFile(path.join(directory, `${hash}.json`));
                if (!registration) continue;
                if (['clientId', 'clientSecret'].some(field => mergedCredentials[field] && registration[field] !== mergedCredentials[field])) continue;
                for (const field of ['clientId', 'clientSecret']) {
                    if (!mergedCredentials[field] && typeof registration[field] === 'string') mergedCredentials[field] = registration[field];
                }
                if (mergedCredentials.clientId && mergedCredentials.clientSecret) break;
            }
        }

        // Apply loaded credentials. Force-refresh paths must not keep stale in-memory tokens.
        const applyCredential = (field) => {
            if (mergedCredentials[field] !== undefined && mergedCredentials[field] !== null) {
                this[field] = mergedCredentials[field];
            }
        };
        applyCredential('accessToken');
        applyCredential('refreshToken');
        applyCredential('clientId');
        applyCredential('clientSecret');
        applyCredential('clientIdHash');
        applyCredential('authMethod');
        applyCredential('identityProvider');
        applyCredential('expiresAt');
        applyCredential('profileArn');
        applyCredential('region');
        applyCredential('idcRegion');
        if (this.apiKey || (typeof process !== 'undefined' && process.env.KIRO_API_KEY)) {
            this.accessToken = this.apiKey || process.env.KIRO_API_KEY;
        }

        const arnRegion = extractRegionFromKiroProfileArn(this.profileArn);
        if (arnRegion) {
            this.region = arnRegion;
        } else if (!this.region) {
            this.region = this.idcRegion || 'us-east-1';
            logger.warn(`[Kiro Auth] Region not found in credentials. Using idcRegion/default: ${this.region}`);
        }

        // idcRegion 用于 REFRESH_IDC_URL，如果未设置则使用 region
        if (!this.idcRegion) {
            this.idcRegion = this.region;
        }

        const hasIdcClientCredentials = !!(this.clientId && this.clientSecret);
        const isSocialAuth = this.authMethod === KIRO_CONSTANTS.AUTH_METHOD_SOCIAL ||
            (!this.authMethod && !hasIdcClientCredentials && !this._isApiKeyAuth());

        this._updateEndpointsForRegion();

        // AWS OIDC / API Key 凭证在装载期尝试发现 profileArn；无法发现时，
        // profileless Builder ID 仍会路由到无需 profileArn 的端点。
        await this._ensureProfileArn(isSocialAuth);
        this._updateEndpointsForRegion();
    } catch (error) {
        logger.warn(`[Kiro Auth] Error during credential loading: ${error.message}`);
    }
}

/**
 * 解析 this.profileArn（唯一决策点）。
 * profileArn 是 CodeWhisperer 的订阅归属标识，缺失时上游返回 403 AccessDeniedException。
 * social 凭证由 Kiro auth 服务随刷新响应下发该字段；AWS OIDC 刷新响应
 * 不包含它，需要自行查询。查询失败时保持 profileless，后续 Builder ID 请求
 * 会路由到无需该字段的端点。
 * @param {boolean} isSocialAuth
 * @private
 */
async _ensureProfileArn(isSocialAuth) {
    // social token 非 AWS 签发，ListAvailableProfiles 对它不适用。
    // Builder ID 与 Enterprise IdC 共用 AWS OIDC 凭证形态，不能仅凭
    // authMethod/clientSecret 区分；统一尝试发现，失败时由请求路由安全降级。
    if (!shouldDiscoverKiroProfile({ isSocialAuth, profileArn: this.profileArn })) {
        return;
    }

    // 发现结果由 _doTokenRefresh 的回写落入凭证文件，每份凭证通常只需发现一次。
    const discovered = await this._discoverProfileArn();
    if (discovered) {
        this.profileArn = discovered;
        this._updateEndpointsForRegion();
        logger.info(`[Kiro Auth] profileArn discovered: ${discovered}`);
    }
}

/**
 * 查询当前 token 可用的 profile。该接口不需要 profileArn，可用于自举。
 * 按照 decode 手册：优先调用 AmazonCodeWhispererService.GetProfile，
 * 若未拿到有效 arn 则调用 AmazonCodeWhispererService.ListAvailableProfiles。
 * 失败返回 null 而不抛错：调用方在凭证装载路径上，抛错会阻塞初始化；包装异常还会
 * 丢掉 status，使上层按状态码分流的重试 / 切凭证失效。
 * @returns {Promise<string|null>}
 * @private
 */
async _discoverProfileArn() {
    // 无可用 token 时调用必然失败；刷新成功后 _doTokenRefresh 会立即重试。
    if (!this.accessToken || this.isTokenExpired()) {
        logger.debug('[Kiro Auth] Skip profileArn discovery: no usable access token yet.');
        return null;
    }

    const rpcUrl = this.baseUrl || KIRO_CONSTANTS.BASE_URL.replace('{{region}}', this.region);

    // 1. 优先尝试 GetProfile（CLI 启动实测首先调用 GetProfile {}）
    try {
        const getProfileConfig = {
            method: 'post',
            url: rpcUrl,
            data: {},
            timeout: KIRO_CONSTANTS.LIST_PROFILES_TIMEOUT,
            headers: this._buildCommonAmzHeaders({
                target: KIRO_CONSTANTS.TARGET_GET_PROFILE,
                maxAttempts: 1
            })
        };
        this._applySidecar(getProfileConfig);
        const profileResp = await axios.request(getProfileConfig);
        const profileData = profileResp.data?.profile || profileResp.data;
        if (profileData?.identityProvider) {
            this.identityProvider = profileData.identityProvider;
        }
        if (typeof profileData?.arn === 'string' && profileData.arn.trim() !== '') {
            return profileData.arn.trim();
        }
    } catch (getProfileError) {
        logger.debug(`[Kiro Auth] GetProfile did not return profileArn (${getProfileError.response?.status || getProfileError.message}), falling back to ListAvailableProfiles.`);
    }

    // 2. 调用 ListAvailableProfiles（先用标准 RPC target 到 q.{region}.amazonaws.com/，失败再回退旧路径）
    const candidateConfigs = [
        {
            method: 'post',
            url: rpcUrl,
            data: { maxResults: 50 },
            timeout: KIRO_CONSTANTS.LIST_PROFILES_TIMEOUT,
            headers: this._buildCommonAmzHeaders({
                target: KIRO_CONSTANTS.TARGET_LIST_AVAILABLE_PROFILES,
                maxAttempts: 1
            })
        },
        {
            method: 'post',
            url: KIRO_CONSTANTS.LIST_PROFILES_URL.replace('{{region}}', this.region),
            data: { maxResults: 50 },
            timeout: KIRO_CONSTANTS.LIST_PROFILES_TIMEOUT,
            headers: this._buildCommonAmzHeaders({
                target: KIRO_CONSTANTS.TARGET_LIST_AVAILABLE_PROFILES,
                maxAttempts: 1
            })
        }
    ];

    let lastError = null;
    for (const axiosConfig of candidateConfigs) {
        this._applySidecar(axiosConfig);
        try {
            const response = await axios.request(axiosConfig);
            const profiles = response.data?.profiles;
            if (!Array.isArray(profiles) || profiles.length === 0) {
                logger.warn('[Kiro Auth] ListAvailableProfiles returned no profiles.');
                return null;
            }

            // 优先取与当前 region 匹配的，否则回退到第一个
            const matched = profiles.find(p => p?.arn && typeof p.arn === 'string' && p.arn.includes(`:${this.region}:`));
            const picked = matched || profiles.find(p => p?.arn);
            if (!picked?.arn) {
                logger.warn('[Kiro Auth] ListAvailableProfiles returned profiles without arn.');
                return null;
            }

            if (picked.identityProvider) {
                this.identityProvider = picked.identityProvider;
            }

            if (profiles.length > 1) {
                const all = profiles.map(p => p?.arn).filter(Boolean).join(', ');
                logger.info(`[Kiro Auth] ${profiles.length} profiles available [${all}], selected ${picked.profileName || picked.arn}.`);
            }
            return picked.arn;
        } catch (error) {
            lastError = error;
        }
    }

    // 静默降级，由上层的 403 处理接手。
    const status = lastError?.response?.status;
    const detail = lastError?.response?.data?.message || lastError?.message;
    logger.warn(`[Kiro Auth] profileArn discovery failed${status ? ` (HTTP ${status})` : ''}: ${detail}`);
    return null;
}

async initializeAuth(forceRefresh = false, options = {}) {
    if (this.accessToken && !forceRefresh) {
        logger.debug('[Kiro Auth] Access token already available and not forced refresh.');
        return;
    }

    if (this._tokenRefreshPromise) {
        await this._tokenRefreshPromise;
        return;
    }

    const authOperation = (async () => {
        // Credential loading belongs to the single-flight operation. Otherwise,
        // a concurrent caller can reload an expired token while refresh is
        // writing the new token and overwrite the fresh in-memory value.
        await this.loadCredentials();

        // 只有在明确要求强制刷新，或者 AccessToken 确实缺失时，才执行刷新
        // 注意：在 V2 架构下，此方法主要由 PoolManager 的后台队列调用
        if (this.accessToken && this.accessToken.startsWith('ksk_')) return;
        if (forceRefresh || (!this.accessToken && this.refreshToken)) {
            if (!this.refreshToken) {
                throw new Error('No refresh token available to refresh access token.');
            }

            const tokenFilePath = this.credsFilePath || path.join(this.credPath, KIRO_AUTH_TOKEN_FILE);
            await this._doTokenRefresh(this.saveCredentialsToFile.bind(this), tokenFilePath, options);
        }

        if (!this.accessToken) {
            throw new Error('No access token available after initialization and refresh attempts.');
        }
    })();

    this._tokenRefreshPromise = authOperation;
    try {
        await authOperation;
    } finally {
        if (this._tokenRefreshPromise === authOperation) {
            this._tokenRefreshPromise = null;
        }
    }
}

/**
 * Helper to save credentials
 */
async saveCredentialsToFile(filePath, newData) {
    let existingData = {};
    try {
        const fileContent = await fs.readFile(filePath, 'utf8');
        try {
            existingData = JSON.parse(fileContent);
        } catch (parseError) {
            logger.warn('[Kiro Auth] JSON parse failed, attempting repair...');
            try {
                const repaired = repairJson(fileContent);
                existingData = JSON.parse(repaired);
                logger.info('[Kiro Auth] JSON repair successful');
            } catch (repairError) {
                logger.warn('[Kiro Auth] JSON repair failed, attempting field extraction...');
                const extracted = extractCredentialsFromCorruptedJson(fileContent);
                if (extracted) {
                    existingData = extracted;
                    logger.info('[Kiro Auth] Field extraction successful');
                } else {
                    logger.error('[Kiro Auth] All recovery methods failed:', repairError.message);
                    existingData = {};
                }
            }
        }
    } catch (readError) {
        if (readError.code === 'ENOENT') {
            logger.debug(`[Kiro Auth] Token file not found, creating new one: ${filePath}`);
        } else {
            logger.warn(`[Kiro Auth] Could not read existing token file ${filePath}: ${readError.message}`);
        }
    }
    const mergedData = { ...existingData, ...newData };
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await atomicWriteFile(filePath, JSON.stringify(mergedData, null, 2), { encoding: 'utf8', mode: 0o600 });
    logger.info(`[Kiro Auth] Updated token file: ${filePath}`);
};

    /**
     * 执行实际的 token 刷新操作（内部方法）
     * @param {Function} saveCredentialsToFile - 保存凭证的函数
     * @param {string} tokenFilePath - 凭证文件路径
     */
    async _doTokenRefresh(saveCredentialsToFile, tokenFilePath, options = {}) {
        try {
            const requestBody = {
                refreshToken: this.refreshToken,
            };

            const hasIdcClientCredentials = !!(this.clientId && this.clientSecret);
            const isSocialAuth = this.authMethod === KIRO_CONSTANTS.AUTH_METHOD_SOCIAL ||
                (!this.authMethod && !hasIdcClientCredentials);
            if (!this.authMethod) {
                this.authMethod = isSocialAuth ? KIRO_CONSTANTS.AUTH_METHOD_SOCIAL : 'builder-id';
                logger.warn(`[Kiro Auth] authMethod missing in credentials. Inferred ${this.authMethod} from available fields.`);
            }

            let refreshUrl = this.refreshUrl;
            if (!isSocialAuth) {
                refreshUrl = this.refreshIDCUrl;
                if (!hasIdcClientCredentials) {
                    throw new Error('IDC refresh requires clientId and clientSecret.');
                }
                requestBody.clientId = this.clientId;
                requestBody.clientSecret = this.clientSecret;
                requestBody.grantType = 'refresh_token';
            }

            let response = null;
            // 使用更短的超时时间进行 token 刷新，避免阻塞其他请求
            const refreshConfig = { timeout: KIRO_CONSTANTS.TOKEN_REFRESH_TIMEOUT };
            
            const axiosConfig = {
                method: 'post',
                url: refreshUrl,
                data: requestBody,
                ...refreshConfig
            };
            this._applySidecar(axiosConfig);

            if (isSocialAuth) {
                response = await this.axiosSocialRefreshInstance.request(axiosConfig);
                logger.info('[Kiro Auth] Token refresh social response: ok');
            } else {
                response = await this.axiosInstance.request(axiosConfig);
                logger.info('[Kiro Auth] Token refresh idc response: ok');
            }

            if (response.data && response.data.accessToken) {
                this.accessToken = response.data.accessToken;
                this.refreshToken = response.data.refreshToken || this.refreshToken;
                this.profileArn = response.data.profileArn || this.profileArn;
                const expiresIn = Number(response.data.expiresIn) || 3600;
                const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
                this.expiresAt = expiresAt;
                this._credentialsDirty = true;
                logger.info('[Kiro Auth] Access token refreshed successfully');

                // IdC refresh responses do not include profileArn. Discover it now that
                // the fresh token and expiry are installed, before the first generation
                // request and before persisting the refreshed credentials.
                await this._ensureProfileArn(isSocialAuth);

                const updatedTokenData = Object.fromEntries(KIRO_CREDENTIAL_FIELDS
                    .filter(field => this[field] !== undefined).map(field => [field, this[field]]));
                await saveCredentialsToFile(tokenFilePath, updatedTokenData);
                this._credentialsDirty = false;

                // 刷新成功，重置 PoolManager 中的刷新状态并标记为健康
                const poolManager = getProviderPoolManager();
                if (poolManager && this.uuid && !options.managedByPool) {
                    poolManager.resetProviderRefreshStatus(this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, this.uuid);
                }
            } else {
                throw new Error('Invalid refresh response: Missing accessToken');
            }
        } catch (error) {
            const status = error.response?.status;
            const responseBodyPreview = await getKiroErrorResponsePreview(error);
            const detail = responseBodyPreview || error.message;
            logger.error(`[Kiro Auth] Token refresh failed${status ? ` (HTTP ${status})` : ''}: ${detail}`);
            throw new Error(`Token refresh failed${status ? ` (HTTP ${status})` : ''}: ${detail}`);
        }
    }


    /**
     * Count tokens for a given text using Claude's official tokenizer
     * Static version for use without instance
     */
    static countTextTokens(text) {
        return countTextTokensUtil(text);
    }

    /**
     * Count tokens for a message request (compatible with Anthropic API)
     * Static version for use without instance
     */
    static countTokens(requestBody) {
        return countTokensUtil(requestBody);
    }

    /**
     * Calculate input tokens from request body
     * Static version for use without instance
     */
    static estimateInputTokens(requestBody) {
        return estimateInputTokensUtil(requestBody);
    }

    /**
     * Extract text content from OpenAI message format
     */
    getContentText(message) {
        return getContentTextUtil(message);
    }

    _convertUserContent(content, distanceFromEnd = 0, createResponse = false) {
        return convertKiroUserContent(content, {
            createResponse,
            keepImages: distanceFromEnd <= getKiroHistoryImageMessageWindow(this.config)
        });
    }

    /**
     * 清洗 tool_use 的 input 对象，移除空字符串 key 等不合法字段
     * Kiro API 不接受空字符串 key 的 JSON 对象（如 {"": "value"}）
     */
    _sanitizeToolInput(input) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            return input;
        }
        const sanitized = {};
        for (const [key, value] of Object.entries(input)) {
            if (key === '') {
                logger.info(`[Kiro] Removed empty-string key from tool input, value: ${String(value).substring(0, 100)}`);
                continue;
            }
            sanitized[key] = value;
        }
        return sanitized;
    }

    /**
     * 统一处理内容，将不同格式的内容转换为文本
     * @param {any} content - 内容对象或数组
     * @returns {string} 处理后的文本
     */
    processContent(content) {
        return processContentUtil(content);
    }

    _normalizeThinkingBudgetTokens(budgetTokens) {
        let value = Number(budgetTokens);
        if (!Number.isFinite(value) || value <= 0) {
            value = KIRO_THINKING.DEFAULT_BUDGET_TOKENS;
        }
        value = Math.floor(value);
        if (value < KIRO_THINKING.MIN_BUDGET_TOKENS) value = KIRO_THINKING.MIN_BUDGET_TOKENS;
        return Math.min(value, KIRO_THINKING.MAX_BUDGET_TOKENS);
    }

    _generateThinkingPrefix(thinking) {
        if (!thinking || typeof thinking !== 'object') return null;
        const type = String(thinking.type || '').toLowerCase().trim();

        if (type === 'enabled') {
            const budget = this._normalizeThinkingBudgetTokens(thinking.budget_tokens);
            return `<thinking_mode>enabled</thinking_mode><max_thinking_length>${budget}</max_thinking_length>`;
        }

        if (type === 'adaptive') {
            const effortRaw = typeof thinking.effort === 'string' ? thinking.effort : '';
            const effort = effortRaw.toLowerCase().trim();
            const normalizedEffort = (effort === 'low' || effort === 'medium' || effort === 'high') ? effort : 'high';
            return `<thinking_mode>adaptive</thinking_mode><thinking_effort>${normalizedEffort}</thinking_effort>`;
        }

        return null;
    }

    _hasThinkingPrefix(text) {
        if (!text) return false;
        return text.includes(KIRO_THINKING.MODE_TAG) || text.includes(KIRO_THINKING.MAX_LEN_TAG) || text.includes(KIRO_THINKING.EFFORT_TAG);
    }

    _toClaudeContentBlocksFromKiroText(content) {
        const raw = content ?? '';
        if (!raw) return [];
        
        const startPos = findRealTag(raw, KIRO_THINKING.START_TAG);
        if (startPos === -1) {
            return [{ type: "text", text: raw }];
        }
        
        const before = raw.slice(0, startPos);
        let rest = raw.slice(startPos + KIRO_THINKING.START_TAG.length);

        // Strip a single leading newline after `<thinking>` for cleaner blocks.
        if (rest.startsWith('\r\n')) rest = rest.slice(2);
        else if (rest.startsWith('\n')) rest = rest.slice(1);

        let endPosInRest = findRealThinkingEndTag(rest);
        if (endPosInRest === -1) endPosInRest = findRealThinkingEndTagAtBufferEnd(rest);

        let thinking = '';
        let after = '';
        if (endPosInRest === -1) {
            thinking = rest;
        } else {
            thinking = rest.slice(0, endPosInRest);
            after = rest.slice(endPosInRest + KIRO_THINKING.END_TAG.length);
        }
        
        if (after.startsWith('\n\n')) after = after.slice(2);
        if (isWhitespaceOnly(after)) after = '';
        
        const blocks = [];
        if (before && !isWhitespaceOnly(before)) blocks.push({ type: "text", text: before });
        blocks.push({ type: "thinking", thinking });
        if (after && !isWhitespaceOnly(after)) blocks.push({ type: "text", text: after });
        return blocks;
    }

    /**
     * Build CodeWhisperer request from OpenAI messages
     */

    async buildCodewhispererRequest(messages, model, tools = null, inSystemPrompt = null, thinking = null, outputConfig = null, reasoningEffort = null, generationParams = {}, requestOptions = {}) {
        const session = requestOptions.kiroSession || createKiroSessionContext({ ...generationParams, messages, system: inSystemPrompt });
        const conversationId = session?.conversationId || uuidv4();
        const createResponse = requestOptions.kiroCreateResponse === true;
        const origin = createResponse ? KIRO_CONSTANTS.ORIGIN_AI_EDITOR : KIRO_CONSTANTS.ORIGIN_KIRO_CLI;
        const cacheSources = kiroCacheMode(this.config) === 'off' ? null : [];
        const rememberCacheSource = (wire, content, withSystem = false) => cacheSources?.push({
            wire, content, system: withSystem ? inSystemPrompt : undefined,
            systemPrefixLength: withSystem && systemPrompt ? systemPrompt.length
                + (wire.content?.startsWith(`${systemPrompt}\n\n`) ? 2 : 0) : 0
        });
        
        // Preserve the client's instructions; identity text is explicitly opt-in.
        let systemPrompt = appendKiroPromptAdditions(flattenKiroSystemPrompt(inSystemPrompt), [getKiroIdentityPrompt(this.config)]);
        const codewhispererModel = resolveKiroModel(model, this.config);
        const additionalModelRequestFields = buildKiroAdditionalModelRequestFields(
            codewhispererModel, thinking, outputConfig, reasoningEffort,
            { createResponse, modelInfo: requestOptions.kiroModelInfo }
        );

        const processedMessages = messages.map(message => ({
            ...message,
            // The legacy protocol has no validated cross-turn reasoning contract.
            content: Array.isArray(message.content)
                ? message.content.filter(part => createResponse || message.role !== 'assistant'
                    || (part?.type !== 'thinking' && part?.type !== 'redacted_thinking'))
                : message.content
        }));

        if (processedMessages.length === 0) {
            throw new Error('No user messages found');
        }

        const requestedEffort = additionalModelRequestFields?.output_config?.effort
            || resolveKiroRequestedEffort(thinking, outputConfig, reasoningEffort);
        const promptThinking = requestedEffort && thinking && typeof thinking === 'object'
            ? { ...thinking, effort: requestedEffort } : thinking;
        const thinkingPrefix = !createResponse && shouldUseKiroThinkingPrompt(codewhispererModel, additionalModelRequestFields, this.config)
            ? this._generateThinkingPrefix(promptThinking) : null;
        if (thinkingPrefix) {
            if (!systemPrompt) {
                systemPrompt = thinkingPrefix;
            } else if (!this._hasThinkingPrefix(systemPrompt)) {
                systemPrompt = `${thinkingPrefix}\n${systemPrompt}`;
            }
        }

        // 判断最后一条消息是否为 assistant,如果是则移除
        const lastMessage = processedMessages[processedMessages.length - 1];
        if (processedMessages.length > 0 && lastMessage.role === 'assistant') {
            if (lastMessage.content?.[0]?.type === "text" && lastMessage.content[0].text === "{") {
                logger.info('[Kiro] Removing last assistant with "{" message from processedMessages');
                processedMessages.pop();
            }
        }

        if (!processedMessages.length) validateKiroGenerationRequest(model, { messages: processedMessages });

        // 移除实质为空的历史轮次（空文本、无工具调用/结果/图片/思考）。这些空轮次以前会被填成
        // "Continue" 污染上下文并撑大请求体。在合并前移除后，相邻同 role 消息会被下面的合并步骤归并，
        // 因此不会破坏 Kiro 要求的 user/assistant 交替。若过滤后为空则保留原数组，交由后续兜底逻辑处理。
        if (processedMessages.length > 1) {
            const nonEmptyMessages = processedMessages.filter(m => !isEmptyAnthropicMessage(m));
            if (nonEmptyMessages.length > 0 && nonEmptyMessages.length < processedMessages.length) {
                logger.info(`[Kiro] Removed ${processedMessages.length - nonEmptyMessages.length} empty message turn(s) before building history`);
                processedMessages.length = 0;
                processedMessages.push(...nonEmptyMessages);
            }
        }

        // 合并相邻相同 role 的消息
        const mergedMessages = [];
        for (let i = 0; i < processedMessages.length; i++) {
            const currentMsg = processedMessages[i];
            
            if (mergedMessages.length === 0) {
                mergedMessages.push(currentMsg);
            } else {
                const lastMsg = mergedMessages[mergedMessages.length - 1];
                
                // 判断当前消息和上一条消息是否为相同 role
                if (currentMsg.role === lastMsg.role) {
                    // 合并消息内容
                    if (Array.isArray(lastMsg.content) && Array.isArray(currentMsg.content)) {
                        // 如果都是数组,合并数组内容
                        lastMsg.content.push(...currentMsg.content);
                    } else if (typeof lastMsg.content === 'string' && typeof currentMsg.content === 'string') {
                        // 如果都是字符串,用换行符连接
                        lastMsg.content += '\n' + currentMsg.content;
                    } else if (Array.isArray(lastMsg.content) && typeof currentMsg.content === 'string') {
                        // 上一条是数组,当前是字符串,添加为 text 类型
                        lastMsg.content.push({ type: 'text', text: currentMsg.content });
                    } else if (typeof lastMsg.content === 'string' && Array.isArray(currentMsg.content)) {
                        // 上一条是字符串,当前是数组,转换为数组格式
                        lastMsg.content = [{ type: 'text', text: lastMsg.content }, ...currentMsg.content];
                    }
                    // logger.info(`[Kiro] Merged adjacent ${currentMsg.role} messages`);
                } else {
                    mergedMessages.push(currentMsg);
                }
            }
        }
        
        // 用合并后的消息替换原消息数组
        processedMessages.length = 0;
        processedMessages.push(...mergedMessages);

        const toolNameMaps = buildKiroToolNameMaps(tools);
        
        // Move oversized descriptions into referenced documentation, never silently truncate.
        const toolDocumentation = [];
        let toolsContext = {};
        if (tools && Array.isArray(tools) && tools.length > 0) {
            // 过滤掉 web_search 或 websearch 工具（忽略大小写）
            const filteredTools = tools.filter(tool => {
                const name = (tool.name || '').toLowerCase();
                const shouldIgnore = name === 'web_search' || name === 'websearch';
                if (shouldIgnore) {
                    logger.info(`[Kiro] Ignoring tool: ${tool.name}`);
                }
                return !shouldIgnore;
            });
            
            if (filteredTools.length === 0) {
                // 所有工具都被过滤掉了，添加一个占位工具
                logger.info('[Kiro] All tools were filtered out, adding placeholder tool');
                toolsContext = { tools: [buildKiroPlaceholderTool()] };
            } else {
                const kiroTools = filteredTools
                    .map(tool => {
                        const wireName = toolNameMaps.toKiroName(tool.name);
                        const { description, documentation } = prepareKiroToolDescription(tool, wireName, this.config);
                        if (documentation) toolDocumentation.push(documentation);

                        const entry = {
                            toolSpecification: {
                                name: wireName,
                                description,
                                inputSchema: {
                                    json: tool.input_schema || {}
                                }
                            }
                        };
                        return tool.cache_control
                            ? [entry, { cachePoint: { type: "default" } }]
                            : [entry];
                    }).flat();

                // 检查过滤后是否还有有效工具
                if (kiroTools.length === 0) {
                    logger.info('[Kiro] All tools were filtered out (empty descriptions), adding placeholder tool');
                    toolsContext = { tools: [buildKiroPlaceholderTool()] };
                } else {
                    toolsContext = { tools: kiroTools };
                }
            }
        } else {
            // tools 为空或长度为 0 时，自动添加一个占位工具
            logger.info('[Kiro] No tools provided, adding placeholder tool');
            toolsContext = { tools: [buildKiroPlaceholderTool()] };
        }

        systemPrompt = appendKiroPromptAdditions(systemPrompt, toolDocumentation);
        if (toolDocumentation.length) logger.info(`[Kiro] Preserved ${toolDocumentation.length} oversized tool description(s) in referenced documentation`);

        const instructions = createResponse ? systemPrompt : '';
        if (createResponse) systemPrompt = '';
        const history = [];
        let startIndex = 0;

        let prependSystemToCurrentMessage = false;

        // Preserve user-first history and orphan-result repair without relying on
        // an injected system prefix. Assistant-first resumes need only a placeholder.
        if (systemPrompt || processedMessages.length > 1 || processedMessages[0].role !== 'user') {
            // Keep single-turn requests as a single current message. Duplicating the same user
            // payload into history and currentMessage can make Kiro reject large agent prompts.
            if (processedMessages[0].role === 'user' && processedMessages.length === 1) {
                prependSystemToCurrentMessage = true;
            } else if (processedMessages[0].role === 'user') {
                const firstUserPayload = this._convertUserContent(processedMessages[0].content, processedMessages.length - 1, createResponse);
                // history[0] has no preceding assistantResponseMessage, so any tool result here is
                // orphaned (no matching toolUses) and Kiro rejects that shape. Inline it as text
                // instead of dropping it, matching the trimming fallback in kiro-request-guards.
                const firstUserText = firstUserPayload.toolResults.length > 0
                    ? inlineOrphanToolResults(firstUserPayload.text, firstUserPayload.toolResults)
                    : firstUserPayload.text;
                if (firstUserPayload.toolResults.length > 0) {
                    logger.info(`[Kiro] Inlined ${firstUserPayload.toolResults.length} orphaned tool result(s) from the first history message`);
                }
                const firstHistoryMsg = {
                    userInputMessage: {
                        content: systemPrompt
                            ? (firstUserText ? `${systemPrompt}\n\n${firstUserText}` : systemPrompt)
                            : (firstUserText || (createResponse ? '' : (firstUserPayload.images.length ? 'Image provided.'
                                : firstUserPayload.documents.length ? 'Document provided.' : 'Continue'))),
                        modelId: codewhispererModel,
                        origin,
                    }
                };
                if (firstUserPayload.images.length > 0) {
                    firstHistoryMsg.userInputMessage.images = firstUserPayload.images;
                }
                if (firstUserPayload.documents.length > 0) {
                    firstHistoryMsg.userInputMessage.documents = firstUserPayload.documents;
                }
                history.push(firstHistoryMsg);
                rememberCacheSource(firstHistoryMsg.userInputMessage, processedMessages[0].content, true);
                startIndex = 1; // Start processing from the second message
            } else if (!createResponse) {
                // The legacy protocol needs a user message before an assistant-first history.
                const systemEntry = {
                    userInputMessage: {
                        content: systemPrompt || '(empty placeholder)',
                        modelId: codewhispererModel,
                        origin,
                    }
                };
                history.push(systemEntry);
                rememberCacheSource(systemEntry.userInputMessage, null, true);
            }
        }

        // 按处理、合并后的消息距末尾距离保留图片，当前消息始终保留。
        for (let i = startIndex; i < processedMessages.length - 1; i++) {
            const message = processedMessages[i];
            // 计算当前消息距离最后一条消息的位置（从后往前数）
            const distanceFromEnd = (processedMessages.length - 1) - i;
            
            if (message.role === 'user') {
                const payload = this._convertUserContent(message.content, distanceFromEnd, createResponse);
                const { text, toolResults } = reconcileKiroToolResults(payload.text, payload.toolResults, history.at(-1));
                const userInputMessage = {
                    content: text,
                    modelId: codewhispererModel,
                    origin
                };
                if (payload.images.length > 0) userInputMessage.images = payload.images;
                if (payload.documents.length > 0) userInputMessage.documents = payload.documents;
                if (toolResults.length > 0) userInputMessage.userInputMessageContext = { toolResults };
                if (payload.omittedImageCount > 0 || payload.unsupportedImageCount > 0) {
                    logger.info(`[Kiro] History images: ${payload.images.length} kept, ${payload.omittedImageCount} omitted, ${payload.unsupportedImageCount} unsupported (distance from end: ${distanceFromEnd})`);
                }

                // 旧协议要求非空文本，CreateResponse 可以只发送附件或工具结果。
                const hasNonText = toolResults.length || payload.images.length || payload.documents.length;
                if (!userInputMessage.content.trim() && !(createResponse && hasNonText)) {
                    if (toolResults.length > 0) {
                        userInputMessage.content = 'Tool results provided.';
                    } else if (userInputMessage.images && userInputMessage.images.length > 0) {
                        userInputMessage.content = 'Image provided.';
                    } else if (userInputMessage.documents && userInputMessage.documents.length > 0) {
                        userInputMessage.content = 'Document provided.';
                    } else {
                        continue;
                    }
                }

                history.push({ userInputMessage });
                rememberCacheSource(userInputMessage, message.content);
            } else if (message.role === 'assistant') {
                let assistantResponseMessage = {
                    content: ''
                };
                let toolUses = [];
                
                if (Array.isArray(message.content)) {
                    for (const part of message.content) {
                        if (part.type === 'text') {
                            assistantResponseMessage.content += part.text;
                        } else if (part.type === 'tool_use') {
                            toolUses.push({
                                input: this._sanitizeToolInput(part.input),
                                name: toolNameMaps.toKiroName(part.name),
                                toolUseId: part.id
                            });
                        }
                    }
                } else {
                    assistantResponseMessage.content = this.getContentText(message);
                }

                const reasoningItems = createResponse ? buildCreateResponseReasoningItems(message.content) : [];
                if (reasoningItems.length) assistantResponseMessage.reasoningItems = reasoningItems;

                // 只添加非空字段
                if (toolUses.length > 0) {
                    assistantResponseMessage.toolUses = toolUses;
                }

                // 兜底处理空 content（正常情况下空轮次已在合并前被过滤掉）：
                // 只有工具调用时保留（content 允许为空），完全空的助手轮次则跳过，不用 "Continue" 污染。
                if ((!assistantResponseMessage.content || assistantResponseMessage.content.trim() === '') && toolUses.length === 0 && !reasoningItems.length) {
                    continue;
                }

                history.push({ assistantResponseMessage });
                rememberCacheSource(assistantResponseMessage, message.content);
            }
        }

        // Build current message
        let currentMessage = processedMessages[processedMessages.length - 1];
        let currentContent = '';
        let currentToolResults = [];
        let currentImages = [];
        let currentDocuments = [];

        // 如果最后一条消息是 assistant，需要将其加入 history，然后创建一个 user 类型的 currentMessage
        // 因为 CodeWhisperer API 的 currentMessage 必须是 userInputMessage 类型
        if (currentMessage.role === 'assistant') {
            logger.info('[Kiro] Last message is assistant, moving it to history and creating user currentMessage');
            
            // 构建 assistant 消息并加入 history
            let assistantResponseMessage = {
                content: '',
                toolUses: []
            };
            if (Array.isArray(currentMessage.content)) {
                for (const part of currentMessage.content) {
                    if (part.type === 'text') {
                        assistantResponseMessage.content += part.text;
                    } else if (part.type === 'tool_use') {
                        assistantResponseMessage.toolUses.push({
                            input: this._sanitizeToolInput(part.input),
                            name: toolNameMaps.toKiroName(part.name),
                            toolUseId: part.id
                        });
                    }
                }
            } else {
                assistantResponseMessage.content = this.getContentText(currentMessage);
            }
            if (assistantResponseMessage.toolUses.length === 0) {
                delete assistantResponseMessage.toolUses;
            }
            const reasoningItems = createResponse ? buildCreateResponseReasoningItems(currentMessage.content) : [];
            if (reasoningItems.length) assistantResponseMessage.reasoningItems = reasoningItems;
            history.push({ assistantResponseMessage });
            rememberCacheSource(assistantResponseMessage, currentMessage.content);
            
            // 设置 currentContent 为 "Continue"，因为我们需要一个 user 消息来触发 AI 继续
            currentContent = 'Continue';
        } else {
            // 最后一条消息是 user，需要确保 history 最后一个元素是 assistantResponseMessage
            // Kiro API 要求 history 必须以 assistantResponseMessage 结尾
            if (history.length > 0) {
                const lastHistoryItem = history[history.length - 1];
                if (!createResponse && !lastHistoryItem.assistantResponseMessage) {
                    // 最后一个不是 assistantResponseMessage，需要补全一个空的
                    logger.info('[Kiro] History does not end with assistantResponseMessage, adding empty one');
                    history.push({
                        assistantResponseMessage: {
                            content: 'Continue'
                        }
                    });
                }
            }
            
            const payload = this._convertUserContent(currentMessage.content, 0, createResponse);
            currentContent = payload.text;
            currentToolResults = payload.toolResults;
            currentImages = payload.images;
            currentDocuments = payload.documents;

            // Kiro API 要求 content 非空，即使本轮只有工具结果或图片。
            if (!currentContent.trim() && (!createResponse || (!currentToolResults.length && !currentImages.length && !currentDocuments.length))) {
                currentContent = currentToolResults.length > 0 ? 'Tool results provided.'
                    : currentImages.length > 0 ? 'Image provided.' : currentDocuments.length > 0 ? 'Document provided.' : 'Continue';
            }

            if (prependSystemToCurrentMessage) {
                currentContent = currentContent
                    ? `${systemPrompt}\n\n${currentContent}`
                    : systemPrompt;
            }
        }

        // A resumed/single-turn request may begin with tool results but no matching
        // assistant tool use. Keep their content and image references as plain text.
        ({ text: currentContent, toolResults: currentToolResults } = reconcileKiroToolResults(currentContent, currentToolResults, history.at(-1)));

        if (this.config.KIRO_TRUNCATION_RECOVERY !== false) {
            const notice = this._truncationRecovery?.getNotice(codewhispererModel, {
                ...generationParams, messages, system: inSystemPrompt, tools
            });
            if (notice) currentContent = appendKiroPromptAdditions(currentContent, [notice]);
        }

        const request = {
            conversationState: {
                agentTaskType: "vibe",
                chatTriggerType: KIRO_CONSTANTS.CHAT_TRIGGER_TYPE_MANUAL,
                conversationId: conversationId,
                currentMessage: {} // Will be populated as userInputMessage
            }
        };
        if (createResponse && session) {
            const { rootConversationId, agentContinuationId, agentTaskType, modeIdentifier } = session;
            if (rootConversationId) request.conversationState.rootConversationId = rootConversationId;
            if (agentContinuationId) request.conversationState.agentContinuationId = agentContinuationId;
            if (agentTaskType) request.conversationState.agentTaskType = agentTaskType;
            if (modeIdentifier) request.modeIdentifier = modeIdentifier;
        }
        
        // 只有当 history 非空时才添加（API 可能不接受空数组）
        if (history.length > 0) {
            request.conversationState.history = history;
        }

        // currentMessage 始终是 userInputMessage 类型
        // 注意：API 不接受 null 值，空字段应该完全不包含
        const userInputMessage = {
            content: currentContent,
            modelId: codewhispererModel,
            origin
        };

        // 只有当 images 非空时才添加
        if (currentImages && currentImages.length > 0) {
            userInputMessage.images = currentImages;
        }
        if (currentDocuments && currentDocuments.length > 0) {
            userInputMessage.documents = currentDocuments;
        }

        // 构建 userInputMessageContext，只包含非空字段
        const userInputMessageContext = {};
        if (currentToolResults.length > 0) {
            userInputMessageContext.toolResults = currentToolResults;
        }
        if (Object.keys(toolsContext).length > 0 && toolsContext.tools) {
            userInputMessageContext.tools = toolsContext.tools;
        }

        // 只有当 userInputMessageContext 有内容时才添加
        if (Object.keys(userInputMessageContext).length > 0) {
            userInputMessage.userInputMessageContext = userInputMessageContext;
        }

        request.conversationState.currentMessage.userInputMessage = userInputMessage;
        if (currentMessage.role === 'user') rememberCacheSource(userInputMessage, currentMessage.content, prependSystemToCurrentMessage);

        if (additionalModelRequestFields) {
            request.additionalModelRequestFields = additionalModelRequestFields;
        }

        const requestProfileArn = createResponse ? this.profileArn : resolveKiroRequestProfileArn(this.authMethod, this.profileArn);
        if (requestProfileArn != null) {
            request.profileArn = requestProfileArn;
        }

        const inference = buildKiroInferenceConfig(generationParams, this.config.KIRO_ENABLE_INFERENCE_CONFIG !== false);
        if (inference && !createResponse) request.inferenceConfig = inference;
        if (instructions) request.instructions = instructions;
        await normalizeKiroImages(request, this.config, requestOptions.signal);
        const normalized = guardKiroPayload(request, this.config);
        const cacheSourceInfo = cacheSources ? captureKiroCacheSources(cacheSources, {
            messages, tools, system: inSystemPrompt, cache_control: generationParams.cache_control
        }, { byReference: createResponse && normalized === request }) : null;
        if (cacheSourceInfo) cacheSourceInfo.sessionKey = session?.key;
        const guarded = createResponse
            ? guardKiroPayload(buildKiroCreateResponseBody(normalized, KIRO_PLACEHOLDER_TOOL_NAME, cacheSourceInfo), this.config)
            : normalized;
        const imageStats = getKiroImagePayloadStats(normalized);
        if (imageStats.imageCount > 0) {
            logger.info(`[Kiro] Converted request images: ${imageStats.imageCount}; base64 payload: ${imageStats.imageBase64Bytes} bytes`);
        }

        Object.defineProperty(guarded, '_kiroToolNameMaps', {
            value: toolNameMaps,
            enumerable: false
        });
        if (cacheSourceInfo) Object.defineProperty(guarded, '_kiroCacheSourceInfo', { value: cacheSourceInfo });

        // 监控钩子：内部请求转换
        if (this.config?._monitorRequestId) {
            try {
                const { getPluginManager } = await import('../../core/plugin-manager.js');
                const pluginManager = getPluginManager();
                if (pluginManager) {
                    await pluginManager.executeHook('onInternalRequestConverted', {
                        requestId: this.config._monitorRequestId,
                        internalRequest: guarded,
                        converterName: createResponse ? 'buildKiroCreateResponseBody' : 'buildCodewhispererRequest'
                    });
                }
            } catch (e) {
                logger.error('[Kiro] Error calling onInternalRequestConverted hook:', e.message);
            }
        }

        // fs.writeFile('claude-kiro-request'+Date.now()+'.json', JSON.stringify(request));
        return guarded;
    }

    parseEventStreamChunk(rawData, toolNameMaps = null) {
        const rawBuf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(String(rawData || ''), 'utf8');
        let fullContent = '';
        let reasoningContent = '';
        let tokenUsage = null;
        let contextUsagePercentage = null;
        const toolCalls = [];
        let currentToolCallDict = null;
        // 记录被忽略的占位工具调用 id（详见 KIRO_PLACEHOLDER_TOOL_NAME 说明）
        const ignoredToolUseIds = new Set();

        // 1. 优先尝试标准 AWS Event Stream 二进制帧解析（与 decode_eventstream.py 一致）
        const { events: frameEvents } = this.parseAwsEventStreamBuffer(rawBuf);
        if (frameEvents.length > 0) {
            for (const event of frameEvents) {
                if (event.type === 'content' && event.data) {
                    fullContent += event.data;
                } else if (event.type === 'reasoning' && event.data) {
                    reasoningContent += event.data;
                } else if (event.type === 'tokenUsage' && event.data) {
                    tokenUsage = event.data;
                } else if (event.type === 'contextUsage' && event.data?.contextUsagePercentage !== undefined) {
                    contextUsagePercentage = event.data.contextUsagePercentage;
                } else if (event.type === 'toolUse' && event.data) {
                    const tc = event.data;
                    if (tc.name === KIRO_PLACEHOLDER_TOOL_NAME || (tc.toolUseId && ignoredToolUseIds.has(tc.toolUseId))) {
                        if (tc.toolUseId && !ignoredToolUseIds.has(tc.toolUseId)) {
                            logger.warn(`[Kiro] Model attempted to call placeholder tool '${KIRO_PLACEHOLDER_TOOL_NAME}'; dropping it (no real tools were available for this request).`);
                            ignoredToolUseIds.add(tc.toolUseId);
                        }
                        continue;
                    }
                    if (currentToolCallDict && currentToolCallDict.id !== tc.toolUseId) {
                        toolCalls.push(currentToolCallDict);
                        currentToolCallDict = null;
                    }
                    if (!currentToolCallDict) {
                        currentToolCallDict = {
                            id: tc.toolUseId,
                            type: "function",
                            function: {
                                name: toolNameMaps?.fromKiroName ? toolNameMaps.fromKiroName(tc.name) : tc.name,
                                arguments: ""
                            }
                        };
                    }
                    if (tc.input) {
                        currentToolCallDict.function.arguments += normalizeKiroToolInput(tc.input);
                    }
                    if (tc.stop) {
                        try {
                            const args = JSON.parse(currentToolCallDict.function.arguments);
                            currentToolCallDict.function.arguments = JSON.stringify(args);
                        } catch (e) {
                            logger.warn(`[Kiro] Tool call arguments not valid JSON: ${currentToolCallDict.function.arguments}`);
                        }
                        toolCalls.push(currentToolCallDict);
                        currentToolCallDict = null;
                    }
                } else if (event.type === 'toolUseInput' && event.data) {
                    if (currentToolCallDict && event.data.input) {
                        currentToolCallDict.function.arguments += normalizeKiroToolInput(event.data.input);
                    }
                } else if (event.type === 'toolUseStop' && event.data?.stop) {
                    if (currentToolCallDict) {
                        try {
                            const args = JSON.parse(currentToolCallDict.function.arguments);
                            currentToolCallDict.function.arguments = JSON.stringify(args);
                        } catch (e) {
                            logger.warn(`[Kiro] Tool call arguments not valid JSON: ${currentToolCallDict.function.arguments}`);
                        }
                        toolCalls.push(currentToolCallDict);
                        currentToolCallDict = null;
                    }
                }
            }
        } else {
            // 2. 回退到文本正则匹配（兼容已经被转成 utf8 导致二进制帧长度失真的响应）
            const rawStr = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData);
            const sseEventRegex = /:message-typeevent(\{[^]*?(?=:event-type|$))/g;
            const legacyEventRegex = /event(\{.*?(?=event\{|$))/gs;

            let matches = [...rawStr.matchAll(sseEventRegex)];
            if (matches.length === 0) {
                matches = [...rawStr.matchAll(legacyEventRegex)];
            }

            for (const match of matches) {
                const potentialJsonBlock = match[1];
                if (!potentialJsonBlock || potentialJsonBlock.trim().length === 0) {
                    continue;
                }

                let searchPos = 0;
                while ((searchPos = potentialJsonBlock.indexOf('}', searchPos + 1)) !== -1) {
                    const jsonCandidate = potentialJsonBlock.substring(0, searchPos + 1).trim();
                    try {
                        const eventData = JSON.parse(jsonCandidate);

                        if (eventData.name && eventData.toolUseId) {
                            if (eventData.name === KIRO_PLACEHOLDER_TOOL_NAME || ignoredToolUseIds.has(eventData.toolUseId)) {
                                if (!ignoredToolUseIds.has(eventData.toolUseId)) {
                                    logger.warn(`[Kiro] Model attempted to call placeholder tool '${KIRO_PLACEHOLDER_TOOL_NAME}'; dropping it (no real tools were available for this request).`);
                                    ignoredToolUseIds.add(eventData.toolUseId);
                                }
                            } else {
                                if (!currentToolCallDict) {
                                    currentToolCallDict = {
                                        id: eventData.toolUseId,
                                        type: "function",
                                        function: {
                                            name: toolNameMaps?.fromKiroName ? toolNameMaps.fromKiroName(eventData.name) : eventData.name,
                                            arguments: ""
                                        }
                                    };
                                }
                                if (eventData.input) {
                                    currentToolCallDict.function.arguments += normalizeKiroToolInput(eventData.input);
                                }
                                if (eventData.stop) {
                                    try {
                                        const args = JSON.parse(currentToolCallDict.function.arguments);
                                        currentToolCallDict.function.arguments = JSON.stringify(args);
                                    } catch (e) {
                                        logger.warn(`[Kiro] Tool call arguments not valid JSON: ${currentToolCallDict.function.arguments}`);
                                    }
                                    toolCalls.push(currentToolCallDict);
                                    currentToolCallDict = null;
                                }
                            }
                        } else if (eventData.reasoningText !== undefined || eventData.text !== undefined) {
                            reasoningContent += (eventData.reasoningText ?? eventData.text ?? '');
                        } else if (!eventData.followupPrompt && eventData.content) {
                            fullContent += eventData.content;
                        }
                        break;
                    } catch (e) {
                        continue;
                    }
                }
            }
        }

        // 如果还有未完成的工具调用，添加到列表中
        if (currentToolCallDict) {
            toolCalls.push(currentToolCallDict);
        }

        // 检查解析后文本中的 bracket 格式工具调用
        const bracketToolCalls = parseBracketToolCalls(fullContent);
        if (bracketToolCalls) {
            toolCalls.push(...bracketToolCalls);
            // 从响应文本中移除工具调用文本
            for (const tc of bracketToolCalls) {
                const funcName = tc.function.name;
                const escapedName = funcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const pattern = new RegExp(`\\[Called\\s+${escapedName}\\s+with\\s+args:\\s*\\{[^}]*(?:\\{[^}]*\\}[^}]*)*\\}\\]`, 'gs');
                fullContent = fullContent.replace(pattern, '');
            }
            fullContent = fullContent.trim();
        }

        const uniqueToolCalls = restoreKiroToolCallNames(deduplicateToolCalls(toolCalls), toolNameMaps);
        return {
            content: fullContent || '',
            reasoningContent: reasoningContent || '',
            toolCalls: uniqueToolCalls,
            tokenUsage,
            contextUsagePercentage
        };
    }
 

    /**
     * 调用 API 并处理错误重试
     */
    async callApi(method, model, body, isRetry = false, retryCount = 0) {
        if (!this.isInitialized) await this.initialize();
        const maxRetries = kiroRetryBudget(this.config.REQUEST_MAX_RETRIES);
        const baseDelay = this.config.REQUEST_BASE_DELAY ?? 1000; // 1 second base delay

        // 处理不同格式的请求体（messages 或 contents）
        let messages = body.messages;
        if (!messages && body.contents) {
            // 将 Gemini 格式的 contents 转换为 messages 格式
            messages = body.contents.map(content => ({
                role: content.role || 'user',
                content: content.parts?.map(part => part.text).join('') || ''
            }));
        }
        
        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            throw new Error('No messages found in request body');
        }

        const requestOptions = { kiroCreateResponse: this._usesCreateResponse() };
        const requestData = await this.buildCodewhispererRequest(messages, model, body.tools, body.system, body.thinking,
            body.output_config, body.reasoning_effort, body, requestOptions);
        try {
            const axiosConfig = {
                ...this._buildGenerationHttpRequest(model, requestData, retryCount, maxRetries, requestOptions.kiroCreateResponse),
                responseType: 'arraybuffer'
            };
            const instructions = this._prefetchCreateResponseInstructions(axiosConfig, requestData, requestOptions);
            await kiroAccountBudget.reserve(kiroBudgetKey(this), this.config, undefined,
                () => waitForKiroRequestSlot(this.config));
            const response = await this._requestGeneration(axiosConfig, requestData, requestOptions, instructions);
            response._kiroToolNameMaps = requestData._kiroToolNameMaps;
            return response;
        } catch (error) {
            if (error.isKiroAccountUnavailable) throw error;
            const status = error.response?.status;
            if (status === 400 || status === 429 || status >= 500) {
                const body = error.response?.data;
                let raw = body;
                if (Buffer.isBuffer(body)) raw = body.toString('utf8');
                else if (typeof body?.read === 'function') raw = await getNormalizedErrorResponseText(error, { rawBody: true });
                if (raw !== body) error.response.data = raw;
                if (applyKiroErrorPolicy(error, raw)) throw error;
            }
            const errorCode = error.code;
            const errorMessage = error.message || '';
            
            // 检查是否为可重试的网络错误
            const isNetworkError = isRetryableNetworkError(error);
            
            // Handle 401 (Unauthorized) - refresh UUID first, then try to refresh token
            if (status === 401 && !isRetry) {
                logger.info('[Kiro] Received 401. Refreshing UUID and triggering background refresh via PoolManager...');
                await normalizeProviderErrorMessage(error, {
                    status: 401,
                    context: 'callApi',
                    suffix: 'triggering auto-refresh'
                });
                
                this._handleUnauthorizedCredential(error, '401 Unauthorized - Triggering auto-refresh', requestOptions);
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }
    
            // Handle 402 (Payment Required / Quota Exceeded) - verify usage and mark as unhealthy with recovery time
            if (status === 402 && !isRetry) {
                await this._handle402Error(error, 'callApi');
            }

            // Handle 403 (Forbidden). Most Kiro 403s are account/policy/quota/profile issues,
            // not expired access tokens, so do not blindly refresh.
            if (status === 403 && !isRetry) {
                await this._handleForbiddenCredentialError(error, 'callApi');
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                error.kiroAccountScoped = true;
                throw error;
            }

            // Handle 429 (Too Many Requests) - switch credential; only account-scoped throttles skip the baseDelay wait
            if (status === 429) {
                const delay = error.kiroAccountScoped ? 0 : baseDelay;
                logger.info(`[Kiro] Received 429 (Too Many Requests), ${kiroThrottleLogDetail(error)}. Waiting ${delay}ms before switching credential...`);
                await normalizeProviderErrorMessage(error, { status: 429, context: 'callApi' });
                if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }

            // Handle 5xx server errors - wait baseDelay then switch credential
            if (status >= 500 && status < 600) {
                logger.info(`[Kiro] Received ${status} server error. Waiting ${baseDelay}ms before switching credential...`);
                await normalizeProviderErrorMessage(error, { status, context: 'callApi' });
                await new Promise(resolve => setTimeout(resolve, baseDelay));
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }

            // Handle network errors (ECONNRESET, ETIMEDOUT, etc.) with exponential backoff
            if (isNetworkError && retryCount < maxRetries) {
                const delay = baseDelay * Math.pow(2, retryCount);
                const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                logger.info(`[Kiro] Network error (${errorIdentifier}). Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await new Promise(resolve => setTimeout(resolve, delay));
                return this.callApi(method, model, body, isRetry, retryCount + 1);
            }

            if (error.response && error.response.data) {
                const responseBodyPreview = await getKiroErrorResponsePreview(error);
                if (responseBodyPreview) {
                    logger.error('[Kiro] Error response body:', responseBodyPreview);
                }
            }
            logger.error(`[Kiro] API call failed (Status: ${status}, Code: ${errorCode}):`, error.message);
            throw error;
        }
    }

    async _isRefreshableForbidden(error) {
        const text = (await getNormalizedErrorResponseText(error)).toLowerCase();
        if (!text) return false;

        const nonRefreshablePatterns = [
            'temporarily is suspended',
            'temporarily suspended',
            'disabled',
            'violation of terms',
            'terms of service',
            'appeal',
            'quota',
            'limit exceeded',
            'payment required',
            'not authorized to access',
            'not allowed'
        ];
        if (nonRefreshablePatterns.some(pattern => text.includes(pattern))) {
            return false;
        }

        const tokenRelated = text.includes('token') ||
            text.includes('authorization') ||
            text.includes('authenticate') ||
            text.includes('credential');
        const refreshableAuthState = text.includes('expired') ||
            text.includes('invalid') ||
            text.includes('unauthorized');

        return tokenRelated && refreshableAuthState;
    }

    async _handleForbiddenCredentialError(error, context, options = {}) {
        const responseText = await getNormalizedErrorResponseText(error, options);
        options.signal?.throwIfAborted();
        await this._applyForbiddenCredentialState(error, context, responseText, options);
    }

    _buildForbiddenReason(context, responseText, tokenRelated = false) {
        return buildHttpErrorReason(403, context, responseText, {
            suffix: tokenRelated ? 'token-related' : ''
        });
    }

    _buildNormalizedForbiddenError(error, responseText) {
        const responseSnippet = responseText ? responseText.substring(0, 500) : '';

        if (responseSnippet) {
            logger.warn(`[Kiro] 403 response body: ${responseSnippet}`);
        }

        return responseText ? {
            ...error,
            response: {
                ...error?.response,
                data: responseText
            }
        } : error;
    }

    async _applyForbiddenCredentialState(error, context, responseText, options = {}) {
        const responseSnippet = responseText ? responseText.substring(0, 500) : '';
        if (responseSnippet) {
            logger.warn(`[Kiro] 403 response body (${context}): ${responseSnippet}`);
        }

        const normalizedError = this._buildNormalizedForbiddenError(error, responseText);

        const refreshable = await this._isRefreshableForbidden(normalizedError);
        options.signal?.throwIfAborted();
        if (refreshable) {
            const reason = this._buildForbiddenReason(context, responseText, true);
            logger.info(`[Kiro] Received token-related 403 in ${context}. Marking credential as needs refresh.`);
            this._markCredentialNeedRefresh(reason, error);
            error.message = reason;
        } else {
            const reason = this._buildForbiddenReason(context, responseText, false);
            logger.info(`[Kiro] Received non-refreshable 403 in ${context}. Marking credential as unhealthy without refresh.`);
            this._markCredentialUnhealthy(reason, error);
            error.message = reason;
        }
    }

    /**
     * Helper method to refresh the current credential's UUID
     * Used when encountering 401 errors to get a fresh identity
     * @returns {string|null} - The new UUID, or null if refresh failed
     * @private
     */
    _refreshUuid() {
        const poolManager = getProviderPoolManager();
        if (poolManager && this.uuid) {
            const newUuid = poolManager.refreshProviderUuid(this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, {
                uuid: this.uuid
            });
            return newUuid;
        } else {
            logger.warn(`[Kiro] Cannot refresh UUID: poolManager=${!!poolManager}, uuid=${this.uuid}`);
            return null;
        }
    }

    _handleUnauthorizedCredential(error, reason, options = {}) {
        if (options._kiroIsStaleCredentialAttempt?.()) {
            logger.info('[Kiro] Ignoring a credential rejection from before the completed refresh.');
            error.credentialMarkedUnhealthy = true;
            error.kiroCredentialRefresh = true;
            error.kiroRefreshUuid = this.uuid;
            return;
        }
        const newUuid = this._refreshUuid();
        if (newUuid) {
            logger.info(`[Kiro] UUID refreshed: ${this.uuid} -> ${newUuid}`);
            this.uuid = newUuid;
        }
        this._markCredentialNeedRefresh(reason, error);
    }

    /**
     * Helper method to mark the current credential as unhealthy
     * @param {string} reason - The reason for marking unhealthy
     * @param {Error} [error] - Optional error object to attach the marker to
     * @returns {boolean} - Whether the credential was successfully marked as unhealthy
     * @private
     */
    _markCredentialNeedRefresh(reason, error = null) {
        const poolManager = getProviderPoolManager();
        if (poolManager && this.uuid) {
            logger.info(`[Kiro] Marking credential ${this.uuid} as needs refresh. Reason: ${reason}`);
            // 使用新的 markProviderNeedRefresh 方法代替 markProviderUnhealthyImmediately
            poolManager.markProviderNeedRefresh(this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, {
                uuid: this.uuid
            });
            // Attach marker to error object to prevent duplicate marking in upper layers
            if (error) {
                error.credentialMarkedUnhealthy = true;
                error.kiroCredentialRefresh = true;
                error.kiroRefreshUuid = this.uuid;
            }
            return true;
        } else {
            logger.warn(`[Kiro] Cannot mark credential as unhealthy: poolManager=${!!poolManager}, uuid=${this.uuid}`);
            return false;
        }
    }
    
    /**
     * Helper method to mark the current credential as unhealthy
     * @param {string} reason - The reason for marking unhealthy
     * @param {Error} [error] - Optional error object to attach the marker to
     * @returns {boolean} - Whether the credential was successfully marked as unhealthy
     * @private
     */
    _markCredentialUnhealthy(reason, error = null) {
        const poolManager = getProviderPoolManager();
        if (poolManager && this.uuid) {
            logger.info(`[Kiro] Marking credential ${this.uuid} as unhealthy. Reason: ${reason}`);
            poolManager.markProviderUnhealthyImmediately(this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, {
                uuid: this.uuid
            }, reason);
            // Attach marker to error object to prevent duplicate marking in upper layers
            if (error) {
                error.credentialMarkedUnhealthy = true;
            }
            return true;
        } else {
            logger.warn(`[Kiro] Cannot mark credential as unhealthy: poolManager=${!!poolManager}, uuid=${this.uuid}`);
            return false;
        }
    }

    /**
     * Helper method to mark the current credential as unhealthy with a scheduled recovery time
     * Used for quota exhaustion (402) where quota resets at a specific time (e.g., 1st of next month)
     * @param {string} reason - The reason for marking unhealthy
     * @param {Error} [error] - Optional error object to attach the marker to
     * @param {Date} [recoveryTime] - The time when the credential should be marked healthy again
     * @returns {boolean} - Whether the credential was successfully marked as unhealthy
     * @private
     */
    _markCredentialUnhealthyWithRecovery(reason, error = null, recoveryTime = null) {
        const poolManager = getProviderPoolManager();
        if (poolManager && this.uuid) {
            logger.info(`[Kiro] Marking credential ${this.uuid} as unhealthy with recovery time. Reason: ${reason}, Recovery: ${recoveryTime?.toISOString()}`);
            poolManager.markProviderUnhealthyWithRecoveryTime(this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, {
                uuid: this.uuid
            }, reason, recoveryTime);
            // Attach marker to error object to prevent duplicate marking in upper layers
            if (error) {
                error.credentialMarkedUnhealthy = true;
            }
            return true;
        } else {
            logger.warn(`[Kiro] Cannot mark credential as unhealthy: poolManager=${!!poolManager}, uuid=${this.uuid}`);
            return false;
        }
    }

    /**
     * 计算下月1日 00:00:00 UTC 时间
     * @returns {Date} 下月1日的 Date 对象
     * @private
     */
    _getNextMonthFirstDay() {
        const now = new Date();
        return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
    }

    /**
     * 处理 402 错误（配额耗尽）
     * 验证用量限制并标记凭证为不健康，设置恢复时间为下月1日
     * @param {Error} error - 原始错误对象
     * @param {string} context - 错误发生的上下文（如 'callApi', 'stream'）
     * @throws {Error} 抛出带有切换凭证标记的错误
     * @private
     */
    async _handle402Error(error, context = 'unknown', options = {}) {
        const { signal } = options;
        logger.info(`[Kiro] Received 402 (Quota Exceeded) in ${context}. Verifying usage limits...`);
        // Read a streamed body once so its upstream reason can be logged; normalization reuses it.
        const body = error.response?.data;
        if (typeof body?.on === 'function' && typeof body.read === 'function') {
            const raw = await getNormalizedErrorResponseText(error, { rawBody: true, signal });
            try { error.response.data = JSON.parse(raw); } catch { error.response.data = raw; }
        }
        // Kiro IDE distinguishes usage limits from OVERAGE_REQUEST_LIMIT_EXCEEDED by this field.
        const upstreamReason = kiroErrorReason(error.response?.data) || 'none';
        const { reason: verifiedReason } = await normalizeProviderErrorMessage(error, {
            ...options,
            status: 402,
            context,
            suffix: 'quota exceeded'
        });
        try {
            // Verify usage limits to confirm quota exhaustion
            const usageLimits = await this.getUsageLimits({ signal });
            signal?.throwIfAborted();
            // 基础额度用完后试用/奖励额度仍可用，需合计剩余额度再决定是否锁号
            const remaining = getKiroRemainingCredits(usageLimits);
            if (remaining !== null && remaining >= KIRO_CREDIT_EPSILON) {
                // 账号仍有额度但本次请求被拒（如试用额度不覆盖该模型）：只让本次请求换号，
                // 不锁到下月，避免把剩余额度闲置并让整个号池返回 503。
                logger.warn(`[Kiro] 402 in ${context} but ${remaining.toFixed(2)} credits remain (trial/bonus), upstream reason: ${upstreamReason}. Switching credential for this request without marking unhealthy.`);
                error.quotaExhausted = true;
                // 同一模型大概率继续被拒；上层据此对（账号, 模型）短暂冷却，账号对其他模型仍可用。
                error.kiroModelRejected = true;
            } else {
                logger.info(`[Kiro] Quota confirmed exhausted: ${remaining === null ? 'no usage breakdown' : `${remaining.toFixed(2)} credits remain`}, upstream reason: ${upstreamReason}`);
                // Calculate recovery time: 1st day of next month at 00:00:00 UTC
                const nextMonth = this._getNextMonthFirstDay();
                this._markCredentialUnhealthyWithRecovery(verifiedReason, error, nextMonth);
            }
        } catch (usageError) {
            signal?.throwIfAborted();
            logger.warn('[Kiro] Failed to verify usage limits:', usageError.message);
            // If we can't verify, still mark as unhealthy with recovery time
            const nextMonth = this._getNextMonthFirstDay();
            const { reason: fallbackReason } = await normalizeProviderErrorMessage(error, {
                ...options,
                status: 402,
                context,
                suffix: 'quota exceeded (unverified)'
            });
            this._markCredentialUnhealthyWithRecovery(fallbackReason, error, nextMonth);
        }
        // Mark error for credential switch without recording error count
        error.shouldSwitchCredential = true;
        error.skipErrorCount = true;
        error.kiroAccountScoped = true;
        throw error;
    }

    _processApiResponse(response) {
        const toolNameMaps = response?._kiroToolNameMaps;
        const rawData = response.data;
        const rawResponseText = Buffer.isBuffer(rawData) ? rawData.toString('utf8') : String(rawData || '');
        //logger.info(`[Kiro] Raw response length: ${rawResponseText.length}`);
        if (rawResponseText.includes("[Called")) {
            logger.info("[Kiro] Raw response contains [Called marker.");
        }

        // 1. Parse structured events and bracket calls from parsed content
        const parsedFromEvents = this.parseEventStreamChunk(rawData, toolNameMaps);
        let fullResponseText = parsedFromEvents.content;
        const reasoningContent = parsedFromEvents.reasoningContent || '';
        let allToolCalls = [...parsedFromEvents.toolCalls]; // clone
        //logger.info(`[Kiro] Found ${allToolCalls.length} tool calls from event stream parsing.`);

        // 2. Crucial fix from Python example: Parse bracket tool calls from the original raw response
        const rawBracketToolCalls = parseBracketToolCalls(rawResponseText);
        if (rawBracketToolCalls) {
            //logger.info(`[Kiro] Found ${rawBracketToolCalls.length} bracket tool calls in raw response.`);
            allToolCalls.push(...restoreKiroToolCallNames(rawBracketToolCalls, toolNameMaps));
        }

        // 2.5. 兜底过滤：占位工具 no_tool_available 理论上只会走结构化事件分支（已在
        // parseEventStreamChunk 中忽略），这里再兜底一次，防止它以 bracket 文本格式
        // ("[Called no_tool_available with args: {}]") 漏网被当作真实工具调用转发出去。
        const beforePlaceholderFilter = allToolCalls.length;
        allToolCalls = allToolCalls.filter(tc => tc?.function?.name !== KIRO_PLACEHOLDER_TOOL_NAME);
        if (allToolCalls.length !== beforePlaceholderFilter) {
            logger.warn(`[Kiro] Dropped placeholder tool '${KIRO_PLACEHOLDER_TOOL_NAME}' call(s) from non-stream response (no real tools were available for this request).`);
        }

        // 3. Deduplicate all collected tool calls
        const uniqueToolCalls = deduplicateToolCalls(allToolCalls);
        //logger.info(`[Kiro] Total unique tool calls after deduplication: ${uniqueToolCalls.length}`);

        // 4. Clean up response text by removing all tool call syntax from the final text.
        // The text from parseEventStreamChunk is already partially cleaned.
        // We re-clean here with all unique tool calls to be certain.
        if (uniqueToolCalls.length > 0) {
            for (const tc of uniqueToolCalls) {
                const funcName = tc.function.name;
                const escapedName = funcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const pattern = new RegExp(`\\[Called\\s+${escapedName}\\s+with\\s+args:\\s*\\{[^}]*(?:\\{[^}]*\\}[^}]*)*\\}\\]`, 'gs');
                fullResponseText = fullResponseText.replace(pattern, '');
            }
            fullResponseText = fullResponseText.trim();
        }
        
        // 5. Final content cleanup: convert escaped newlines to literal newlines
        fullResponseText = fullResponseText.replace(/(?<!\\)\\n/g, '\n');
        const cleanReasoning = reasoningContent.replace(/(?<!\\)\\n/g, '\n');
        
        //logger.info(`[Kiro] Final response text after tool call cleanup: ${fullResponseText}`);
        //logger.info(`[Kiro] Final tool calls after deduplication: ${JSON.stringify(uniqueToolCalls)}`);
        return {
            responseText: fullResponseText,
            reasoningText: cleanReasoning,
            toolCalls: uniqueToolCalls,
            tokenUsage: parsedFromEvents.tokenUsage || null,
            contextUsagePercentage: parsedFromEvents.contextUsagePercentage ?? null
        };
    }

    async generateContent(model, requestBody, options = {}) {
        let message;
        const blocks = new Map();
        for await (const event of this.generateContentStream(model, requestBody, { ...options, kiroOutputMode: 'unary', kiroToolStreamMode: 'validated' })) {
            if (event.type === 'message_start') message = { ...event.message,
                stop_reason: event.message.stop_reason ?? null, stop_sequence: event.message.stop_sequence ?? null, content: [] };
            else if (event.type === 'content_block_start') blocks.set(event.index, { ...event.content_block });
            else if (event.type === 'content_block_delta') {
                const block = blocks.get(event.index);
                if (event.delta.type === 'text_delta') block.text = (block.text || '') + event.delta.text;
                else if (event.delta.type === 'thinking_delta') block.thinking = (block.thinking || '') + event.delta.thinking;
                else if (event.delta.type === 'signature_delta') block.signature = (block.signature || '') + event.delta.signature;
                else if (event.delta.type === 'input_json_delta') block._arguments = (block._arguments || '') + event.delta.partial_json;
            } else if (event.type === 'message_delta') {
                if (Object.hasOwn(event.delta, 'stop_reason')) message.stop_reason = event.delta.stop_reason;
                if (Object.hasOwn(event.delta, 'stop_sequence')) message.stop_sequence = event.delta.stop_sequence;
                if (Object.hasOwn(event.delta, 'stop_details')) message.stop_details = event.delta.stop_details;
                message.usage = { ...message.usage, ...event.usage };
                copyKiroUsageDetails(event.usage, message.usage);
            }
        }
        if (!message) throw createKiroEmptyResponseError();
        message.content = [...blocks.values()].map(block => {
            if (block.type === 'tool_use') {
                block.input = JSON.parse(block._arguments || '{}');
                delete block._arguments;
            }
            return block;
        });
        return message;
    }

    /**
     * 按 AWS Event Stream 标准帧格式解析（基于 Buffer）。
     * 帧格式: [4B totalLen][4B headersLen][4B preludeCRC][headers][payload][4B msgCRC]
     * 相比旧的 indexOf('{') shape-based 解析，这里按 totalLen 精确切帧，
     * 不会被帧头二进制里的 { 字节误导，彻底解决分片边界导致的卡死。
     * 输入 buffer 为 Buffer；返回 { events, remaining:Buffer }，events 格式与旧解析器一致。
     */
    parseAwsEventStreamBuffer(buffer) {
        const { frames, remaining } = decodeKiroFrames(buffer, this.config?.KIRO_MAX_FRAME_BYTES);
        return { events: this.parseAwsEventStreamFrames(frames), remaining };
    }

    parseAwsEventStreamFrames(frames) {
        const events = [];
        for (const { headers, data } of frames) {
            const type = headers[':event-type']?.toLowerCase();
            if (type === 'invalidstateevent') {
                if (isKiroReasoningExtraction(data.reason)) {
                    events.push({ type: 'metadata', data: { stopReason: data.reason,
                        stopDetails: { refusal: { explanation: data.message } } } });
                } else {
                    events.push({ type: 'invalidState', data });
                }
                continue;
            }
            for (const field of ['content', 'text', 'name', 'toolUseId', 'signature', 'redactedContent']) {
                if (type === 'reasoningcontentevent' && ['text', 'signature', 'redactedContent'].includes(field) && data[field] === null) continue;
                if (data[field] !== undefined && typeof data[field] !== 'string') throw kiroIntegrityError(`invalid ${field} field`);
            }
            if (type === 'metadataevent' || Object.hasOwn(data, 'stopReason') || Object.hasOwn(data, 'stop_reason')
                || getKiroMetadataStopReason(data) === 'refusal') {
                events.push({ type: 'metadata', data });
            }
            if (data.usage && typeof data.usage === 'object') events.push({ type: 'usage', data: data.usage });
            if (type !== 'metadataevent' && readKiroTokenUsage(data)) {
                events.push({ type: 'tokenUsage', data });
            }
            if (type === 'tokenusageevent') continue;
            if (type === 'meteringevent') {
                const metering = readKiroMetering(data);
                if (metering) events.push({ type: 'metering', data: metering });
                continue;
            }
            if (type === 'tooluseevent' || data.toolUseId || data.name && data.input !== undefined) {
                const toolUseId = data.toolUseId || data.toolUseID || data.tool_use_id;
                if (data.name) events.push({ type: 'toolUse', data: { ...data, toolUseId } });
                else if (data.input !== undefined) events.push({ type: 'toolUseInput', data: { ...data, toolUseId } });
                else if (data.stop !== undefined) events.push({ type: 'toolUseStop', data: { ...data, toolUseId } });
            } else if (data.contextUsagePercentage !== undefined) {
                events.push({ type: 'contextUsage', data });
            } else if (type === 'reasoningcontentevent' || data.text !== undefined || typeof data.reasoningText === 'string') {
                events.push({ type: 'reasoning', data: data.text ?? data.reasoningText, signature: data.signature, redactedContent: data.redactedContent });
            } else if (data.content !== undefined && !data.followupPrompt) {
                events.push({ type: 'content', data: data.content });
            }
        }
        return events;
    }


    /**
     * 真正的流式 API 调用 - 使用 responseType: 'stream'
     */
    async * streamApiReal(method, model, body, isRetry = false, retryCount = 0, options = {}) {
        // Keep request-local routing state private while passing its pinned
        // transport through retries. Callers may reuse or freeze their options.
        options = { ...options };
        if (options.kiroCacheAccounting) options.kiroCacheAccounting.attempt = null;
        const attemptStartedAt = performance.now();
        const requestStartedAt = options.kiroTiming?.startedAt ?? attemptStartedAt;
        const { signal } = options;
        signal?.throwIfAborted();
        if (!this.isInitialized) await waitForKiroOperation(this.initialize(), signal);
        const maxRetries = kiroRetryBudget(this.config.REQUEST_MAX_RETRIES);
        const baseDelay = this.config.REQUEST_BASE_DELAY ?? 1000;

        // 处理不同格式的请求体（messages 或 contents）
        let messages = body.messages;
        if (!messages && body.contents) {
            // 将 Gemini 格式的 contents 转换为 messages 格式
            messages = body.contents.map(content => ({
                role: content.role || 'user',
                content: content.parts?.map(part => part.text).join('') || ''
            }));
        }
        
        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            throw new Error('No messages found in request body');
        }

        options.kiroCreateResponse ??= this._usesCreateResponse();
        const buildStartedAt = performance.now();
        const requestData = await this.buildCodewhispererRequest(messages, model, body.tools, body.system, body.thinking,
            body.output_config, body.reasoning_effort, body, options);
        const buildMs = performance.now() - buildStartedAt;
        signal?.throwIfAborted();
        const toolNameMaps = requestData._kiroToolNameMaps;

        let stream = null;
        const onAbort = () => {
            if (stream && typeof stream.destroy === 'function') stream.destroy();
        };
        // catch 需要根据该状态判断能否安全地从头重试，因此必须与 try/catch 同级。
        // 一旦产出过内容，流中途断线就不能重发（会导致内容重复/错位）。
        let hasYieldedContent = false;
        const transport = new AbortController();
        const forwardAbort = () => transport.abort(signal.reason);
        let firstTimer, idleTimer, totalTimer, timeoutError;
        let meaningfulEventSeen = false;
        const timeoutMs = (key, fallback) => {
            const value = Number(this.config[key] ?? fallback);
            return Number.isFinite(value) && value >= 0 ? value : fallback;
        };
        const expire = kind => {
            timeoutError = kiroIntegrityError(`${kind} timeout`);
            timeoutError.status = 504;
            // The session binding forms at response headers, so a stalled account is the bound
            // one; the same-body retry must not be routed straight back to it.
            timeoutError.preferOtherAccount = true;
            transport.abort(timeoutError);
            if (stream && !stream.destroyed) stream.destroy(timeoutError);
        };
        const armIdle = () => {
            clearTimeout(idleTimer);
            const ms = timeoutMs('KIRO_STREAM_IDLE_TIMEOUT_MS', 120000);
            if (meaningfulEventSeen && ms > 0) idleTimer = setTimeout(() => expire('stream idle'), ms);
        };
        const clearTimers = () => { clearTimeout(firstTimer); clearTimeout(idleTimer); clearTimeout(totalTimer); };
        const trace = createKiroRequestTrace(this, model, options, KIRO_PLACEHOLDER_TOOL_NAME);
        trace?.requestShape(body, requestData);
        let attemptError;
        let upstreamComplete = false;
        let refusalCategory;

        try {
            const axiosConfig = {
                ...this._buildGenerationHttpRequest(model, requestData, retryCount, maxRetries, options.kiroCreateResponse),
                responseType: 'stream',
                // Application deadlines own this attempt, including pauses for
                // downstream backpressure. Do not inherit Axios's socket timer.
                timeout: 0,
                signal: transport.signal
            };
            const instructions = this._prefetchCreateResponseInstructions(axiosConfig, requestData, options, trace);
            const queuedAt = performance.now();
            await kiroAccountBudget.reserve(kiroBudgetKey(this), this.config, signal,
                () => waitForKiroRequestSlot(this.config, signal));
            signal?.addEventListener('abort', forwardAbort, { once: true });
            if (signal?.aborted) forwardAbort();
            const firstMs = timeoutMs('KIRO_FIRST_EVENT_TIMEOUT_MS', 30000);
            const totalMs = timeoutMs('KIRO_STREAM_TOTAL_TIMEOUT_MS', 0);
            if (firstMs > 0) firstTimer = setTimeout(() => expire('first meaningful event'), firstMs);
            if (totalMs > 0) totalTimer = setTimeout(() => expire('stream total'), totalMs);
            // Transport selection: determine once per request, reuse across retries
            if (!options._transportContext) {
                options._transportContext = selectKiroSidecarTransport(this.config);
                if (options._transportContext.kind === 'kiro-sidecar') {
                    logger.info(`[Kiro Stream] Using ${options._transportContext.tlsSidecar ? 'kiro-sidecar -> tls-sidecar (uTLS)' : 'kiro-sidecar'} transport`);
                }
            }
            if (options._transportContext.kind === 'kiro-sidecar') {
                // Pin both exits after the start queue. A normal retry must not
                // change routes just because another account tripped the circuit.
                if (options._kiroProxyRoute === undefined) {
                    options._kiroProxyRoute = selectKiroProxyRoute(this.config);
                }
            }
            const upstreamStartedAt = performance.now();
            trace?.dispatch(queuedAt, upstreamStartedAt);
            options.allowKiroSidecar = true;
            const bindSession = getProviderPoolManager()?.captureKiroSessionBinding?.(
                this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, this.uuid, options.kiroSession?.key);
            const responseOperation = this._requestGeneration(axiosConfig, requestData, options, instructions, trace, body);
            // Start background accounting only after dispatch, so it overlaps
            // upstream work without blocking response processing on this thread.
            try { options.onUpstreamDispatch?.(); } catch { /* surfaced by the accounting caller */ }
            const response = await responseOperation;
            bindSession?.();

            stream = response.data;
            signal?.addEventListener('abort', onAbort, { once: true });
            signal?.throwIfAborted();
            const headersAt = performance.now();
            trace?.headers();
            // Keep the legacy observer hook separate from background accounting.
            // The count now starts at dispatch and no longer runs in this hook.
            try { options.onUpstreamHeaders?.(); } catch { /* retried lazily by the caller */ }
            const hookMs = performance.now() - headersAt;
            logger.info(`[Kiro Stream] Upstream headers: ${Math.round(headersAt - upstreamStartedAt)}ms; queue: ${Math.round(upstreamStartedAt - queuedAt)}ms; build: ${Math.round(buildMs)}ms; header hook: ${Math.round(hookMs)}ms; elapsed: ${Math.round(performance.now() - requestStartedAt)}ms`);
            let firstEventLogged = false;
            const maxFrameBytes = this.config.KIRO_MAX_FRAME_BYTES;
            const responseStream = options.kiroCreateResponse ? new KiroCreateResponseStream(maxFrameBytes) : null;
            const frameBuffer = responseStream ? null : new KiroFrameBuffer(maxFrameBytes);
            const parseFrames = chunk => this.parseAwsEventStreamFrames(frameBuffer.push(chunk));
            async function* readEventBatches() {
                for await (const chunk of stream) {
                    if (meaningfulEventSeen) armIdle();
                    yield responseStream ? responseStream.push(chunk) : parseFrames(chunk);
                }
                if (responseStream) yield responseStream.finish();
                else frameBuffer.finish();
            }

            for await (const events of readEventBatches()) {
                // Preserve every valid delta; matching text is not proof of a replay.
                for (const event of events) {
                    trace?.accept(event);
                    signal?.throwIfAborted();
                    const stopReason = event.type === 'metadata' ? getKiroMetadataStopReason(event.data) : null;
                    if (stopReason === 'refusal') {
                        refusalCategory = kiroRefusalLogCategory(event.data, refusalCategory);
                    }
                    if (refusalCategory && !['metadata', 'usage', 'metering', 'contextUsage', 'tokenUsage'].includes(event.type)) continue;
                    if (event.type === 'invalidState') {
                        const error = new Error(`[Kiro] InvalidStateEvent: ${event.data.message || event.data.reason || 'unknown'}`);
                        error.kiroInvalidState = event.data;
                        throw error;
                    }
                    if (event.type === 'content' && event.data ||
                        event.type === 'reasoning' && (event.data || event.signature || event.redactedContent) ||
                        event.type === 'toolUse' && event.data.name !== KIRO_PLACEHOLDER_TOOL_NAME ||
                        stopReason === 'refusal') {
                        meaningfulEventSeen = true;
                        clearTimeout(firstTimer);
                    }
                    if (!firstEventLogged && (
                        (event.type === 'content' && event.data) ||
                        (event.type === 'reasoning' && (event.data || event.signature || event.redactedContent)) ||
                        event.type === 'toolUse'
                    )) {
                        firstEventLogged = true;
                        logger.info(`[Kiro Stream] First upstream ${event.type} event: ${Math.round(performance.now() - upstreamStartedAt)}ms; elapsed: ${Math.round(performance.now() - requestStartedAt)}ms`);
                    }
                    if (event.type === 'content' && event.data) {
                        hasYieldedContent = true;
                        clearTimeout(idleTimer);
                        yield { type: 'content', content: event.data };
                        armIdle();
                    } else if (event.type === 'reasoning') {
                        hasYieldedContent = true;
                        clearTimeout(idleTimer);
                        yield { type: 'reasoning', reasoning: event.data, signature: event.signature, redactedContent: event.redactedContent };
                        armIdle();
                    } else if (event.type === 'toolUse') {
                        hasYieldedContent = true;
                        const toolUse = {
                            ...event.data,
                            name: toolNameMaps?.fromKiroName ? toolNameMaps.fromKiroName(event.data?.name) : event.data?.name
                        };
                        clearTimeout(idleTimer);
                        yield { type: 'toolUse', toolUse };
                        armIdle();
                    } else if (event.type === 'toolUseInput') {
                        hasYieldedContent = true;
                        clearTimeout(idleTimer);
                        yield { type: 'toolUseInput', toolUseId: event.data.toolUseId, input: event.data.input, stop: event.data.stop };
                        armIdle();
                    } else if (event.type === 'toolUseStop') {
                        clearTimeout(idleTimer);
                        yield { type: 'toolUseStop', toolUseId: event.data.toolUseId, stop: event.data.stop };
                        armIdle();
                    } else if (event.type === 'metadata') {
                        clearTimeout(idleTimer);
                        yield { type: 'metadata', data: event.data, stopReason };
                        armIdle();
                    } else if (['usage', 'metering'].includes(event.type)) {
                        clearTimeout(idleTimer);
                        yield { type: event.type, data: event.data };
                        armIdle();
                    } else if (event.type === 'contextUsage') {
                        clearTimeout(idleTimer);
                        yield { type: 'contextUsage', contextUsagePercentage: event.data.contextUsagePercentage };
                        armIdle();
                    } else if (event.type === 'tokenUsage') {
                        clearTimeout(idleTimer);
                        yield { type: 'tokenUsage', data: event.data };
                        armIdle();
                    }
                }
            }
            upstreamComplete = true;
        } catch (error) {
            clearTimers();
            if (!signal?.aborted && timeoutError) error = timeoutError;
            attemptError = error;
            // 确保出错时关闭流
            if (stream && typeof stream.destroy === 'function') {
                stream.destroy();
            } else if (typeof error.response?.data?.destroy === 'function') {
                // Axios has already rejected this non-2xx response and removed
                // its signal listener. Keep the error body in our lifecycle too.
                stream = error.response.data;
                signal?.addEventListener('abort', onAbort, { once: true });
            }
            
            // Cancellation is not an upstream failure and must never retry or
            // switch credentials, even if destroying a socket reports a reset.
            if (signal?.aborted) throw error;
            // A failure while draining ancillary frames must not replay a confirmed refusal.
            if (refusalCategory) {
                logger.warn('[Kiro Stream] Upstream closed with an error after a refusal; keeping the refusal');
                return;
            }
            if (error.isKiroAccountUnavailable) throw error;

            // A body reset or local-hop failure must never reach AWS account handling.
            if (options._transportContext?.kind === 'kiro-sidecar' && !error.response
                && error.code !== 'KIRO_STREAM_INTEGRITY' && !error.isKiroSidecarError) {
                markKiroSidecarError(error, 'SIDECAR_TRANSPORT_ERROR', isRetryableNetworkError(error));
            }
            if (error.isKiroSidecarError) {
                error.skipErrorCount = true;
                error.shouldSwitchCredential = false;
                error.isRetryableUpstreamResponseFailure = false;
                // A connect timeout already consumed a full dial deadline. Limit those
                // replays separately while keeping the shared network retry ceiling.
                const connectTimeout = error.code === 'CONNECT_TIMEOUT';
                const connectRetries = options._kiroConnectRetries ?? 0;
                const connectLimit = kiroRetryBudget(this.config.KIRO_SIDECAR_CONNECT_MAX_RETRIES, 1);
                const proxyRoute = options._kiroProxyRoute;
                const dialFailed = !hasYieldedContent && error.kiroBeforeSend === true && proxyRoute?.finish?.('failed');
                const retry = canRetryKiroSidecar(error, proxyRoute) && !hasYieldedContent && retryCount < maxRetries
                    && (!connectTimeout || connectRetries < connectLimit);
                const delay = retry ? baseDelay * Math.pow(2, retryCount) : 0;
                const now = performance.now();
                const detail = `[Kiro Stream] sidecar code=${error.code} status=${error.response?.status ?? error.status ?? 'none'}`
                    + ` phase=${error.kiroSidecarPhase ?? 'unknown'}` + (proxyRoute ? ` route=${proxyRoute.kind}` : '')
                    + ` transport=${options._transportContext?.tlsSidecar ? 'rust+go' : 'rust'} proxy=${error.kiroProxyType ?? 'unknown'}`
                    + ` attempt=${retryCount + 1} attemptMs=${Math.round(now - attemptStartedAt)} elapsedMs=${Math.round(now - requestStartedAt)}`;
                if (retry) {
                    if (dialFailed) options._kiroProxyRoute = proxyRoute.fallback;
                    logger.warn(`${detail}${dialFailed ? ' fallback=global' : ''} retryInMs=${delay}`);
                    if (connectTimeout) options._kiroConnectRetries = connectRetries + 1;
                    trace?.finish(error);
                    transport.abort();
                    await sleep(delay, undefined, { signal });
                    yield* this.streamApiReal(method, model, body, isRetry, retryCount + 1, options);
                    return;
                }
                logger.error(`${detail} retry=false`);
                error.kiroStreamFailureLogged = true;
                throw error;
            }

            const status = error.response?.status;
            if (status === 400 || status === 429 || status >= 500) {
                const body = error.response?.data;
                const raw = typeof body?.read === 'function'
                    ? await getNormalizedErrorResponseText(error, { rawBody: true, signal }) : body;
                if (raw !== body) error.response.data = raw;
                if (applyKiroErrorPolicy(error, raw)) throw error;
            }
            const errorCode = error.code;
            const errorMessage = error.message || '';
            
            // 检查是否为可重试的网络错误
            const isNetworkError = isRetryableNetworkError(error);
            
            // Handle 401 (Unauthorized) - try to refresh token first
            if (status === 401 && !isRetry) {
                logger.info('[Kiro] Received 401 in stream. Triggering background refresh via PoolManager...');
                await normalizeProviderErrorMessage(error, {
                    signal,
                    status: 401,
                    context: 'stream',
                    suffix: 'triggering auto-refresh'
                });
                
                this._handleUnauthorizedCredential(error, '401 Unauthorized in stream - Triggering auto-refresh', options);
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }
            
            // Handle 402 (Payment Required / Quota Exceeded) - verify usage and mark as unhealthy with recovery time
            if (status === 402 && !isRetry) {
                await this._handle402Error(error, 'stream', { signal });
            }

            // Handle 403 (Forbidden). Most Kiro 403s are account/policy/quota/profile issues,
            // not expired access tokens, so do not blindly refresh.
            if (status === 403 && !isRetry) {
                await this._handleForbiddenCredentialError(error, 'stream', { signal });
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                error.kiroAccountScoped = true;
                throw error;
            }

            // Handle 429 (Too Many Requests) - switch credential; only account-scoped throttles skip the baseDelay wait
            if (status === 429) {
                // An account-scoped throttle is already cooled down; the next account need not wait.
                const delay = error.kiroAccountScoped ? 0 : baseDelay;
                logger.info(`[Kiro] Received 429 (Too Many Requests) in stream, ${kiroThrottleLogDetail(error)}. Waiting ${delay}ms before switching credential...`);
                await normalizeProviderErrorMessage(error, { status: 429, context: 'stream', signal });
                if (delay > 0) await sleep(delay, undefined, { signal });
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }

            // Handle 5xx server errors - wait baseDelay then switch credential
            if (status >= 500 && status < 600) {
                logger.info(`[Kiro] Received ${status} server error in stream. Waiting ${baseDelay}ms before switching credential...`);
                await normalizeProviderErrorMessage(error, { status, context: 'stream', signal });
                await sleep(baseDelay, undefined, { signal });
                // Mark error for credential switch without recording error count
                error.shouldSwitchCredential = true;
                error.skipErrorCount = true;
                throw error;
            }

            // Handle network errors (ECONNRESET, ETIMEDOUT, etc.) with exponential backoff
            // 只在尚未产出任何内容时才从头重试：若已经 yield 过内容，
            // 从头重发会导致已发送部分与重试响应重复/错位，故中途断线不重试。
            if (isNetworkError && retryCount < maxRetries && !hasYieldedContent) {
                trace?.finish(error);
                const delay = baseDelay * Math.pow(2, retryCount);
                const errorIdentifier = errorCode || errorMessage.substring(0, 50);
                logger.info(`[Kiro] Network error (${errorIdentifier}) in stream. Retrying in ${delay}ms... (attempt ${retryCount + 1}/${maxRetries})`);
                await sleep(delay, undefined, { signal });
                yield* this.streamApiReal(method, model, body, isRetry, retryCount + 1, options);
                return;
            }
            if (isNetworkError && hasYieldedContent) {
                logger.warn(`[Kiro] Network error (${errorCode || 'stream'}) after content already sent; not retrying to avoid duplication. Ending stream.`);
            }

            if (error.response && error.response.data) {
                const responseBodyPreview = await getKiroErrorResponsePreview(error, 500, { signal });
                if (responseBodyPreview) {
                    logger.error('[Kiro] Stream error response body:', responseBodyPreview);
                }
            }
            // Application deadlines carry a local status. Do not route them
            // through the HTTP 5xx credential handling above.
            const phase = status != null ? 'http_error' : !stream ? 'waiting_headers'
                : meaningfulEventSeen ? 'streaming' : 'waiting_first_event';
            logger.error(`[Kiro] Stream API call failed (Status: ${status ?? error.status ?? 'none'}, Code: ${errorCode ?? 'unknown'}):`,
                error.message, `phase=${phase} attempt=${retryCount + 1} elapsedMs=${Math.round(performance.now() - requestStartedAt)}`);
            if (error === timeoutError) error.kiroStreamFailureLogged = true;
            throw error;
        } finally {
            // Release an inconclusive half-open probe, including cancellation.
            options._kiroProxyRoute?.finish?.();
            if (refusalCategory) {
                logger.info(`[Kiro Stream] Upstream refusal: model=${model} messageId=${options.kiroMessageId ?? 'unavailable'} category=${refusalCategory}`);
            }
            trace?.finish(attemptError, upstreamComplete);
            clearTimers();
            signal?.removeEventListener('abort', forwardAbort);
            transport.abort();
            signal?.removeEventListener('abort', onAbort);
            // 确保流被关闭，释放资源
            if (stream && typeof stream.destroy === 'function') {
                stream.destroy();
            }
        }
    }

    // 保留旧的非流式方法用于 generateContent
    async streamApi(method, model, body, isRetry = false, retryCount = 0) {
        try {
            return await this.callApi(method, model, body, isRetry, retryCount);
        } catch (error) {
            logger.error('[Kiro] Error calling API:', error);
            throw error;
        }
    }

    // 真正的流式传输实现（内部原始生成器：在首个上游事件前产出 message_start，随后产出实时事件）
    //
    // 注意：这个方法本身不对外暴露——对外的 generateContentStream 是下面的薄包装，
    // 它会缓存这里第一次产出的 message_start，直到确认收到过至少一个有意义的事件
    // （文本/工具调用/思考/明确拒绝）才真正转发给调用方。这样即使这里在流结束前检测到
    // 完全空的响应并抛错，调用方也从未收到过任何数据，可以安全地整体重试。
    async * _generateContentStreamRaw(model, requestBody, options = {}) {
        const streamStartedAt = performance.now();
        options = { ...options, kiroTiming: options.kiroTiming || { startedAt: streamStartedAt } };
        const requestStartedAt = options.kiroTiming.startedAt;
        options.kiroTiming.mode = options.kiroOutputMode || 'stream';
        const incrementalTools = options.kiroToolStreamMode === 'incremental';
        options.kiroTiming.toolStreamMode = incrementalTools ? 'incremental' : 'validated';
        const { signal } = options;
        signal?.throwIfAborted();
        validateKiroGenerationRequest(model, requestBody);
        buildKiroInferenceConfig(requestBody, this.config.KIRO_ENABLE_INFERENCE_CONFIG !== false);
        if (!this.isInitialized) await waitForKiroOperation(this.initialize(), signal);
        signal?.throwIfAborted();

        // 临时存储 monitorRequestId
        if (requestBody._monitorRequestId) {
            this.config._monitorRequestId = requestBody._monitorRequestId;
            delete requestBody._monitorRequestId;
        }
        if (requestBody._requestBaseUrl) {
            delete requestBody._requestBaseUrl;
        }
        
        const authStartedAt = performance.now();
        await waitForKiroOperation(this._prepareAccessTokenForRequest('generateContentStream', options), signal);
        signal?.throwIfAborted();
        if (!options.kiroHealthCheck) this._scheduleCredentialRefresh();
        const authFinishedAt = performance.now();
        
        const finalModel = resolveKiroModel(model, this.config);
        const capabilities = this.config.KIRO_DYNAMIC_MODELS === true ? await this.listModels(options) : null;
        const modelsFinishedAt = performance.now();
        const modelInfo = capabilities?.models.find(item => item.name === finalModel || item.name === model);
        if (modelInfo) options.kiroModelInfo = modelInfo;
        const outputLimit = modelInfo?.tokenLimits?.maxOutputTokens;
        if (Number.isFinite(outputLimit) && requestBody.max_tokens > outputLimit) {
            const error = new Error('max_tokens exceeds the discovered model output limit');
            error.status = 400; error.response = { status: 400 }; error.skipErrorCount = true; throw error;
        }
        logger.info(`[Kiro] Calling generateContentStream with model: ${finalModel} (real streaming)`);

        let inputTokens = 0;
        let contextUsagePercentage = null;
        const messageId = `${uuidv4()}`;

        const thinkingType = requestBody?.thinking?.type;
        const thinkingRequested = typeof thinkingType === 'string' &&
            (thinkingType.toLowerCase() === 'enabled' || thinkingType.toLowerCase() === 'adaptive');

        const streamState = {
            thinkingRequested,
            buffer: '',
            pendingTextBeforeThinking: '',
            inThinking: false,
            thinkingExtracted: false,
            thinkingBlockIndex: null,
            textBlockIndex: null,
            nextBlockIndex: 0,
            stoppedBlocks: new Set(),
            stripThinkingLeadingNewline: false,
            stripTextLeadingNewlinesAfterThinking: false,
            hasVisibleText: false,
            hasTextOutput: false,
            hasThinkingContent: false,
        };
        const textForTokenCount = [];
        const toolCalls = [];
        // Opt-in per-call tool timing; the clock shares the request origin with the downstream summary.
        const toolOrigin = Number.isFinite(requestStartedAt) ? requestStartedAt : streamStartedAt;
        const toolClock = this.config.KIRO_REQUEST_TRACE === true ? () => Math.round(performance.now() - toolOrigin) : null;
        const toolAssembler = new KiroToolAssembler(this.config.KIRO_MAX_TOOL_ARGUMENT_BYTES, this.config.KIRO_MAX_TOOL_CALLS, toolClock);
        // Internal toolUseId -> timing record so the writer can pair downstream writes; never logged.
        if (toolClock) options.kiroTiming.toolTraces = new Map();
        const toolNameMaps = buildKiroToolNameMaps(requestBody.tools);
        const requestedTools = new Set(Array.isArray(requestBody.tools) ? requestBody.tools.map(tool => tool?.name).filter(Boolean) : []);
        const bracketParser = new KiroBracketToolParser(name => name === KIRO_PLACEHOLDER_TOOL_NAME ||
            requestedTools.has(toolNameMaps.fromKiroName(name)), () => toolAssembler.maxBytes - toolAssembler.bytes);
        const hasTextBeforeThinking = () => streamState.hasTextOutput || bracketParser.hasPendingContent;
        const nativeToolSignatures = new Set();
        const legacyToolSignatures = new Set();
        const unmatchedLegacyTools = new Set();
        const toolSignature = (name, input) => crypto.createHash('sha256')
            .update(name).update('\0').update(JSON.stringify(input)).digest('hex');
        // CreateResponse confirms calls at response.completed. Hold later text and
        // reasoning in order even when arguments must be validated before emission.
        options.kiroCreateResponse ??= this._usesCreateResponse();
        const toolStream = (incrementalTools || options.kiroCreateResponse) ? new KiroToolStream(toolAssembler, {
            maxQueueBytes: this.config.KIRO_MAX_TOOL_STREAM_QUEUE_BYTES,
            maxQueueEvents: this.config.KIRO_MAX_TOOL_STREAM_QUEUE_EVENTS,
            placeholderName: KIRO_PLACEHOLDER_TOOL_NAME,
            shouldStream: () => incrementalTools && legacyToolSignatures.size === 0
        }) : null;

        const ensureBlockStart = (blockType) => {
            if (blockType === 'thinking') {
                if (streamState.thinkingBlockIndex != null &&
                    !streamState.stoppedBlocks.has(streamState.thinkingBlockIndex)) return [];
                const idx = streamState.nextBlockIndex++;
                streamState.thinkingBlockIndex = idx;
                return [{
                    type: "content_block_start",
                    index: idx,
                    content_block: { type: "thinking", thinking: "" }
                }];
            }
            if (blockType === 'text') {
                if (streamState.textBlockIndex != null &&
                    !streamState.stoppedBlocks.has(streamState.textBlockIndex)) return [];
                const idx = streamState.nextBlockIndex++;
                streamState.textBlockIndex = idx;
                return [{
                    type: "content_block_start",
                    index: idx,
                    content_block: { type: "text", text: "" }
                }];
            }
            return [];
        };

        const stopBlock = (index) => {
            if (index == null) return [];
            if (streamState.stoppedBlocks.has(index)) return [];
            streamState.stoppedBlocks.add(index);
            const events = [];
            if (index === streamState.thinkingBlockIndex && streamState.pendingSignature) {
                events.push({ type: 'content_block_delta', index,
                    delta: { type: 'signature_delta', signature: streamState.pendingSignature } });
                streamState.pendingSignature = null;
            }
            events.push({ type: "content_block_stop", index });
            return events;
        };

        const createPlainTextDeltaEvents = (text) => {
            if (!text) return [];
            streamState.hasTextOutput = true;
            if (!isWhitespaceOnly(text)) {
                if (!streamState.hasVisibleText) {
                    logger.info(`[Kiro Stream] First visible text: ${Math.round(performance.now() - streamStartedAt)}ms; prior thinking: ${streamState.hasThinkingContent}; elapsed: ${Math.round(performance.now() - requestStartedAt)}ms`);
                }
                streamState.hasVisibleText = true;
            }
            const events = [];
            // Anthropic 内容块不能重叠；正文开始前先关闭仍处于打开状态的思考块。
            events.push(...stopBlock(streamState.thinkingBlockIndex));
            events.push(...ensureBlockStart('text'));
            // 将转义的换行符转换为真实换行符，确保流式输出显示正常
            const decodedText = text.replace(/(?<!\\)\\n/g, '\n');
            textForTokenCount.push(decodedText);
            events.push({
                type: "content_block_delta",
                index: streamState.textBlockIndex,
                delta: { type: "text_delta", text: decodedText }
            });
            return events;
        };

        const createThinkingDeltaEvents = (thinking, native = false) => {
            if (!thinking) return [];
            streamState.hasThinkingContent = true;
            const events = [];
            // 兼容内联 <thinking> 出现在正文后的情况，保证任一时刻只有一个内容块打开。
            events.push(...stopBlock(streamState.textBlockIndex));
            events.push(...ensureBlockStart('thinking'));
            // Only legacy inline text needs unescaping. Native JSON was already decoded;
            // changing a literal backslash would make its signed content inconsistent.
            const outputThinking = native ? thinking : thinking.replace(/(?<!\\)\\n/g, '\n');
            textForTokenCount.push(outputThinking);
            events.push({
                type: "content_block_delta",
                index: streamState.thinkingBlockIndex,
                delta: { type: "thinking_delta", thinking: outputThinking }
            });
            return events;
        };

        function* pushEvents(events) {
            for (const ev of events) {
                yield ev;
            }
        }

        const emitCompletedTools = (completed) => {
            const events = [];
            for (const call of completed) {
                // Only signatures that passed deduplication and produced output
                // count as an earlier legacy emission, not merely parsed tools.
                const priorLegacyEmitted = legacyToolSignatures.size > 0;
                const signature = toolSignature(call.name, call.input);
                if (call.legacy) {
                    if (nativeToolSignatures.has(signature) || legacyToolSignatures.has(signature)) continue;
                    legacyToolSignatures.add(signature);
                    unmatchedLegacyTools.add(signature);
                } else {
                    nativeToolSignatures.add(signature);
                    // Suppress only the alternate representation, never two
                    // separate native IDs that legitimately share arguments.
                    if (unmatchedLegacyTools.delete(signature)) continue;
                }
                events.push(...stopBlock(streamState.textBlockIndex), ...stopBlock(streamState.thinkingBlockIndex));
                const index = streamState.nextBlockIndex++;
                const toolTrace = toolClock ? toolAssembler.traceFor(call.toolUseId) : null;
                if (toolTrace) {
                    toolTrace.emittedMs ??= toolClock();
                    toolTrace.priorLegacyEmitted = priorLegacyEmitted;
                    options.kiroTiming.toolTraces?.set(call.toolUseId, toolTrace);
                }
                events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.toolUseId, name: call.name, input: {} } });
                events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: call.arguments } });
                events.push({ type: 'content_block_stop', index });
                toolCalls.push(call);
            }
            return events;
        };

        const streamToolEvents = event => {
            if (event.type === 'toolStreamBoundary') return flushPendingContent();
            const call = event.call;
            if (event.type === 'toolStreamStart') {
                const events = [...stopBlock(streamState.textBlockIndex), ...stopBlock(streamState.thinkingBlockIndex)];
                call.streamBlockIndex = streamState.nextBlockIndex++;
                if (call.trace) {
                    call.trace.emittedMs ??= toolClock();
                    call.trace.priorLegacyEmitted = legacyToolSignatures.size > 0;
                    options.kiroTiming.toolTraces?.set(call.id, call.trace);
                }
                events.push({ type: 'content_block_start', index: call.streamBlockIndex,
                    content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
                return events;
            }
            if (event.type === 'toolStreamDelta') return [{ type: 'content_block_delta', index: call.streamBlockIndex,
                delta: { type: 'input_json_delta', partial_json: event.fragment } }];
            const completed = { toolUseId: call.id, name: call.name, input: call.input, arguments: call.arguments };
            if (!event.incremental) return emitCompletedTools([completed]);
            nativeToolSignatures.add(toolSignature(call.name, call.input));
            toolCalls.push(completed);
            return stopBlock(call.streamBlockIndex);
        };

        const emitLegacyParts = parts => {
            const events = [];
            for (const part of parts) {
                if (part.type === 'text') events.push(...createPlainTextDeltaEvents(part.text));
                else {
                    const name = toolNameMaps.fromKiroName(part.name);
                    if (name === KIRO_PLACEHOLDER_TOOL_NAME) continue;
                    const signature = toolSignature(name, part.input);
                    if (nativeToolSignatures.has(signature) || legacyToolSignatures.has(signature)) continue;
                    const tool = { name, input: part.arguments, stop: true };
                    if (toolStream) {
                        // The scheduler owns native output, including calls
                        // already assembled behind queued text. Emit this
                        // validated legacy call directly instead of relying on
                        // the assembler's shared arrival-order drain.
                        const { call } = toolAssembler.feedUpdates(tool, { legacy: true });
                        events.push(...emitCompletedTools([{ toolUseId: call.id, name: call.name,
                            input: call.input, arguments: call.arguments, legacy: true }]));
                    } else {
                        events.push(...emitCompletedTools(toolAssembler.feed(tool, { legacy: true })));
                    }
                }
            }
            return events;
        };
        const createTextDeltaEvents = text => {
            const events = [];
            // Account each validated call before decoding the next one in the
            // same wire delta; a frame cannot stage tools beyond the budget.
            bracketParser.feed(text, part => events.push(...emitLegacyParts([part])));
            return events;
        };

        // A change of content kind is a hard boundary: tag/escape lookahead
        // belongs before the following reasoning/tool block, never after it.
        const flushPendingContent = ({ discardIncompleteTool = false } = {}) => {
            const events = [];
            let buffered = streamState.buffer;
            streamState.buffer = '';
            if (streamState.inThinking) {
                if (streamState.stripThinkingLeadingNewline) {
                    if (buffered.startsWith('\r\n')) buffered = buffered.slice(2);
                    else if (buffered.startsWith('\n')) buffered = buffered.slice(1);
                }
                const end = findRealThinkingEndTagAtBufferEnd(buffered);
                if (end !== -1) buffered = buffered.slice(0, end);
                events.push(...createThinkingDeltaEvents(buffered), ...stopBlock(streamState.thinkingBlockIndex));
                streamState.inThinking = false;
                streamState.thinkingExtracted = true;
                streamState.stripThinkingLeadingNewline = false;
            } else {
                buffered = `${streamState.pendingTextBeforeThinking}${buffered}`;
                if (streamState.stripTextLeadingNewlinesAfterThinking) {
                    if (buffered.startsWith('\r\n\r\n')) buffered = buffered.slice(4);
                    else if (buffered.startsWith('\n\n')) buffered = buffered.slice(2);
                }
                if (buffered) events.push(...createTextDeltaEvents(buffered));
            }
            streamState.pendingTextBeforeThinking = '';
            streamState.stripTextLeadingNewlinesAfterThinking = false;
            events.push(...emitLegacyParts(bracketParser.finish({ discardIncompleteTool })));
            return events;
        };

        const tokenController = new AbortController();
        const cancelTokenCount = () => tokenController.abort(signal?.reason);
        signal?.addEventListener('abort', cancelTokenCount, { once: true });
        if (signal?.aborted) cancelTokenCount();
        try {
            let outputTokens = 0;
            let upstreamStopReason = null;
            let upstreamStopSequence = null;
            let upstreamUsage = {};
            let nativeUsage = null;
            let metering = null;
            let refusalDetails = null;
            let loggedLenientStopReason = false;
            // 记录被忽略的占位工具调用 id（详见 KIRO_PLACEHOLDER_TOOL_NAME 说明）
            const ignoredToolUseIds = new Set();
            let ignoredLegacyTool = false;

            logger.info(`[Kiro Timing] Provider preparation: initialize: ${Math.round(authStartedAt - streamStartedAt)}ms; auth: ${Math.round(authFinishedAt - authStartedAt)}ms; models: ${Math.round(modelsFinishedAt - authFinishedAt)}ms; elapsed: ${Math.round(performance.now() - requestStartedAt)}ms`);

            // Preserve initial usage for ordinary streams. Estimate mode already
            // starts at zero and only needs local counts when provider usage is missing.
            let inputCountOperation;
            const getEstimatedInputTokens = () => inputCountOperation ||= (async () => {
                const countStartedAt = performance.now();
                const count = await this.estimateInputTokensAsync(requestBody, { signal: tokenController.signal });
                options.kiroTiming.inputCountMs = Math.round(performance.now() - countStartedAt);
                logger.info(`[Kiro Timing] Background input estimate: ${options.kiroTiming.inputCountMs}ms; elapsed: ${Math.round(performance.now() - requestStartedAt)}ms`);
                return count;
            })();
            const startInputCount = kiroCacheMode(this.config) === 'estimate' ? undefined
                : () => { void getEstimatedInputTokens().catch(() => {}); };
            let messageStartSent = false;
            // 1. Send message_start before the first content/tool event.
            const messageStart = async () => {
                if (messageStartSent) return [];
                messageStartSent = true;
                return [{
                    type: "message_start",
                    message: {
                        id: messageId,
                        type: "message",
                        role: "assistant",
                        model: model,
                        stop_reason: null,
                        stop_sequence: null,
                        usage: {
                            input_tokens: kiroCacheMode(this.config) === 'estimate' ? 0 : await getEstimatedInputTokens(),
                            output_tokens: 0,
                            cache_creation_input_tokens: 0,
                            cache_read_input_tokens: 0
                        },
                        content: []
                    }
                }];
            };

            // 2. 流式接收并发送每个 content_block_delta
            const upstreamEvents = this.streamApiReal('', finalModel, requestBody, false, 0,
                { ...options, kiroMessageId: messageId, onUpstreamDispatch: startInputCount });
            for await (const event of toolStream ? toolStream.transform(upstreamEvents) : upstreamEvents) {
                // Non-terminal metadata can be read while accounting runs, so queued token work
                // cannot hide content already waiting in the upstream buffer.
                if (!['contextUsage', 'metadata', 'usage', 'metering'].includes(event.type)) {
                    yield* pushEvents(await messageStart());
                }
                if (event.type.startsWith('toolStream')) {
                    bracketParser.checkBudget();
                    yield* pushEvents(streamToolEvents(event));
                } else if (event.type === 'contextUsage' && event.contextUsagePercentage) {
                    // 捕获上下文使用百分比（包含输入和输出的总使用量）
                    contextUsagePercentage = event.contextUsagePercentage;
                } else if (event.type === 'tokenUsage') {
                    const snapshot = readKiroTokenUsage(event.data);
                    if (snapshot) nativeUsage = { ...nativeUsage, ...snapshot };
                } else if (event.type === 'reasoning') {
                    // 原生 reasoning 流（reasoningContentEvent）：直接走 thinking 输出通道，
                    // 不经过 <thinking> 标签扫描（新模型的思考不再内联在 content 标签里）。
                    yield* pushEvents(flushPendingContent());
                    if (event.signature) {
                        // Signature-only frames can arrive after the thinking text.
                        streamState.pendingSignature = event.signature;
                        yield* pushEvents(stopBlock(streamState.textBlockIndex));
                        yield* pushEvents(ensureBlockStart('thinking'));
                        streamState.hasThinkingContent = true;
                    }
                    if (event.reasoning) yield* pushEvents(createThinkingDeltaEvents(event.reasoning, true));
                    if (event.redactedContent) {
                        yield* pushEvents(stopBlock(streamState.thinkingBlockIndex));
                        yield* pushEvents(stopBlock(streamState.textBlockIndex));
                        const index = streamState.nextBlockIndex++;
                        streamState.hasThinkingContent = true;
                        yield { type: 'content_block_start', index,
                            content_block: { type: 'redacted_thinking', data: event.redactedContent } };
                        yield { type: 'content_block_stop', index };
                    }
                    continue;
                } else if (event.type === 'content' && event.content) {
                    if (!thinkingRequested) {
                        streamState.buffer += event.content;
                        // 确保不切断转义序列 \\n（如果以 \ 结尾，可能后面跟着 n）
                        if (streamState.buffer.endsWith('\\')) {
                            continue;
                        }
                        yield* pushEvents(createTextDeltaEvents(streamState.buffer));
                        streamState.buffer = '';
                        continue;
                    }

                    streamState.buffer += event.content;
                    const events = [];

                    while (streamState.buffer.length > 0) {
                        if (!streamState.inThinking && !streamState.thinkingExtracted) {
                            const startPos = findRealTag(streamState.buffer, KIRO_THINKING.START_TAG);
                            if (startPos !== -1) {
                                const before = streamState.buffer.slice(0, startPos);
                                const beforeCombined = `${streamState.pendingTextBeforeThinking}${before}`;
                                // Pending tool-marker text also owns its following whitespace.
                                if (beforeCombined && (hasTextBeforeThinking() || !isWhitespaceOnly(beforeCombined))) {
                                    events.push(...createTextDeltaEvents(beforeCombined));
                                }
                                streamState.pendingTextBeforeThinking = '';
                                // Inline thinking is the same content boundary as native reasoning:
                                // emit tentative text here and reject unfinished declared tools.
                                events.push(...emitLegacyParts(bracketParser.finish()));

                                streamState.buffer = streamState.buffer.slice(startPos + KIRO_THINKING.START_TAG.length);
                                streamState.inThinking = true;
                                streamState.stripThinkingLeadingNewline = true;
                                continue;
                            }

                            const safeLen = safeThinkingTextLength(streamState.buffer, KIRO_THINKING.START_TAG);
                            if (safeLen > 0) {
                                const safeText = streamState.buffer.slice(0, safeLen);
                                if (safeText) {
                                    if (isWhitespaceOnly(safeText) && !hasTextBeforeThinking()) {
                                        // Buffer whitespace until we know whether a thinking block appears.
                                        // This prevents a leading text block from being created before thinking.
                                        const maxKeep = 1024;
                                        const remaining = maxKeep - streamState.pendingTextBeforeThinking.length;
                                        if (remaining > 0) {
                                            streamState.pendingTextBeforeThinking += safeText.slice(0, remaining);
                                        }
                                    } else {
                                        const combined = `${streamState.pendingTextBeforeThinking}${safeText}`;
                                        streamState.pendingTextBeforeThinking = '';
                                        events.push(...createTextDeltaEvents(combined));
                                    }
                                }
                                streamState.buffer = streamState.buffer.slice(safeLen);
                            }
                            break;
                        }

                        if (streamState.inThinking) {
                            // Strip a single leading newline after `<thinking>` (may be split across chunks).
                            if (streamState.stripThinkingLeadingNewline) {
                                if (streamState.buffer === '\r') break;
                                if (streamState.buffer.startsWith('\r\n')) {
                                    streamState.buffer = streamState.buffer.slice(2);
                                    streamState.stripThinkingLeadingNewline = false;
                                } else if (streamState.buffer.startsWith('\n')) {
                                    streamState.buffer = streamState.buffer.slice(1);
                                    streamState.stripThinkingLeadingNewline = false;
                                } else if (streamState.buffer.length > 0) {
                                    streamState.stripThinkingLeadingNewline = false;
                                }
                            }

                            let endPos = findRealThinkingEndTag(streamState.buffer);
                            if (endPos === -1) endPos = findRealThinkingEndTagAtBufferEnd(streamState.buffer);
                            if (endPos !== -1) {
                                const thinkingPart = streamState.buffer.slice(0, endPos);
                                if (thinkingPart) events.push(...createThinkingDeltaEvents(thinkingPart));

                                streamState.buffer = streamState.buffer.slice(endPos + KIRO_THINKING.END_TAG.length);
                                streamState.inThinking = false;
                                streamState.thinkingExtracted = true;
                                streamState.stripThinkingLeadingNewline = false;

                                events.push(...stopBlock(streamState.thinkingBlockIndex));

                                // Strip '\n\n' after the end tag once we switch back to text (may arrive in next chunk).
                                streamState.stripTextLeadingNewlinesAfterThinking = true;
                                continue;
                            }

                            const safeLen = safeThinkingTextLength(streamState.buffer, KIRO_THINKING.END_TAG);
                            if (safeLen > 0) {
                                const safeThinking = streamState.buffer.slice(0, safeLen);
                                if (safeThinking) events.push(...createThinkingDeltaEvents(safeThinking));
                                streamState.buffer = streamState.buffer.slice(safeLen);
                            }
                            break;
                        }

                        if (streamState.thinkingExtracted) {
                            let rest = streamState.buffer;
                            streamState.buffer = '';
                            if (streamState.stripTextLeadingNewlinesAfterThinking) {
                                // The separator itself can straddle wire events.
                                if (['\n\n', '\r\n\r\n'].some(separator => separator.startsWith(rest) && rest.length < separator.length)) {
                                    streamState.buffer = rest;
                                    break;
                                }
                                if (rest.startsWith('\r\n\r\n')) rest = rest.slice(4);
                                else if (rest.startsWith('\n\n')) rest = rest.slice(2);
                                streamState.stripTextLeadingNewlinesAfterThinking = false;
                            }
                            const end = escapeSafeLength(rest);
                            streamState.buffer = rest.slice(end);
                            rest = rest.slice(0, end);
                            if (rest) events.push(...createTextDeltaEvents(rest));
                            break;
                        }
                    }

                    yield* pushEvents(events);
                } else if (['toolUse', 'toolUseInput', 'toolUseStop'].includes(event.type)) {
                    const tc = event.type === 'toolUse' ? event.toolUse : { toolUseId: event.toolUseId, input: event.input, stop: event.stop };
                    if (tc.name === KIRO_PLACEHOLDER_TOOL_NAME || ignoredToolUseIds.has(tc.toolUseId)) {
                        if (tc.toolUseId) ignoredToolUseIds.add(tc.toolUseId);
                        else ignoredLegacyTool = true;
                        continue;
                    }
                    if (!tc.name && !tc.toolUseId && ignoredLegacyTool) {
                        if (tc.stop) ignoredLegacyTool = false;
                        continue;
                    }
                    if (tc.name) ignoredLegacyTool = false;
                    const completed = toolAssembler.feed(tc);
                    bracketParser.checkBudget();
                    if (tc.name || completed.length) yield* pushEvents(flushPendingContent());
                    yield* pushEvents(emitCompletedTools(completed));
                } else if (event.type === 'metadata') {
                    const rawReason = event.data.stopReason ?? event.data.stop_reason;
                    // UNKNOWN is a declared Kiro value; Kiro IDE treats it as no reported reason.
                    const unknown = typeof rawReason === 'string' && rawReason.toUpperCase() === 'UNKNOWN';
                    const stopReason = event.stopReason;
                    if (!refusalDetails && rawReason != null && !unknown && !stopReason) {
                        // Record the raw value so the mapping can be extended from evidence, not guesses.
                        logger.warn(`[Kiro Stream] Unsupported upstream stop reason: ${String(JSON.stringify(rawReason)).slice(0, 80)}`);
                        // The same body yields the same reason: replaying it only regenerates the
                        // whole answer (buffered/unary) before failing again.
                        const error = kiroIntegrityError('unsupported upstream stop reason');
                        error.isRetryableUpstreamResponseFailure = false;
                        throw error;
                    }
                    if (!refusalDetails && stopReason !== 'refusal' && !loggedLenientStopReason &&
                        (unknown || typeof rawReason === 'string' && /pause/i.test(rawReason))) {
                        // UNKNOWN and PAUSE_TURN end the turn like Kiro IDE; the log shows how often, in case answers look cut short.
                        logger.info(`[Kiro Stream] Upstream stop reason ${JSON.stringify(rawReason).slice(0, 40)} treated as end of turn`);
                        loggedLenientStopReason = true;
                    }
                    if (stopReason === 'refusal') {
                        const details = readKiroRefusalDetails(event.data);
                        refusalDetails = {
                            type: 'refusal',
                            category: isKiroReasoningExtraction(refusalDetails?.category) ? refusalDetails.category
                                : details.category ?? refusalDetails?.category ?? null,
                            explanation: details.explanation ?? refusalDetails?.explanation ?? null
                        };
                        upstreamStopReason = 'refusal';
                    } else if (!refusalDetails && stopReason) {
                        upstreamStopReason = stopReason;
                    }
                    const snapshot = readKiroTokenUsage(event.data.tokenUsage);
                    if (snapshot) nativeUsage = { ...nativeUsage, ...snapshot };
                    const sequence = Object.hasOwn(event.data, 'stopSequence') ? event.data.stopSequence : event.data.stop_sequence;
                    if (!refusalDetails && sequence !== undefined) {
                        if (sequence !== null && typeof sequence !== 'string') throw kiroIntegrityError('invalid upstream stop sequence');
                        upstreamStopSequence = sequence;
                    }
                    upstreamUsage = { ...upstreamUsage, ...event.data.usage, ...event.data };
                } else if (event.type === 'usage') {
                    upstreamUsage = { ...upstreamUsage, ...event.data };
                } else if (event.type === 'metering') {
                    // Per-call metering is a snapshot, like tokenUsage; replayed snapshots must not double-charge.
                    metering = event.data;
                }
            }
            yield* pushEvents(await messageStart());
            if (this.config.KIRO_REQUIRE_STOP_REASON === true && !upstreamStopReason) {
                throw kiroIntegrityError('missing upstream stop reason');
            }
            yield* pushEvents(flushPendingContent({ discardIncompleteTool: !!refusalDetails }));
            if (!refusalDetails) yield* pushEvents(emitCompletedTools(toolAssembler.finish()));

            // 原生 reasoningContentEvent 没有 </thinking> 标签；流尾必须显式关闭其 thinking 块。
            // 若接下来需要为纯思考响应补最小文本块，也要先完成这个 stop。
            yield* pushEvents(stopBlock(streamState.thinkingBlockIndex));

            const emittedOnlyThinking = thinkingRequested &&
                streamState.hasThinkingContent &&
                !streamState.hasVisibleText &&
                toolCalls.length === 0;
            if (!refusalDetails && emittedOnlyThinking) {
                logger.warn('[Kiro Stream] Thinking-only response received; emitting minimal text and preserving upstream stop reason (max_tokens fallback)');
                yield* pushEvents(createTextDeltaEvents(' '));
            }

            // 真正的空响应：没有文本、没有工具调用、也没有思考内容——Kiro 上游静默地什么都没生成。
            // 不再伪造一次成功的 end_turn，而是抛出可重试的错误，交给上层的凭证切换重试逻辑处理。
            if (!refusalDetails && !streamState.hasTextOutput && !streamState.hasThinkingContent && toolCalls.length === 0) {
                logger.warn('[Kiro Stream] Empty response detected (no content/toolUse/thinking events received from upstream); signalling for retry.');
                throw createKiroEmptyResponseError();
            }

            yield* pushEvents(stopBlock(streamState.textBlockIndex));

            const providerTotalInput = upstreamUsage.inputTokens ?? upstreamUsage.input_tokens;
            const actualInput = nativeUsage?.input_tokens ?? providerTotalInput;
            const actualOutput = nativeUsage?.output_tokens ?? upstreamUsage.outputTokens ?? upstreamUsage.output_tokens;
            if (Number.isFinite(actualInput) && actualInput >= 0 && Number.isFinite(actualOutput) && actualOutput >= 0) {
                // All integrity/tool checks have already completed. With both
                // actual counts present, the local estimate would be discarded.
                inputTokens = actualInput;
                outputTokens = actualOutput;
            } else {
                // Preserve the fallback arithmetic for partial/invalid usage,
                // including subtracting LOCAL output from the context total.
                outputTokens = await this.countTextsTokensAsync([textForTokenCount.join(''),
                    ...toolCalls.map(tc => JSON.stringify(tc.input || {}))], { signal: tokenController.signal });
                if (contextUsagePercentage !== null && contextUsagePercentage > 0) {
                    const configuredContext = normalizeContextLength(findCustomModelConfigForModel(model, this.config)?.contextLength);
                    const contextTokens = configuredContext || normalizeContextLength(modelInfo?.tokenLimits?.maxInputTokens) || getContextTokensForModel(model, this.config, finalModel);
                    const totalTokens = Math.round(contextTokens * contextUsagePercentage / 100);
                    inputTokens = Math.max(0, totalTokens - outputTokens);
                    logger.info(`[Kiro] Token calculation from contextUsagePercentage: total=${totalTokens}, output=${outputTokens}, input=${inputTokens}`);
                } else {
                    logger.warn('[Kiro Stream] contextUsagePercentage not received, using estimation');
                    inputTokens = await getEstimatedInputTokens();
                }
                if (Number.isFinite(actualInput) && actualInput >= 0) inputTokens = actualInput;
                if (Number.isFinite(actualOutput) && actualOutput >= 0) outputTokens = actualOutput;
            }

            // Native input_tokens is UNCACHED input. It may skip redundant
            // output tokenization above, but must not become the total budget
            // used to estimate missing reads/writes below.
            const completeNativeInput = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
                .every(name => Number.isSafeInteger(nativeUsage?.[name]) && nativeUsage[name] >= 0);
            const hasProviderTotal = Number.isSafeInteger(providerTotalInput) && providerTotalInput >= 0;
            let cacheInputTotal = inputTokens;
            if (completeNativeInput) {
                cacheInputTotal = nativeUsage.input_tokens + nativeUsage.cache_read_input_tokens + nativeUsage.cache_creation_input_tokens;
            } else if (nativeUsage?.input_tokens !== undefined) {
                const contextTotal = contextUsagePercentage > 0
                    ? Math.round((normalizeContextLength(findCustomModelConfigForModel(model, this.config)?.contextLength)
                        || normalizeContextLength(modelInfo?.tokenLimits?.maxInputTokens)
                        || getContextTokensForModel(model, this.config, finalModel)) * contextUsagePercentage / 100) : null;
                cacheInputTotal = hasProviderTotal ? providerTotalInput
                    : contextTotal !== null ? Math.max(0, contextTotal - outputTokens) : await getEstimatedInputTokens();
            }
            const { usage: finalUsage, details: usageDetails } = resolveKiroCacheUsage({
                inputTokens: cacheInputTotal, outputTokens, nativeUsage, metering,
                plan: options.kiroCacheAccounting?.attempt, mode: kiroCacheMode(this.config),
                totalSource: hasProviderTotal ? 'provider_total' : contextUsagePercentage > 0 ? 'context_estimate' : 'local_estimate',
                outputSource: Number.isFinite(actualOutput) && actualOutput >= 0 ? 'provider' : 'estimated'
            });
            options.kiroTiming.usageSource = usageDetails.totalSource;
            options.kiroTiming.usage = finalUsage;
            options.kiroTiming.cacheAccounting = usageDetails;
            if (options.kiroCacheAccounting) options.kiroCacheAccounting.commit = options.kiroCacheAccounting.attempt?.commit;
            if (this.config.KIRO_REQUEST_TRACE === true || kiroCacheMode(this.config) === 'observe') logger.info(`[Kiro Usage] ${JSON.stringify({
                requestId: options.kiroTiming.traceId, usageSource: options.kiroTiming.usageSource, usage: finalUsage,
                cacheAccounting: usageDetails })}`);
            // 4. 发送 message_delta 事件
            yield {
                type: "message_delta",
                delta: { stop_reason: toolCalls.length > 0 && (!upstreamStopReason || upstreamStopReason === 'end_turn')
                    ? 'tool_use' : (upstreamStopReason || (emittedOnlyThinking ? 'max_tokens' : 'end_turn')),
                    stop_sequence: refusalDetails ? null : upstreamStopSequence,
                    ...(refusalDetails ? { stop_details: refusalDetails } : {}) },
                usage: finalUsage
            };

            // 5. 发送 message_stop 事件
            yield { type: "message_stop" };

        } catch (error) {
            if (incrementalTools) {
                error.kiroIncrementalToolFailure = true;
                // A generator may be consumed internally or through a writer.
                // Only the writer knows what was accepted downstream.
                const unsentClaim = 'No malformed tool call was emitted.';
                const neutralNotice = 'The failed tool call is incomplete; do not execute or repair its arguments.';
                if (typeof error.recoveryHint === 'string') error.recoveryHint = error.recoveryHint.replace(unsentClaim, neutralNotice);
                if (typeof error.message === 'string') error.message = error.message.replace(unsentClaim, neutralNotice);
            }
            if (!signal?.aborted && !error.isEmptyUpstreamResponse && !error.isKiroAccountUnavailable && !error.kiroStreamFailureLogged) {
                logger.error('[Kiro] Error in streaming generation:', error?.stack || error?.message || String(error));
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', cancelTokenCount);
            tokenController.abort();
            // Live streams finish here only after every yielded event was written,
            // so downstream write times are already recorded for paired calls.
            if (toolClock) logKiroToolTrace(options.kiroTiming, toolAssembler);
        }
    }

    // 对外暴露的流式生成入口：包装 _generateContentStreamRaw，缓存其第一个产出的
    // message_start 事件，直到确认后续确实产出过内容才转发出去。
    //
    // 效果：
    // - 正常有内容的响应：几乎零延迟地把 message_start 和第一个真实事件一起放行，
    //   真实流式体验不受影响。
    // - 完全空的响应：_generateContentStreamRaw 在结束前会抛出
    //   isEmptyUpstreamResponse 错误而不产出第二个事件；此时 message_start 从未被
    //   转发给调用方，调用方（handleStreamRequest）尚未向客户端写入任何数据，
    //   可以安全地整体重试（不会出现同一个 SSE 响应里出现两个 message_start）。
    async * generateContentStream(model, requestBody, options = {}) {
        const cacheAccounting = {};
        const kiroToolStreamMode = resolveKiroToolStreamMode(this.config, options);
        const rawGenerator = this._generateContentStreamRaw(model, requestBody, { ...options, kiroCacheAccounting: cacheAccounting, kiroToolStreamMode });

        try {
            const first = await rawGenerator.next();
            if (first.done) return;

            // Keep empty-response retries safe: do not forward message_start
            // until the raw generator produces content or confirms a refusal.
            const pendingMessageStart = first.value;
            let flushedMessageStart = false;
            const recovery = this.config.KIRO_TRUNCATION_RECOVERY === false ? null
                : (this._truncationRecovery ||= new KiroTruncationRecovery());
            const observation = recovery?.observe(resolveKiroModel(model, this.config), requestBody);

            while (true) {
                const { value, done } = await rawGenerator.next();
                if (done) break;
                observation?.accept(value);
                if (value.type === 'message_stop') {
                    options.signal?.throwIfAborted();
                    cacheAccounting.commit?.();
                }

                if (!flushedMessageStart) {
                    yield pendingMessageStart;
                    flushedMessageStart = true;
                }
                yield value;
            }
        } finally {
            // Manual next() calls do not forward return() automatically.
            // Close the inner iterator on client cancellation and early exits.
            await rawGenerator.return();
        }
    }

    /**
     * Buffered stream: collects all upstream events before yielding anything,
     * so message_start carries real input_tokens (from the metadata event)
     * instead of an estimation. Used by the /cc/v1/messages endpoint.
     */
    async * generateContentStreamBuffered(model, requestBody, options = {}) {
        const cacheAccounting = {};
        const rawGenerator = this._generateContentStreamRaw(model, requestBody, { ...options, kiroCacheAccounting: cacheAccounting, kiroOutputMode: 'buffered', kiroToolStreamMode: 'validated' });
        const events = [];
        const configuredLimit = Number(this.config.KIRO_MAX_BUFFERED_RESPONSE_BYTES);
        const maxBytes = Number.isSafeInteger(configuredLimit) && configuredLimit > 0
            ? configuredLimit : 32 * 1024 * 1024;
        let bufferedBytes = 0;
        const recovery = this.config.KIRO_TRUNCATION_RECOVERY === false ? null
            : (this._truncationRecovery ||= new KiroTruncationRecovery());
        const observation = recovery?.observe(resolveKiroModel(model, this.config), requestBody);

        try {
            for await (const event of rawGenerator) {
                bufferedBytes += Buffer.byteLength(JSON.stringify(event), 'utf8');
                if (bufferedBytes > maxBytes) {
                    const error = new Error(`Kiro buffered response exceeds the ${maxBytes}-byte limit; use live streaming or increase KIRO_MAX_BUFFERED_RESPONSE_BYTES`);
                    Object.assign(error, { status: 502, code: 'KIRO_BUFFER_LIMIT', skipErrorCount: true, shouldSwitchCredential: false });
                    throw error;
                }
                events.push(event);
            }
        } catch (error) {
            await rawGenerator.return();
            throw error;
        }

        if (events.length === 0) return;
        options.signal?.throwIfAborted();
        cacheAccounting.commit?.();

        // Extract real input_tokens from the message_delta usage
        const messageDelta = events.find(e => e.type === 'message_delta');
        const realInputTokens = messageDelta?.usage?.input_tokens;

        // Patch message_start with real input_tokens
        const messageStart = events[0];
        if (messageStart?.type === 'message_start' && Number.isFinite(realInputTokens) && realInputTokens >= 0) {
            messageStart.message = {
                ...messageStart.message,
                usage: { ...messageStart.message.usage, input_tokens: realInputTokens,
                    cache_read_input_tokens: messageDelta.usage.cache_read_input_tokens,
                    cache_creation_input_tokens: messageDelta.usage.cache_creation_input_tokens,
                    ...(messageDelta.usage.cache_creation ? { cache_creation: messageDelta.usage.cache_creation } : {}) }
            };
            copyKiroUsageDetails(messageDelta.usage, messageStart.message.usage, { stage: 'initial' });
        }

        // Feed all events to the truncation recovery observer
        for (const event of events) {
            observation?.accept(event);
        }

        for (const event of events) {
            yield event;
        }
    }

    /**
     * Count tokens for a given text using Claude's official tokenizer
     */
    countTextTokens(text) {
        return KiroApiService.countTextTokens(text);
    }

    /**
     * Calculate input tokens from request body using Claude's official tokenizer
     */
    estimateInputTokens(requestBody) {
        return KiroApiService.estimateInputTokens(requestBody);
    }

    async estimateInputTokensAsync(requestBody, options = {}) {
        options.signal?.throwIfAborted();
        // Preserve an explicitly supplied counter used by service extensions.
        if (this.estimateInputTokens !== KiroApiService.prototype.estimateInputTokens) {
            return this.estimateInputTokens(requestBody);
        }
        return estimateInputTokensAsyncUtil(requestBody, options);
    }

    async countTextsTokensAsync(texts, options = {}) {
        options.signal?.throwIfAborted();
        if (this.countTextTokens !== KiroApiService.prototype.countTextTokens) {
            return texts.reduce((sum, text) => sum + this.countTextTokens(text), 0);
        }
        return countTextsTokensAsyncUtil(texts, options);
    }

    /**
     * Build Claude compatible response object
     */
    buildClaudeResponse(content, isStream = false, role = 'assistant', model, toolCalls = null, inputTokens = 0) {
        const messageId = `${uuidv4()}`;

        if (isStream) {
            // Kiro API is "pseudo-streaming", so we'll send a few events to simulate
            // a full Claude stream, but the content/tool_calls will be sent in one go.
            const events = [];

            // 1. message_start event
            events.push({
                type: "message_start",
                message: {
                    id: messageId,
                    type: "message",
                    role: role,
                    model: model,
                    usage: {
                        input_tokens: inputTokens,
                        output_tokens: 0 // Will be updated in message_delta
                    },
                    content: [] // Content will be streamed via content_block_delta
                }
            });
 
            let totalOutputTokens = 0;
            let stopReason = "end_turn";

            if (content) {
                // If there are tool calls AND content, the content block index should be after tool calls
                const contentBlockIndex = (toolCalls && toolCalls.length > 0) ? toolCalls.length : 0;

                // 2. content_block_start for text
                events.push({
                    type: "content_block_start",
                    index: contentBlockIndex,
                    content_block: {
                        type: "text",
                        text: "" // Initial empty text
                    }
                });
                // 3. content_block_delta for text
                events.push({
                    type: "content_block_delta",
                    index: contentBlockIndex,
                    delta: {
                        type: "text_delta",
                        text: content
                    }
                });
                // 4. content_block_stop
                events.push({
                    type: "content_block_stop",
                    index: contentBlockIndex
                });
                totalOutputTokens += this.countTextTokens(content);
                // If there are tool calls, the stop reason remains "tool_use".
                // If only content, it's "end_turn".
                if (!toolCalls || toolCalls.length === 0) {
                    stopReason = "end_turn";
                }
            }

            if (toolCalls && toolCalls.length > 0) {
                toolCalls.forEach((tc, index) => {
                    let inputObject;
                    try {
                        // Arguments should be a stringified JSON object, need to parse it
                        const args = tc.function.arguments;
                        inputObject = typeof args === 'string' ? JSON.parse(args) : args;
                    } catch (e) {
                        logger.warn(`[Kiro] Invalid JSON for tool call arguments. Wrapping in raw_arguments. Error: ${e.message}`, tc.function.arguments);
                        // If parsing fails, wrap the raw string in an object as a fallback,
                        // since Claude's `input` field expects an object.
                        inputObject = { "raw_arguments": tc.function.arguments };
                    }
                    // 2. content_block_start for each tool_use
                    events.push({
                        type: "content_block_start",
                        index: index,
                        content_block: {
                            type: "tool_use",
                            id: tc.id,
                            name: tc.function.name,
                            input: {} // input is streamed via input_json_delta
                        }
                    });

                    // 3. content_block_delta for each tool_use
                    // Since Kiro is not truly streaming, we send the full arguments as one delta.
                    events.push({
                        type: "content_block_delta",
                        index: index,
                        delta: {
                            type: "input_json_delta",
                            partial_json: JSON.stringify(inputObject)
                        }
                    });

                    // 4. content_block_stop for each tool_use
                    events.push({
                        type: "content_block_stop",
                        index: index
                    });
                    totalOutputTokens += this.countTextTokens(JSON.stringify(inputObject));
                });
                stopReason = "tool_use"; // If there are tool calls, the stop reason is tool_use
            }

            // 5. message_delta with appropriate stop reason
            events.push({
                type: "message_delta",
                delta: {
                    stop_reason: stopReason,
                    stop_sequence: null,
                },
                usage: { output_tokens: totalOutputTokens }
            });

            // 6. message_stop event
            events.push({
                type: "message_stop"
            });

            return events; // Return an array of events for streaming
        } else {
            // Non-streaming response (full message object)
            const contentArray = [];
            let outputTokens = 0;

            // 1) Content blocks (text/thinking) first.
            let hasTextContent = false;
            let hasThinkingContent = false;
            if (Array.isArray(content)) {
                for (const block of content) {
                    if (!block || typeof block !== 'object') continue;
                    if (block.type === 'text' && typeof block.text === 'string') {
                        contentArray.push({ type: 'text', text: block.text });
                        outputTokens += this.countTextTokens(block.text);
                        if (!isWhitespaceOnly(block.text)) hasTextContent = true;
                    } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
                        contentArray.push({ type: 'thinking', thinking: block.thinking });
                        outputTokens += this.countTextTokens(block.thinking);
                        if (block.thinking) hasThinkingContent = true;
                    } else if (typeof block.text === 'string' && block.text) {
                        // Best-effort fallback for unknown blocks carrying plain text.
                        contentArray.push({ type: 'text', text: block.text });
                        outputTokens += this.countTextTokens(block.text);
                        if (!isWhitespaceOnly(block.text)) hasTextContent = true;
                    }
                }
            } else if (content) {
                contentArray.push({ type: "text", text: content });
                outputTokens += this.countTextTokens(content);
                if (!isWhitespaceOnly(content)) hasTextContent = true;
            }

            // 2) Append tool_use blocks (if any).
            let stopReason = "end_turn";
            if (toolCalls && toolCalls.length > 0) {
                for (const tc of toolCalls) {
                    let inputObject;
                    try {
                        // Arguments should be a stringified JSON object, need to parse it
                        const args = tc.function.arguments;
                        inputObject = typeof args === 'string' ? JSON.parse(args) : args;
                    } catch (e) {
                        logger.warn(`[Kiro] Invalid JSON for tool call arguments. Wrapping in raw_arguments. Error: ${e.message}`, tc.function.arguments);
                        // If parsing fails, wrap the raw string in an object as a fallback,
                        // since Claude's `input` field expects an object.
                        inputObject = { "raw_arguments": tc.function.arguments };
                    }
                    contentArray.push({
                        type: "tool_use",
                        id: tc.id,
                        name: tc.function.name,
                        input: inputObject
                    });
                    outputTokens += this.countTextTokens(tc.function.arguments);
                }
                stopReason = "tool_use"; // Set stop_reason to "tool_use" when toolCalls exist
            }

            if (hasThinkingContent && !hasTextContent && (!toolCalls || toolCalls.length === 0)) {
                contentArray.push({ type: 'text', text: ' ' });
                outputTokens += this.countTextTokens(' ');
                stopReason = "max_tokens";
            }

            return {
                id: messageId,
                type: "message",
                role: role,
                model: model,
                stop_reason: stopReason,
                stop_sequence: null,
                usage: {
                    input_tokens: inputTokens,
                    output_tokens: outputTokens
                },
                content: contentArray
            };
        }
    }

    /**
     * List available models
     */
    async listModels(options = {}) {
        const fallback = { models: KIRO_MODELS.map(name => ({ name })) };
        if (this.config.KIRO_DYNAMIC_MODELS !== true) return fallback;
        const capabilityScope = kiroModelCapabilityScope(this.config);
        const excluded = Array.isArray(this.config.notSupportedModels) ? this.config.notSupportedModels : [];
        const blocked = new Set(excluded.flatMap(name => [name, Object.hasOwn(MODEL_MAPPING, name) ? MODEL_MAPPING[name] : name]));
        const allowedModels = value => ({ models: value.models.filter(item => !blocked.has(item.name)) });
        fallback.models = allowedModels(fallback).models;
        const { signal } = options;
        signal?.throwIfAborted();
        if (!this.isInitialized) await waitForKiroOperation(this.initialize(), signal);
        await waitForKiroOperation(this._prepareAccessTokenForRequest('listModels', options), signal);
        // KIRO_MODELS_URL is an existing REST override. Only the built-in
        // management endpoint (or its control-plane override) uses AWS JSON RPC.
        const restUrl = this.config.KIRO_MODELS_URL;
        if (this._isApiKeyAuth() && !restUrl) return fallback;
        const region = this.region || 'us-east-1';
        const origin = (restUrl || this._usesCreateResponse()) ? KIRO_CONSTANTS.ORIGIN_AI_EDITOR : KIRO_CONSTANTS.ORIGIN_KIRO_CLI;
        const { accessToken, profileArn } = this;
        const tokenType = resolveKiroTokenTypeHeader(this);
        let url;
        try {
            if (!/^[a-z]{2}(?:-[a-z]+)+-\d+$/.test(region)) return fallback;
            url = restUrl ? new URL(restUrl, this.codewhispererBaseUrl || this.baseUrl)
                : new URL(this.controlPlaneUrl || (this.config.KIRO_CONTROL_PLANE_URL
                    || KIRO_CONSTANTS.CONTROL_PLANE_BASE_URL).replace('{{region}}', region));
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return fallback;
        } catch {
            logger.warn('[Kiro Models] Invalid discovery URL; retaining configured model list');
            return fallback;
        }
        const params = { origin, maxResults: 50, ...(profileArn && { profileArn }) };
        const key = crypto.createHash('sha256').update(JSON.stringify([
            this.uuid, accessToken, tokenType, region, params, url.href, !!restUrl, capabilityScope,
            resolveProxyUrlForProvider(this.config, this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, { forSidecar: true })
        ])).digest('hex');
        this._modelCache ||= new KiroModelCache();
        const configuredTtl = Number(this.config.KIRO_MODEL_CACHE_TTL_MS ?? 300000);
        const ttl = Number.isFinite(configuredTtl) && configuredTtl >= 0 ? configuredTtl : 300000;
        const operation = this._modelCache.get(key, async () => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 10000);
            const models = [];
            const seenTokens = new Set();
            try {
                let nextToken;
                for (let page = 0; page < 20; page++) {
                    const data = { ...params, ...(nextToken && { nextToken }) };
                    const pageUrl = new URL(url);
                    if (restUrl) {
                        for (const [field, value] of Object.entries(data)) pageUrl.searchParams.set(field, value);
                    }
                    const request = {
                        method: restUrl ? 'get' : 'post', url: pageUrl.href, ...(!restUrl && { data }),
                        signal: controller.signal, timeout: 10000, maxRedirects: 0, maxContentLength: 1024 * 1024,
                        headers: {
                            Authorization: `Bearer ${accessToken}`, tokentype: tokenType,
                            Accept: restUrl ? KIRO_CONSTANTS.ACCEPT_JSON : KIRO_CONSTANTS.ACCEPT_ANY,
                            'Content-Type': restUrl ? null : KIRO_CONSTANTS.CONTENT_TYPE_AMZ_JSON,
                            'x-amz-target': restUrl ? null : KIRO_CONSTANTS.TARGET_LIST_AVAILABLE_MODELS,
                            // Clear generation-only defaults from the shared Axios instance.
                            'user-agent': 'AIClient2API', 'x-amz-user-agent': null, 'x-amzn-codewhisperer-optout': null,
                            'amz-sdk-invocation-id': null, 'amz-sdk-request': null
                        }
                    };
                    this._applySidecar(request);
                    const response = await this.axiosInstance.request(request);
                    for (const model of response.data?.models || []) {
                        const name = model?.modelId || model?.id || model?.name;
                        if (typeof name === 'string' && name) {
                            const entry = { name, modelId: name, ...parseKiroModelCapabilities(model) };
                            for (const field of ['modelName', 'description']) {
                                if (typeof model[field] === 'string') entry[field] = model[field].slice(0, 4096);
                            }
                            if (Array.isArray(model.supportedInputTypes)) entry.supportedInputTypes = model.supportedInputTypes.filter(value => typeof value === 'string').slice(0, 32);
                            if (model.tokenLimits) {
                                entry.tokenLimits = {};
                                for (const field of ['maxInputTokens', 'maxOutputTokens']) {
                                    if (Number.isSafeInteger(model.tokenLimits[field]) && model.tokenLimits[field] > 0) entry.tokenLimits[field] = model.tokenLimits[field];
                                }
                            }
                            models.push(entry);
                        }
                    }
                    nextToken = response.data?.nextToken;
                    if (!nextToken) break;
                    if (typeof nextToken !== 'string' || seenTokens.has(nextToken) || page === 19) throw new Error('Invalid model-list pagination');
                    seenTokens.add(nextToken);
                }
                if (!models.length) throw new Error('Empty upstream model list');
                const discoveredIds = new Set(models.map(model => model.name));
                const aliases = Object.entries(MODEL_MAPPING).filter(([, target]) => discoveredIds.has(target)).map(([alias]) => alias);
                getProviderPoolManager()?.updateKiroModelCapabilities?.(
                    this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API, this.uuid, [...discoveredIds, ...aliases], ttl, capabilityScope);
                return { models: [...new Map(models.map(model => [model.name, model])).values()] };
            } catch (error) {
                logger.warn('[Kiro Models] Discovery failed; retaining configured model list');
                throw error;
            } finally { clearTimeout(timer); controller.abort(); }
        }, fallback, ttl);
        return allowedModels(await waitForKiroOperation(operation, signal));
    }

    /**
     * Checks if the token is completely expired (cannot be used at all).
     * API Key 模式无过期概念，始终返回 false。
     * @returns {boolean} - True if token is expired, false otherwise.
     */
    isTokenExpired() {
        if (this._isApiKeyAuth()) {
            return false;
        }
        try {
            if (!this.expiresAt) return true;
            const expirationTime = new Date(this.expiresAt);
            const expirationMs = expirationTime.getTime();
            if (!Number.isFinite(expirationMs)) return true;
            const currentTime = new Date();
            // 给 30 秒缓冲，避免请求过程中过期
            const bufferMs = 30 * 1000;
            return expirationMs <= (currentTime.getTime() + bufferMs);
        } catch (error) {
            logger.error(`[Kiro] Error checking token expiry: ${error.message}`);
            return true; // Treat as expired if parsing fails
        }
    }

    async _prepareAccessTokenForRequest(context, options = {}) {
        if (this._isApiKeyAuth()) return;
        const pool = getProviderPoolManager();
        const providerType = this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API;
        pool?.assertProviderAvailable?.(providerType, this.uuid, {
            allowNeedsRefresh: true,
            allowUnhealthy: options.kiroHealthCheck === true,
            manualRecovery: options.kiroManualRecovery === true
        });
        const pendingRefresh = pool?.getPendingKiroCredentialRefresh?.(providerType, this.uuid);
        if (pendingRefresh || this.isTokenExpired()) {
            const operation = pendingRefresh || pool?.requestKiroCredentialRefresh?.(providerType, { uuid: this.uuid }, { blocking: true });
            if (operation && context === 'generateContentStream' && !options.kiroWaitForCredentialRefresh && !options.kiroHealthCheck) {
                // The outer handler can use another account immediately, or wait
                // for this shared task when the entire pool is refreshing.
                pool.assertProviderAvailable(providerType, this.uuid);
            }
            logger.info(`[Kiro] Credentials require refresh before ${context}, waiting for credential refresh...`);
            try {
                await waitForKiroRefresh(operation || this.initializeAuth(true), {
                    signal: options.signal, timeoutMs: this.config.KIRO_REFRESH_WAIT_TIMEOUT_MS
                });
                if (operation) {
                    await waitForKiroOperation(this.loadCredentials(), options.signal);
                    this._assertKiroAccountAvailable(options);
                }
            } catch (error) {
                if (options.signal?.aborted || error.code === 'KIRO_CREDENTIAL_REFRESH_TIMEOUT') throw error;
                throw kiroRefreshError('Kiro credential refresh failed before request', undefined, error);
            }
            return;
        }

        if (this.isExpiryDateNear()) {
            const operation = pool?.requestKiroCredentialRefresh?.(providerType, { uuid: this.uuid });
            if (operation === undefined) this.triggerBackgroundRefresh();
        }
    }

    // Arm once per credential used for generation. A refresh alone never arms
    // another timer, so an idle account doesn't keep renewing indefinitely.
    _scheduleCredentialRefresh() {
        if (this._retired || !this.refreshToken || this._isApiKeyAuth() || !this.expiresAt) return;
        const expiresAt = this.expiresAt;
        if (this._scheduledRefresh?.expiresAt === expiresAt) return;
        clearTimeout(this._scheduledRefresh?.timer);
        this._scheduledRefresh = null;
        const delay = new Date(expiresAt).getTime() - getKiroRefreshAheadMs(this.config) - Date.now();
        // Inside the window, _prepareAccessTokenForRequest already queued it.
        if (!(delay > 0 && delay <= 2147483647)) return;
        const timer = setTimeout(() => {
            this._scheduledRefresh = null;
            if (this._retired || this.expiresAt !== expiresAt || this._isApiKeyAuth() || this._tokenRefreshPromise) return;
            const pool = getProviderPoolManager();
            if (pool && this.uuid) {
                const type = this.config.MODEL_PROVIDER || MODEL_PROVIDER.KIRO_API;
                try { pool.assertProviderAvailable(type, this.uuid); }
                catch { return; }
                pool.requestKiroCredentialRefresh(type, { uuid: this.uuid });
            } else {
                this.triggerBackgroundRefresh();
            }
        }, delay);
        timer.unref();
        this._scheduledRefresh = { expiresAt, timer };
    }

    dispose() {
        this._retired = true;
        clearTimeout(this._scheduledRefresh?.timer);
        this._scheduledRefresh = null;
    }

    /**
     * Uses the same configurable refresh window as the pool's scheduled check.
     * API keys do not expire and always return false.
     */
    isExpiryDateNear() {
        if (this._isApiKeyAuth()) {
            return false;
        }
        try {
            if (!this.expiresAt) return false;
            const expirationTime = new Date(this.expiresAt);
            const nearMinutes = getKiroRefreshAheadMs(this.config) / 60000;
            const { message, isNearExpiry } = formatExpiryLog('Kiro', expirationTime.getTime(), nearMinutes);
            logger.info(message);
            return isNearExpiry;
        } catch (error) {
            logger.error(`[Kiro] Error checking expiry date: ${this.expiresAt}, Error: ${error.message}`);
            return false; // Treat as expired if parsing fails
        }
    }

    /**
     * 后台异步刷新 token（不阻塞当前请求）
     */
    triggerBackgroundRefresh() {
        if (this._tokenRefreshPromise || Date.now() - (this._lastBackgroundRefreshAt || 0) < 30000) return;
        this._lastBackgroundRefreshAt = Date.now();
        logger.info('[Kiro] Background token refresh started...');
        this.initializeAuth(true).then(() => {
            logger.info('[Kiro] Background token refresh completed successfully');
        }).catch((error) => {
            logger.error('[Kiro] Background token refresh failed:', error.message);
            // 后台刷新失败不抛出错误，下次请求会重试
        });
    }

    /**
     * Count tokens for a message request (compatible with Anthropic API)
     * POST /v1/messages/count_tokens
     * @param {Object} requestBody - The request body containing model, messages, system, tools, etc.
     * @returns {Object} { input_tokens: number }
     */
    countTokens(requestBody) {
        return KiroApiService.countTokens(requestBody);
    }

    /**
     * 获取用量限制信息（参考 decode 手册 §2 GetUsageLimits）
     * POST https://q.{region}.amazonaws.com/
     * x-amz-target: AmazonCodeWhispererService.GetUsageLimits
     * @returns {Promise<Object>} 用量限制信息
     */
    async getUsageLimits(options = {}) {
        const { signal } = options;
        signal?.throwIfAborted();
        if (!this.isInitialized) await waitForKiroOperation(this.initialize(), signal);
        signal?.throwIfAborted();

        // 空闲账号不经过对话请求的刷新路径，过期 token 会被上游以
        // 403 "bearer token ... invalid" 拒绝，所以查询前同样先等待刷新。
        // 用量查询是只读的管理操作：冷却中或不健康的账号也要能查看额度，
        // 因此按手动健康检查放行可用性校验。
        try {
            await waitForKiroOperation(this._prepareAccessTokenForRequest('getUsageLimits', {
                signal, kiroHealthCheck: true, kiroManualRecovery: true
            }), signal);
        } catch (error) {
            signal?.throwIfAborted();
            // 管理页只展示 message，补上刷新失败的具体原因。
            if (error.cause?.message) error.message = `${error.message}: ${error.cause.message}`;
            throw error;
        }
        signal?.throwIfAborted();

        const usageLimitsUrl = new URL(this.baseUrl);
        const useLegacyPath = /\/generateAssistantResponse$/i.test(usageLimitsUrl.pathname);

        const requestData = {
            origin: KIRO_CONSTANTS.ORIGIN_KIRO_CLI,
            isEmailRequired: true,
            resourceType: 'AGENTIC_REQUEST'
        };
        const requestProfileArn = resolveKiroRequestProfileArn(this.authMethod, this.profileArn);
        if (requestProfileArn) {
            requestData.profileArn = requestProfileArn;
        }

        const headers = this._buildCommonAmzHeaders({
            target: KIRO_CONSTANTS.TARGET_GET_USAGE_LIMITS,
            maxAttempts: 3,
            profileArn: requestProfileArn
        });

        if (useLegacyPath) {
            usageLimitsUrl.pathname = usageLimitsUrl.pathname.replace(/generateAssistantResponse$/i, 'getUsageLimits');
            for (const [key, value] of Object.entries(requestData)) usageLimitsUrl.searchParams.set(key, value);
            delete headers['x-amz-target'];
        }
        const axiosConfig = {
            method: useLegacyPath ? 'get' : 'post',
            url: usageLimitsUrl.href,
            ...(useLegacyPath ? {} : { data: requestData }),
            headers,
            signal
        };
        this._applySidecar(axiosConfig);

        try {
            const response = await this.axiosInstance.request(axiosConfig);
            logger.info('[Kiro] Usage limits fetched successfully');
            return response.data;
        } catch (error) {
            signal?.throwIfAborted();
            const status = error.response?.status;
            
            // 从响应体中提取错误信息
            let errorMessage = error.message;
            if (error.response?.data) {
                // 尝试从响应体中获取错误描述
                const responseData = error.response.data;
                if (typeof responseData === 'string') {
                    errorMessage = responseData;
                } else if (responseData.message) {
                    errorMessage = responseData.message;
                } else if (responseData.error) {
                    errorMessage = typeof responseData.error === 'string' ? responseData.error : responseData.error.message || JSON.stringify(responseData.error);
                }
            }
            
            // 构建包含状态码和错误描述的错误信息
            const formattedError = status
                ? new Error(`API call failed: ${status} - ${errorMessage}`)
                : new Error(`API call failed: ${errorMessage}`);
            
            // 对于用量查询，401/403 错误直接标记凭证为不健康，不重试
            if (status === 401) {
                logger.info('[Kiro] Received 401 on getUsageLimits. Marking credential as unhealthy (no retry)...');
                this._markCredentialNeedRefresh('401 Unauthorized on usage query', formattedError);
                throw formattedError;
            }
            
            if (status === 403) {
                await this._handleForbiddenCredentialError(error, 'usage query', { signal });
                formattedError.credentialMarkedUnhealthy = true;
                throw formattedError;
            }
            
            logger.error('[Kiro] Failed to fetch usage limits:', formattedError.message, error);
            throw formattedError;
        }
    }
}
