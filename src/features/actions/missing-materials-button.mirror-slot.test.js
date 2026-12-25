/** @vitest-environment happy-dom
 *
 * A Philosopher's Mirror in the protection slot: each action raises the item one level and spends one
 * mirror and one copy of the item a level lower (the unrefined item for a refined one), and no essence or
 * coins. The Missing Mats button and its Attempts box used to plan an ordinary run.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const game = vi.hoisted(() => ({ inventory: [], items: {}, prices: {} }));

vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInventory: () => game.inventory,
        getInitClientData: () => ({ itemDetailMap: game.items, actionDetailMap: {} }),
        getActionDetails: () => null,
        getItemDetails: (hrid) => game.items[hrid] ?? null,
        getCurrentActions: () => [],
        getMarketListings: () => [],
        getCurrentCharacterId: () => 'c1',
        on: () => {},
        off: () => {},
    },
}));
vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, getSettingValue: (_k, fallback) => fallback },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../../core/websocket.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../../utils/action-panel-helper.js', () => ({
    findActionInput: () => null,
    attachInputListeners: () => {},
    performInitialUpdate: () => {},
    onActionPanelsRefresh: () => () => {},
    onDetailPanel: () => () => {},
    resolveDetailPanel: () => ({ panel: null, nameElement: null, actionName: '', actionHrid: null }),
}));
vi.mock('../../utils/marketplace-autofill.js', () => ({
    createAutofillManager: () => ({
        initialize: () => {},
        cleanup: () => {},
        setPendingCalculation: () => {},
        clearQuantity: () => {},
    }),
    findQuantityInput: () => null,
}));
vi.mock('../../utils/enhancement-config.js', () => ({
    getEnhancingParams: () => ({
        enhancingLevel: 100,
        houseLevel: 0,
        toolBonus: 0,
        speedBonus: 0,
        teas: {},
        guzzlingBonus: 1,
    }),
}));
vi.mock('../enhancement/tooltip-enhancement.js', () => ({ calculateEnhancementPath: () => null }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/game-lookups.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getShopCoinOnlyCost: () => 0,
    getActionHridFromName: () => null,
    getActionHridFromFiber: () => null,
}));
vi.mock('../../utils/tester-shop.js', () => ({
    testerShopEnabled: () => false,
    testerShopCoinCost: () => 0,
    testerGearPrice: () => null,
    MIRROR_HRID: '/items/philosophers_mirror',
}));
vi.mock('../../utils/market-data.js', async (importOriginal) => ({
    ...(await importOriginal()),
    getItemPriceInfo: (hrid, options = {}) => {
        const price = game.prices[`${hrid}@${options.enhancementLevel || 0}`] ?? null;
        return { price, estimated: false, source: 'book' };
    },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    missingMaterialsButton: () => null,
}));
vi.mock('../../api/marketplace.js', () => ({ default: { getPrice: () => ({ ask: -1, bid: -1 }), on: () => {} } }));
const claims = vi.hoisted(() => ({ lines: [] }));
vi.mock('../../utils/inventory-reservations.js', async (importOriginal) => ({
    ...(await importOriginal()),
    reserve: async (_owner, lines) => {
        claims.lines = lines.map((l) => [l.itemHrid, l.enhancementLevel, l.count]);
        return true;
    },
}));
vi.mock('../../utils/react-input.js', () => ({ setReactInputValue: () => {} }));

const missingMaterials = await import('./missing-materials-button.js');
const { calculateEnhancementMaterialRequirements } = await import('../../utils/material-calculator.js');

const CAPE = '/items/gatherer_cape';
const REFINED = '/items/gatherer_cape_refined';
const BOOTS = '/items/chimerical_boots';
const MIRROR = '/items/philosophers_mirror';
const ESSENCE = '/items/foraging_essence';
const COIN = '/items/coin';

const stack = (itemHrid, count, enhancementLevel = 0) => ({
    itemHrid,
    count,
    enhancementLevel,
    itemLocationHrid: '/item_locations/inventory',
});

beforeEach(() => {
    vi.useFakeTimers();
    const enhancementCosts = [
        { itemHrid: COIN, count: 100 },
        { itemHrid: ESSENCE, count: 2 },
    ];
    game.items = {
        [CAPE]: { name: 'Gatherer Cape', itemLevel: 80, enhancementCosts },
        [REFINED]: { name: 'Gatherer Cape (R)', itemLevel: 80, enhancementCosts, baseItemHrids: [CAPE] },
        [BOOTS]: { name: 'Chimerical Boots', itemLevel: 80, enhancementCosts, isTradable: true },
        [MIRROR]: { name: "Philosopher's Mirror", isTradable: true },
        [ESSENCE]: { name: 'Foraging Essence', isTradable: true },
        [COIN]: { name: 'Coin' },
    };
    game.inventory = [];
    game.prices = { [`${MIRROR}@0`]: 1000, [`${ESSENCE}@0`]: 5 };
});

afterEach(() => {
    missingMaterials.cleanup();
    document.body.innerHTML = '';
    vi.useRealTimers();
});

/**
 * Mount an Enhance panel with a mirror in the slot
 * @returns {Promise<{button: HTMLElement, attempts: HTMLInputElement, copies: HTMLInputElement}>}
 */
