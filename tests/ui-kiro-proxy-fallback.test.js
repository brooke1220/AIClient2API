jest.mock('../static/app/utils.js', () => ({
    escapeHtml: value => value, showToast: jest.fn(), getFieldLabel: key => key, getProviderTypeFields: () => []
}));
jest.mock('../static/app/event-handlers.js', () => ({}));
jest.mock('../static/app/i18n.js', () => ({ t: key => key }));

describe('Kiro account proxy fallback', () => {
    let ui, elements, apiClient, showToast;
    beforeEach(() => {
        elements = { providerList: {} };
        apiClient = { get: jest.fn(async () => ({})), post: jest.fn(), put: jest.fn() };
        global.window = { apiClient };
        global.localStorage = { getItem: () => 'list' };
        global.document = {
            body: { appendChild: jest.fn() }, addEventListener: jest.fn(),
            getElementById: id => elements[id], querySelector: () => null,
            createElement: () => ({
                addEventListener: jest.fn(), setAttribute: jest.fn(), querySelectorAll: () => [],
                querySelector: name => name === '#dynamicConfigFields' ? {} : null
            })
        };
        jest.isolateModules(() => {
            ui = require('../static/app/modal.js');
            ({ showToast } = require('../static/app/utils.js'));
        });
    });

    afterEach(() => {
        delete global.window;
        delete global.localStorage;
        delete global.document;
    });

    test.each(['claude-kiro-oauth', 'claude-kiro-oauth-team', 'openai-custom'])(
        'only Kiro accounts include the setting when creating and editing %s', async providerType => {
            const kiro = providerType !== 'openai-custom';
            ui.showProviderManagerModal({ providerType, providers: [{ uuid: 'one', KIRO_PROXY_FALLBACK_DISABLED: true }] });
            const html = elements.providerList.innerHTML;
            expect(html.match(/data-config-key="KIRO_PROXY_FALLBACK_DISABLED"/g) || []).toHaveLength(kiro ? 1 : 0);
            if (kiro) expect(html).toContain('data-config-key="KIRO_PROXY_FALLBACK_DISABLED" data-config-value="true" disabled');

            const insertBefore = jest.fn();
            document.querySelector = () => ({
                querySelector: key => key === '.provider-list' ? { parentNode: { insertBefore } } : null
            });
            ui.showAddProviderForm(providerType);
            document.querySelector = () => null;
            const form = insertBefore.mock.calls[0][0].innerHTML;
            expect(form.includes('id="newKiroProxyFallbackDisabled"')).toBe(kiro);
            if (kiro) {
                expect(form).toContain('value="false" selected data-i18n="modal.provider.kiroProxyFallbackInherit"');
                elements.newKiroProxyFallbackDisabled = { value: 'true' };
            }
            await ui.addProvider(providerType);
            expect(apiClient.post.mock.calls[0][1].providerConfig.KIRO_PROXY_FALLBACK_DISABLED).toBe(kiro ? true : undefined);
        }
    );

    test.each([true, false])('an inconclusive check leaves the current health (%s) and configuration intact', async healthy => {
        const detail = { closest: () => detail, getAttribute: () => 'claude-kiro-oauth', classList: { contains: () => healthy } };
        const button = { innerHTML: 'Check', isConnected: true };
        apiClient.post.mockResolvedValueOnce({ success: true, healthy: null, skipped: true, message: 'Kiro sidecar CONNECT_TIMEOUT' });
        await ui.performSingleHealthCheck('one', { stopPropagation: jest.fn(), target: detail, currentTarget: button });
        expect(apiClient.post).toHaveBeenCalledTimes(1);
        expect(showToast).toHaveBeenLastCalledWith('common.warning', 'modal.provider.healthCheckSingleSkipped', 'warning');
        expect(button).toMatchObject({ disabled: false, innerHTML: 'Check' });
    });

    test('cancel restores the selection, saving sends a boolean and omits the unchanged masked proxy', async () => {
        const selector = { value: 'false', dataset: { configKey: 'KIRO_PROXY_FALLBACK_DISABLED', configValue: 'true' } };
        const mask = 'socks5://[credentials hidden]@proxy:1080';
        const address = { value: mask, dataset: { configKey: 'NODE_PROXY_URL', configValue: mask } };
        const detail = {
            closest: () => detail, querySelector: () => detail, getAttribute: () => 'claude-kiro-oauth',
            classList: { remove: jest.fn(), contains: () => false },
            querySelectorAll: key => ({
                'input[data-config-key]': [address], 'select[data-config-key]': [selector]
            }[key] || [])
        };
        const event = { stopPropagation: jest.fn(), target: detail };
        ui.cancelEdit('one', event);
        expect(selector).toMatchObject({ value: 'true', disabled: true });
        selector.value = 'false';
        await ui.saveProvider('one', event);
        const { providerConfig } = apiClient.put.mock.calls[0][1];
        expect(providerConfig.KIRO_PROXY_FALLBACK_DISABLED).toBe(false);
        expect(providerConfig).not.toHaveProperty('NODE_PROXY_URL');
    });
});
