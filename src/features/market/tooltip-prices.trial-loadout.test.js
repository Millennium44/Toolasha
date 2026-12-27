/**
 * The tooltip line naming the signed-up trial loadout an item is in.
 *
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const game = vi.hoisted(() => ({ settings: {}, items: [], loadouts: {}, meta: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => Boolean(game.settings[key]),
        getSettingValue: (key, fallback) => fallback,
        onSettingChange: () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 30404,
        get characterItems() {
            return game.items;
        },
        get characterData() {
            return { characterLoadoutMap: game.loadouts };
        },
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    guildXpTracker: () => ({
        getCurrentWeekStartAt: () => '2026-11-06T00:00:00Z',
        getMemberMeta: () => game.meta,
    }),
}));

const { default: tooltipPrices } = await import('./tooltip-prices.js');

const BELT = '/items/orions_belt';
const belt = (level) => ({ '/item_locations/waist': `30404::/item_locations/inventory::${BELT}::${level}` });
const loadout = (name, level = 10, exact = true) => ({ name, useExactEnhancement: exact, wearableMap: belt(level) });

/** @returns {string[]} The drawn lines for a hover */
function lines(level = 10) {
    const tooltip = document.createElement('div');
    tooltip.innerHTML = '<div class="ItemTooltipText_itemTooltipText__x"></div>';
    const marks = tooltipPrices.getLoadoutMarks(BELT, level);
    tooltipPrices.injectLoadoutMarksDisplay(tooltip, marks, false);
    return [...tooltip.querySelectorAll('.mwi-loadout-marks > div')].map((line) => line.textContent);
}

beforeEach(() => {
    globalThis.__TRIAL_MAXING__ = {};
    game.settings = { itemTooltip_loadoutMarks: true, notifications_trialGearGuard: true };
    game.items = [
        { itemHrid: BELT, enhancementLevel: 0, count: 1 },
        { itemHrid: BELT, enhancementLevel: 10, count: 1 },
    ];
    // Two loadouts share a name; only the first is signed up with
    game.loadouts = { 1: loadout('DPS'), 2: loadout('DPS'), 3: loadout('Farm') };
    game.meta = {
        signupWeekStartAt: '2026-11-06T00:00:00Z',
        signedUpCombatTrialHrid: '/guild_combat_trials/badger',
        signedUpCombatLoadoutID: 1,
        signedUpSkillingTrialHrid: '',
        signedUpSkillingLoadoutID: 0,
    };
});

afterEach(() => delete globalThis.__TRIAL_MAXING__);

describe('the trial loadout line', () => {
    test('names it, and the other line does not name that loadout again', () => {
        expect(lines()).toEqual(['In loadouts: DPS, Farm', 'In your trial loadout this week: DPS (combat)']);
    });

    test('a loadout used for both trials is named once with both', () => {
        game.meta.signedUpSkillingTrialHrid = '/guild_skilling_trials/milking';
        game.meta.signedUpSkillingLoadoutID = 1;
        expect(lines()[1]).toBe('In your trial loadout this week: DPS (combat, skilling)');
    });

    test('stands alone when it is the only loadout, or the list is off', () => {
        game.loadouts = { 1: loadout('DPS') };
        expect(lines()).toEqual(['In your trial loadout this week: DPS (combat)']);
        game.settings.itemTooltip_loadoutMarks = false;
        expect(lines()).toEqual(['In your trial loadout this week: DPS (combat)']);
    });

    test('the other copy of the item is not in it', () => {
        expect(lines(0)).toEqual(['Not in any saved loadout']);
    });

    test.each([
        ['TrialMaxxing is absent', () => delete globalThis.__TRIAL_MAXING__],
        ['the setting is off', () => (game.settings.notifications_trialGearGuard = false)],
        ['the sign-up is last week’s', () => (game.meta.signupWeekStartAt = '2026-10-30T00:00:00Z')],
    ])('is not drawn when %s', (_name, arrange) => {
        arrange();
        expect(lines()).toEqual(['In loadouts: DPS, DPS, Farm']);
    });

    test('TrialMaxxing starting after us is enough for the next hover', () => {
        delete globalThis.__TRIAL_MAXING__;
        expect(lines()).toHaveLength(1);
        globalThis.__TRIAL_MAXING__ = {};
        expect(lines()).toHaveLength(2);
    });
});
