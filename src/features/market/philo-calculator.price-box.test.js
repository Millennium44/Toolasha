/** @vitest-environment happy-dom
 *
 * The Philo price box and the catalyst price boxes read what a player types the way every other amount box does:
 * "1.5m" is 1,500,000 and "10k" is 10,000, not 15 and 10.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../api/marketplace.js', () => ({
    default: { getPrice: () => null, fetch: vi.fn(), on: () => () => {}, off: () => {}, getDataAge: () => 0 },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'char1',
        getCurrentCharacterGameMode: () => 'standard',
        getInitClientData: () => ({ itemDetailMap: {}, actionDetailMap: {} }),
        getItemDetails: () => null,
        getSkills: () => [],
        getEquipment: () => new Map(),
        getActionDrinkSlots: () => [],
        getInventory: () => [],
    },
}));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        isFeatureEnabled: () => false,
        getSettingValue: (key, fallback) => fallback,
        COLOR_PROFIT: '#0f0',
        COLOR_LOSS: '#f00',
        COLOR_WARNING: '#fa0',
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: { get: vi.fn(async (key, store, fallback) => fallback), set: vi.fn(async () => {}) },
}));
vi.mock('../../utils/adoption-consent.js', () => ({
    getAdoptionTargetId: async () => 'char1',
    requestAdoptionConsent: () => Promise.resolve(null),
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    settingsUI: () => ({ onSettingsPanelAppear: () => {} }),
    guildMemberSkills: () => null,
    marketUndercutAlerts: () => null,
}));

const { default: philoCalculator } = await import('./philo-calculator.js');

/** Type into the first price box of the controls bar and fire its change event. */
function typePhiloPrice(text) {
    const controls = philoCalculator.createControls();
    document.body.appendChild(controls);
    const input = controls.querySelector('.philo-calc-price-input');
    input.value = text;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input;
}

describe('Philo price box', () => {
    beforeEach(() => {
        philoCalculator.recalculate = vi.fn();
        philoCalculator.philoPrice = 0;
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    test.each([
        ['1.5m', 1500000],
        ['10k', 10000],
        ['1,234,567', 1234567],
        ['2.5b', 2500000000],
    ])('typing %j sets the price to %i', (typed, price) => {
        typePhiloPrice(typed);
        expect(philoCalculator.philoPrice).toBe(price);
        expect(philoCalculator.recalculate).toHaveBeenCalled();
    });

    test('an empty or unreadable box keeps the price in use', () => {
        philoCalculator.philoPrice = 777;
        typePhiloPrice('');
        typePhiloPrice('abc');
        expect(philoCalculator.philoPrice).toBe(777);
    });
});

describe('Cost override box', () => {
    const HRID = '/items/widget';

    /** Click a row's cost cell, type into the box it opens and leave it, as a player does. */
    function typeCostOverride(text) {
        const td = document.createElement('td');
        document.body.appendChild(td);
        philoCalculator.renderCostCell(td, { itemHrid: HRID, cost: 1000, costSource: 'market' });
        td.click();
        const input = td.querySelector('input');
        input.value = text;
        input.dispatchEvent(new Event('blur'));
    }

    beforeEach(() => {
        philoCalculator.recalculate = vi.fn();
        philoCalculator.saveSettings = vi.fn();
        philoCalculator.itemCostOverrides = {};
    });

    afterEach(() => {
        document.body.innerHTML = '';
    });

    test.each([
        ['500k', 500000],
        ['1.5m', 1500000],
        ['1,234,567', 1234567],
        ['1.500', 1500],
        ['900', 900],
    ])('typing %j saves an override of %i', (typed, cost) => {
        typeCostOverride(typed);
        expect(philoCalculator.itemCostOverrides[HRID]).toBe(cost);
        expect(philoCalculator.saveSettings).toHaveBeenCalled();
    });

    /** A row's cost cell, clicked open. */
    function openCostBox() {
        const td = document.createElement('td');
        document.body.appendChild(td);
        philoCalculator.renderCostCell(td, { itemHrid: HRID, cost: 1000.4, costSource: 'market' });
        const shown = td.textContent;
        td.click();
        return { td, shown, input: td.querySelector('input') };
    }

    test('clicking a cost and clicking away again saves no override', () => {
        const { td, shown, input } = openCostBox();
        input.dispatchEvent(new Event('blur'));
        expect(HRID in philoCalculator.itemCostOverrides).toBe(false);
        expect(philoCalculator.saveSettings).not.toHaveBeenCalled();
        expect(td.querySelector('input')).toBeNull();
        expect(td.textContent).toBe(shown);
    });

    test('Escape saves nothing even where removing the box fires blur', () => {
        const { input } = openCostBox();
        // Chrome fires blur on a focused element the redraw removes; happy-dom does not
        philoCalculator.renderTable = vi.fn(() => input.dispatchEvent(new Event('blur')));
        input.value = '5000';
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(HRID in philoCalculator.itemCostOverrides).toBe(false);
        expect(philoCalculator.saveSettings).not.toHaveBeenCalled();
        delete philoCalculator.renderTable;
    });

    test.each([[''], ['0'], ['abc']])('typing %j clears the override', (typed) => {
        philoCalculator.itemCostOverrides = { [HRID]: 900 };
        typeCostOverride(typed);
        expect(HRID in philoCalculator.itemCostOverrides).toBe(false);
    });
});

describe('typed prices last only while the panel is open', () => {
    afterEach(() => {
        philoCalculator.closeModal();
        document.body.innerHTML = '';
    });

    test('reopening the panel quotes the market again, not the price typed last time', async () => {
        philoCalculator.philoPrice = 0;
        typePhiloPrice('1.5m');
        expect(philoCalculator.philoPrice).toBe(1500000);

        philoCalculator.closeModal();
        await philoCalculator.openModal();

        // No market quote in this fixture: the typed 1.5m must be gone, not kept
        expect(philoCalculator.philoPrice).not.toBe(1500000);
    });

    test('the catalyst boxes reset the same way', async () => {
        philoCalculator._manualCatalystPrice = true;
        philoCalculator._manualTransmuteCatalystPrice = true;
        philoCalculator.catalystPrice = 777;
        philoCalculator.transmuteCatalystPrice = 555;
        philoCalculator.closeModal();
        await philoCalculator.openModal();
        expect(philoCalculator._manualCatalystPrice).toBe(false);
        expect(philoCalculator._manualTransmuteCatalystPrice).toBe(false);
        expect(philoCalculator.catalystPrice).not.toBe(777);
        expect(philoCalculator.transmuteCatalystPrice).not.toBe(555);
    });
});
