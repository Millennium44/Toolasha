/** @vitest-environment happy-dom */
/**
 * Consumable tooltips — driven through the shared tooltip observer's
 * classification rather than probes of its own.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const observerState = vi.hoisted(() => ({ handler: null }));

const market = vi.hoisted(() => ({ loaded: true, fetching: null }));
const pricing = vi.hoisted(() => ({ mode: 'conservative' }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (key === 'ironCow_enabled' ? pricing.ironCow === true : true),
        getSettingValue: (key, fallback) => (key === 'profitCalc_pricingMode' ? pricing.mode : fallback),
        COLOR_TOOLTIP_INFO: '#abc',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, callback) => {
            observerState.handler = callback;
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => {
    const itemDetailMap = {
        '/items/cheese': {
            name: 'Cheese',
            consumableDetail: { hitpointRestore: 100, cooldownDuration: 30e9 },
        },
        '/items/log': { name: 'Log' },
    };
    return {
        default: {
            getInitClientData: () => ({ itemDetailMap }),
            getItemDetails: (hrid) => itemDetailMap[hrid] || null,
        },
    };
});
vi.mock('../../api/marketplace.js', () => ({
    default: { isLoaded: () => market.loaded, fetch: () => market.fetching, getPrice: () => ({ ask: 50, bid: 40 }) },
}));
vi.mock('../../utils/dom.js', () => ({
    default: {
        addStyles: vi.fn(),
        fixTooltipOverflow: vi.fn(),
        createStyledDiv: (_style, text, className) => {
            const div = document.createElement('div');
            div.className = className;
            div.textContent = text;
            return div;
        },
    },
}));

const { default: tooltipConsumables } = await import('./tooltip-consumables.js');
const { default: tooltipObserver } = await import('../../core/tooltip-observer.js');

/**
 * @param {string} itemName
 * @returns {HTMLElement}
 */
function itemTooltip(itemName) {
    const el = document.createElement('div');
    el.className = 'MuiTooltip-popper';
    el.innerHTML = `<div class="MuiTooltip-tooltip"><div class="ItemTooltipText_itemTooltipText__x">
        <div class="ItemTooltipText_name__2JAHA"><span>${itemName}</span></div></div></div>`;
    document.body.appendChild(el);
    return el;
}

beforeEach(async () => {
    document.body.innerHTML = '';
    await tooltipConsumables.initialize();
});

afterEach(() => {
    tooltipConsumables.unregisterObserver?.();
    tooltipConsumables.unregisterObserver = null;
    tooltipConsumables.isInitialized = false;
    tooltipObserver.disable();
});

describe('consumable stats through the tooltip observer', () => {
    test('subscribes to the shared observer', () => {
        expect(tooltipObserver.subscribers.has('TooltipConsumables')).toBe(true);
    });

    test('a consumable item tooltip gets its stats section', async () => {
        const el = itemTooltip('Cheese');
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('.consumable-stats-injected')).not.toBeNull();
        expect(el.dataset.consumablesProcessedItem).toBe('Cheese');
    });

    test('a non-consumable item is left alone', async () => {
        const el = itemTooltip('Log');
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('.consumable-stats-injected')).toBeNull();
    });

    test('a tooltip without an item name is not an item tooltip', async () => {
        const el = document.createElement('div');
        el.className = 'MuiTooltip-popper';
        el.innerHTML = '<div>Just text</div>';
        document.body.appendChild(el);
        observerState.handler(el);
        await Promise.resolve();
        expect(el.dataset.consumablesProcessedItem).toBeUndefined();
    });

    test('handleTooltip classifies for itself when called without a classification', async () => {
        const el = itemTooltip('Cheese');
        await tooltipConsumables.handleTooltip(el);
        expect(el.querySelector('.consumable-stats-injected')).not.toBeNull();
    });

    test('extractItemHrid resolves the name through game data', () => {
        expect(tooltipConsumables.extractItemHrid(itemTooltip('Cheese'))).toBe('/items/cheese');
        expect(tooltipConsumables.extractItemHrid(itemTooltip('Nothing'))).toBeNull();
    });
});

describe('consumable cost under Iron Cow Mode', () => {
    test('the figure is a value there, not a buying price', async () => {
        const line = async () => {
            const el = itemTooltip('Cheese');
            observerState.handler(el);
            await Promise.resolve();
            return el.querySelector('.consumable-stats-injected').textContent;
        };
        pricing.ironCow = true;
        expect(await line()).toMatch(/Value: 0\.5 per HP/);
        expect(await line()).not.toMatch(/buy|Cost:/i);
        pricing.ironCow = false;
        expect(await line()).toContain('(buy)');
    });
});

describe('consumable tooltips in a translated client', () => {
    test('the sprite names the item when the displayed name is not the English one', async () => {
        const el = itemTooltip('Fromage');
        el.querySelector('.ItemTooltipText_itemTooltipText__x').insertAdjacentHTML(
            'beforeend',
            '<svg><use href="/static/media/items_sprite.abc.svg#cheese"></use></svg>'
        );
        observerState.handler(el);
        await Promise.resolve();
        expect(el.querySelector('.consumable-stats-injected')).not.toBeNull();
    });

    test('the cost per point is priced on the player Buy side: ask when conservative, bid when optimistic', async () => {
        const costLine = async () => {
            const el = itemTooltip('Cheese');
            observerState.handler(el);
            await Promise.resolve();
            return el.querySelector('.consumable-stats-injected').textContent;
        };

        // The book is 50 ask / 40 bid and the cheese restores 100 HP
        pricing.mode = 'conservative';
        expect(await costLine()).toContain('Cost: 0.5 per HP (buy)');
        pricing.mode = 'optimistic';
        expect(await costLine()).toContain('Cost: 0.4 per HP (buy)');
        pricing.mode = 'conservative';
    });
});

describe('switched off while the prices are still loading', () => {
    test('nothing is subscribed once the load finishes', async () => {
        tooltipConsumables.disable();
        const subscribe = vi.spyOn(tooltipObserver, 'subscribe');
        let loaded;
        market.loaded = false;
        market.fetching = new Promise((resolve) => (loaded = resolve));

        const starting = tooltipConsumables.initialize();
        tooltipConsumables.disable();
        loaded();
        await starting;

        expect(subscribe).not.toHaveBeenCalled();
        market.loaded = true;
        subscribe.mockRestore();
    });
});
