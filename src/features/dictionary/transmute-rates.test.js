/** @vitest-environment happy-dom */
/**
 * Transmute Rates — the rate pill drawn on each "Transmuted From" row of the Item Dictionary.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ clientData: null, onClass: null }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: () => true,
        onSettingChange: () => {},
        COLOR_TRANSMUTE: '#0f0',
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _class, cb) => {
            state.onClass = cb;
            return () => {};
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => state.clientData },
}));

const { default: transmuteRates } = await import('./transmute-rates.js');
const { getTimerRegistryCensus } = await import('../../utils/timer-registry.js');

/**
 * @param {Object} itemDetailMap
 * @returns {Object} init_client_data stand-in
 */
function clientData(itemDetailMap) {
    return { itemDetailMap };
}

const SOURCE = {
    name: 'Cheese',
    alchemyDetail: { transmuteSuccessRate: 0.5, transmuteDropTable: [{ itemHrid: '/items/milk', dropRate: 0.2 }] },
};

/**
 * @param {string} targetName - Dictionary title
 * @param {string} sourceName - Source row name
 * @returns {HTMLElement} the section
 */
function dictionary(targetName, sourceName) {
    document.body.innerHTML = `<h1 class="ItemDictionary_title__x">${targetName}</h1>
        <div class="ItemDictionary_transmutedFrom__y"><div class="ItemDictionary_item__z"><div class="Item_name__n">${sourceName}</div></div></div>`;
    return document.querySelector('[class*="ItemDictionary_transmutedFrom"]');
}

beforeEach(() => {
    vi.useFakeTimers();
    transmuteRates.initialize();
});

afterEach(() => {
    transmuteRates.disable();
    vi.useRealTimers();
});

describe('injectRates', () => {
    test('draws the total probability on a matching source row', () => {
        state.clientData = clientData({
            '/items/milk': { name: 'Milk' },
            '/items/cheese': SOURCE,
        });
        transmuteRates.injectRates(dictionary('Milk', 'Cheese'));
        expect(document.querySelector('.mwi-transmute-rate').textContent).toContain('10.0%');
    });

    test('reads the current game data rather than a name table built from an older one', () => {
        state.clientData = clientData({ '/items/milk': { name: 'Milk' }, '/items/cheese': SOURCE });
        transmuteRates.injectRates(dictionary('Milk', 'Cheese'));

        // A later init_client_data introduces an item the first one did not have
        state.clientData = clientData({
            '/items/milk': { name: 'Milk' },
            '/items/cheese': SOURCE,
            '/items/yak_cheese': { ...SOURCE, name: 'Yak Cheese' },
        });
        transmuteRates.injectRates(dictionary('Milk', 'Yak Cheese'));
        expect(document.querySelector('.mwi-transmute-rate')).not.toBeNull();
    });
});

describe('a game running in another language', () => {
    /** A row as the game draws it: the item's icon, then its translated name */
    const row = (slug, name) =>
        `<div class="ItemDictionary_item__z"><svg><use href="/static/media/items_sprite.abc.svg#${slug}"></use></svg>` +
        `<div class="Item_name__n">${name}</div></div>`;
    const translated = (title, rows) => {
        document.body.innerHTML = `<h1 class="ItemDictionary_title__x">${title}</h1>
            <div class="ItemDictionary_transmutedFrom__y">${rows.join('')}</div>`;
        return document.querySelector('[class*="ItemDictionary_transmutedFrom"]');
    };
    const transmutes = (name, rate, table) => ({
        name,
        alchemyDetail: { transmuteSuccessRate: rate, transmuteDropTable: table },
    });

    test('reads the rows by icon and the item by which rows the list holds', () => {
        // Two sources share three targets; only milk has exactly these two sources
        state.clientData = clientData({
            '/items/milk': { name: 'Milk' },
            '/items/egg': { name: 'Egg' },
            '/items/wheat': { name: 'Wheat' },
            '/items/cheese': transmutes('Cheese', 0.5, [
                { itemHrid: '/items/milk', dropRate: 0.2 },
                { itemHrid: '/items/egg', dropRate: 0.3 },
                { itemHrid: '/items/wheat', dropRate: 0.5 },
            ]),
            '/items/butter': transmutes('Butter', 0.4, [
                { itemHrid: '/items/milk', dropRate: 0.25 },
                { itemHrid: '/items/egg', dropRate: 0.75 },
            ]),
            '/items/bread': transmutes('Bread', 0.3, [{ itemHrid: '/items/wheat', dropRate: 1 }]),
            '/items/cake': transmutes('Cake', 0.3, [{ itemHrid: '/items/egg', dropRate: 1 }]),
        });
        transmuteRates.injectRates(translated('牛奶', [row('cheese', '奶酪'), row('butter', '黄油')]));

        const rates = [...document.querySelectorAll('.mwi-transmute-rate')].map((el) => el.textContent.trim());
        expect(rates).toEqual(['~10.0%', '~10.0%']);
    });

    test('draws nothing when more than one item has exactly the listed sources', () => {
        state.clientData = clientData({
            '/items/milk': { name: 'Milk' },
            '/items/egg': { name: 'Egg' },
            '/items/cheese': transmutes('Cheese', 0.5, [
                { itemHrid: '/items/milk', dropRate: 0.5 },
                { itemHrid: '/items/egg', dropRate: 0.5 },
            ]),
        });
        transmuteRates.injectRates(translated('牛奶', [row('cheese', '奶酪')]));

        expect(document.querySelector('.mwi-transmute-rate')).toBeNull();
    });

    test('draws nothing when a row cannot be read, rather than naming the item from part of the list', () => {
        state.clientData = clientData({
            '/items/milk': { name: 'Milk' },
            '/items/cheese': transmutes('Cheese', 0.5, [{ itemHrid: '/items/milk', dropRate: 0.2 }]),
            '/items/butter': transmutes('Butter', 0.4, [{ itemHrid: '/items/milk', dropRate: 0.25 }]),
        });
        // Butter's row has no icon and a translated name; milk's sources are cheese AND butter
        transmuteRates.injectRates(
            translated('牛奶', [
                row('cheese', '奶酪'),
                '<div class="ItemDictionary_item__z"><div class="Item_name__n">黄油</div></div>',
            ])
        );

        expect(document.querySelector('.mwi-transmute-rate')).toBeNull();
    });
});

describe('timers', () => {
    test('rows arriving in a burst do not accumulate timer registrations', () => {
        state.clientData = clientData({ '/items/milk': { name: 'Milk' }, '/items/cheese': SOURCE });
        const section = dictionary('Milk', 'Cheese');
        const before = getTimerRegistryCensus().timeouts;
        for (let i = 0; i < 20; i++) state.onClass(section.firstElementChild);
        vi.advanceTimersByTime(100);
        expect(getTimerRegistryCensus().timeouts).toBe(before);
    });
});
