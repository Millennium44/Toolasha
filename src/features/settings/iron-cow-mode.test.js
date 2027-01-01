/**
 * Iron Cow mode's snapshot key, and when it is decided.
 *
 * `disable()` reads the snapshot, restores every managed setting from it and
 * then deletes it. The read and the delete are separated by awaits, and the key
 * is per-character — so a key derived after those awaits is derived against
 * whichever character the pointer names *then*. A player toggling the mode off
 * as a character switch lands would have the departing character's snapshot
 * left behind and the arriving character's deleted.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const world = vi.hoisted(() => ({
    characterId: 'char1',
    /** `storeName::key` → value */
    store: new Map(),
    /** Every key `delete` was called with, in order */
    deleted: [],
    /** Settings written back by `disable()` */
    restored: [],
    /** Whether a storage read lands a character switch */
    switchOnRead: true,
}));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => world.characterId,
    },
}));

vi.mock('../../core/storage.js', () => ({
    default: {
        tryGet: vi.fn(async (key, store = 'settings') => {
            const k = `${store}::${key}`;
            if (world.readFails) return null;
            const found = world.store.has(k);
            if (world.switchOnRead) world.characterId = 'char2';
            world.onRead?.();
            return { found, value: found ? world.store.get(k) : null };
        }),
        damagedRecords: () => world.damaged || [],
        update: vi.fn(async (key, mutate, store = 'settings') => {
            if (world.writeFails || world.readFails) return null;
            const k = `${store}::${key}`;
            const next = mutate(world.store.get(k), world.store.has(k));
            if (next !== undefined) {
                if (next === null) world.deleted.push(key);
                world.store.set(k, structuredClone(next));
            }
            if (world.switchOnWrite) world.characterId = 'char2';
            world.onWrite?.();
            return { written: next !== undefined, value: world.store.get(k) };
        }),
        putIfDamaged: vi.fn(async (key, store, value) => {
            if (world.readsAfterAll) return { written: false, reason: 'readable' };
            world.store.set(`${store}::${key}`, structuredClone(value));
            world.readFails = false;
            return { written: true };
        }),
        parseJSON: (raw, key, fallback = null) => (raw == null ? fallback : raw),
        getJSON: vi.fn(async (key, store = 'settings', fallback = null) => {
            const k = `${store}::${key}`;
            if (world.store.get(k) === null) return fallback;
            // The read is where the switch lands: the player clicked the toggle
            // and the character pointer moved while IndexedDB was answering.
            const value = world.store.has(k) ? world.store.get(k) : fallback;
            if (world.switchOnRead) world.characterId = 'char2';
            return value;
        }),
        setJSON: vi.fn(async (key, value, store = 'settings') => {
            if (world.writeFails) return false;
            world.store.set(`${store}::${key}`, value);
            if (world.switchOnWrite) world.characterId = 'char2';
            world.onWrite?.();
            return true;
        }),
        // A clear is a stored null (sync carries whole keys); reads see it as absent
        set: vi.fn(async (key, value, store = 'settings') => {
            if (value === null) world.deleted.push(key);
            world.store.set(`${store}::${key}`, value);
            return true;
        }),
        delete: vi.fn(async (key, store = 'settings') => {
            world.deleted.push(key);
            world.store.delete(`${store}::${key}`);
            return true;
        }),
    },
}));

vi.mock('../../core/settings-storage.js', () => ({
    default: {
        whenSaved: async () => {
            await world.saveGate;
        },
    },
}));

vi.mock('../../core/config.js', () => ({
    default: {
        isSettingsReloading: () => Boolean(world.reloading),
        saveSettings: async () => world.settingsSaved !== false,
        settingsMap: {
            market_showOrderTotals: { type: 'checkbox', isTrue: true },
            market_listingDateFormat: { type: 'select', value: 'MM-DD' },
            market_listingTimeFormat: { type: 'select', value: '24hour' },
            market_listingAge: { type: 'select', value: 'both' },
            inv_valueBadges: { type: 'select', value: 'alwaysAsk' },
            itemTooltip_alchemyInsteadOfBuying: { type: 'checkbox', isTrue: true },
            sellQueue: { type: 'checkbox', isTrue: true },
            market_itemHop: { type: 'checkbox', isTrue: false },
            guildCreditExchangeAdvisor: { type: 'checkbox', isTrue: true },
            actionPanel_showPricingMode: { type: 'checkbox', isTrue: true },
            actions_missingMaterialsButton: { type: 'checkbox', isTrue: false },
            actionPanel_showSellTaxToggle: { type: 'checkbox', isTrue: true },
        },
        getSetting: () => world.enabled !== false,
        setSetting: (id, value) => {
            world.order?.push(id);
            if (id === 'ironCow_enabled') world.enabled = value;
            else world.restored.push([id, value]);
        },
        setSettingValue: (id, value) => world.restored.push([id, value]),
    },
}));

