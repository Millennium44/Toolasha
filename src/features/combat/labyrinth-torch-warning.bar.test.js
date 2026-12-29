/** @vitest-environment happy-dom */
/**
 * The torch warning on the labyrinth bar as `labyrinth-clear-rate.js` really builds it. The line is placed by parts of
 * that bar; renamed or moved there, it would be misplaced with every test on a hand-built bar still green.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import labyrinthClearRate from './labyrinth-clear-rate.js';
import warning, { LINE_CLASS } from './labyrinth-torch-warning.js';

const BAR = '.mwi-labyrinth-tile-controls';
const bar = () => document.querySelector(BAR);
const line = () => bar().querySelector(`.${LINE_CLASS}`);
const part = (name) => bar().querySelector(`${BAR}-${name}`);
const place = (el, left, top, right, bottom) => {
    el.getBoundingClientRect = () => ({ left, top, right, bottom, width: right - left, height: bottom - top });
};
let autoCalc;

beforeEach(() => {
    autoCalc = false;
    vi.spyOn(config, 'getSetting').mockImplementation((key) =>
        key === 'labyrinthAutoCalcTiles' ? autoCalc : key === 'labyrinthTorchWarning'
    );
    document.body.innerHTML =
        '<div class="LabyrinthPanel_labyrinthPanel__x"><div class="LabyrinthPanel_activeRun__x">' +
        '<div class="LabyrinthPanel_chargeDisplay__x"><div class="LabyrinthPanel_chargeLeft__x">' +
        '<div class="LabyrinthPanel_chargeCount__x"><span>12 / 14 Entries</span></div>' +
        '<div class="LabyrinthPanel_chargeCount__x"><span>Max Path: 20</span></div></div>' +
        '<div class="LabyrinthPanel_chargeTimer__x">Next Entry: 3h</div></div>' +
        '<div class="LabyrinthPanel_gridContainer__x"><div class="LabyrinthPanel_roomGrid__x">' +
        `${'<div class="LabyrinthPanel_roomCell__x"></div>'.repeat(64)}</div></div></div></div>`;
    labyrinthClearRate.roomData = Array.from({ length: 8 }, () => Array(8).fill(null));
    labyrinthClearRate._tileControlsCollapsed = true;
    labyrinthClearRate.injectTileControls();
});

afterEach(() => {
    warning.following = '';
    warning.warning = null;
    warning.draw();
    labyrinthClearRate._detachTileControlsLayout?.();
    labyrinthClearRate._detachTileControlsLayout = null;
    labyrinthClearRate.roomData = null;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
});

/** The warning up, with the map close under a bar whose toggle ends at 95px and Calc button at 195px */
const warn = () => {
    place(bar(), 0, 0, 600, 28);
    place(part('toggle'), 7, 4, 95, 24);
    place(part('button'), 99, 4, 195, 24);
    place(document.querySelector('[class*="roomGrid"]'), 100, 32, 450, 380);
    warning.following = 'run|10';
    warning.warning = { words: { text: 'whole', short: 'short', how: 'how' } };
    warning.draw();
};

describe('the bar the clear rate calculator builds', () => {
    test('has every part the line is placed by, under the names it looks for', () => {
        for (const name of ['toggle', 'button', 'status']) expect(part(name), name).not.toBeNull();
        expect(typeof labyrinthClearRate._syncBoardLift).toBe('function');
    });

    test('folds and unfolds the element around its summary line, and the line follows', async () => {
        const body = part('status').parentElement;
        expect(body).not.toBe(bar());
        expect(body.style.display).toBe('none');
        warn();
        expect(line().style.left).toBe('201px');
        part('toggle').click();
        expect(body.style.display).not.toBe('none');
        await vi.waitFor(() => expect(line().style.bottom).toBe('-3px'));
        part('toggle').click();
        expect(body.style.display).toBe('none');
        await vi.waitFor(() => expect(line().style.left).toBe('201px'));
    });

    test('hides its Calc button with `visibility`, which frees that room for the line', async () => {
        warn();
        expect(line().style.left).toBe('201px');
        autoCalc = true;
        labyrinthClearRate.syncTileCalcButton();
        expect(part('button').style.visibility).toBe('hidden');
        await vi.waitFor(() => expect(line().style.left).toBe('101px'));
    });

    test('a change of size is drawn in the next frame, and not once the line is gone', () => {
        const watchers = [];
        const frames = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                constructor(tell) {
                    watchers.push(tell);
                }
                observe() {}
                disconnect() {}
            }
        );
        vi.stubGlobal('requestAnimationFrame', (run) => frames.push(run));
        try {
            warn();
            const draw = vi.spyOn(warning, 'draw');
            watchers.at(-1)();
            expect(draw).not.toHaveBeenCalled();
            frames.shift()();
            expect(draw).toHaveBeenCalledTimes(1);
            watchers.at(-1)();
            warning.following = '';
            warning.warning = null;
            warning.draw();
            expect(line()).toBeNull();
            draw.mockClear();
            frames.shift()();
            expect(draw).not.toHaveBeenCalled();
        } finally {
            vi.unstubAllGlobals();
        }
    });
});

test('the calculator tells a saved skip threshold of 0 from none, by the names the warning asks with', () => {
    const before = dataManager.characterData;
    const isSet = (hrid) => labyrinthClearRate._hasSkipSetting(labyrinthClearRate._combatSkipKey(hrid));
    try {
        dataManager.characterData = { characterSetting: { labyrinthSkipBrewing: 0, labyrinthSkipGiantScorpion: 0 } };
        expect(labyrinthClearRate.getTargetRoomLevel('/skills/brewing')).toBe(0);
        expect(labyrinthClearRate.hasSkillSkipSetting('/skills/brewing')).toBe(true);
        expect(isSet('/monsters/giant_scorpion')).toBe(true);
        dataManager.characterData = { characterSetting: {} };
        expect(labyrinthClearRate.getTargetRoomLevel('/skills/brewing')).toBe(0);
        expect(labyrinthClearRate.hasSkillSkipSetting('/skills/brewing')).toBe(false);
        expect(isSet('/monsters/giant_scorpion')).toBe(false);
    } finally {
        dataManager.characterData = before;
    }
});
