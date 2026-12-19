/** @vitest-environment happy-dom */

/**
 * The Best Items modal's Keep list tab, through the real modal and its real buttons. The saved
 * keep list is an in-memory stand-in with the real module's contract: marks per character,
 * `setKept` sets the MARK (not "kept"), returns null when nothing was saved, and tells listeners.
 * The worst failure is a lost or inverted mark, so both mark meanings are pressed through.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';

const game = vi.hoisted(() => ({
    owner: 'c1',
    loaded: true,
    held: {},
    inventoryListeners: [],
    reservationListeners: [],
}));
const settings = vi.hoisted(() => ({ values: {}, listeners: {} }));
const keep = vi.hoisted(() => ({
    byChar: {},
    listeners: new Set(),
    failNext: false,
    failChoiceNext: false,
    onSetKept: null,
    choices: {},
    choiceWrites: [],
    loadGate: null,
    loads: 0,
    writes: [],
    confirm: true,
}));
const rows = vi.hoisted(() => ({ list: [] }));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => (Object.hasOwn(settings.values, key) ? settings.values[key] : true),
        getSettingValue: (key, fallback) => settings.values[key] ?? fallback,
        setSettingValue: (key, value) => {
            settings.values[key] = value;
            for (const cb of settings.listeners[key] || []) cb(value);
        },
        getPricingModeLabel: (mode) => mode,
        getPricingModeDisplayLabel: (mode) => mode,
        onSettingChange: (key, cb) => {
            (settings.listeners[key] ||= []).push(cb);
            return () => {
                settings.listeners[key] = settings.listeners[key].filter((c) => c !== cb);
            };
        },
        onSettingsLoaded: () => () => {},
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getInitClientData: () => (game.loaded ? { itemDetailMap: {} } : null),
        getItemDetails: () => null,
        getSkills: () => [],
        getEquipment: () => new Map(),
        getBuffStateVersion: () => 0,
        getCurrentCharacterId: () => game.owner,
        on: (event, cb) => event === 'items_updated' && game.inventoryListeners.push(cb),
        off: (event, cb) => {
            game.inventoryListeners = game.inventoryListeners.filter((c) => c !== cb);
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (_key, _store, fallback) => fallback,
        tryGet: async () => ({ found: false, value: null }),
        set: async () => true,
    },
}));
vi.mock('../../api/marketplace.js', () => ({ default: { on: () => {}, off: () => {} } }));
vi.mock('../market/alchemy-profit-calculator.js', () => ({ default: {} }));
vi.mock('../market/expected-value-calculator.js', () => ({ default: {} }));
vi.mock('../market/tooltip-prices.js', () => ({ default: {} }));
vi.mock('../../utils/inventory-reservations.js', () => ({
    effectiveInventory: (hrid) => game.held[hrid] ?? 0,
    onReservationsChanged: (cb) => {
        game.reservationListeners.push(cb);
        return () => {
            game.reservationListeners = game.reservationListeners.filter((c) => c !== cb);
        };
    },
}));
vi.mock('../../utils/asset-manifest.js', () => ({ default: { getSpriteUrl: async () => 'sprite.svg' } }));
vi.mock('../../utils/dom-observer-helpers.js', () => ({ createMutationWatcher: () => () => {} }));
vi.mock('../../utils/liquidity-cap.js', () => ({
    liquidityCapEnabled: () => true,
    hasMeasuredVolume: () => false,
    itemDailyVolume: async (itemHrid) => ({ itemHrid, unitsPerDay: 0, days: 0, known: false }),
    sellsFromProfitData: () => [],
    prefetchLiquidity: async () => {},
    capProfitRate: async ({ goldPerHour }) => ({ goldPerHour, capped: false, limit: null }),
    liquidityMarkerHtml: () => '',
    cachedItemVolume: () => null,
}));
vi.mock('../market/alchemy-lookup.js', () => ({
    default: {
        MODES: ['keep', 'sell', 'ignore'],
        keepListRows: () => (game.loaded ? rows.list : null),
        defaultGoldRate: () => 0,
        initialModeOf: () => 'sell',
        // Only books with a transmute table: not the bonus drop
        canRetransmuteItem: (hrid) => hrid !== '/items/alchemy_essence',
        searchItems: () => [],
        resolveItem: () => null,
        lookup: async () => null,
    },
}));

/** The saved keep list, per character, with the real module's contract */
vi.mock('../market/self-use-wanted.js', () => {
    const notify = () => {
        for (const cb of keep.listeners) cb();
    };
    return {
        default: {
            getMarkMeaning: () => (settings.values.selfUse_markMeaning === 'keep' ? 'keep' : 'sell'),
            load: async () => {
                const owner = game.owner;
                keep.loads += 1;
                if (keep.loadGate) await keep.loadGate;
                return [...(keep.byChar[owner] || [])];
            },
            loadChoices: async () => {
                const entries = {};
                for (const [hrid, entry] of Object.entries(keep.choices[game.owner] || {}))
                    entries[hrid] = { ...entry, at: 1 };
                return entries;
            },
            setChoice: async (hrid, mode, owner) => {
                if (owner && owner !== game.owner) return false;
                if (keep.failChoiceNext) {
                    keep.failChoiceNext = false;
                    return false;
                }
                const own = { ...(keep.choices[game.owner] || {}) };
                const basis = (keep.byChar[game.owner] || []).includes(hrid) ? 'marked' : 'unmarked';
                if (mode === null) delete own[hrid];
                else own[hrid] = { mode, basis };
                keep.choices[game.owner] = own;
                keep.choiceWrites.push({ owner: game.owner, hrid, mode });
                notify();
                return true;
            },
            isMarked: (hrid) => (keep.byChar[game.owner] || []).includes(hrid),
            setKept: async (hrid, mark) => {
                const after = keep.onSetKept;
                if (keep.failNext) {
                    keep.failNext = false;
                    return null;
                }
                const list = new Set(keep.byChar[game.owner] || []);
                if (mark) list.add(hrid);
                else list.delete(hrid);
                keep.byChar[game.owner] = [...list];
                keep.writes.push({ owner: game.owner, hrid, mark });
                notify();
                after?.();
                return list.has(hrid);
            },
            clearChoices: async () => {
                keep.choices[game.owner] = {};
                keep.choiceWrites.push({ owner: game.owner, cleared: true });
                notify();
                return true;
            },
            clear: async () => {
                keep.byChar[game.owner] = [];
                keep.writes.push({ owner: game.owner, cleared: true });
                notify();
                return true;
            },
            onChange: (cb) => {
                keep.listeners.add(cb);
                return () => keep.listeners.delete(cb);
            },
        },
        isKeptForSelfUse: () => false,
        keptSignature: () => '',
    };
});