const { default: ironCowMode, IRON_COW_SETTINGS } = await import('./iron-cow-mode.js');

describe('iron cow mode — the snapshot key survives a mid-teardown character switch', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('disable() leaves both characters alone when one arrives while the snapshot is read', async () => {
        world.switchOnRead = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: true },
        });
        world.store.set('settings::toolasha_ironCowSnapshot_char2', {
            market_showOrderTotals: { type: 'checkbox', value: false },
        });

        await ironCowMode.disable();

        // The settings in hand are the arriving character's: the departing one's are not put onto them
        expect(world.restored).toEqual([]);
        expect(world.enabled).toBe(true);
        expect(world.deleted).toEqual([]);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toEqual({
            market_showOrderTotals: { type: 'checkbox', value: true },
        });
    });

    test('disable() clears the snapshot it restored from to null, so a pull cannot bring it back', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: true },
        });

        expect(await ironCowMode.disable()).toBe(true);

        expect(world.restored).toEqual([['market_showOrderTotals', true]]);
        expect(world.enabled).toBe(false);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toBeNull();
    });
});

describe('iron cow mode never loses the original settings to a failed read or save', () => {
    const KEY = 'settings::toolasha_ironCowSnapshot_char1';
    const originals = { market_showOrderTotals: { type: 'checkbox', value: true } };

    beforeEach(() => {
        Object.assign(world, {
            characterId: 'char1',
            store: new Map(),
            deleted: [],
            restored: [],
            switchOnRead: false,
            switchOnWrite: false,
            readFails: false,
            writeFails: false,
            damaged: null,
            onWrite: null,
            onRead: null,
            reloading: false,
            settingsSaved: true,
            saveGate: null,
            readsAfterAll: false,
            order: null,
            enabled: true,
        });
    });
    afterEach(() => {
        Object.assign(world, {
            readFails: false,
            writeFails: false,
            switchOnWrite: false,
            damaged: null,
            onWrite: null,
            onRead: null,
            reloading: false,
            settingsSaved: true,
            saveGate: null,
            order: null,
        });
    });

    test('a snapshot that could not be read leaves the mode on and everything as it was', async () => {
        world.store.set(KEY, originals);
        world.readFails = true;

        expect(await ironCowMode.disable()).toBe(false);

        expect(world.enabled).toBe(true);
        expect(world.restored).toEqual([]);
        expect(world.store.get(KEY)).toEqual(originals);
    });

    test('a snapshot that is genuinely absent still turns the mode off', async () => {
        expect(await ironCowMode.disable()).toBe(true);
        expect(world.enabled).toBe(false);
    });

    test('turning on forces nothing when the snapshot could not be saved', async () => {
        world.enabled = false;
        world.writeFails = true;

        expect(await ironCowMode.enable()).toBe(false);

        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
    });

    test('turning on never writes over a snapshot that could not be read', async () => {
        world.enabled = false;
        world.store.set(KEY, originals);
        world.readFails = true;

        expect(await ironCowMode.enable()).toBe(false);

        expect(world.store.get(KEY)).toEqual(originals);
        expect(world.restored).toEqual([]);
        expect(world.enabled).toBe(false);
    });

    test('turning on changes nothing for a character who arrives while the snapshot is saved', async () => {
        world.enabled = false;
        world.switchOnWrite = true;

        expect(await ironCowMode.enable()).toBeNull();

        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
    });

    test('a setting changed while the snapshot is being saved is in the snapshot', async () => {
        const { default: config } = await import('../../core/config.js');
        world.enabled = false;
        let edited = false;
        world.onWrite = () => {
            if (edited) return;
            edited = true;
            config.settingsMap.market_itemHop.isTrue = true;
        };
        try {
            expect(await ironCowMode.enable()).toBe(true);
            expect(world.store.get(KEY).market_itemHop.value).toBe(true);
        } finally {
            config.settingsMap.market_itemHop.isTrue = false;
        }
    });

    test('the mode goes off last, after every setting is back', async () => {
        world.store.set(KEY, { ...originals, sellQueue: { type: 'checkbox', value: true } });
        world.order = [];
        await ironCowMode.disable();
        expect(world.order).toEqual(['market_showOrderTotals', 'sellQueue', 'ironCow_enabled']);
    });

    test('the snapshot is not cleared until the restored settings are saved', async () => {
        world.store.set(KEY, originals);
        let land;
        world.saveGate = new Promise((resolve) => {
            land = resolve;
        });
        const onOff = vi.fn(() => expect(world.enabled).toBe(false));

        const turningOff = ironCowMode.disable({ onOff });
        await vi.waitFor(() => expect(onOff).toHaveBeenCalledTimes(1));
        expect(world.restored).toEqual([['market_showOrderTotals', true]]);
        expect(world.store.get(KEY)).toEqual(originals);

        land();
        expect(await turningOff).toBe(true);
        expect(world.store.get(KEY)).toBeNull();
    });

    test('the snapshot is kept when that save is refused', async () => {
        world.store.set(KEY, originals);
        world.settingsSaved = false;
        expect(await ironCowMode.disable()).toBe(true);
        expect(world.enabled).toBe(false);
        expect(world.store.get(KEY)).toEqual(originals);
    });

    test('a snapshot another tab stored during the save is not cleared', async () => {
        world.store.set(KEY, originals);
        const theirs = { market_showOrderTotals: { type: 'checkbox', value: false } };
        world.saveGate = Promise.resolve().then(() => world.store.set(KEY, theirs));
        await ironCowMode.disable();
        expect(world.store.get(KEY)).toEqual(theirs);
    });

    test('...not even one holding the same values', async () => {
        world.enabled = false;
        expect(await ironCowMode.enable()).toBe(true);
        const first = world.store.get(KEY);
        expect(first.market_showOrderTotals).toBeDefined();
        // While this tab waits for its save, another turns the mode on with the settings as they were put back.
        // This one has not heard: its own copy of the switch still says off
        let theirs;
        const theyTurnItOn = async () => {
            expect(await ironCowMode.enable()).toBe(true);
            theirs = world.store.get(KEY);
            world.enabled = false;
        };
        world.saveGate = { then: (done, fail) => theyTurnItOn().then(done, fail) };
        await ironCowMode.disable();
        expect(theirs.market_showOrderTotals).toEqual(first.market_showOrderTotals);
        expect(world.store.get(KEY)).toEqual(theirs);
    });

    test('settings emptied for a switch whose id has not moved: turning off changes nothing', async () => {
        world.store.set(KEY, originals);
        world.onRead = () => {
            world.reloading = true;
        };
        expect(await ironCowMode.disable()).toBeNull();
        expect(world.enabled).toBe(true);
        expect(world.restored).toEqual([]);
        expect(world.store.get(KEY)).toEqual(originals);
    });

    test.each([['onRead'], ['onWrite']])('...and turning on forces nothing (%s)', async (when) => {
        world.enabled = false;
        world[when] = () => {
            world.reloading = true;
        };
        expect(await ironCowMode.enable()).toBeNull();
        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
        if (when === 'onRead') expect(world.store.has(KEY)).toBe(false);
    });

    test('defaults standing in for settings that were never read are not saved as the originals', async () => {
        world.enabled = false;
        world.reloading = true;
        world.store.set(KEY, originals);
        expect(await ironCowMode.enable()).toBe(false);
        expect(world.store.get(KEY)).toEqual(originals);
        expect(world.restored).toEqual([]);
    });

    test('a pull that turns the mode on during the first save is not captured as the originals', async () => {
        const { default: config } = await import('../../core/config.js');
        world.enabled = false;
        world.onWrite = () => {
            world.enabled = true;
            config.settingsMap.market_showOrderTotals.isTrue = false;
        };
        try {
            expect(await ironCowMode.enable()).toBeNull();
            expect(world.store.get(KEY).market_showOrderTotals.value).toBe(true);
            expect(world.restored).toEqual([]);
        } finally {
            config.settingsMap.market_showOrderTotals.isTrue = true;
        }
    });

    describe('a readable snapshot left behind while the mode is off', () => {
        const left = {
            market_showOrderTotals: { type: 'checkbox', value: true },
            market_listingAge: { type: 'select', value: 'both' },
            market_itemHop: { type: 'checkbox', value: false },
        };
        let settingsMap;
        beforeEach(async () => {
            settingsMap = (await import('../../core/config.js')).default.settingsMap;
            world.enabled = false;
            world.store.set(KEY, left);
            settingsMap.market_showOrderTotals.isTrue = false;
            settingsMap.market_listingAge.value = 'off';
        });
        afterEach(() => {
            settingsMap.market_showOrderTotals.isTrue = true;
            settingsMap.market_listingAge.value = 'both';
            settingsMap.sellQueue.isTrue = true;
        });

        test('its originals are kept when everything it would change is still forced', async () => {
            expect(await ironCowMode.enable()).toBe(true);
            const stored = world.store.get(KEY);
            expect(stored.market_showOrderTotals.value).toBe(true);
            expect(stored.market_listingAge.value).toBe('both');
            // A setting it says nothing about is the player's own, as they have it now
            expect(stored.sellQueue.value).toBe(true);
        });

        test('they are still kept when another setting is edited during the save', async () => {
            let edited = false;
            world.onWrite = () => {
                if (edited) return;
                edited = true;
                settingsMap.sellQueue.isTrue = false;
            };
            expect(await ironCowMode.enable()).toBe(true);
            const stored = world.store.get(KEY);
            expect(stored.sellQueue.value).toBe(false);
            expect(stored.market_showOrderTotals.value).toBe(true);
        });

        test('it is replaced once the player has settings of their own again', async () => {
            settingsMap.market_listingAge.value = 'both';
            expect(await ironCowMode.enable()).toBe(true);
            // Turned off by the player since: the stale copy does not bring it back
            expect(world.store.get(KEY).market_showOrderTotals.value).toBe(false);
        });
    });

    test('a snapshot damaged on disk is replaced on turn-on, and one that reads after all is not', async () => {
        world.enabled = false;
        world.store.set(KEY, originals);
        world.readFails = true;
        world.damaged = [{ store: 'settings', key: 'toolasha_ironCowSnapshot_char1' }];

        world.readsAfterAll = true;
        expect(await ironCowMode.enable()).toBe(false);
        expect(world.store.get(KEY)).toEqual(originals);

        world.readsAfterAll = false;
        expect(await ironCowMode.enable()).toBe(true);
        expect(world.store.get(KEY).sellQueue.value).toBe(true);
    });

    test('only a snapshot known to be damaged can be left behind, and it is kept', async () => {
        world.store.set(KEY, originals);
        world.damaged = [{ store: 'settings', key: 'toolasha_ironCowSnapshot_char2' }];
        expect(ironCowMode.disableWithoutRestoring()).toBe(false);
        expect(world.enabled).toBe(true);

        world.damaged = [{ store: 'settings', key: 'toolasha_ironCowSnapshot_char1' }];
        expect(ironCowMode.disableWithoutRestoring()).toBe(true);
        expect(world.enabled).toBe(false);
        expect(world.restored).toEqual([]);
        expect(world.store.get(KEY)).toEqual(originals);
    });
});

