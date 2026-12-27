/** @vitest-environment happy-dom */
/**
 * Coverage for the action picker's search filter.
 *
 * The checklist had no way to narrow it, and its rows carried a plain `display: flex` that the
 * native page's own !important rule on a label's display could beat, packing the rows inline.
 * Both are fixed here, and they interact: filtering has to re-apply the display with
 * `setProperty(..., 'important')`, since a plain assignment drops the priority on every
 * keystroke and hands the row back to the page's rule.
 *
 * Filtering is presentation only — it must never change what is selected, and never touch the
 * All row.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

const engine = vi.hoisted(() => ({
    actions: [
        { hrid: '/actions/wc/tree', name: 'Tree', requiredLevel: 1, available: true, sortIndex: 1 },
        { hrid: '/actions/wc/birch', name: 'Birch Tree', requiredLevel: 10, available: true, sortIndex: 2 },
        { hrid: '/actions/wc/cedar', name: 'Cedar', requiredLevel: 20, available: true, sortIndex: 3 },
        { hrid: '/actions/wc/purpleheart', name: 'Purpleheart', requiredLevel: 90, available: false, sortIndex: 4 },
    ],
}));

vi.mock('../../core/config.js', () => ({
    default: { COLOR_ACCENT: '#22c55e', COLOR_INFO: '#38bdf8', COLOR_PROFIT: '#22c55e', getSetting: () => true },
}));
vi.mock('../../utils/dom-observer-helpers.js', () => ({
    createMutationWatcher: () => () => {},
}));
vi.mock('./skilling-optimizer-engine.js', () => ({
    helpsSkill: () => true,
    evaluateSetup: () => null,
    getSkillActionsForDisplay: () => engine.actions,
    getItemsForSlot: () => [],
    getAlchemyItemOptions: () => [],
    buildAchievableEquipment: () => new Map(),
    getSkillDrinkItems: () => [],
    getPlayerSkillLevel: () => 50,
    optimizeSkill: () => null,
    findOptimalTeas: () => null,
    calculateSlotUpgradeCost: () => null,
    SKILL_NAMES: ['Woodcutting'],
    SKILLING_LOCATIONS: [],
    SLOT_DISPLAY_NAMES: {},
    SKILL_TOOL_LOCATION: {},
}));
vi.mock('../../utils/tea-optimizer.js', () => ({
    findXpFloorChoice: () => ({ status: 'none' }),
    pickXpFloorChoice: () => ({ status: 'none' }),
    normalizeXpFloorPercent: (value) => value,
    scoreEquipmentSetup: () => 0,
}));
vi.mock('../../utils/house-roi.js', () => ({
    // The House Rooms board is its own module with its own tests; these files are about the
    // equipment list, and the real board would reach for a house and an action queue they
    // do not stand up.
    rankHouseRoomUpgrades: () => ({ rows: [], excluded: [], skills: [], offBoardRooms: 0 }),
    compareHouseRoiRows: () => 0,
}));
vi.mock('../../utils/loadout-scraper.js', () => ({
    buildEnhancementLevelMap: () => new Map(),
}));
vi.mock('../combat/loadout-snapshot.js', () => ({
    default: { getAllSnapshots: () => [] },
}));
vi.mock('../../utils/bundle-bridge.js', async (importOriginal) => ({
    ...(await importOriginal()),
    marketUndercutAlerts: () => null,
    marketDepthCap: () => null,
    guildMemberSkills: () => null,
    loadoutSnapshot: () => null,
    dataManager: null,
}));

const { skillingSimulatorUI: ui } = await import('./skilling-optimizer-ui.js');

/**
 * Open the picker against a throwaway anchor button and hand back its parts.
 * @returns {{popup: HTMLElement, search: HTMLInputElement, rows: Array<HTMLElement>}}
 */
function openPicker() {
    const host = document.createElement('div');
    const anchor = document.createElement('button');
    host.appendChild(anchor);
    document.body.appendChild(host);
    ui._openActionPicker(anchor, () => 'Actions');
    const popup = ui._picker;
    return {
        popup,
        search: popup.querySelector('input[type="text"]'),
        rows: [...popup.querySelectorAll('label')],
    };
}

/**
 * @param {HTMLInputElement} search
 * @param {string} text
 */
function type(search, text) {
    search.value = text;
    search.dispatchEvent(new Event('input'));
}

beforeEach(() => {
    ui.currentSkill = 'Woodcutting';
    ui.currentLevel = 50;
    ui.selectedActionHrids = null;
    ui._closePicker();
    document.body.replaceChildren();
});

