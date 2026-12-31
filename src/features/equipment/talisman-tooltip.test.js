/** @vitest-environment happy-dom */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { BELT_ITEMS, MODIFIER_DETAILS, TALISMAN_ENHANCEMENT_TABLE } from '../../__fixtures__/talisman-bonuses.js';

const game = vi.hoisted(() => ({
    equipment: new Map(),
    fiber: null,
    handlers: new Map(),
    onClass: null,
    cost: null,
}));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true } }));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _cls, callback) => {
            game.onClass = callback;
            return () => {
                game.onClass = null;
            };
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        getCurrentCharacterId: () => 'c1',
        getEquipment: () => game.equipment,
        getInitClientData: () => ({
            itemDetailMap: BELT_ITEMS,
            talismanModifierDetailMap: MODIFIER_DETAILS,
            enhancementLevelTotalBonusMultiplierTable: TALISMAN_ENHANCEMENT_TABLE,
        }),
        on: (event, handler) => game.handlers.set(event, handler),
        off: (event) => game.handlers.delete(event),
    },
}));
vi.mock('../../utils/react-click.js', () => ({ fiberFor: () => game.fiber }));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    talismanCostToMake: () => game.cost,
}));

const { default: feature } = await import('./talisman-tooltip.js');

const BELT = '/items/large_talisman_belt';
const SPEED = { hrid: '/talisman_modifiers/milking_speed', grade: 3 };
const SPECIAL = { hrid: '/talisman_modifiers/armor', grade: 1 };

/** The game's tooltip, in its own class names, with translated text */
function openTooltip(modifiers, { special = [] } = {}) {
    const popper = document.createElement('div');
    popper.className = 'MuiTooltip-popper';
    const lines = modifiers
        .map(
            (m) =>
                '<div class="Talisman_modifierLine__1"><span class="Talisman_label__2">' +
                (special.includes(m.hrid) ? '<span class="Talisman_specialMark__3">✦</span>' : '') +
                `采集速度<span class="Talisman_grade__4">等级${m.grade}</span></span>` +
                '<span class="Talisman_value__5">+4.5%</span></div>'
        )
        .join('');
    popper.innerHTML = `<div class="Talisman_talismanTooltip__6"><div class="Talisman_name__7">护符</div>${lines}</div>`;
    document.body.appendChild(popper);
    return popper.firstElementChild;
}

/** The fiber chain above a tooltip: a few library components, then the talisman component */
function fibersFor(talisman) {
    return { memoizedProps: {}, return: { memoizedProps: {}, return: { memoizedProps: { talisman }, return: null } } };
}

const chatLink = (modifiers) => ({ talismanTypeHrid: '/talisman_types/skilling', modifiers });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const arrows = () => [...document.querySelectorAll('.toolasha-talisman-tip-scaled')].map((el) => el.textContent);
const cost = () => document.querySelector('.toolasha-talisman-tip-cost')?.textContent ?? null;
const note = () => document.querySelector('.toolasha-talisman-tip-note')?.textContent ?? null;

beforeEach(() => {
    game.equipment = new Map([['/item_locations/belt', { itemHrid: BELT, enhancementLevel: 0 }]]);
    game.cost = vi.fn(async () => ({ cost: 1_240_000_000, incomplete: false }));
    feature.initialize();
});

afterEach(() => {
    feature.disable();
    document.body.innerHTML = '';
});

describe('talisman tooltip', () => {
    test.each([
        ['a chat link without an id', chatLink([SPEED]), {}, 1, 'Cost to make: ~1.24B'],
        [
            'an owned one with a pending roll',
            { ...chatLink([SPEED]), id: 7, slotIndex: 1, pendingModifiers: [] },
            {},
            1,
            'Cost to make: ~1.24B',
        ],
        ['a special line', chatLink([SPEED, SPECIAL]), { special: [SPECIAL.hrid] }, 2, 'Cost to make: ~1.24B'],
        ['no belt worn', chatLink([SPEED]), { belt: false }, 0, 'Cost to make: ~1.24B'],
        [
            'something unpriced',
            chatLink([SPEED]),
            { worth: { cost: 5_000_000, incomplete: true } },
            1,
            'Cost to make: at least 5.00M',
        ],
        ['nothing priced at all', chatLink([SPEED]), { worth: null }, 1, null],
    ])('%s', async (_name, talisman, options, expectedArrows, expectedCost) => {
        if (options.belt === false) game.equipment = new Map();
        if ('worth' in options) game.cost = vi.fn(async () => options.worth);
        game.fiber = fibersFor(talisman);

        game.onClass(openTooltip(talisman.modifiers, options));
        // Drawn at once: the belt values and the cost's room, before the cost is known
        expect(arrows()).toHaveLength(expectedArrows);
        expect(cost()).toBe('Cost to make: …');
        await flush();

        expect(arrows()).toHaveLength(expectedArrows);
        expect(arrows().every((text) => /^→ \+[\d.]+%?$/.test(text))).toBe(true);
        expect(cost()).toBe(expectedCost);
        expect(note()).toBe(expectedArrows ? '→ = with your belt' : null);
    });

    test.each([
        ['the props are not found', { memoizedProps: {}, return: null }],
        ['the props are another talisman', fibersFor(chatLink([{ ...SPEED, grade: 6 }]))],
    ])('adds nothing when %s', async (_name, fiber) => {
        game.fiber = fiber;
        const tooltip = openTooltip([SPEED]);
        const before = tooltip.innerHTML;
        game.onClass(tooltip);
        await flush();
        expect(tooltip.innerHTML).toBe(before);
        expect(game.cost).not.toHaveBeenCalled();
    });

    test('a cost that arrives after the tooltip closed, or after disable, draws nothing', async () => {
        let answer;
        game.cost = vi.fn(() => new Promise((resolve) => (answer = resolve)));
        game.fiber = fibersFor(chatLink([SPEED]));
        const tooltip = openTooltip([SPEED]);
        game.onClass(tooltip);
        tooltip.parentElement.remove();
        answer({ cost: 1, incomplete: false });
        await flush();
        expect(tooltip.textContent).toContain('Cost to make: …');

        const second = openTooltip([SPEED]);
        game.onClass(second);
        feature.disable();
        answer({ cost: 1, incomplete: false });
        await flush();
        expect(second.querySelector('[class^="toolasha-"]')).toBeNull();
    });

    test('belt values share one width, so the columns line up', () => {
        const lines = [SPEED, { ...SPEED, grade: 1 }, { hrid: '/talisman_modifiers/unknown', grade: 2 }];
        game.fiber = fibersFor(chatLink(lines));
        game.onClass(openTooltip(lines));
        const spans = [...document.querySelectorAll('.toolasha-talisman-tip-scaled')];

        expect(spans).toHaveLength(3);
        expect(new Set(spans.map((el) => el.style.minWidth)).size).toBe(1);
        expect(spans[2].textContent).toBe('');
    });

    test('a redraw by the game keeps one footer, at the end, and asks for the cost once', async () => {
        game.fiber = fibersFor(chatLink([SPEED]));
        const tooltip = openTooltip([SPEED]);
        game.onClass(tooltip);
        await flush();
        const pending = document.createElement('div');
        pending.className = 'Talisman_pendingNote__8';
        tooltip.appendChild(pending);
        await flush();

        expect(tooltip.querySelectorAll('.toolasha-talisman-tip')).toHaveLength(1);
        expect(tooltip.lastElementChild.className).toBe('toolasha-talisman-tip');
        expect(arrows()).toHaveLength(1);
        expect(game.cost).toHaveBeenCalledTimes(1);
    });
});