// A market display that is a dropdown rather than a switch still has to go off.
// "Disabled" for a select is its schema default, which is right for a row whose
// default is off and wrong for the merged listing-age row, whose default shows
// the order book — an Iron Cow character would have kept a marketplace column.
describe('iron cow mode turns the merged market dropdowns off, not to their defaults', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('the listing-age row is forced to their off value', async () => {
        world.enabled = false;
        await ironCowMode.enable();

        const written = Object.fromEntries(world.restored);
        expect(written.market_listingAge).toBe('off');
    });

    test('and it is managed by the mode in the first place', () => {
        expect(IRON_COW_SETTINGS.has('market_listingAge')).toBe(true);
    });

    test('marketplace-only buttons are locked off too', () => {
        expect(IRON_COW_SETTINGS.has('enhanceSim_protectionMarketplaceButton')).toBe(true);
        expect(IRON_COW_SETTINGS.has('labyrinthMissingSuppliesButton')).toBe(true);
        expect(IRON_COW_SETTINGS.has('combatBuySuppliesButton')).toBe(true);
        expect(IRON_COW_SETTINGS.has('skillingBuySuppliesButton')).toBe(true);
    });
});

// The market_ prefix on the date/time format preferences is legacy naming: they are
// read by formatDateTime, the Character Activity collector and Pop-out Chat, none of
// which an Iron Cow character loses. Forcing them to schema defaults reset the
// player's clock and date display every time the mode was toggled.
describe('iron cow mode leaves the date and time display formats alone', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('neither format setting is managed by the mode', () => {
        expect(IRON_COW_SETTINGS.has('market_listingDateFormat')).toBe(false);
        expect(IRON_COW_SETTINGS.has('market_listingTimeFormat')).toBe(false);
        // A genuinely marketplace-only neighbour still is
        expect(IRON_COW_SETTINGS.has('market_showOrderTotals')).toBe(true);
    });

    test('a snapshot an older build wrote does not write the formats back', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: true },
            market_listingDateFormat: { type: 'select', value: 'MM-DD' },
            market_listingTimeFormat: { type: 'select', value: '24hour' },
        });

        await ironCowMode.disable();

        expect(world.restored).toEqual([['market_showOrderTotals', true]]);
    });
});

