/** @vitest-environment happy-dom */
/**
 * The torch warning on the page: the line in the labyrinth bar and the notification, driven by the game's own
 * `labyrinth_updated` message (the wire fixture, with the floor and the counts swapped). The failure to keep out is a
 * notice that repeats: on the next room, after a reload, in a second tab.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildLabyrinthUpdated, LABYRINTH_UPDATED_NAMES } from '../../__fixtures__/wire/labyrinth.js';
import { labyrinthRunStamp } from '../../utils/labyrinth-session.js';
import { settingsGroups } from '../../core/settings-schema.js';
import { entriesLeft } from './labyrinth-torch-watch.js';

const game = vi.hoisted(() => ({
    settings: {},
    settingHandlers: {},
    characterData: null,
    characterId: 'char-1',
    wsHandlers: {},
    dmHandlers: {},
    barHandler: null,
    store: new Map(),
    ledger: { ok: true, value: [] },
    ledgerReads: 0,
    updateFails: false,
    notified: [],
    fired: true,
    mobile: false,
    skipLevels: {},
    thresholds: {},
}));

vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => game.settings[key] ?? false,
        onSettingChange: (key, handler) => {
            game.settingHandlers[key] = handler;
            return () => delete game.settingHandlers[key];
        },
    },
}));
vi.mock('../../core/data-manager.js', () => ({
    default: {
        get characterData() {
            return game.characterData;
        },
        getCurrentCharacterId: () => game.characterId,
        getInitClientData: () => ({
            itemDetailMap: {
                '/items/expert_torch': { description: 'Lights a room. 20% chance to preserve.' },
            },
        }),
        on: (event, handler) => {
            game.dmHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.dmHandlers[event] === handler) delete game.dmHandlers[event];
        },
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (event, handler) => {
            game.wsHandlers[event] = handler;
        },
        off: (event, handler) => {
            if (game.wsHandlers[event] === handler) delete game.wsHandlers[event];
        },
    },
}));
vi.mock('../../core/dom-observer.js', () => ({
    default: {
        onClass: (_name, _classes, handler) => {
            game.barHandler = handler;
            return () => {
                game.barHandler = null;
            };
        },
    },
}));
vi.mock('../../core/storage.js', () => ({
    default: {
        update: async (key, mutate) => {
            if (game.updateFails) return null;
            const next = mutate(game.store.get(key));
            if (next !== undefined) game.store.set(key, structuredClone(next));
            return { written: next !== undefined, value: game.store.get(key) };
        },
    },
}));
vi.mock('../../utils/character-key.js', () => ({
    characterKey: (base) => `${base}_${game.characterId}`,
    readScopedChecked: async () => {
        game.ledgerReads++;
        return game.ledger;
    },
}));
vi.mock('../../utils/mobile.js', () => ({ isMobileMode: () => game.mobile }));
vi.mock('../combat-sim/combat-sim-adapter.js', () => ({ getLabyrinthMonsters: () => [{ hrid: '/monsters/dryad' }] }));
vi.mock('../notifications/notification-service.js', () => ({
    default: {
        notify: (key, message, options) => {
            game.notified.push({ key, message, options });
            return { fired: game.fired };
        },
    },
}));
vi.mock('./labyrinth-clear-rate.js', () => ({
    default: {
        getTargetRoomLevel: (hrid) => game.skipLevels[hrid] ?? 0,
        getCombatSkipRoomLevel: (hrid) => game.skipLevels[hrid] ?? 0,
        getSkipThreshold: (hrid) => game.thresholds[hrid] ?? 0,
        getCombatSkipThreshold: (hrid) => game.thresholds[hrid] ?? 0,
        hasSkillSkipSetting: (hrid) => hrid in game.thresholds,
        _combatSkipKey: (hrid) => hrid,
        _hasSkipSetting: (key) => key in game.thresholds,
    },
}));

const { default: warning, LINE_CLASS, LINE_SETTING, NOTICE_SETTING } = await import('./labyrinth-torch-warning.js');

const RUN = '2026-06-20T00:00:00.006Z';
const CLEARED = { roomType: '', recommendedLevel: 0, isCleared: true };
const ROOM = { roomType: '/labyrinth_room_types/combat', monsterHrid: '/monsters/dryad', recommendedLevel: 205 };

/** A message of floor `floor` with `torches` held and `open` rooms not entered yet, the exit already reached */
const message = (floor, torches, open, more = {}) =>
    buildLabyrinthUpdated('midRun', {
        startedAt: RUN,
        currentFloor: floor,
        torchCount: torches,
        roomData: Array.from({ length: 8 }, (_, y) =>
            Array.from({ length: 8 }, (_unused, x) => (y * 8 + x >= 1 && y * 8 + x <= open ? { ...ROOM } : CLEARED))
        ),
        ...more,
    });
