import { buildKiroAdditionalModelRequestFields, isKiroAlwaysOnThinkingModel } from '../src/providers/claude/kiro-effort.js';
import { getCatalogProviderModels, getModelDefaultSpec } from '../src/providers/model-specs.js';

const model = 'claude-sonnet-4.6';
const fields = (thinking, outputConfig = null, reasoningEffort = null, name = model) =>
    buildKiroAdditionalModelRequestFields(name, thinking, outputConfig, reasoningEffort);
const adaptive = effort => ({ output_config: { effort }, thinking: { type: 'adaptive' } });

describe('Kiro Claude effort mapping preserves every supported request source', () => {
    test.each(['low', 'medium', 'high'])('adaptive thinking.effort=%s reaches the wire', effort => {
        expect(fields({ type: 'adaptive', effort })).toEqual(adaptive(effort));
    });
    test.each(['low', 'high'])('enabled thinking.effort=%s reaches the wire as native adaptive', effort => {
        expect(fields({ type: 'enabled', effort })).toEqual(adaptive(effort));
    });
    test('reasoning_effort takes priority over output_config and thinking.effort', () => {
        expect(fields({ type: 'adaptive', effort: 'high' }, { effort: 'max' }, 'low')).toEqual(adaptive('low'));
    });
    test('output_config takes priority over thinking.effort', () => {
        expect(fields({ type: 'adaptive', effort: 'high' }, { effort: 'low' })).toEqual(adaptive('low'));
    });
    test('empty higher-priority strings do not hide a lower-priority explicit setting', () => {
        expect(fields({ type: 'adaptive', effort: 'high' }, { effort: 'low' }, '  ')).toEqual(adaptive('low'));
        expect(fields({ type: 'adaptive', effort: 'low' }, { effort: '  ' }, '')).toEqual(adaptive('low'));
    });
    test('thinking type and effort are normalized consistently with XML compatibility', () => {
        expect(fields({ type: ' ADAPTIVE ', effort: ' HIGH ' })).toEqual(adaptive('high'));
    });
    test('missing and unknown levels keep the medium default', () => {
        expect(fields({ type: 'adaptive' })).toEqual(adaptive('medium'));
        expect(fields({ type: 'adaptive', effort: 'not-supported' })).toEqual(adaptive('medium'));
    });
    test('a known level the model lacks steps down to the nearest supported level', () => {
        expect(fields({ type: 'adaptive', effort: 'xhigh' })).toEqual(adaptive('high'));
        expect(fields({ type: 'adaptive', effort: 'xhigh' }, null, null, 'claude-opus-4.6')).toEqual(adaptive('high'));
    });
    test('supported xhigh is not downgraded on models whose existing map allows it', () => {
        expect(fields({ type: 'adaptive', effort: 'xhigh' }, null, null, 'claude-opus-4.7')).toEqual(adaptive('xhigh'));
    });
    test('an invalid explicit higher-priority level does not silently yield to a lower source', () => {
        expect(fields({ type: 'adaptive', effort: 'low' }, { effort: 'high' }, 'unsupported')).toEqual(adaptive('medium'));
    });
    test('disabled thinking reaches the wire without a nested effort turning it on', () => {
        expect(fields({ type: 'disabled', effort: 'high' })).toEqual({ thinking: { type: 'disabled' } });
    });
    test('no thinking request cannot turn on an implicit effort field', () => {
        expect(fields({ type: undefined, effort: 'high' })).toBeUndefined();
    });
    test('an independently explicit output setting is still supported with thinking disabled', () => {
        expect(fields({ type: 'disabled', effort: 'high' }, { effort: 'low' })).toEqual({ output_config: { effort: 'low' }, thinking: { type: 'disabled' } });
    });
    test('legacy requests keep explicit xhigh or max effort with thinking disabled', () => {
        expect(fields({ type: 'disabled' }, { effort: 'max' })).toEqual({ output_config: { effort: 'max' }, thinking: { type: 'disabled' } });
        expect(fields({ type: 'disabled' }, { effort: 'xhigh' }, null, 'claude-opus-5')).toEqual({ output_config: { effort: 'xhigh' }, thinking: { type: 'disabled' } });
    });
    test.each(['claude-opus-5', 'claude-sonnet-5', 'claude-opus-4.8', 'claude-opus-4.7', 'claude-opus-4.6', 'claude-sonnet-4.6'])('toggle model %s sends adaptive and disabled natively', name => {
        expect(fields({ type: 'adaptive', effort: 'high' }, null, null, name)).toEqual(adaptive('high'));
        expect(fields({ type: 'disabled' }, null, null, name)).toEqual({ thinking: { type: 'disabled' } });
        expect(isKiroAlwaysOnThinkingModel(name)).toBe(false);
    });
    test.each(['claude-opus-5.5', 'claude-sonnet-5.5'])('always-on model %s sends effort only, never a thinking toggle', name => {
        expect(fields({ type: 'adaptive', effort: 'xhigh' }, null, null, name)).toEqual({ output_config: { effort: 'xhigh' } });
        expect(fields({ type: 'disabled' }, { effort: 'high' }, null, name)).toEqual({ output_config: { effort: 'high' } });
        expect(fields({ type: 'disabled' }, null, null, name)).toBeUndefined();
    });
    test('always-on detection covers only effort models without a thinking toggle', () => {
        expect(isKiroAlwaysOnThinkingModel('claude-opus-5.5')).toBe(true);
        expect(isKiroAlwaysOnThinkingModel('kiro:claude-sonnet-5.5')).toBe(true);
        expect(isKiroAlwaysOnThinkingModel('claude-sonnet-4.6')).toBe(false);
        expect(isKiroAlwaysOnThinkingModel('claude-sonnet-4.5')).toBe(false);
        expect(isKiroAlwaysOnThinkingModel('gpt-5.6-sol')).toBe(false);
    });
    test.each(['claude-sonnet-4.5', 'claude-haiku-4.5', 'unverified-model'])('unsupported model %s still omits the entire extension', name => {
        expect(fields({ type: 'adaptive', effort: 'high' }, null, null, name)).toBeUndefined();
        expect(fields({ type: 'disabled' }, null, null, name)).toBeUndefined();
        expect(fields(null, { effort: 'high' }, '  ', name)).toBeUndefined();
    });
    test('the incoming objects are not mutated', () => {
        const thinking = Object.freeze({ type: 'adaptive', effort: 'high' });
        const output = Object.freeze({ effort: 'low' });
        expect(fields(thinking, output)).toEqual(adaptive('low'));
        expect(thinking.effort).toBe('high');
    });
    test('GPT retains its own namespace, precedence and explicit disabled control', () => {
        const name = 'gpt-5.6-sol';
        expect(fields({ type: 'adaptive', effort: 'high' }, null, null, name)).toBeUndefined();
        expect(fields(null, { effort: 'medium' }, 'low', name)).toEqual({ reasoning: { effort: 'low' } });
        expect(fields({ type: 'disabled' }, { effort: 'high' }, 'max', name)).toEqual({ reasoning: { effort: 'none' } });
    });
    test('Grok 4.7 is listed for claude-kiro-oauth with the configured limits', () => {
        expect(getCatalogProviderModels()['claude-kiro-oauth']).toContain('grok-4.7');
        expect(getModelDefaultSpec('grok-4.7', 'claude-kiro-oauth')).toMatchObject({
            contextLength: 500000, maxOutputTokens: 131072
        });
    });
    test.each(['low', 'medium', 'high', 'xhigh', 'max'])('Grok 4.7 preserves %s in Kiro reasoning', effort => {
        expect(fields({ type: 'adaptive', effort }, null, null, 'grok-4.7')).toEqual({ reasoning: { effort } });
    });
    test('Grok 4.7 follows Kiro editor Default: High when effort is omitted', () => {
        expect(fields({ type: 'adaptive' }, null, null, 'grok-4.7')).toEqual({ reasoning: { effort: 'high' } });
        expect(fields(null, null, null, 'grok-4.7')).toEqual({ reasoning: { effort: 'high' } });
    });
    test('Grok 4.7 disabled thinking uses Kiro reasoning none', () => {
        expect(fields({ type: 'disabled' }, null, null, 'grok-4.7')).toEqual({ reasoning: { effort: 'none' } });
        expect(fields(null, null, 'none', 'grok-4.7')).toEqual({ reasoning: { effort: 'none' } });
    });
});