async function mount({ item = REFINED, start = 10, target = 11, repeat = '∞', protectFrom = 0 } = {}) {
    const badge = start > 0 ? `<div class="Item_enhancementLevel__19g-e">+${start}</div>` : '';
    document.body.innerHTML =
        `<div class="SkillActionDetail_enhancingComponent__17bOx" data-mwi-item-hrid="${item}">` +
        `<div><span>Target Level</span><input type="number" value="${target}"></div>` +
        `<div><span>Protect From Level</span><input type="number" value="${protectFrom}"></div>` +
        `<div><span>Repeat</span><input type="text" value="${repeat}"></div>` +
        '<div class="SkillActionDetail_primaryItemSelectorContainer__nrvNW"><div class="Item_item__2De2O">' +
        `${badge}</div></div>` +
        '<div class="SkillActionDetail_protectionItemInputContainer__2pVmF"><div class="Item_item__2De2O">' +
        '<svg><use href="/static/media/items_sprite.abc.svg#philosophers_mirror"></use></svg></div></div>' +
        '<div class="SkillActionDetail_itemRequirements__3SPnA"></div>' +
        '</div>';
    missingMaterials.initialize();
    await vi.advanceTimersByTimeAsync(700);
    const field = (name) => document.querySelector(`[data-mwi-adjust="${name}"]`);
    return {
        get button() {
            return document.querySelector('#mwi-missing-mats-button');
        },
        attempts: field('attempts'),
        copies: field('copies'),
    };
}

/** The navbar and tab strip the press navigates to; added beside the panel */
function buildMarketplace() {
    const nav = document.createElement('div');
    nav.className = 'NavigationBar_nav__3uuUl';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('aria-label', 'navigationBar.marketplace');
    nav.appendChild(svg);
    const container = document.createElement('div');
    container.className = 'MuiTabs-flexContainer';
    container.setAttribute('role', 'tablist');
    for (const label of ['Market Listings', 'My Listings']) {
        const tab = document.createElement('button');
        tab.setAttribute('role', 'tab');
        tab.textContent = label;
        const badge = document.createElement('span');
        badge.className = 'TabsComponent_badge';
        tab.appendChild(badge);
        container.appendChild(tab);
    }
    Object.defineProperty(container, 'offsetParent', { get: () => document.body, configurable: true });
    Object.defineProperty(container, 'getBoundingClientRect', { value: () => ({ width: 100 }), configurable: true });
    document.body.append(nav, container);
}

const type = (input, value) => {
    input.value = String(value);
    input.dispatchEvent(new Event('input'));
};

const bill = (lines) => lines.map((l) => [l.itemHrid, l.enhancementLevel || 0, l.required, l.missing]);
const requirements = (item, start, target, repeat, copies = 1, protectFrom = 0) =>
    bill(calculateEnhancementMaterialRequirements(item, start, target, MIRROR, protectFrom, repeat, null, copies));