const settle = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
};
const send = async (...args) => {
    game.wsHandlers.labyrinth_updated?.(message(...args), {});
    await settle();
};
/** A page loaded again: nothing in memory, the store as it was */
const reload = async () => {
    warning.disable();
    warning.initialize();
    await settle();
};

/** A finished run that cleared floors 4 to 10 whole and used 40 torches below */
const pastRun = (day) => {
    const floors = {};
    let spent = 40;
    for (let floor = 1; floor <= 10; floor++) {
        const torch = floor <= 3 ? 8 : floor === 4 ? 38 : 50;
        spent += torch;
        floors[floor] = { shrouds: 0, beacons: 0, spent: { shroud: 0, beacon: 0 }, partial: false };
        floors[floor].gain = { loot: {}, torch, chests: 6, planned: 0 };
        const entered = [7, 9, 10, 48][floor - 1] ?? 63;
        floors[floor].rooms = { entered, cleared: entered, seenCombat: 30, seenSkilling: 25 };
    }
    return {
        key: `2026-06-${day}T00:00:00.000Z`,
        endedAt: Date.parse(`2026-06-${day}T20:00:00Z`),
        startTrusted: true,
        floor: 13,
        spent: { torch: spent, shroud: 5, beacon: 5 },
        itemHrids: { torch: '/items/expert_torch' },
        floors,
    };
};

const addBar = () => {
    document.body.innerHTML = '<div class="mwi-labyrinth-tile-controls"><span>controls</span></div>';
    game.barHandler?.();
};
const bar = () => document.querySelector('.mwi-labyrinth-tile-controls');
/** What decides the bar's height: its own style and everything in it that takes room */
const inFlow = () => ({
    own: bar().style.cssText.replace(/position:\s*relative;?\s*/, ''),
    children: [...bar().children].filter((el) => el.style.position !== 'absolute').map((el) => el.outerHTML),
});
const line = () => document.querySelector(`.${LINE_CLASS}`);

beforeEach(async () => {
    Object.assign(game, {
        settings: { labyrinthRunLedger: true, [LINE_SETTING]: true, [NOTICE_SETTING]: true },
        settingHandlers: {},
        characterId: 'char-1',
        characterData: {
            characterSetting: { labyrinthFullAutoFloor: 10, labyrinthRushForExitFloor: 3 },
            characterInfo: { labyrinthFullAutoLevel: 15 },
            labyrinth: null,
        },
        wsHandlers: {},
        dmHandlers: {},
        store: new Map(),
        ledger: { ok: true, value: [pastRun(18), pastRun(16)] },
        ledgerReads: 0,
        updateFails: false,
        notified: [],
        fired: true,
        mobile: false,
        skipLevels: {},
        thresholds: {},
    });
    warning.initialize();
    addBar();
});

afterEach(() => {
    warning.disable();
    document.body.innerHTML = '';
});

