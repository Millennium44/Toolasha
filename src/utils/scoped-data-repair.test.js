import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockStorage = vi.hoisted(() => {
    const stores = new Map();
    const storeFor = (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        return stores.get(name);
    };
    return {
        stores,
        storeFor,
        reset() {
            stores.clear();
            this.unreadable.clear();
            this.refused.clear();
        },
        get: vi.fn(async (key, storeName = 'settings', defaultValue = null) => {
            // `get` answers its default for a key it could not read
            if (mockStorage.unreadable.has(key)) return defaultValue;
            const store = storeFor(storeName);
            return store.has(key) && store.get(key) != null ? store.get(key) : defaultValue;
        }),
        /** Keys whose read cannot be made, and keys whose write is refused */
        unreadable: new Set(),
        refused: new Set(),
        tryGet: vi.fn(async (key, storeName = 'settings') => {
            if (mockStorage.unreadable.has(key)) return null;
            const value = storeFor(storeName).get(key) ?? null;
            return { found: value !== null, value };
        }),
        set: vi.fn(async (key, value, storeName = 'settings') => {
            if (mockStorage.refused.has(key)) return false;
            storeFor(storeName).set(key, value);
            return true;
        }),
        delete: vi.fn(async (key, storeName = 'settings') => {
            storeFor(storeName).delete(key);
            return true;
        }),
    };
});

vi.mock('../core/storage.js', () => ({ default: mockStorage }));

import { moveScopedData, claimLegacyData, ADOPTED_BASES } from './scoped-data-repair.js';

