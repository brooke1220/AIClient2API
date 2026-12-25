import { parseKiroModelCapabilities } from '../src/providers/claude/kiro-model-capabilities.js';

describe('Kiro model capability schema projection', () => {
    test('extracts supported effort levels, defaults, toggle support, and bounded public metadata', () => {
        const parsed = parseKiroModelCapabilities({
            modelProvider: 'xai',
            rateUnit: 'token',
            status: 'ACTIVE',
            consentStatus: 'NOT_REQUIRED',
            rateMultiplier: 1.25,
            refusalFallbackModels: [{ modelId: 'fallback-a' }, { modelId: 42 }, { modelId: 'fallback-b' }],
            additionalModelRequestFieldsSchema: {
                type: 'object',
                properties: {
                    reasoning: {
                        type: 'object',
                        properties: {
                            effort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], default: 'high' }
                        }
                    },
                    thinking: { type: 'object', properties: { type: {
                        type: 'string', enum: ['adaptive', 'disabled'], default: 'adaptive'
                    } } }
                }
            },
            upstreamSecret: 'must not survive'
        });

        expect(parsed).toEqual({
            provider: 'xai', rateUnit: 'token', status: 'ACTIVE', consentStatus: 'NOT_REQUIRED',
            rateMultiplier: 1.25, refusalFallbackModels: ['fallback-a', 'fallback-b'],
            effortLevels: ['low', 'medium', 'high', 'max'], effortSchemaPath: 'reasoning',
            defaultEffortLevel: 'high', thinkingToggleable: true, defaultThinkingEnabled: true
        });
        expect(parsed.upstreamSecret).toBeUndefined();
    });

    test('supports a constrained enum-like pattern and ignores unbounded patterns', () => {
        const parsed = parseKiroModelCapabilities({
            additionalModelRequestFieldsSchema: { properties: { output_config: { properties: { effort: {
                type: 'string', pattern: '^(?:low|medium|high)$', default: 'medium'
            } } } } }
        });
        expect(parsed).toMatchObject({
            effortLevels: ['low', 'medium', 'high'], effortSchemaPath: 'output_config', defaultEffortLevel: 'medium'
        });
        expect(parseKiroModelCapabilities({
            additionalModelRequestFieldsSchema: { properties: { output_config: { properties: { effort: {
                type: 'string', pattern: '.*'
            } } } } }
        })).toEqual({});
    });

    test('ignores invalid defaults, malformed schema paths, and non-finite rates', () => {
        const parsed = parseKiroModelCapabilities({
            rateMultiplier: Infinity,
            additionalModelRequestFieldsSchema: { properties: {
                other: { properties: { effort: { enum: ['high'] } } },
                output_config: { properties: { effort: { enum: ['low', '', 'low', 3], default: 'high' } } },
                thinking: { properties: { type: { enum: ['adaptive'] } } }
            } }
        });
        expect(parsed).toEqual({ effortLevels: ['low'], effortSchemaPath: 'output_config' });
    });

    test('bounds level count and fallback model list', () => {
        const levels = Array.from({ length: 40 }, (_, index) => `level-${index}`);
        const parsed = parseKiroModelCapabilities({
            refusalFallbackModels: Array.from({ length: 40 }, (_, index) => ({ modelId: `model-${index}` })),
            additionalModelRequestFieldsSchema: { properties: { reasoning: { properties: {
                effort: { enum: levels }
            } } } }
        });
        expect(parsed.effortLevels).toHaveLength(32);
        expect(parsed.refusalFallbackModels).toHaveLength(32);
    });

    test('applies the same bounds to patterns and ignores undeclared thinking defaults', () => {
        const parsed = parseKiroModelCapabilities({
            additionalModelRequestFieldsSchema: { properties: {
                reasoning: { properties: { effort: { enum: [], pattern: `^(low|${'x'.repeat(33)}|high)$` } } },
                thinking: { properties: { type: { enum: ['disabled', 'adaptive'], default: 'other' } } }
            } }
        });
        expect(parsed).toEqual({ effortLevels: ['low', 'high'], effortSchemaPath: 'reasoning', thinkingToggleable: true });
    });
});