// The self-use alchemy tooltip lines are priced off the market, so an Iron Cow
// character has nothing for them to say; hidden the same way as the multi-action
// profit line. The mode forces the setting only while it is on and keeps the
// player's own value in the snapshot for when it is turned off.
describe('iron cow mode hides the alchemy instead-of tooltip lines', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.switchOnRead = false;
        world.enabled = true;
    });

    test('the setting is managed alongside the instead-of-selling line', () => {
        expect(IRON_COW_SETTINGS.has('itemTooltip_alchemyInsteadOfSelling')).toBe(true);
        expect(IRON_COW_SETTINGS.has('itemTooltip_alchemyInsteadOfBuying')).toBe(true);
    });

    test('enabling the mode forces it off and snapshots the player own value', async () => {
        world.enabled = false;
        await ironCowMode.enable();

        expect(Object.fromEntries(world.restored).itemTooltip_alchemyInsteadOfBuying).toBe(false);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1').itemTooltip_alchemyInsteadOfBuying).toEqual({
            type: 'checkbox',
            value: true,
        });
    });

    test('disabling the mode puts the player own value back', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            itemTooltip_alchemyInsteadOfBuying: { type: 'checkbox', value: true },
        });

        await ironCowMode.disable();

        expect(world.restored).toEqual([['itemTooltip_alchemyInsteadOfBuying', true]]);
    });

    test('a snapshot that was cleared reads as absent: disabling again restores nothing and writes nothing', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', null);

        await ironCowMode.disable();

        expect(world.restored).toEqual([]);
        expect(world.deleted).toEqual([]);
    });

    test('a character who never enabled the mode has nothing written to it', async () => {
        await ironCowMode.disable();

        expect(world.restored).toEqual([]);
    });
});

