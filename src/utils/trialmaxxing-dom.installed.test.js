/** @vitest-environment happy-dom */
/** The marks TrialMaxxing 5.0.0 leaves on every page, read off the test server on 2026-12-27. */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { isTrialMaxxingInstalled } from './trialmaxxing-dom.js';

afterEach(() => {
    document.head.innerHTML = '';
    vi.unstubAllGlobals();
    delete globalThis.__TRIAL_MAXING__;
});

describe('whether TrialMaxxing runs here', () => {
    test('not without it, and its answer changes when it starts after us', () => {
        expect(isTrialMaxxingInstalled()).toBe(false);
        document.head.insertAdjacentHTML('beforeend', '<style id="trial-maxing-style"></style>');
        expect(isTrialMaxxingInstalled()).toBe(true);
    });

    test('its page object counts before its style is in, and nothing on it is read', () => {
        const touched = [];
        const api = new Proxy({}, { get: (_, key) => touched.push(key) });
        vi.stubGlobal('unsafeWindow', { __TRIAL_MAXING__: api });
        expect(isTrialMaxxingInstalled()).toBe(true);
        expect(touched).toEqual([]);
    });

    test('our own style for living beside it does not count', () => {
        document.head.insertAdjacentHTML('beforeend', '<style id="mwi-beside-trialmaxxing"></style>');
        expect(isTrialMaxxingInstalled()).toBe(false);
    });

    test('a page object that cannot be reached is not an error', () => {
        vi.stubGlobal('unsafeWindow', {
            get __TRIAL_MAXING__() {
                throw new Error('Permission denied');
            },
        });
        expect(isTrialMaxxingInstalled()).toBe(false);
    });
});