describe('action picker search', () => {
    test('every row lays out one per line, at a priority the page cannot beat', () => {
        const { rows } = openPicker();
        for (const row of rows) {
            expect(row.style.getPropertyValue('display')).toBe('flex');
            expect(row.style.getPropertyPriority('display')).toBe('important');
        }
    });

    test('lists actions in the order the engine hands them over, i.e. the game order', () => {
        const { popup } = openPicker();
        const labels = [...popup.querySelectorAll('label')].map((row) => row.textContent);
        expect(labels).toEqual(['All', 'Tree', 'Birch Tree', 'Cedar', 'Purpleheart (lv 90)']);
    });

    test('filters rows by case-insensitive name match', () => {
        const { popup, search } = openPicker();
        type(search, 'tree');

        const visible = [...popup.querySelectorAll('label')]
            .filter((row) => row.style.getPropertyValue('display') !== 'none')
            .map((row) => row.textContent);
        expect(visible).toEqual(['All', 'Tree', 'Birch Tree']);
    });

    test('a level-locked action is filtered on its name, not its level suffix', () => {
        const { popup, search } = openPicker();
        type(search, 'purple');

        const visible = [...popup.querySelectorAll('label')]
            .filter((row) => row.style.getPropertyValue('display') !== 'none')
            .map((row) => row.textContent);
        expect(visible).toEqual(['All', 'Purpleheart (lv 90)']);
    });

    test('a hidden row keeps the !important priority, so clearing the box restores the layout', () => {
        const { popup, search } = openPicker();
        type(search, 'cedar');
        const hidden = [...popup.querySelectorAll('label')].find((row) => row.textContent === 'Tree');
        expect(hidden.style.getPropertyPriority('display')).toBe('important');

        type(search, '');
        expect(hidden.style.getPropertyValue('display')).toBe('flex');
        expect(hidden.style.getPropertyPriority('display')).toBe('important');
    });

    test('filtering leaves the selection alone', () => {
        const { popup, search } = openPicker();
        const cedarRow = [...popup.querySelectorAll('label')].find((row) => row.textContent === 'Cedar');
        cedarRow.querySelector('input[type="checkbox"]').checked = false;
        cedarRow.querySelector('input[type="checkbox"]').dispatchEvent(new Event('change'));
        const selectedBefore = new Set(ui.selectedActionHrids);

        type(search, 'tree');
        type(search, '');

        expect(new Set(ui.selectedActionHrids)).toEqual(selectedBefore);
    });

    test('the All row is never filtered away', () => {
        const { popup, search } = openPicker();
        type(search, 'zzz-no-such-action');

        const allRow = [...popup.querySelectorAll('label')].find((row) => row.textContent === 'All');
        expect(allRow.style.getPropertyValue('display')).toBe('flex');
    });
});

describe('picker outside-click listener', () => {
    test('a picker closed inside the attach delay leaves no stray listener behind', () => {
        vi.useFakeTimers();
        try {
            const first = openPicker();
            // Double-click: the second click reopens before the first picker's 100 ms attach fired
            const second = openPicker();
            vi.advanceTimersByTime(150);

            // A click inside the second picker must not be treated as outside it
            second.search.dispatchEvent(new MouseEvent('click', { bubbles: true }));

            expect(ui._picker).toBe(second.popup);
            expect(first.popup.isConnected).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });
});

test('a tea-unlocked recipe is selectable and says it requires a skill tea', () => {
    const action = {
        hrid: '/actions/wc/unlocked',
        name: 'Tea unlocked tree',
        requiredLevel: 58,
        available: true,
        requiresTea: true,
    };
    engine.actions.push(action);
    try {
        const { rows } = openPicker();
        const row = rows.find((entry) => entry.textContent.includes('Tea unlocked tree'));
        expect(row.textContent).toContain('requires skill tea');
        expect(row.querySelector('input').disabled).toBe(false);
    } finally {
        engine.actions.pop();
    }
});

describe('the Talismans section follows the action selection', () => {
    test('ticking or unticking an action, or All, refreshes its action list', () => {
        const refreshActions = vi.fn();
        ui._talismanSection = { refreshActions, detach() {} };
        try {
            const { rows } = openPicker();
            const [all, tree] = rows;
            tree.querySelector('input').click();
            expect(refreshActions).toHaveBeenCalledTimes(1);
            all.querySelector('input').click();
            expect(refreshActions).toHaveBeenCalledTimes(2);
        } finally {
            ui._talismanSection = null;
        }
    });
});

/** A button at a known place; `scrollPage` moves it up and announces the scroll, as scrolling would */
function placeFollowAnchor(element, top = 100) {
    element.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 10, right: 90, width: 80, height: 20 });
    return element;
}
function scrollFollowPage(element) {
    placeFollowAnchor(element, 60);
    document.dispatchEvent(new Event('scroll'));
}

describe('the item picker follows its button', () => {
    test('moves with a scroll, and not once closed', () => {
        const anchor = placeFollowAnchor(document.createElement('button'));
        document.body.appendChild(anchor);
        ui._openItemPicker(anchor, [], null, () => {});
        const popup = ui._picker;
        const top = parseFloat(popup.style.top);
        scrollFollowPage(anchor);
        expect(parseFloat(popup.style.top)).toBe(top - 40);
        ui._closePicker();
        placeFollowAnchor(anchor, 10);
        document.dispatchEvent(new Event('scroll'));
        expect(parseFloat(popup.style.top)).toBe(top - 40);
    });
});