describe('the line in the bar', () => {
    test('appears, follows the count, and goes when the floor is no longer worth stopping', async () => {
        await send(10, 95, 60);
        expect(line()).toBeNull();
        await send(10, 40, 35);
        expect(line().textContent).toBe(
            '⚠ Torches: 40 left. Clearing Floor 10 leaves about 12; your last floors usually need 40. Stop clearing ' +
                'and head for the exit: set "Rush for exit up to floor" to 10, and back to 3 before the next run.'
        );
        expect(line().parentElement).toBe(bar());
        await send(10, 36, 30);
        expect(line().textContent).toContain('Torches: 36 left');
        expect(document.querySelectorAll(`.${LINE_CLASS}`)).toHaveLength(1);
        await send(10, 16, 3);
        expect(line()).toBeNull();
    });

    test('goes with the descent below the whole floors and with the end of the run', async () => {
        await send(10, 40, 35);
        await send(11, 40, 60);
        expect(line()).toBeNull();
        await send(10, 40, 35);
        expect(line()).not.toBeNull();
        await send(10, 0, 0, { isActive: false, roomData: [] });
        expect(line()).toBeNull();
    });

    test('goes at once when the player raises the rush floor in the game', async () => {
        await send(10, 40, 35);
        game.characterData.characterSetting = { labyrinthFullAutoFloor: 10, labyrinthRushForExitFloor: 10 };
        game.dmHandlers.setting_updated({});
        expect(line()).toBeNull();
    });

    test('comes back in a bar built anew', async () => {
        await send(10, 40, 35);
        addBar();
        expect(line()).not.toBeNull();
    });

    test('is short on a phone and opens on a tap', async () => {
        game.mobile = true;
        await send(10, 40, 35);
        expect(line().textContent).toBe('⚠ Rush to 10 now, back to 3 next run');
        line().click();
        expect(line().textContent).toContain('your last floors usually need 40');
        expect(line().textContent).toContain('Automation tab');
        // A room later it is still open, with the new count
        await send(10, 39, 34);
        expect(line().textContent).toContain('Torches: 39 left');
        line().click();
        expect(line().textContent).toBe('⚠ Rush to 10 now, back to 3 next run');
    });

    test('takes no room: what gives the bar its height is the same before it, with it, opened and after it', async () => {
        const untouched = bar().outerHTML;
        const before = inFlow();
        await send(10, 95, 60);
        // Nothing to say on a floor that is judged: not a node, not a style
        expect(bar().outerHTML).toBe(untouched);
        await send(10, 40, 35);
        expect(line().style.position).toBe('absolute');
        expect(inFlow()).toEqual(before);
        line().click();
        expect(line().style.position).toBe('absolute');
        expect(inFlow()).toEqual(before);
        line().click();
        await send(10, 16, 3);
        expect(line()).toBeNull();
        expect(bar().children).toHaveLength(1);
        expect(inFlow()).toEqual(before);
        expect(bar().style.position).toBe('');
    });

    test('an opened one stays until the player closes it, also when it is no longer true', async () => {
        await send(10, 40, 35);
        line().click();
        const box = vi
            .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue({ width: 300, height: 68 });
        await send(10, 16, 3);
        box.mockRestore();
        expect(line().textContent).toContain('no longer short');
        // No smaller than it was: what it covered stays covered
        expect(line().style.minHeight).toBe('68px');
        line().click();
        expect(line()).toBeNull();
    });

    test('nothing is put in the bar where nothing can be said', async () => {
        const untouched = bar().outerHTML;
        const quiet = async (...args) => {
            await send(...args);
            expect(bar().outerHTML).toBe(untouched);
        };
        await quiet(3, 380, 20);
        await quiet(4, 370, 48);
        await quiet(11, 40, 60);
        game.ledger = { ok: true, value: [] };
        await quiet(10, 40, 35, { startedAt: '2026-06-22T00:00:00.000Z' });
    });

    describe('where it is laid', () => {
        const place = (el, left, top, right, bottom) => {
            el.getBoundingClientRect = () => ({ left, top, right, bottom, width: right - left, height: bottom - top });
        };
        /** The header row as measured in a browser: the stack to 48px, the bar beside it, the map under both */
        const build = ({ folded, calcHidden = false, mapTop, bottom = folded ? 32 : 79 }) => {
            document.body.innerHTML =
                '<div><div class="stack"></div><div class="mwi-labyrinth-tile-controls"><span>' +
                '<button class="mwi-labyrinth-tile-controls-toggle"></button>' +
                `<button class="mwi-labyrinth-tile-controls-button" style="${calcHidden ? 'visibility:hidden' : ''}">` +
                `</button></span><span style="display:${folded ? 'none' : 'contents'}">` +
                '<span class="mwi-labyrinth-tile-controls-status"></span></span></div></div>' +
                '<div><div class="LabyrinthPanel_roomGrid__x"></div></div>';
            place(document.querySelector('.stack'), 4, 4, 110, 48);
            place(bar(), 118, 4, 1000, bottom);
            place(bar().querySelector('[class$="-toggle"]'), 125, 8, 213, 28);
            place(bar().querySelector('[class$="-button"]'), 217, 8, 313, 28);
            place(document.querySelector('[class*="roomGrid"]'), 320, mapTop, 670, mapTop + 349);
        };

        test('under the bar where the map leaves a line of room, folded or open', async () => {
            for (const [folded, mapTop] of [
                [true, 53],
                [false, 100],
            ]) {
                build({ folded, mapTop });
                await send(10, 40, 35);
                expect(line().style.top).toBe('calc(100% + 1px)');
                expect(line().style.height).toBe('15px');
            }
        });

        test('folded with the map close under it: the empty end of its row, past the last button in sight', async () => {
            build({ folded: true, mapTop: 36 });
            await send(10, 40, 35);
            expect(line().style.left).toBe('201px');
            expect(line().style.right).toBe('7px');
            expect(line().style.maxHeight).toBe('28px');
            build({ folded: true, mapTop: 36, calcHidden: true });
            await send(10, 40, 35);
            // The room kept for a hidden Calc button is free, the one of the button that unfolds the bar is not
            expect(line().style.left).toBe('101px');
        });

        test('folded with only a sliver free: under the bar, and the buttons stay clear', async () => {
            build({ folded: true, mapTop: 36 });
            place(bar(), 118, 4, 350, 32);
            await send(10, 40, 35);
            // From 201px of its 232px, less the 7px at its end: just enough for the sign
            expect(line().style.left).toBe('201px');
            place(bar(), 118, 4, 349, 32);
            await send(10, 40, 35);
            expect(line().style.top).toBe('calc(100% + 1px)');
        });

        test('with a part of the bar it is placed by missing: under the bar, whichever it is, and no throw', async () => {
            for (const folded of [true, false]) {
                for (const part of ['toggle', 'button', 'status']) {
                    build({ folded, mapTop: folded ? 36 : 83 });
                    bar().querySelector(`[class$="-${part}"]`).remove();
                    await send(10, 40, 35);
                    expect(line().style.top, `${part}, folded ${folded}`).toBe('calc(100% + 1px)');
                }
            }
        });

        test('open with the map close under it: the strip of the progress bar, down to the map', async () => {
            build({ folded: false, mapTop: 83 });
            await send(10, 40, 35);
            expect(line().style.bottom).toBe('-3px');
            expect(line().style.height).toBe('15px');
            expect(line().style.top).toBe('');
        });

        test('moves when the bar is folded or its Calc button shows, with no message from the game', async () => {
            build({ folded: false, mapTop: 36, calcHidden: true });
            await send(10, 40, 35);
            expect(line().style.bottom).toBe('-3px');
            bar().lastElementChild.previousElementSibling.style.display = 'none';
            await vi.waitFor(() => expect(line().style.left).toBe('101px'));
            bar().querySelector('[class$="-button"]').style.visibility = '';
            await vi.waitFor(() => expect(line().style.left).toBe('201px'));
        });

        test('opened, it hangs from the bar as wide as the bar', async () => {
            build({ folded: true, mapTop: 36 });
            await send(10, 40, 35);
            line().click();
            expect([line().style.top, line().style.left, line().style.right]).toEqual(['100%', '0px', '0px']);
            expect(line().style.whiteSpace).toBe('pre-line');
        });
    });

    test('says as much as fits where it is, on a phone too, and all of it on a tap', async () => {
        let room = 0;
        const wide = vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function () {
            return this.textContent.length;
        });
        const has = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => room);
        for (const mobile of [false, true]) {
            game.mobile = mobile;
            for (const [fits, says] of [
                [40, '⚠ Rush to 10 now, back to 3 next run'],
                [12, '⚠ Torches'],
                [2, '⚠'],
            ]) {
                room = fits;
                await send(10, 40, 35);
                expect(line().textContent).toBe(says);
                expect(line().title).toContain('Clearing Floor 10');
                line().click();
                expect(line().textContent).toContain('Clearing Floor 10');
                line().click();
            }
        }
        wide.mockRestore();
        has.mockRestore();
    });

    test('is off with its setting, live, while the notification stays on', async () => {
        await send(10, 40, 35);
        game.settings[LINE_SETTING] = false;
        game.settingHandlers[LINE_SETTING](false);
        expect(line()).toBeNull();
        expect(warning.isInitialized).toBe(true);
    });

    test('a run joined midway is judged from its first message', async () => {
        warning.disable();
        game.characterData.labyrinth = message(10, 40, 35).labyrinth;
        warning.initialize();
        await settle();
        expect(line()).not.toBeNull();
    });

    test('rooms over the skip levels are not counted, also when every room of the kind is skipped', async () => {
        game.skipLevels = { '/monsters/dryad': 204 };
        await send(10, 40, 35);
        expect(line()).toBeNull();
        game.skipLevels = {};
        game.thresholds = { '/monsters/dryad': -999 };
        await send(10, 40, 35);
        expect(line()).toBeNull();
        // Set, with the character's level not known: too few rooms rather than too many
        game.thresholds = { '/monsters/dryad': 15 };
        await send(10, 40, 35);
        expect(line()).toBeNull();
        // A saved 0 is a skip level too
        game.thresholds = { '/monsters/dryad': 0 };
        await send(10, 40, 35);
        expect(line()).toBeNull();
        // A threshold that was never set skips nothing
        game.thresholds = {};
        await send(10, 40, 35);
        expect(line()).not.toBeNull();
    });
});