describe('a mirror in the protection slot', () => {
    test('refined +10 to +11: one attempt, one mirror and one plain +9, no essence', async () => {
        const panel = await mount();
        expect(panel.attempts.value).toBe('1');
        expect(panel.button.title).toContain("Philosopher's Mirror ×1");
        expect(panel.button.title).toContain('Gatherer Cape +9 ×1');
        expect(panel.button.title).not.toContain('Essence');
        expect(panel.button.title).not.toContain('Repeat is ∞');
        expect(requirements(REFINED, 10, 11, null)).toEqual([
            [MIRROR, 0, 1, 1],
            [CAPE, 9, 1, 1],
        ]);
    });

    test('+3 to +6, three copies: each held stack counts once, never the items on the bench', () => {
        // Three of the five +3 are the ones being enhanced
        game.inventory = [stack(MIRROR, 4), stack(BOOTS, 1, 2), stack(BOOTS, 5, 3), stack(BOOTS, 9, 0)];
        expect(requirements(BOOTS, 3, 6, null, 3)).toEqual([
            [MIRROR, 0, 9, 5],
            [BOOTS, 2, 3, 2],
            [BOOTS, 3, 3, 1],
            [BOOTS, 4, 3, 3],
        ]);
    });

    test('a Repeat count limits the actions, and an Attempts edit cannot pass the target', async () => {
        const panel = await mount({ item: BOOTS, start: 3, target: 6, repeat: '2' });
        expect(panel.attempts.value).toBe('2');
        expect(panel.button.title).toContain("Philosopher's Mirror ×2");
        expect(panel.button.title).not.toContain('Chimerical Boots +4');

        type(panel.attempts, 50);
        expect(panel.button.title).toContain("Philosopher's Mirror ×3");
        panel.attempts.dispatchEvent(new Event('change'));
        expect(panel.attempts.value).toBe('3');
    });

    test('a level with no listing is marked unpriced and never takes the +0 price', async () => {
        game.prices[`${BOOTS}@0`] = 7_000_000;
        game.prices[`${BOOTS}@2`] = 50;
        const panel = await mount({ item: BOOTS, start: 3, target: 5 });
        expect(panel.button.textContent).toContain('≥ 2.0K ⚠');
        expect(panel.button.title).toContain('Left out, no price: Chimerical Boots +3.');
    });

    test('an untradable copy is named although the market cannot sell it', async () => {
        game.inventory = [stack(MIRROR, 1)];
        const panel = await mount();
        expect(panel.button.disabled).toBe(false);
        expect(panel.button.title).toContain('Not sold on the market: Gatherer Cape +9 ×1.');
    });

    test('a +0 item: the game does not run, so nothing is bought', async () => {
        const panel = await mount({ start: 0, target: 3 });
        expect(panel.attempts.value).toBe('0');
        expect(panel.button.disabled).toBe(true);
        expect(panel.button.title).toContain('+0');
        expect(requirements(REFINED, 0, 3, null)).toEqual([]);
    });

    test('pressing the button pins one tab per item and level and claims that level', async () => {
        const panel = await mount({ item: BOOTS, start: 3, target: 6 });
        buildMarketplace();
        panel.button.click();
        await vi.advanceTimersByTimeAsync(400);

        const tabs = [...document.querySelectorAll('[data-mwi-custom-tab][data-item-hrid]')].map((tab) => [
            tab.getAttribute('data-item-hrid'),
            Number(tab.getAttribute('data-enhancement-level')),
            Number(tab.getAttribute('data-missing-quantity')),
        ]);
        expect(tabs).toEqual([
            [MIRROR, 0, 3],
            [BOOTS, 2, 1],
            [BOOTS, 3, 1],
            [BOOTS, 4, 1],
        ]);
        expect(claims.lines).toEqual([
            [MIRROR, 0, 3],
            [BOOTS, 2, 1],
            [BOOTS, 3, 1],
            [BOOTS, 4, 1],
        ]);
    });

    test('below Protect From the steps are ordinary attempts and the mirror is kept', () => {
        // +3 and +4 pay essence with a copy a level lower in hand, +5 is mirrored
        expect(requirements(BOOTS, 3, 6, null, 2, 5)).toEqual([
            [ESSENCE, 0, 8, 8],
            [MIRROR, 0, 2, 2],
            [BOOTS, 2, 1, 1],
            [BOOTS, 3, 1, 1],
            [BOOTS, 4, 2, 2],
        ]);
    });
});
