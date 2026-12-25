const EFFORT_PATHS = ['output_config', 'reasoning'];
const MAX_EFFORT_LEVELS = 32;

function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function effortLevelsOf(schema) {
    if (Array.isArray(schema.enum)) {
        const levels = schema.enum.filter(value => typeof value === 'string' && value.length > 0 && value.length <= 32);
        return levels.length ? [...new Set(levels)].slice(0, MAX_EFFORT_LEVELS) : undefined;
    }
    if (typeof schema.pattern !== 'string') return undefined;
    const match = schema.pattern.match(/^\^\((?:\?:)?([\w-]+(?:\|[\w-]+)*)\)\$$/u);
    return match ? [...new Set(match[1].split('|'))].slice(0, MAX_EFFORT_LEVELS) : undefined;
}

/** Project only the small, validated subset of Kiro's model schema used for request shaping. */
export function parseKiroModelCapabilities(model = {}) {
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
        ...(typeof type.default === 'string' && { defaultThinkingEnabled: type.default !== 'disabled' })
    } : {};
    const fallbacks = Array.isArray(model.refusalFallbackModels)
        ? model.refusalFallbackModels.map(item => item?.modelId).filter(value => typeof value === 'string' && value.length > 0).slice(0, 32)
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