test('a skill room is not counted when its saved skip threshold of 0 leaves no room of the skill', async () => {
    const brewing = { roomType: '/labyrinth_room_types/skilling', skillHrid: '/skills/brewing', recommendedLevel: 205 };
    const roomData = message(10, 40, 35).labyrinth.roomData.map((row) =>
        row.map((cell) => (cell.isCleared ? cell : { ...brewing }))
    );
    await send(10, 40, 35, { roomData });
    expect(line()).not.toBeNull();
    game.thresholds = { '/skills/brewing': 0 };
    await send(10, 40, 35, { roomData });
    expect(line()).toBeNull();
});

test('every message the game sends during a run can be judged as it is', () => {
    const seen = [];
    for (const name of LABYRINTH_UPDATED_NAMES) {
        const sent = buildLabyrinthUpdated(name);
        if (!sent.labyrinth?.isActive) continue;
        const left = entriesLeft(sent.labyrinth.roomData, () => false, 0);
        expect(left?.all, name).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(sent.labyrinth.torchCount), name).toBe(true);
        expect(labyrinthRunStamp(sent.labyrinth.startedAt), name).toMatch(/^\d+$/);
        seen.push(name);
    }
    expect(seen.length).toBeGreaterThan(1);
});

test('shrouds held do not quiet it, also when the game may use them by itself', async () => {
    game.characterData.characterSetting.labyrinthShroudAutoUse = 'when_stuck';
    await send(10, 40, 35, { shroudCount: 35 });
    expect(line()).not.toBeNull();
});