vi.mock('../../utils/panel-geometry.js', () => ({
    clampPanelToViewport: () => null,
    saveCollapsed: async () => {},
    wasCollapsed: async () => false,
    savedSize: async () => null,
}));
const FRENZY = '/items/frenzy';
const SHELL = '/items/spike_shell';
const ESSENCE = '/items/alchemy_essence';

const { default: bestItems } = await import('./alchemy-best-items.js');

async function settle() {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

const q = (selector) => bestItems.modal.querySelector(selector);
const qa = (selector) => [...bestItems.modal.querySelectorAll(selector)];
const text = () => q('[data-mwi-keeplist]')?.textContent ?? '';
const row = (hrid) => q(`[data-mwi-keeplist-row="${hrid}"]`);
const pressed = (hrid) => row(hrid)?.querySelector('[aria-pressed="true"]')?.getAttribute('data-mwi-keeplist-toggle');

async function openKeepList() {
    bestItems.createModal();
    bestItems.modal.style.display = 'flex';
    q('[data-mwi-panel-tab="keeplist"]').click();
    await settle();
}

beforeEach(() => {
    game.owner = 'c1';
    game.loaded = true;
    game.held = { '/items/frenzy': 2 };
    game.inventoryListeners = [];
    game.reservationListeners = [];
    settings.values = {};
    settings.listeners = {};
    keep.byChar = { c1: [SHELL], c2: [FRENZY] };
    keep.listeners = new Set();
    keep.failNext = false;
    keep.failChoiceNext = false;
    keep.onSetKept = null;
    keep.choices = {};
    keep.choiceWrites = [];
    keep.loadGate = null;
    keep.loads = 0;
    keep.writes = [];
    rows.list = [
        {
            hrid: FRENZY,
            name: 'Frenzy',
            transmuteSources: 3,
            decomposeSources: 0,
            bonusDrop: false,
            buy: 95000,
            sell: 86000,
        },
        {
            hrid: SHELL,
            name: 'Spike Shell',
            transmuteSources: 4,
            decomposeSources: 0,
            bonusDrop: false,
            buy: 88000,
            sell: null,
        },
        {
            hrid: ESSENCE,
            name: 'Alchemy Essence',
            transmuteSources: 0,
            decomposeSources: 0,
            bonusDrop: true,
            buy: null,
            sell: null,
        },
    ];
    vi.stubGlobal('confirm', () => keep.confirm);
    keep.confirm = true;
});

afterEach(() => {
    bestItems.disable();
    document.body.innerHTML = '';
    vi.unstubAllGlobals();
});

describe('the Keep list tab', () => {
    test('lists every alchemy output with what makes it, owned and prices; unpriced is a dash', async () => {
        await openKeepList();
        expect(text()).not.toContain('could not be drawn');
        expect(qa('[data-mwi-keeplist-row]')).toHaveLength(3);
        expect(row(FRENZY).textContent).toContain('Transmute 3');
        expect(row(ESSENCE).textContent).toContain('Bonus drop');
        expect(row(FRENZY).children[2].textContent).toBe('2');
        expect(row(SHELL).children[4].textContent).toBe('—');
        expect(row(ESSENCE).children[3].textContent).toBe('—');
        expect(text()).toContain('3 of 3 items');
    });

    test('under the default "sell" meaning a mark means sold: Keep removes the mark, Sell adds it', async () => {
        await openKeepList();
        // Spike Shell is marked: sold. Frenzy is not: kept
        expect(pressed(SHELL)).toBe('sell');
        expect(pressed(FRENZY)).toBe('keep');

        row(SHELL).querySelector('[data-mwi-keeplist-toggle="keep"]').click();
        await settle();
        expect(keep.writes.at(-1)).toEqual({ owner: 'c1', hrid: SHELL, mark: false });
        expect(keep.byChar.c1).toEqual([]);
        expect(pressed(SHELL)).toBe('keep');

        row(FRENZY).querySelector('[data-mwi-keeplist-toggle="sell"]').click();
        await settle();
        expect(keep.byChar.c1).toEqual([FRENZY]);
        expect(pressed(FRENZY)).toBe('sell');
    });

    test('under the "keep" meaning a mark means kept, read at the press', async () => {
        settings.values.selfUse_markMeaning = 'keep';
        await openKeepList();
        expect(pressed(SHELL)).toBe('keep');
        expect(pressed(FRENZY)).toBe('sell');
        row(FRENZY).querySelector('[data-mwi-keeplist-toggle="keep"]').click();
        await settle();
        expect(keep.writes.at(-1)).toEqual({ owner: 'c1', hrid: FRENZY, mark: true });
        expect(pressed(FRENZY)).toBe('keep');

        // The meaning flips in Settings: the same marks now read the other way, nothing written
        const writes = keep.writes.length;
        settings.values.selfUse_markMeaning = 'sell';
        for (const cb of settings.listeners.selfUse_markMeaning || []) cb('sell');
        expect(pressed(FRENZY)).toBe('sell');
        expect(keep.writes).toHaveLength(writes);
    });

    test('pressing the choice already shown still writes the mark: the stored marks decide, not the screen', async () => {
        await openKeepList();
        row(FRENZY).querySelector('[data-mwi-keeplist-toggle="keep"]').click();
        await settle();
        expect(keep.writes).toEqual([{ owner: 'c1', hrid: FRENZY, mark: false }]);
    });

    test('a write that did not save leaves the screen as stored and says so', async () => {
        await openKeepList();
        keep.failNext = true;
        row(SHELL).querySelector('[data-mwi-keeplist-toggle="keep"]').click();
        await settle();
        expect(keep.byChar.c1).toEqual([SHELL]);
        expect(pressed(SHELL)).toBe('sell');
        expect(text()).toContain('Not saved');
    });

    describe('Retransmute and Ignore beside Keep and Sell', () => {
        const press = async (hrid, choice) => {
            row(hrid).querySelector(`[data-mwi-keeplist-toggle="${choice}"]`).click();
            await settle();
        };

        test('Retransmute and Ignore write only their own record: the marks are never touched', async () => {
            await openKeepList();
            await press(FRENZY, 'retransmute');
            await press(SHELL, 'ignore');
            expect(keep.choices.c1).toEqual({
                [FRENZY]: { mode: 'retransmute', basis: 'unmarked' },
                [SHELL]: { mode: 'ignore', basis: 'marked' },
            });
            expect(keep.writes).toEqual([]);
            expect(keep.byChar.c1).toEqual([SHELL]);
            expect(pressed(FRENZY)).toBe('retransmute');
            expect(pressed(SHELL)).toBe('ignore');
            expect(text()).not.toContain('could not be drawn');
        });

        test('Retransmute is offered only where the item can be transmuted', async () => {
            await openKeepList();
            const buttons = (hrid) =>
                [...row(hrid).querySelectorAll('[data-mwi-keeplist-toggle]')].map((b) =>
                    b.getAttribute('data-mwi-keeplist-toggle')
                );
            expect(buttons(FRENZY)).toEqual(['keep', 'sell', 'retransmute', 'ignore']);
            expect(buttons(ESSENCE)).toEqual(['keep', 'sell', 'ignore']);
        });

        test('Keep after Retransmute clears the entry and sets the mark as today', async () => {
            await openKeepList();
            await press(SHELL, 'retransmute');
            expect(pressed(SHELL)).toBe('retransmute');
            await press(SHELL, 'keep');
            // Under the default meaning Keep removes the mark, then the entry goes
            expect(keep.byChar.c1).toEqual([]);
            expect(keep.choices.c1).toEqual({});
            expect(pressed(SHELL)).toBe('keep');
        });

        test('Keep pressed on an item whose mark already says Keep still clears a Retransmute entry', async () => {
            await openKeepList();
            await press(FRENZY, 'retransmute');
            expect(keep.writes).toEqual([]);
            await press(FRENZY, 'keep');
            expect(keep.writes).toEqual([{ owner: 'c1', hrid: FRENZY, mark: false }]);
            expect(keep.choices.c1).toEqual({});
            expect(pressed(FRENZY)).toBe('keep');
        });

        test('a failed mark write leaves the entry alone, and a failed entry write leaves the screen as stored', async () => {
            await openKeepList();
            await press(SHELL, 'ignore');
            keep.failNext = true;
            await press(SHELL, 'keep');
            expect(keep.choices.c1).toEqual({ [SHELL]: { mode: 'ignore', basis: 'marked' } });
            expect(keep.byChar.c1).toEqual([SHELL]);
            expect(pressed(SHELL)).toBe('ignore');
            expect(text()).toContain('Not saved');

            keep.failChoiceNext = true;
            await press(SHELL, 'retransmute');
            expect(pressed(SHELL)).toBe('ignore');
            expect(text()).toContain('Not saved');
        });

        test('each way a press can end says what happened', async () => {
            await openKeepList();
            // The mark did not save: nothing else is touched
            await press(FRENZY, 'retransmute');
            keep.failNext = true;
            await press(FRENZY, 'sell');
            expect(text()).toContain('Not saved: your keep list is unchanged.');
            expect(keep.choices.c1[FRENZY].mode).toBe('retransmute');
            // The mark saved, the old choice could not be cleared
            keep.failChoiceNext = true;
            await press(FRENZY, 'sell');
            expect(keep.byChar.c1).toContain(FRENZY);
            expect(text()).toContain(
                'mark was saved, but the earlier Retransmute / Ignore choice could not be cleared'
            );
            // A choice that did not save
            keep.failChoiceNext = true;
            await press(SHELL, 'ignore');
            expect(text()).toContain('Retransmute / Ignore choice is unchanged');
            expect(text()).not.toContain('could not be drawn');
        });

        test('a switch landing during a Keep press never stamps the newcomer: the mark landed for the first character', async () => {
            await openKeepList();
            keep.byChar.c2 = [];
            keep.onSetKept = () => {
                game.owner = 'c2';
            };
            await press(SHELL, 'keep');
            expect(keep.writes.at(-1)).toEqual({ owner: 'c1', hrid: SHELL, mark: false });
            expect(keep.choiceWrites.filter((w) => w.owner === 'c2')).toEqual([]);
            expect(keep.choices.c2).toBeUndefined();
            expect(text()).toContain('The character changed');
        });

        test('a profile with no choices record shows only the marks, and the filters list each effective choice', async () => {
            await openKeepList();
            expect(pressed(SHELL)).toBe('sell');
            expect(pressed(FRENZY)).toBe('keep');
            await press(FRENZY, 'retransmute');
            q('[data-mwi-keeplist-filter="retransmute"]').click();
            expect(qa('[data-mwi-keeplist-row]').map((r) => r.getAttribute('data-mwi-keeplist-row'))).toEqual([FRENZY]);
            q('[data-mwi-keeplist-filter="kept"]').click();
            expect(qa('[data-mwi-keeplist-row]').map((r) => r.getAttribute('data-mwi-keeplist-row'))).toEqual([
                ESSENCE,
            ]);
        });

        test('a newer mark from anywhere (tooltip chip, settings list) retires an older choice on screen', async () => {
            await openKeepList();
            await press(FRENZY, 'retransmute');
            expect(pressed(FRENZY)).toBe('retransmute');
            // The K chip marks it: under the default meaning that is Sell
            keep.byChar.c1 = [SHELL, FRENZY];
            for (const cb of keep.listeners) cb();
            await settle();
            expect(pressed(FRENZY)).toBe('sell');
        });

        test('Clear all counts the choices in its confirm and clears them with the marks', async () => {
            await openKeepList();
            await press(FRENZY, 'retransmute');
            let asked = '';
            vi.stubGlobal('confirm', (message) => {
                asked = message;
                return true;
            });
            q('[data-mwi-keeplist-clear]').click();
            await settle();
            expect(asked).toContain('1 marks and 1 Retransmute / Ignore choices');
            expect(keep.byChar.c1).toEqual([]);
            expect(keep.choices.c1).toEqual({});
            expect(pressed(FRENZY)).toBe('keep');
        });

        test("one character's choices are never shown under another", async () => {
            keep.choices = { c1: { [FRENZY]: { mode: 'ignore', basis: 'unmarked' } }, c2: {} };
            await openKeepList();
            expect(pressed(FRENZY)).toBe('ignore');
            game.owner = 'c2';
            for (const cb of keep.listeners) cb();
            await settle();
            expect(pressed(FRENZY)).toBe('sell');
        });
    });

    test('a change made elsewhere (a tooltip K chip) redraws the open tab; closing stops listening', async () => {
        await openKeepList();
        keep.byChar.c1 = [SHELL, FRENZY];
        for (const cb of keep.listeners) cb();
        await settle();
        expect(pressed(FRENZY)).toBe('sell');
        bestItems.closeModal();
        expect(keep.listeners.size).toBe(0);
    });

    test('filter, search and sort', async () => {
        await openKeepList();
        q('[data-mwi-keeplist-filter="sold"]').click();
        expect(qa('[data-mwi-keeplist-row]').map((r) => r.getAttribute('data-mwi-keeplist-row'))).toEqual([SHELL]);
        q('[data-mwi-keeplist-filter="kept"]').click();
        expect(qa('[data-mwi-keeplist-row]')).toHaveLength(2);
        q('[data-mwi-keeplist-filter="all"]').click();

        const sort = q('[data-mwi-keeplist-sort]');
        sort.value = 'buy';
        sort.dispatchEvent(new Event('change'));
        // Highest first; unpriced last
        expect(qa('[data-mwi-keeplist-row]').map((r) => r.getAttribute('data-mwi-keeplist-row'))).toEqual([
            FRENZY,
            SHELL,
            ESSENCE,
        ]);

        vi.useFakeTimers();
        try {
            const search = q('[data-mwi-keeplist-search]');
            search.value = 'zzz';
            search.dispatchEvent(new Event('input'));
            vi.advanceTimersByTime(300);
        } finally {
            vi.useRealTimers();
        }
        expect(qa('[data-mwi-keeplist-row]')).toHaveLength(0);
        expect(text()).toContain('No item matches');
    });

    test('Clear all asks first, says what it does under the meaning, and clears only on yes', async () => {
        await openKeepList();
        let asked = '';
        vi.stubGlobal('confirm', (message) => {
            asked = message;
            return false;
        });
        q('[data-mwi-keeplist-clear]').click();
        await settle();
        expect(asked).toContain('count as kept');
        expect(keep.byChar.c1).toEqual([SHELL]);

        vi.stubGlobal('confirm', () => true);
        q('[data-mwi-keeplist-clear]').click();
        await settle();
        expect(keep.byChar.c1).toEqual([]);
        expect(keep.byChar.c2).toEqual([FRENZY]);
    });

    test('nothing to press before the list has loaded, and not before a character is on', async () => {
        let release;
        keep.loadGate = new Promise((resolve) => {
            release = resolve;
        });
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        q('[data-mwi-panel-tab="keeplist"]').click();
        expect(text()).toContain('Loading your keep list');
        expect(qa('[data-mwi-keeplist-toggle]')).toHaveLength(0);
        release();
        await settle();
        expect(qa('[data-mwi-keeplist-toggle]').length).toBeGreaterThan(0);

        bestItems.disable();
        document.body.innerHTML = '';
        game.loaded = false;
        await openKeepList();
        expect(text()).toContain('not loaded');
        expect(qa('[data-mwi-keeplist-toggle]')).toHaveLength(0);
    });

    test('the Owned column follows the bag and plan claims while the tab is open', async () => {
        bestItems.subscribePricingChanges();
        await openKeepList();
        expect(row(FRENZY).children[2].textContent).toBe('2');
        game.held['/items/frenzy'] = 7;
        for (const cb of game.inventoryListeners) cb();
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(row(FRENZY).children[2].textContent).toBe('7');
        game.held['/items/frenzy'] = 1;
        for (const cb of game.reservationListeners) cb();
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(row(FRENZY).children[2].textContent).toBe('1');
        bestItems.unsubscribePricingChanges();
    });

    test('an empty list of outputs says so', async () => {
        rows.list = [];
        await openKeepList();
        expect(text()).toContain('No item comes out of alchemy');
    });

    test('a character switch while a load is out never files one character’s marks under another', async () => {
        let release;
        keep.loadGate = new Promise((resolve) => {
            release = resolve;
        });
        bestItems.createModal();
        bestItems.modal.style.display = 'flex';
        q('[data-mwi-panel-tab="keeplist"]').click();
        // c1's read is out; the character changes before it lands
        game.owner = 'c2';
        release();
        await settle();
        // The read that landed late is dropped, and c2's own marks are read instead
        expect(keep.loads).toBe(2);
        expect(keep.writes).toEqual([]);
        expect(pressed(FRENZY)).toBe('sell');
        expect(pressed(SHELL)).toBe('keep');
    });

    test('a press after a character switch reloads instead of writing', async () => {
        await openKeepList();
        game.owner = 'c2';
        await bestItems.keepListPanel.press(SHELL, true);
        await settle();
        expect(keep.writes).toEqual([]);
        expect(keep.byChar.c1).toEqual([SHELL]);
        expect(pressed(FRENZY)).toBe('sell');
    });
});

describe('the folded dialog header', () => {
    const line = () => q('.toolasha-minimize-summary');

    test('names the Keep list tab with its sold and kept counts, only while folded', async () => {
        await openKeepList();
        expect(line().style.display).toBe('none');
        bestItems.minimizeCtl.setCollapsed(true);
        // Spike Shell is marked, and a mark means sold under the default meaning
        expect(line().textContent).toBe('Keep list: 1 sold \u00b7 2 kept');
        expect(line().style.display).not.toBe('none');
        // A redraw while folded leaves the body folded
        bestItems.renderTable();
        expect(q('[data-mwi-best-panel]').style.display).toBe('none');
        bestItems.minimizeCtl.setCollapsed(false);
        expect(line().style.display).toBe('none');
        expect(text()).not.toContain('could not be drawn');
    });

    test('a throwing read shows nothing and the header survives', async () => {
        await openKeepList();
        const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(bestItems, 'minimizedSummary').mockImplementation(() => {
            throw new Error('boom');
        });
        bestItems.minimizeCtl.setCollapsed(true);
        expect(line().style.display).toBe('none');
        expect(bestItems.minimizeCtl.button.isConnected).toBe(true);
        errors.mockRestore();
    });
});

// happy-dom does no layout or media queries, so the phone layout is asserted as rules and hooks present:
// the measured widths (header inside the 356 px box, no sideways scroll) were checked by hand on a phone
describe('the phone layout hooks', () => {
    test('the dialog carries a 600 px media query for the header and the keep list rows', async () => {
        await openKeepList();
        const css = q('style[data-mwi-best-style]').textContent;
        expect(css).toContain('@media (max-width: 600px)');
        expect(css).toContain('.mwi-best-hdr { flex-wrap: wrap');
        expect(css).toContain('.mwi-best-hdr-title');
        expect(css).toContain('text-overflow: ellipsis');
        // The selects each ask for 45% of the row, so they cannot sit beside the title and buttons
        expect(css).toContain('.mwi-best-hdr-select { order: 2; flex: 1 1 45%');
        expect(css).toContain('.mwi-best-hdr-title { flex: 1 1 auto; min-width: 0');
        expect(css).toContain('.mwi-keeplist-choice');
        expect(q('.mwi-best-hdr .mwi-best-hdr-title')).not.toBeNull();
        expect(q('.mwi-best-hdr .mwi-best-hdr-close')).not.toBeNull();
        expect(qa('.mwi-best-hdr-select')).toHaveLength(2);
        expect(q('style[data-mwi-best-style]').parentElement).toBe(bestItems.modal.firstElementChild);
    });

    test('each row is tagged so the card layout can pick out its cells and the mark buttons', async () => {
        await openKeepList();
        expect(q('table.mwi-keeplist-table')).not.toBeNull();
        expect(q('tr.mwi-keeplist-head')).not.toBeNull();
        const cells = [...row(FRENZY).children];
        expect(cells.map((c) => c.className)).toEqual([
            'mwi-keeplist-item',
            'mwi-keeplist-made',
            '',
            '',
            '',
            'mwi-keeplist-choice',
        ]);
        expect(cells.slice(2, 5).map((c) => c.getAttribute('data-label'))).toEqual(['Owned', 'Buy', 'Sell']);
        expect(cells[5].querySelectorAll('[data-mwi-keeplist-toggle]').length).toBeGreaterThanOrEqual(3);
    });
});
