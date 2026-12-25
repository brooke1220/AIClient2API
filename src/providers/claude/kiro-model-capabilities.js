const EFFORT_PATHS = ['output_config', 'reasoning'];
const MAX_EFFORT_LEVELS = 32;

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function effortLevelsOf(schema) {
    let values = schema.enum;
    if (!Array.isArray(values) || !values.length) {
        if (typeof schema.pattern !== 'string' || schema.pattern.length > 2048) return undefined;
        values = schema.pattern.match(/^\^\((?:\?:)?([\w-]+(?:\|[\w-]+)*)\)\$$/u)?.[1].split('|');
    }
    const levels = new Set();
    for (const value of values || []) {
        if (typeof value === 'string' && /^[\w-]{1,32}$/u.test(value)) levels.add(value);
        if (levels.size >= MAX_EFFORT_LEVELS) break;
    }
    return [...levels];
}

/** Project only the small, validated subset of Kiro's model schema used for request shaping. */
export function parseKiroModelCapabilities(model = {}) {
    if (!isRecord(model)) return {};
    const schema = isRecord(model.additionalModelRequestFieldsSchema) ? model.additionalModelRequestFieldsSchema : undefined;
    let effort;
    for (const path of EFFORT_PATHS) {
        const definition = schema?.properties?.[path]?.properties?.effort;
        if (!isRecord(definition)) continue;
        const levels = effortLevelsOf(definition);
        if (!levels?.length) continue;
        const defaultLevel = typeof definition.default === 'string' && levels.includes(definition.default)
            ? definition.default : undefined;
        effort = { effortLevels: levels, effortSchemaPath: path, ...(defaultLevel && { defaultEffortLevel: defaultLevel }) };
        break;
    }

    const type = schema?.properties?.thinking?.properties?.type;
    const toggleable = Array.isArray(type?.enum) && type.enum.includes('disabled') && type.enum.includes('adaptive');
    const thinking = toggleable ? {
        thinkingToggleable: true,
        ...(['adaptive', 'disabled'].includes(type.default) && { defaultThinkingEnabled: type.default === 'adaptive' })
    } : {};
    const fallbacks = Array.isArray(model.refusalFallbackModels)
        ? model.refusalFallbackModels.map(item => item?.modelId).filter(value => typeof value === 'string' && value.length > 0 && value.length <= 256).slice(0, 32)
        : undefined;

    return {
        ...(typeof model.modelProvider === 'string' && { provider: model.modelProvider.slice(0, 128) }),
        ...(typeof model.rateUnit === 'string' && { rateUnit: model.rateUnit.slice(0, 64) }),
        ...(typeof model.status === 'string' && { status: model.status.slice(0, 64) }),
        ...(typeof model.consentStatus === 'string' && { consentStatus: model.consentStatus.slice(0, 64) }),
        ...(Number.isFinite(model.rateMultiplier) && { rateMultiplier: model.rateMultiplier }),
        ...(fallbacks?.length && { refusalFallbackModels: fallbacks }),
        ...effort,
        ...thinking
    };
}