describe('iron cow mode already on when a setting joins its list', () => {
    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.enabled = true;
        world.switchOnRead = false;
        world.switchOnWrite = false;
        world.readFails = false;
        world.writeFails = false;
    });

    test('startup records the new setting as the player left it and forces it off', async () => {
        // A snapshot written by a build that did not manage the self-use lines yet
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: false },
        });

        await ironCowMode.reconcile();

        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.itemTooltip_alchemyInsteadOfBuying).toEqual({ type: 'checkbox', value: true });
        // What was already snapshotted keeps the player's original, not the forced value
        expect(snapshot.market_showOrderTotals).toEqual({ type: 'checkbox', value: false });
        expect(Object.fromEntries(world.restored).itemTooltip_alchemyInsteadOfBuying).toBe(false);
    });

    test('nothing is written when every managed setting is already snapshotted', async () => {
        const full = {};
        for (const id of IRON_COW_SETTINGS) full[id] = { type: 'checkbox', value: true };
        world.store.set('settings::toolasha_ironCowSnapshot_char1', full);

        await ironCowMode.reconcile();

        expect(world.restored).toEqual([]);
    });

    test('a character switch during the read leaves both characters alone', async () => {
        world.switchOnRead = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {});

        await ironCowMode.reconcile();

        expect(world.restored).toEqual([]);
        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toEqual({});
    });

    test('an unreadable snapshot is left alone, not rebuilt from the forced values', async () => {
        world.readFails = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: false },
        });

        await ironCowMode.reconcile();

        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1')).toEqual({
            market_showOrderTotals: { type: 'checkbox', value: false },
        });
        expect(world.restored).toEqual([]);
    });

    test('a character switch while the snapshot is written forces nothing on the arriving character', async () => {
        world.switchOnWrite = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {});

        await ironCowMode.reconcile();

        expect(world.store.get('settings::toolasha_ironCowSnapshot_char1').itemTooltip_alchemyInsteadOfBuying).toEqual({
            type: 'checkbox',
            value: true,
        });
        expect(world.restored).toEqual([]);
    });

    test('a failed snapshot write forces nothing', async () => {
        world.writeFails = true;
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {});

        await ironCowMode.reconcile();

        expect(world.restored).toEqual([]);
    });
});

