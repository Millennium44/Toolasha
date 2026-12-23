import { existsSync } from 'node:fs';
import nodeModule from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { happyDomBundle } from './happy-dom-bundle.mjs';

describe('happyDomBundle', () => {
    afterEach(() => vi.restoreAllMocks());

    it('leaves the suite on the installed package where Node cannot redirect the import (before 22.15)', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(await happyDomBundle(null)).toBeNull();
        expect(warn.mock.calls[0][0]).toContain('registerHooks');
    });

    it.runIf(typeof nodeModule.registerHooks === 'function')('packs one file elsewhere', async () => {
        const file = await happyDomBundle();
        expect(existsSync(file)).toBe(true);
    });
});
