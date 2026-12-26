/** Normalize Kiro's final token snapshot without treating missing values as zero. */
export function readKiroTokenUsage(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = {};
    for (const [source, target] of [
        ['uncachedInputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
        ['reasoningTokens', 'reasoning_tokens'],
        ['cacheReadInputTokens', 'cache_read_input_tokens'], ['cacheWriteInputTokens', 'cache_creation_input_tokens']
    ]) {
        if (Number.isSafeInteger(value[source]) && value[source] >= 0) result[target] = value[source];
    }
    return Object.keys(result).length ? result : null;
}

export function readKiroMetering(value) {
    if (!value || !Number.isFinite(value.usage) || value.usage < 0 ||
        typeof value.unit !== 'string' || !value.unit || value.unit.length > 64) return null;
    return { credit_usage: value.usage, credit_unit: value.unit,
        ...(typeof value.unitPlural === 'string' && value.unitPlural.length <= 64 ? { credit_unit_plural: value.unitPlural } : {}) };
}

export const isKiroReasoningExtraction = value => typeof value === 'string'
    && /^reasoning_?extraction$/i.test(value.trim());

/** Only fixed categories may enter diagnostics. Later generic metadata can lack the original reason. */
export function kiroRefusalLogCategory(metadata, previous) {
    const category = readKiroRefusalDetails(metadata).category?.toLowerCase();
    const reason = metadata.stopReason ?? metadata.stop_reason;
    if (category === 'reasoning_extraction' || previous === 'reasoning_extraction') return 'reasoning_extraction';
    if (category === 'policy' || previous === 'policy') return 'policy';
    if (category === 'content_filter' || category === 'content_filtered'
        || (typeof reason === 'string' && /^content_?filtered$/i.test(reason))) return 'content_filter';
    return previous ?? 'other';
}

/** Map provider metadata to a structured Claude Messages refusal. */
export function readKiroRefusalDetails(metadata) {
    const stopDetails = metadata.stopDetails ?? metadata.stop_details;
    const refusal = stopDetails?.refusal ?? stopDetails;
    const reason = metadata.stopReason ?? metadata.stop_reason;
    const normalizedCategory = isKiroReasoningExtraction(reason) || isKiroReasoningExtraction(refusal?.category) ? 'reasoning_extraction'
        : typeof refusal?.category === 'string' ? refusal.category.trim().slice(0, 64) || null : null;
    const explanation = refusal?.explanation;
    return {
        type: 'refusal',
        category: normalizedCategory,
        explanation: typeof explanation === 'string' ? explanation.trim().slice(0, 2048) || null : null
    };
}