test('a finished run sent again without `isActive`, its grid and restocked supplies on it, says nothing', async () => {
    const again = message(10, 40, 35);
    delete again.labyrinth.isActive;
    game.wsHandlers.labyrinth_updated(again, {});
    await settle();
    expect(line()).toBeNull();
    expect(game.notified).toEqual([]);
});

test('the setting names what it needs: the ledger as its parent, the bar and the ledger in its help', () => {
    const all = Object.assign({}, ...Object.values(settingsGroups).map((group) => group.settings));
    expect(all[LINE_SETTING].requires).toBe('labyrinthRunLedger');
    expect(all[LINE_SETTING].help).toMatch(/clear rate calculator/);
    expect(all[LINE_SETTING].help).toMatch(/run ledger/);
});

describe('when it cannot know, it says nothing', () => {
    const quiet = async () => {
        await send(10, 40, 35);
        expect(line()).toBeNull();
        expect(game.notified).toEqual([]);
    };

    test('with automation off', async () => {
        game.characterData.characterSetting = { labyrinthFullAutoFloor: 0, labyrinthRushForExitFloor: 0 };
        await quiet();
    });
    test('with one past run', async () => {
        game.ledger = { ok: true, value: [pastRun(18)] };
        await quiet();
    });
    test('with the run ledger off', async () => {
        game.settings.labyrinthRunLedger = false;
        await quiet();
    });
    test('with a torch the game data does not have, or no count', async () => {
        await send(10, 40, 35, { torchItemHrid: '/items/unheard_of_torch' });
        expect(line()).toBeNull();
        await send(10, null, 35);
        expect(line()).toBeNull();
    });
    test('with a ledger that could not be read, which is then asked again', async () => {
        game.ledger = { ok: false, value: null };
        await quiet();
        game.ledger = { ok: true, value: [pastRun(18), pastRun(16)] };
        await send(10, 39, 34);
        expect(line()).not.toBeNull();
    });
});