describe('discovered Kiro model request schemas', () => {
    const modelInfo = {
        effortSchemaPath: 'output_config',
        effortLevels: ['low', 'medium', 'high'],
        defaultEffortLevel: 'high',
        thinkingToggleable: true
    };

    const dynamicFields = (thinking, outputConfig = null, reasoningEffort = null, options = {}) =>
        buildKiroAdditionalModelRequestFields('newly-discovered-model', thinking, outputConfig, reasoningEffort,
            { ...options, modelInfo });

    test('uses the discovered default and native toggle for adaptive thinking', () => {
        expect(dynamicFields({ type: 'adaptive' })).toEqual({
            output_config: { effort: 'high' }, thinking: { type: 'adaptive' }
        });
    });

    test('steps down to the nearest discovered effort level', () => {
        expect(dynamicFields({ type: 'adaptive', effort: 'max' })).toEqual({
            output_config: { effort: 'high' }, thinking: { type: 'adaptive' }
        });
    });

    test('keeps disabled thinking independent of an embedded effort value', () => {
        expect(dynamicFields({ type: 'disabled', effort: 'high' })).toEqual({ thinking: { type: 'disabled' } });
    });

    test('only caps max for a disabled native toggle on CreateResponse, independent of enum order', () => {
        const info = { ...modelInfo, effortLevels: ['max', 'high', 'low', 'medium'] };
        const build = createResponse => buildKiroAdditionalModelRequestFields('new-model', { type: 'disabled' },
            { effort: 'max' }, null, { modelInfo: info, createResponse });
        expect(build(true)).toEqual({ reasoning: { effort: 'high' }, thinking: { type: 'disabled' } });
        expect(build(false)).toEqual({ output_config: { effort: 'max' }, thinking: { type: 'disabled' } });
    });

    test('Grok respects disabled thinking and never falls back to a missing level', () => {
        const build = (effortLevels, thinking, effort) => buildKiroAdditionalModelRequestFields('grok-4.7', thinking,
            null, effort, { createResponse: true, modelInfo: { effortSchemaPath: 'reasoning', effortLevels } });
        expect(build(['high', 'low', 'none'], { type: 'disabled' }, 'high')).toEqual({ reasoning: { effort: 'none' } });
        expect(build(['high', 'low'], { type: 'disabled' })).toBeUndefined();
        expect(build(['high', 'low'], null, 'none')).toBeUndefined();
        expect(build(['high', 'low'], null, 'max')).toEqual({ reasoning: { effort: 'high' } });
        expect(build(['high', 'low', 'max'], { type: 'adaptive' })).toEqual({ reasoning: { effort: 'high' } });
        expect(build(['high', 'low'], null)).toEqual({ reasoning: { effort: 'high' } });
    });

    test('a toggle-only schema works independently of effort', () => {
        expect(buildKiroAdditionalModelRequestFields('new-model', { type: 'enabled' }, null, 'max',
            { modelInfo: { thinkingToggleable: true } })).toEqual({ thinking: { type: 'adaptive' } });
    });

    test('uses the Responses reasoning schema path for CreateResponse requests', () => {
        expect(dynamicFields({ type: 'adaptive', effort: 'medium' }, null, null, { createResponse: true })).toEqual({
            reasoning: { effort: 'medium' }, thinking: { type: 'adaptive' }
        });
    });

    test('does not emit an extension without an effort request or thinking mode', () => {
        expect(dynamicFields(null)).toBeUndefined();
    });

    test('rejects malformed model metadata and unknown schema paths', () => {
        expect(buildKiroAdditionalModelRequestFields('new-model', { type: 'adaptive' }, null, null, {
            modelInfo: { effortSchemaPath: 'unexpected', effortLevels: ['high'] }
        })).toBeUndefined();
        expect(buildKiroAdditionalModelRequestFields('new-model', { type: 'adaptive' }, null, null, {
            modelInfo: { effortSchemaPath: 'reasoning', effortLevels: [] }
        })).toBeUndefined();
    });
});