describe('iron cow mode locks the marketplace-screen tools', () => {
    const MARKET_TOOLS = ['sellQueue', 'market_itemHop', 'guildCreditExchangeAdvisor'];

    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.enabled = true;
        world.switchOnRead = false;
        world.switchOnWrite = false;
        world.readFails = false;
        world.writeFails = false;
    });

    test('every marketplace tool is on the locked list, valued trackers are not', () => {
        for (const id of [
            'sellQueue',
            'market_multiplierButtons',
            'market_showOwnedInBuyModal',
            'market_listingRefreshNavigator',
            'market_itemHop',
            'market_tradeLedger',
            'market_staleCapital',
            'market_overbidPanel',
            'market_depthCapEnabled',
            'market_collectableListingsToTop',
            'market_raiseBuyPriceToCoverQuantity',
            'market_consumableBuyOpenRecommended',
            'chestKeyMarketButton',
            'guildCreditExchangeAdvisor',
        ]) {
            expect(IRON_COW_SETTINGS.has(id), id).toBe(true);
        }
        for (const id of ['lootLogStats', 'treasureTracker', 'watchlist', 'enhanceSim', 'goalPlanner']) {
            expect(IRON_COW_SETTINGS.has(id), id).toBe(false);
        }
    });

    test('turning the mode on snapshots the player value then forces the tools off; turning it off restores', async () => {
        world.enabled = false;
        await ironCowMode.enable();
        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.sellQueue).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.market_itemHop).toEqual({ type: 'checkbox', value: false });
        const forced = Object.fromEntries(world.restored);
        for (const id of MARKET_TOOLS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.sellQueue).toBe(true);
        expect(back.market_itemHop).toBe(false);
        expect(back.guildCreditExchangeAdvisor).toBe(true);
    });

    test('a mode already on at upgrade snapshots the newly locked tools before forcing them, and restores them', async () => {
        // Snapshot written by a build whose list lacked the marketplace tools
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: false },
        });

        await ironCowMode.reconcile();

        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.sellQueue).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.guildCreditExchangeAdvisor).toEqual({ type: 'checkbox', value: true });
        const forced = Object.fromEntries(world.restored);
        for (const id of MARKET_TOOLS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.sellQueue).toBe(true);
        expect(back.guildCreditExchangeAdvisor).toBe(true);
    });
});

describe('iron cow mode locks the skill-page pricing buttons', () => {
    const BUTTONS = ['actionPanel_showPricingMode', 'actions_missingMaterialsButton', 'actionPanel_showSellTaxToggle'];

    beforeEach(() => {
        world.characterId = 'char1';
        world.store = new Map();
        world.deleted = [];
        world.restored = [];
        world.enabled = true;
        world.switchOnRead = false;
        world.switchOnWrite = false;
        world.readFails = false;
        world.writeFails = false;
    });

    test('the buttons are on the locked list', () => {
        for (const id of BUTTONS) expect(IRON_COW_SETTINGS.has(id), id).toBe(true);
    });

    test('turning the mode on snapshots the player value then forces the buttons off; turning it off restores', async () => {
        world.enabled = false;
        await ironCowMode.enable();
        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.actionPanel_showPricingMode).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.actions_missingMaterialsButton).toEqual({ type: 'checkbox', value: false });
        const forced = Object.fromEntries(world.restored);
        for (const id of BUTTONS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.actionPanel_showPricingMode).toBe(true);
        expect(back.actions_missingMaterialsButton).toBe(false);
        expect(back.actionPanel_showSellTaxToggle).toBe(true);
    });

    test('a mode already on at upgrade snapshots the buttons before forcing them, and restores them', async () => {
        world.store.set('settings::toolasha_ironCowSnapshot_char1', {
            market_showOrderTotals: { type: 'checkbox', value: false },
        });

        await ironCowMode.reconcile();

        const snapshot = world.store.get('settings::toolasha_ironCowSnapshot_char1');
        expect(snapshot.actionPanel_showPricingMode).toEqual({ type: 'checkbox', value: true });
        expect(snapshot.actionPanel_showSellTaxToggle).toEqual({ type: 'checkbox', value: true });
        const forced = Object.fromEntries(world.restored);
        for (const id of BUTTONS) expect(forced[id], id).toBe(false);

        world.restored = [];
        await ironCowMode.disable();
        const back = Object.fromEntries(world.restored);
        expect(back.actionPanel_showPricingMode).toBe(true);
        expect(back.actionPanel_showSellTaxToggle).toBe(true);
    });
});

