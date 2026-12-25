/**
 * A reload in Chromium lands what was opened at `beforeunload` and nothing opened at `pagehide`, so a waiting
 * save has to be opened at the first. The page may also stay, and must go on saving.
 */
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { createFakeDb } from '../__fixtures__/fake-idb.js';

vi.mock('../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'A', getCurrentCharacterGameMode: () => 'standard', on: () => {} },
}));
vi.mock('./adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'A',
    requestAdoptionConsent: () => Promise.resolve(null),
}));

let storage;
let createPersistedRecord;
let mergeById;
let fake;
let page;

beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.resetModules();
    ({ default: storage } = await import('../core/storage.js'));
    ({ createPersistedRecord, mergeById } = await import('./persisted-record.js'));
    fake = createFakeDb({});
    storage.db = { ...fake.db, close() {} };
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const stored = () => (fake.data.get('history_A') ?? []).map((e) => e.id).sort();

describe('beforeunload', () => {
    test.each([
        ['without a prepare', null],
        ['whose prepare has not answered', true],
    ])(
        'a waiting atomic save %s is opened before the page is gone, and a page that stays saves on',
        async (_, prepare) => {
            const merge = mergeById((e) => e.id);
            let stalled = false;
            const record = createPersistedRecord({
                base: 'history',
                empty: () => [],
                merge,
                mergeBeforeTeardown: merge,
                atomic: true,
                deferMs: 30_000,
                prepare: prepare ? () => (stalled ? new Promise(() => {}) : true) : null,
                migrate: 'discard',
            });
            await record.load();
            stalled = true;
            record.get().push({ id: 'sample' });
            record.save();
            page.dispatchEvent(new Event('beforeunload'));
            await vi.advanceTimersByTimeAsync(10);
            expect(stored()).toEqual(['sample']);

            // The unload was called off
            if (!prepare) {
                record.get().push({ id: 'later' });
                record.save();
                await vi.advanceTimersByTimeAsync(31_000);
                expect(stored()).toEqual(['later', 'sample']);
            }
        }
    );
});