describe('the notification', () => {
    test('is sent once a floor, whatever the messages after it say', async () => {
        await send(10, 40, 35);
        await send(10, 39, 34);
        await send(10, 38, 33);
        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toContain(
            'Stop clearing and head for the exit: set "Rush for exit up to floor" to 10, and back to 3 before the next run.'
        );
        expect(game.notified[0].key).toMatch(/^labyrinth-torches:/);
        expect(game.notified[0].options.setting).toBe(NOTICE_SETTING);
    });

    test('works with no labyrinth bar on the page', async () => {
        document.body.innerHTML = '';
        await send(10, 40, 35);
        expect(game.notified).toHaveLength(1);
    });

    test('is not sent again after a reload in the same state, and is for the next run', async () => {
        await send(10, 40, 35);
        await reload();
        await send(10, 39, 34);
        expect(line()).not.toBeNull();
        expect(game.notified).toHaveLength(1);
        await send(10, 40, 35, { startedAt: '2026-06-22T00:00:00.000Z' });
        expect(game.notified).toHaveLength(2);
    });

    test('at most two a run: one ahead of time, one when it is time', async () => {
        await send(8, 165, 60);
        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toContain('On Floor 10, at about 40 torches');
        // Still ahead a floor later: said already
        await send(9, 115, 60);
        expect(game.notified).toHaveLength(1);
        // On the floor to stop on, only when it is time
        await send(10, 65, 55);
        expect(line().textContent).toContain('On Floor 10, at about 40 torches');
        expect(game.notified).toHaveLength(1);
        await send(10, 40, 35);
        expect(game.notified).toHaveLength(2);
        expect(game.store.get('labyrinthTorchTold_char-1')).toEqual({
            run: labyrinthRunStamp(RUN),
            told: ['8|later', '10|now'],
        });
    });

    test('told ahead on a floor, it is still told on that floor when it is time', async () => {
        await send(9, 115, 60);
        expect(game.notified).toHaveLength(1);
        expect(game.notified[0].message).toContain('On Floor 10, at about 40 torches');
        // Ran far worse than expected: now even this floor cannot be finished
        await send(9, 50, 55);
        expect(game.notified).toHaveLength(2);
        expect(game.notified[1].message).toContain('Stop clearing and head for the exit');
        await send(10, 40, 35);
        expect(game.notified).toHaveLength(2);
    });

    test('a third floor of the same run gets none', async () => {
        game.store.set('labyrinthTorchTold_char-1', { run: labyrinthRunStamp(RUN), told: ['8|now', '9|now'] });
        await send(10, 40, 35);
        expect(line()).not.toBeNull();
        expect(game.notified).toEqual([]);
    });

    test('one that reached no channel is sent with the next message', async () => {
        game.fired = false;
        await send(10, 40, 35);
        game.fired = true;
        await send(10, 39, 34);
        await send(10, 38, 33);
        expect(game.notified).toHaveLength(2);
    });

    test('a store that could not answer sends nothing, and is asked again', async () => {
        game.updateFails = true;
        await send(10, 40, 35);
        expect(game.notified).toEqual([]);
        game.updateFails = false;
        await send(10, 39, 34);
        expect(game.notified).toHaveLength(1);
    });

    test('is quiet when off, while the line still shows', async () => {
        game.settings[NOTICE_SETTING] = false;
        await send(10, 40, 35);
        expect(line()).not.toBeNull();
        expect(game.notified).toEqual([]);
        expect(game.store.size).toBe(0);
    });

    test('a character switch while the store is asked sends nothing and leaves nothing up', async () => {
        game.wsHandlers.labyrinth_updated(message(10, 95, 60), {});
        await settle();
        game.wsHandlers.labyrinth_updated(message(10, 40, 35), {});
        game.dmHandlers.character_switching({});
        game.characterId = 'char-2';
        await settle();
        expect(game.notified).toEqual([]);
        expect(line()).toBeNull();
        expect(warning.isInitialized).toBe(false);
        expect(Object.keys(game.wsHandlers)).toEqual([]);
    });
});