describe('moveScopedData', () => {
    beforeEach(() => {
        mockStorage.reset();
    });

    it('moves a wrongly adopted value to the right character and deletes the source', async () => {
        mockStorage.storeFor('settings').set('watchlist_testChar', ['a', 'b']);
        mockStorage.storeFor('rerollSpending').set('taskRerollData_testChar', { t1: 2 });

        const result = await moveScopedData('testChar', 'marketChar');

        expect(mockStorage.storeFor('settings').get('watchlist_marketChar')).toEqual(['a', 'b']);
        expect(mockStorage.storeFor('settings').has('watchlist_testChar')).toBe(false);
        expect(mockStorage.storeFor('rerollSpending').get('taskRerollData_marketChar')).toEqual({ t1: 2 });
        expect(result.moved).toHaveLength(2);
        expect(result.skipped).toHaveLength(0);
    });

    it('keeps the source when the write is refused, and says so', async () => {
        const settings = mockStorage.storeFor('settings');
        settings.set('treasureTally_testChar', { chest: 5 });
        settings.set('watchlist', ['a']);
        mockStorage.refused.add('treasureTally_marketChar').add('watchlist_marketChar');

        const moved = await moveScopedData('testChar', 'marketChar');
        const claimed = await claimLegacyData('marketChar');

        expect(settings.get('treasureTally_testChar')).toEqual({ chest: 5 });
        expect(settings.get('watchlist')).toEqual(['a']);
        expect(moved).toMatchObject({ moved: [], failed: ['settings:treasureTally_testChar'] });
        expect(claimed).toMatchObject({ claimed: [], failed: ['settings:watchlist'] });
    });

    it('does not take an unreadable destination for an empty one', async () => {
        const listings = mockStorage.storeFor('marketListings');
        listings.set('marketListingTimestamps', [{ id: 1 }]);
        listings.set('marketListingTimestamps_testChar', [{ id: 2 }]);
        listings.set('marketListingTimestamps_marketChar', [{ id: 3 }]);
        mockStorage.unreadable.add('marketListingTimestamps_marketChar');

        const moved = await moveScopedData('testChar', 'marketChar');
        const claimed = await claimLegacyData('marketChar');

        expect(listings.get('marketListingTimestamps_marketChar')).toEqual([{ id: 3 }]);
        expect(listings.get('marketListingTimestamps')).toEqual([{ id: 1 }]);
        expect(moved.failed).toEqual(['marketListings:marketListingTimestamps_testChar']);
        expect(claimed.failed).toEqual(['marketListings:marketListingTimestamps']);
    });

    describe('sessions and their tombstones stay together when one of them fails', () => {
        const SESSIONS = 'enhancementTracker_sessions';
        const GRAVES = 'enhancementTracker_sessionTombstones';
        const settings = () => mockStorage.storeFor('settings');
        const heal = () => {
            mockStorage.refused.clear();
            mockStorage.unreadable.clear();
        };

        it.each([
            ['refused', `${GRAVES}_marketChar`],
            ['unreadable', `${GRAVES}_testChar`],
            ['refused', `${SESSIONS}_marketChar`],
        ])('move: %s %s, then a rerun moves both', async (how, key) => {
            settings().set(`${SESSIONS}_testChar`, { s1: {} });
            settings().set(`${GRAVES}_testChar`, { s0: 5 });
            settings().set(`${GRAVES}_marketChar`, { s6: 2 });
            mockStorage[how].add(key);

            const first = await moveScopedData('testChar', 'marketChar');
            expect(first.moved).toEqual([]);
            expect(first.failed).toContain(`settings:${SESSIONS}_testChar`);
            if (key.startsWith(GRAVES)) expect(first.failed).toContain(`settings:${GRAVES}_testChar`);
            expect(settings().get(`${SESSIONS}_testChar`)).toEqual({ s1: {} });
            expect(settings().get(`${GRAVES}_testChar`)).toEqual({ s0: 5 });
            expect(settings().get(`${GRAVES}_marketChar`)).toEqual({ s6: 2 });

            heal();
            expect((await moveScopedData('testChar', 'marketChar')).failed).toEqual([]);
            expect(settings().get(`${SESSIONS}_marketChar`)).toEqual({ s1: {} });
            expect(settings().get(`${GRAVES}_marketChar`)).toEqual({ s0: 5 });
            expect(settings().has(`${GRAVES}_testChar`)).toBe(false);
        });

        it.each([
            ['refused', `${GRAVES}_marketChar`],
            ['unreadable', GRAVES],
            ['refused', `${SESSIONS}_marketChar`],
        ])('claim: %s %s changes nothing, then a rerun claims both', async (how, key) => {
            settings().set(SESSIONS, { s1: {} });
            settings().set(GRAVES, { s0: 5 });
            settings().set(`${SESSIONS}_marketChar`, { s8: {} });
            settings().set(`${GRAVES}_marketChar`, { s1: 9 });
            mockStorage[how].add(key);

            const first = await claimLegacyData('marketChar');
            expect(first.claimed).toEqual([]);
            expect(first.failed).toContain(`settings:${SESSIONS}`);
            if (key.startsWith(GRAVES)) expect(first.failed).toContain(`settings:${GRAVES}`);
            expect(settings().get(SESSIONS)).toEqual({ s1: {} });
            expect(settings().get(GRAVES)).toEqual({ s0: 5 });
            expect(settings().get(`${SESSIONS}_marketChar`)).toEqual({ s8: {} });
            expect(settings().get(`${GRAVES}_marketChar`)).toEqual({ s1: 9 });

            heal();
            expect((await claimLegacyData('marketChar')).failed).toEqual([]);
            expect(settings().get(`${SESSIONS}_marketChar`)).toEqual({ s1: {} });
            // s1, deleted here before, is marked as put back so no other device deletes it again
            expect(settings().get(`${GRAVES}_marketChar`)).toEqual({ s0: 5, 'restored:s1': expect.any(Number) });
            expect(settings().has(GRAVES)).toBe(false);
        });
    });

    it('never clobbers data the destination already owns', async () => {
        mockStorage.storeFor('settings').set('watchlist_testChar', ['stolen']);
        mockStorage.storeFor('settings').set('watchlist_marketChar', ['mine']);

        const result = await moveScopedData('testChar', 'marketChar');

        expect(mockStorage.storeFor('settings').get('watchlist_marketChar')).toEqual(['mine']);
        expect(mockStorage.storeFor('settings').get('watchlist_testChar')).toEqual(['stolen']);
        expect(result.skipped).toEqual(['settings:watchlist_testChar']);
    });

    it('moves the enhancement tombstones with the sessions, and leaves both when the destination has sessions', async () => {
        const settings = mockStorage.storeFor('settings');
        settings.set('enhancementTracker_sessions_testChar', { s1: {} });
        settings.set('enhancementTracker_sessionTombstones_testChar', { s0: 5 });

        await moveScopedData('testChar', 'marketChar');
        expect(settings.get('enhancementTracker_sessions_marketChar')).toEqual({ s1: {} });
        expect(settings.get('enhancementTracker_sessionTombstones_marketChar')).toEqual({ s0: 5 });
        expect(settings.has('enhancementTracker_sessionTombstones_testChar')).toBe(false);

        settings.set('enhancementTracker_sessions_other', { s2: {} });
        settings.set('enhancementTracker_sessionTombstones_other', { s9: 1 });
        const result = await moveScopedData('other', 'marketChar');
        expect(result.skipped).toEqual(['settings:enhancementTracker_sessions_other']);
        expect(settings.get('enhancementTracker_sessionTombstones_other')).toEqual({ s9: 1 });
        expect(settings.get('enhancementTracker_sessionTombstones_marketChar')).toEqual({ s0: 5 });
    });

    it('never moves tombstones on their own', async () => {
        const settings = mockStorage.storeFor('settings');
        settings.set('enhancementTracker_sessionTombstones_testChar', { s0: 5 });
        await moveScopedData('testChar', 'marketChar');
        expect(settings.has('enhancementTracker_sessionTombstones_marketChar')).toBe(false);
    });

    it('dry run reports the moves without making them', async () => {
        mockStorage.storeFor('settings').set('treasureTally_testChar', { chests: 5 });

        const result = await moveScopedData('testChar', 'marketChar', { dryRun: true });

        expect(result.moved).toHaveLength(1);
        expect(mockStorage.storeFor('settings').has('treasureTally_testChar')).toBe(true);
        expect(mockStorage.storeFor('settings').has('treasureTally_marketChar')).toBe(false);
    });

    it('rejects a missing or identical pair of ids', async () => {
        await expect(moveScopedData('same', 'same')).rejects.toThrow();
        await expect(moveScopedData('', 'x')).rejects.toThrow();
    });

    it('claimLegacyData claims the enhancement tombstones with the sessions', async () => {
        const settings = mockStorage.storeFor('settings');
        settings.set('enhancementTracker_sessions', { s1: {} });
        settings.set('enhancementTracker_sessionTombstones', { s0: 5 });

        await claimLegacyData('marketChar');

        // Another device may hold a deletion of s1 this one never heard of: the claim comes after it
        const { 'restored:s1': restoredAt, ...graves } = settings.get(
            'enhancementTracker_sessionTombstones_marketChar'
        );
        expect(graves).toEqual({ s0: 5 });
        expect(Math.abs(restoredAt - Date.now())).toBeLessThan(60_000);
        expect(settings.has('enhancementTracker_sessionTombstones')).toBe(false);
    });

    it('claimLegacyData un-hides restored sessions the destination had tombstoned, and keeps its other graves', async () => {
        const settings = mockStorage.storeFor('settings');
        settings.set('enhancementTracker_sessions', { s1: {}, s2: {} });
        settings.set('enhancementTracker_sessionTombstones_marketChar', { s1: 9, s7: 4 });

        await claimLegacyData('marketChar');

        expect(settings.get('enhancementTracker_sessionTombstones_marketChar')).toEqual({
            s7: 4,
            'restored:s1': expect.any(Number),
            'restored:s2': expect.any(Number),
        });
    });

    it('claimLegacyData overwrites a stale scoped copy with the bare value', async () => {
        mockStorage.storeFor('settings').set('watchlist', ['restored', 'full']);
        mockStorage.storeFor('settings').set('watchlist_marketChar', []);

        const result = await claimLegacyData('marketChar');

        expect(mockStorage.storeFor('settings').get('watchlist_marketChar')).toEqual(['restored', 'full']);
        expect(mockStorage.storeFor('settings').has('watchlist')).toBe(false);
        expect(result.claimed).toEqual(['settings:watchlist']);
    });

    it('claimLegacyData merges the listing log instead of dropping recent entries', async () => {
        mockStorage.storeFor('marketListings').set('marketListingTimestamps', [
            { id: 1, timestamp: 100 },
            { id: 2, timestamp: 200 },
        ]);
        mockStorage.storeFor('marketListings').set('marketListingTimestamps_marketChar', [
            { id: 2, timestamp: 200 },
            { id: 3, timestamp: 300 },
        ]);

        await claimLegacyData('marketChar');

        const merged = mockStorage.storeFor('marketListings').get('marketListingTimestamps_marketChar');
        expect(merged.map((e) => e.id).sort()).toEqual([1, 2, 3]);
    });

    it('claimLegacyData dry run only reports', async () => {
        mockStorage.storeFor('settings').set('watchlist', ['a']);
        const result = await claimLegacyData('marketChar', { dryRun: true });
        expect(result.claimed).toEqual(['settings:watchlist']);
        expect(mockStorage.storeFor('settings').has('watchlist')).toBe(true);
        expect(mockStorage.storeFor('settings').has('watchlist_marketChar')).toBe(false);
    });

    it('lists every adopt-migrated overlay layout key, v2 included', async () => {
        expect(ADOPTED_BASES.settings).toContain('overlayPanelV2');

        mockStorage.storeFor('settings').set('overlayPanelV2', { tiles: ['a'] });
        mockStorage.storeFor('settings').set('overlayPanelV2_restored', { tiles: [] });

        const result = await claimLegacyData('restored');
        expect(result.claimed).toContain('settings:overlayPanelV2');
        expect(mockStorage.storeFor('settings').get('overlayPanelV2_restored')).toEqual({ tiles: ['a'] });
        expect(mockStorage.storeFor('settings').has('overlayPanelV2')).toBe(false);
    });

    it('leaves genuinely per-character history bases out of the move list', () => {
        const allBases = Object.values(ADOPTED_BASES).flat();
        for (const base of ['networth', 'networthSeries', 'xpHistory', 'lootLog', 'lootLogRec', 'tradeHistory']) {
            expect(allBases).not.toContain(base);
        }
    });
});
