/** @vitest-environment happy-dom */
/**
 * Opening another item from the Item Dictionary rewrites the open modal in place: the title and the drop rates
 * change while the rows and the title node stay, so no class watcher fires.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ clientData: null, onClass: new Map(), navigated: [] }));

vi.mock('../../core/config.js', () => ({
    default: { getSetting: () => true, onSettingChange: () => {}, COLOR_TRANSMUTE: '#0f0' },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (name, _class, cb) => {
            state.onClass.set(name, cb);
            return () => state.onClass.delete(name);
        },
        onReady: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => state.clientData } }));
vi.mock('../../utils/item-navigation.js', () => ({
    findActionForItem: (itemHrid) => (itemHrid === '/items/iron' ? null : { actionHrid: '/actions/x' }),
    navigateToItem: (itemHrid) => state.navigated.push(itemHrid),
}));
vi.mock('../../utils/react-input.js', () => ({ setReactInputValue: vi.fn() }));
vi.mock('../../utils/material-calculator.js', () => ({ calculateMaterialRequirements: () => [] }));
vi.mock('../../utils/game-lookups.js', () => ({
    getItemHridFromName: (name) => (name ? `/items/${name.toLowerCase()}` : null),
    getItemHridFromIconHref: () => null,
    getIconHref: () => null,
    getActionHridFromName: () => null,
    getActionHridFromFiber: () => null,
}));

const { default: transmuteRates } = await import('./transmute-rates.js');
const { default: viewActionButton } = await import('./view-action-button.js');

const SOURCE = {
    alchemyDetail: {
        transmuteSuccessRate: 0.5,
        transmuteDropTable: [
            { itemHrid: '/items/ruby', dropRate: 0.2 },
            { itemHrid: '/items/opal', dropRate: 0.8 },
        ],
    },
};

/** Open the dictionary on an item and let both features draw, as their class watchers would */
async function open(title) {
    document.body.innerHTML = `<div class="ItemDictionary_modalContent__m"><div>
        <h1 class="ItemDictionary_title__x">${title}</h1></div>
        <div class="ItemDictionary_transmutedFrom__y"><div class="ItemDictionary_item__z">
        <div class="Item_name__n">Cheese</div></div></div></div>`;
    state.onClass.get('ViewActionButton')(document.querySelector('[class*="ItemDictionary_title"]'));
    state.onClass.get('TransmuteRates')(document.querySelector('[class*="ItemDictionary_item"]'));
    await vi.advanceTimersByTimeAsync(100);
}

/** The game moving the open dictionary to another item: only the title's text changes */
async function swapTo(title) {
    document.querySelector('[class*="ItemDictionary_title"]').firstChild.nodeValue = title;
    await vi.advanceTimersByTimeAsync(100);
}

const rates = () => [...document.querySelectorAll('.mwi-transmute-rate')].map((el) => el.textContent.trim());
const buttons = () => document.querySelectorAll('.mwi-view-action-button');

beforeEach(() => {
    vi.useFakeTimers();
    state.clientData = { itemDetailMap: { '/items/cheese': SOURCE } };
    state.navigated = [];
    transmuteRates.initialize();
    viewActionButton.initialize();
});

afterEach(() => {
    transmuteRates.disable();
    viewActionButton.disable();
    vi.useRealTimers();
});

describe('the dictionary moved to another item in place', () => {
    test('the drop rates are the new item’s', async () => {
        await open('Ruby');
        expect(rates()).toEqual(['~10.0%']);

        await swapTo('Opal');
        expect(rates()).toEqual(['~40.0%']);

        await swapTo('Ruby');
        expect(rates()).toEqual(['~10.0%']);
    });

    test('a rate is not left on an item the row does not give', async () => {
        await open('Ruby');
        await swapTo('Iron');
        expect(rates()).toEqual([]);
    });

    test('View Action goes to the new item', async () => {
        await open('Ruby');
        await swapTo('Opal');

        expect(buttons()).toHaveLength(1);
        buttons()[0].click();
        expect(state.navigated).toEqual(['/items/opal']);
    });

    test('View Action goes when the new item has no action, and comes back', async () => {
        await open('Ruby');
        await swapTo('Iron');
        expect(buttons()).toHaveLength(0);

        await swapTo('Opal');
        expect(buttons()).toHaveLength(1);
    });

    test('nothing is redrawn after the features are turned off', async () => {
        await open('Ruby');
        transmuteRates.disable();
        viewActionButton.disable();

        await swapTo('Opal');
        expect(rates()).toEqual([]);
        expect(buttons()).toHaveLength(0);
    });
});
