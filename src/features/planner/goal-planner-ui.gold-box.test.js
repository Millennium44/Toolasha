/** @vitest-environment happy-dom
 *
 * The coin box of the "add a gold goal" form: what a player types is read in the game's own number format as well
 * as en-US, so "1,5m" in a comma-decimal language is 1.5 million and "1.000.000" is a million.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({ data: {}, onGet: null, failWrites: false }));
// Mutable so a test can simulate a character switch mid-await; every other
// test leaves it at the default and never notices it exists.
const character = vi.hoisted(() => ({ id: 'char1' }));
/**
 * The reservation ledger, doubled at the seam. Its arithmetic belongs to
 * `utils/inventory-reservations.test.js`; what matters here is which character
 * a claim is written under.
 */
const ledger = vi.hoisted(() => ({ enabled: false, reserved: [], swept: [], onSweep: null, writes: 0 }));
vi.mock('../../utils/inventory-reservations.js', () => ({
    onReservationsChanged: () => () => {},
    reservationsEnabled: () => ledger.enabled,
    effectiveInventory: (_hrid, _level, { held = 0 } = {}) => held,
    shortfallNote: () => '',
    release: async () => {},
    releaseMissing: async (prefix, live) => {
        ledger.swept.push({ prefix, live: [...live] });
        await ledger.onSweep?.();
        return 0;
    },
    // One call is one ledger write: `writes` is what the player waits on
    reserveMany: async (entries, { abandoned } = {}) => {
        if (abandoned?.()) return false;
        ledger.writes += 1;
        for (const { ownerId, label } of entries) ledger.reserved.push({ ownerId, label, character: character.id });
        return true;
    },
}));

vi.mock('../../core/config.js', () => ({
    default: { Z_FLOATING_PANEL: 1100, getSetting: () => true, getSettingValue: (_key, fallback) => fallback },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        ready: Promise.resolve(true),
        get: async (key, _name, fallback = null) => {
            const value = store.data[key] ?? fallback;
            await store.onGet?.(key);
            return value;
        },
        tryGet: async (key) =>
            store.data[key] != null ? { found: true, value: store.data[key] } : { found: false, value: null },
        set: async (key, value, _name, _immediate, options = {}) => {
            if (store.failWrites) return false;
            const folded = options?.fold ? options.fold(store.data[key] ?? undefined, value) : undefined;
            store.data[key] = folded === undefined ? value : folded;
            return true;
        },
        delete: async (key) => {
            delete store.data[key];
            return true;
        },
        getAllKeys: async () => Object.keys(store.data),
        getJSON: async (key, _name, fallback) => store.data[key] ?? fallback,
        setJSON: async (key, value) => {
            store.data[key] = value;
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => character.id,
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/sinister_cape': { name: 'Sinister Cape', equipmentDetail: { type: '/equipment_types/back' } },
            },
            houseRoomDetailMap: { '/house_rooms/observatory': { name: 'Observatory' } },
        }),
        getSkills: () => [{ skillHrid: '/skills/enhancing', level: 90, experience: 90_000 }],
        on: () => {},
        off: () => {},
    },
}));
// Only the two functions the planner calls; the real one reaches the market
vi.mock('../../utils/experience-calculator.js', () => ({
    includeUpgradeCrafts: (experience) => experience,
    upgradeCraftsNote: () => '',
    calculateMultiLevelProgress: (currentLevel, _currentXP, targetLevel, _eff, actionTime, xpPerAction) => ({
        actionsNeeded: (targetLevel - currentLevel) * 100,
        timeNeeded: (targetLevel - currentLevel) * 100 * actionTime * (xpPerAction > 0 ? 1 : 1),
    }),
}));

// The two marketplace hand-offs. Both reach the live DOM and the game's own
// panels; what this file is about is that a buy step *offers* the trip, not
// what the marketplace does when it gets there.
const shopping = vi.hoisted(() => ({ calls: [] }));
vi.mock('../actions/missing-materials-button.js', () => ({
    openMissingMaterials: (actionHrid, numActions) => shopping.calls.push({ kind: 'action', actionHrid, numActions }),
}));
vi.mock('../../utils/shopping-list.js', () => ({
    openShoppingList: (items, options) => shopping.calls.push({ kind: 'list', items, options }),
}));

// The game's own navigation, which reaches the React root
const navigation = vi.hoisted(() => ({ calls: [], answer: true }));
vi.mock('../../utils/item-navigation.js', () => ({
    navigateToEnhanceItem: () => false,
    navigateToAction: (actionHrid) => {
        navigation.calls.push(actionHrid);
        return navigation.answer;
    },
}));

// A combat destination cannot go through navigateToAction alone (it only opens
// the Combat Zones list) — it goes through this instead, which is its own
// module's job to test; here only that the planner reaches for it, with what.
const combatZone = vi.hoisted(() => ({ calls: [], opened: true }));
vi.mock('../../utils/combat-zone-open.js', () => ({
    openCombatZoneAtTier: (zoneHrid, tier) => {
        combatZone.calls.push({ zoneHrid, tier });
        return Promise.resolve({ opened: combatZone.opened, tierConfirmed: combatZone.opened, filled: false });
    },
}));

const plannerContext = vi.hoisted(() => ({
    value: null,
    builds: 0,
    onBuild: null,
    onPlan: null,
    asked: false,
    coins: undefined,
}));
vi.mock('./goal-planner-context.js', () => ({
    buildPlannerContext: async (options) => {
        plannerContext.builds += 1;
        if (plannerContext.onBuild) return plannerContext.onBuild(options);
        return plannerContext.value;
    },
    planWithVolumes: async (goalsNow, context, options) => {
        const { planGoals } = await import('./goal-planner.js');
        plannerContext.lastOptions = options;
        await plannerContext.onPlan?.(options, context);
        return { plans: planGoals(goalsNow(), context), asked: plannerContext.asked === true };
    },
    goalNames: {
        itemName: (hrid) => `Name of ${hrid}`,
        skillName: (hrid) => `Name of ${hrid}`,
        houseRoomName: (hrid) => `Name of ${hrid}`,
    },
    coinsHeld: () => plannerContext.coins ?? 50_000_000,
}));

const { goalPlannerPanel } = await import('./goal-planner-ui.js');
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';

/** Type into the form's coin box and press its Add button; resolves with what addGoal was handed. */
function addGoldGoal(text) {
    const spy = vi.spyOn(goalPlannerPanel, 'addGoal').mockResolvedValue(undefined);
    const form = goalPlannerPanel._form('gold');
    document.body.appendChild(form);
    const box = form.querySelector('input');
    box.value = text;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    form.querySelector('button').click();
    const call = spy.mock.calls.at(-1)?.[0];
    spy.mockRestore();
    return call;
}

describe('gold goal coin box', () => {
    afterEach(() => {
        localStorage.removeItem('i18nextLng');
        _resetGameNumberSeparators();
        document.body.innerHTML = '';
    });

    test.each([
        ['500m', 500_000_000],
        ['1.5b', 1_500_000_000],
        ['12,500,000', 12_500_000],
    ])('en-US: %j is %i coins', (typed, amount) => {
        expect(addGoldGoal(typed)).toEqual({ type: 'gold', amount });
    });

    test.each([
        ['1,5m', 1_500_000],
        ['1.000.000', 1_000_000],
        ['1.000', 1000],
        ['500k', 500_000],
    ])('a comma-decimal game: %j is %i coins', (typed, amount) => {
        localStorage.setItem('i18nextLng', 'de-DE');
        _resetGameNumberSeparators();
        expect(addGoldGoal(typed)).toEqual({ type: 'gold', amount });
    });
});
