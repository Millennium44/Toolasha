/**
 * What a player is told at startup when the last backup restore was cut short.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest';

const state = vi.hoisted(() => ({ answers: [], asked: [], cleared: [], dialogs: [], choice: 'ok', toasts: [] }));
const tabs = vi.hoisted(() => ({ listener: null }));

vi.mock('../../core/storage.js', () => ({
    default: { restoreTabs: { onRestored: (listener) => (tabs.listener = listener) } },
}));
vi.mock('../../utils/toast.js', () => ({ showToast: (message, options) => state.toasts.push({ message, options }) }));
vi.mock('../../utils/choice-dialog.js', () => ({
    askChoice: async (options) => {
        state.dialogs.push(options);
        return state.choice;
    },
}));
vi.mock('../../utils/full-backup.js', () => ({
    unfinishedRestore: async (options = {}) => {
        state.asked.push(options);
        const answer = state.answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
    },
    clearUnfinishedRestore: async (id) => state.cleared.push(id),
}));

const marker = { id: 'm1', at: Date.UTC(2026, 11, 24, 12), exportedAt: '2026-12-01T10:00:00.000Z' };
const found = { busy: false, marker };
let notice;

beforeEach(async () => {
    Object.assign(state, { answers: [], asked: [], cleared: [], dialogs: [], choice: 'ok', toasts: [] });
    vi.resetModules();
    notice = (await import('./unfinished-restore-notice.js')).default;
});

describe('the unfinished restore notice', () => {
    test('says the restore did not finish and how to run it again, once a page, and stays for the next start', async () => {
        state.answers = [found, found];
        await notice.maybeShow();
        await notice.maybeShow();
        expect(state.dialogs).toHaveLength(1);
        expect(state.dialogs[0].title).toBe('A backup restore did not finish');
        expect(state.dialogs[0].message).toContain('run it again: Settings → Restore Backup');
        expect(state.cleared).toEqual([]);
    });

    test("is dropped only by Don't show this again", async () => {
        state.answers = [found];
        state.choice = 'forget';
        await notice.maybeShow();
        expect(state.cleared).toEqual(['m1']);
    });

    test('says to reload when another tab restores a backup, for as long as it takes', async () => {
        state.answers = [{ busy: false, marker: null }];
        await notice.maybeShow();
        expect(state.toasts).toEqual([]);
        tabs.listener();
        expect(state.toasts[0].message).toContain('restored in another tab. Reload this page');
        expect(state.toasts[0].options).toMatchObject({ duration: 0, action: { label: 'Reload now' } });
    });

    test('says nothing when the last restore finished', async () => {
        state.answers = [{ busy: false, marker: null }];
        await notice.maybeShow();
        expect(state.dialogs).toEqual([]);
    });

    test('a restore running in another tab holds up nothing and is looked at again when it ends', async () => {
        state.answers = [{ busy: true, marker: null }, found];
        await notice.maybeShow();
        await vi.waitFor(() => expect(state.dialogs).toHaveLength(1));
        expect(state.asked).toEqual([{}, { wait: true }]);
    });

    test('a failed check does not stop startup', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        state.answers = [new Error('no database')];
        await expect(notice.maybeShow()).resolves.toBeUndefined();
        expect(state.dialogs).toEqual([]);
        error.mockRestore();
    });
});
