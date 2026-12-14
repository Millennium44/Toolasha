import { describe, test, expect, vi } from 'vitest';

const settings = vi.hoisted(() => ({ values: {} }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: (key, fallback) => (key in settings.values ? settings.values[key] : fallback) },
}));

const { offlineCapTrusted } = await import('./queue-cap-trust.js');

describe('offlineCapTrusted', () => {
    test.each([
        [{}, false],
        [{ sync_enabled: true }, false],
        [{ sync_enabled: true, sync_scope: 'settings' }, false],
        [{ sync_enabled: false, sync_scope: 'everything' }, false],
        [{ sync_enabled: true, sync_scope: 'everything' }, false],
        [{ sync_enabled: true, sync_auto: false, sync_scope: 'everything' }, false],
        [{ sync_enabled: false, sync_auto: true, sync_scope: 'everything' }, false],
        [{ sync_enabled: true, sync_auto: true, sync_scope: 'settings' }, false],
        [{ sync_enabled: true, sync_auto: true, sync_scope: 'everything' }, true],
    ])('settings %o: %s', (values, expected) => {
        settings.values = values;
        expect(offlineCapTrusted()).toBe(expected);
    });
});
