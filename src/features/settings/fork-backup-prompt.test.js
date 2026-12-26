/**
 * The first-run backup offer: a file saved without damaged records says so.
 */

import { afterEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ leftOut: [], files: [], toasts: [], stored: {}, secrets: '' }));

vi.mock('../../core/settings-storage.js', () => ({ default: { backupSecretsNotice: async () => state.secrets } }));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key, _store, fallback) => state.stored[key] ?? fallback,
        set: async (key, value) => {
            state.stored[key] = value;
        },
        getAllKeys: async () => ['a'],
    },
}));
vi.mock('../../utils/choice-dialog.js', () => ({ askChoice: async () => 'backup' }));
vi.mock('../../utils/csv-export.js', () => ({ downloadFile: (name) => state.files.push(name) }));
vi.mock('../../utils/toast.js', () => ({ showToast: (message) => state.toasts.push(message) }));
vi.mock('../../utils/full-backup.js', async (importOriginal) => ({
    ...(await importOriginal()),
    exportEverythingJSON: async ({ leftOut }) => {
        leftOut.push(...state.leftOut);
        return '{}';
    },
}));

const { default: prompt } = await import('./fork-backup-prompt.js');

afterEach(() => {
    Object.assign(state, { leftOut: [], files: [], toasts: [], stored: {}, secrets: '' });
});

describe('the first-run backup', () => {
    test('names the records it had to leave out', async () => {
        state.leftOut = [{ store: 'xpHistory', records: 3, keys: ['a', 'b', 'c'] }];
        await prompt.maybeShow();
        expect(state.files[0]).toMatch(/-incomplete\.json$/);
        expect(state.toasts[0]).toContain('xpHistory (3 records)');
        expect(state.toasts[0]).toContain('needs this version or a newer one');
    });

    test('says when the file holds a credential', async () => {
        state.secrets = 'This file holds your token.';
        await prompt.maybeShow();
        expect(state.toasts).toEqual(['This file holds your token.']);
    });

    test('a whole backup says nothing', async () => {
        await prompt.maybeShow();
        expect(state.files[0]).not.toContain('incomplete');
        expect(state.toasts).toEqual([]);
    });
});