describe('iron cow mode gives back a setting that left its list', () => {
    const KEY = 'settings::toolasha_ironCowSnapshot_char1';
    const box = (value) => ({ type: 'checkbox', value });
    const level = (value) => ({ type: 'select', value });
    // What an older build left: net worth forced off, the player's values in the snapshot beside a locked one
    const LOCKED = { market_showOrderTotals: box(true) };

    let config;

    beforeEach(async () => {
        config = (await import('../../core/config.js')).default;
        Object.assign(world, {
            characterId: 'char1',
            store: new Map(),
            restored: [],
            switchOnRead: false,
            switchOnWrite: false,
            enabled: true,
            settingsSaved: true,
            saveGate: null,
        });
    });
    afterEach(() => {
        delete config.settingsMap.networth;
        delete config.settingsMap.networth_highEnhancementMinLevel;
        world.settingsSaved = true;
    });

    const seed = (id, current, original) => {
        config.settingsMap[id] =
            typeof current === 'boolean' ? { type: 'checkbox', isTrue: current } : { type: 'select', value: current };
        const entry = typeof original === 'boolean' ? box(original) : level(original);
        world.store.set(KEY, original === undefined ? { ...LOCKED } : { ...LOCKED, [id]: entry });
    };

    test.each([
        ['was on', 'networth', false, true, [['networth', true]]],
        ['was off', 'networth', false, false, []],
        ['has no entry', 'networth', false, undefined, []],
        ['was changed since', 'networth', true, false, []],
        [
            'a non-default number',
            'networth_highEnhancementMinLevel',
            13,
            15,
            [['networth_highEnhancementMinLevel', 15]],
        ],
        [
            'a released dropdown',
            'actionQueue_valueMode',
            'profit',
            'estimated_value',
            [['actionQueue_valueMode', 'estimated_value']],
        ],
    ])('%s', async (_name, id, current, original, written) => {
        seed(id, current, original);

        await ironCowMode.reconcile();

        expect(world.restored.filter(([key]) => key === id)).toEqual(written);
        expect(world.store.get(KEY)).not.toHaveProperty(id);
        expect(world.store.get(KEY).market_showOrderTotals).toEqual(LOCKED.market_showOrderTotals);

        world.restored = [];
        await ironCowMode.reconcile();
        expect(world.restored.filter(([key]) => key === id)).toEqual([]);
    });

    test('keeps the entry when the restored value could not be saved', async () => {
        seed('networth', false, true);
        world.settingsSaved = false;

        await ironCowMode.reconcile();

        expect(world.store.get(KEY).networth).toEqual(box(true));
    });

    test("the player's own change drops an entry that could not be dropped", async () => {
        const listeners = {};
        config.onSettingChange = (id, callback) => {
            listeners[id] = callback;
            return () => delete listeners[id];
        };
        seed('networth', false, true);
        world.settingsSaved = false;
        await ironCowMode.reconcile();
        world.settingsSaved = true;

        await listeners.networth(false);

        expect(world.store.get(KEY)).not.toHaveProperty('networth');
        delete config.onSettingChange;
    });

    test.each(['inventoryDoubleClickMarket', 'actions_arbitrageBoard', 'market_itemFinder'])(
        'records %s before locking it for a player already in the mode',
        async (id) => {
            config.settingsMap[id] = { type: 'checkbox', isTrue: true };
            world.store.set(KEY, { ...LOCKED });

            await ironCowMode.reconcile();

            expect(world.store.get(KEY)[id]).toEqual(box(true));
            expect(world.restored).toContainEqual([id, false]);
            delete config.settingsMap[id];
        }
    );

    test('turning the mode off before the reconcile still gives it back', async () => {
        seed('networth', false, true);

        await ironCowMode.disable();

        expect(world.restored).toContainEqual(['networth', true]);
    });
});
