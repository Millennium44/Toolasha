/** @vitest-environment happy-dom */

/**
 * What one read of the trials panel costs.
 *
 * The scrape runs every five-second sample and on every guild message, over every element of the panel that has
 * text of its own, and each parser used to compile its pattern afresh per call. These pin that a repeat read
 * compiles nothing new, while still reading every figure the first read did.
 */

import { describe, test, expect, afterEach } from 'vitest';

import { parseAmount, parseBarReadings, parsePoints, parseSignups, readTrialTiles } from './guild-trials-scrape.js';
import { _resetGameNumberSeparators } from '../../utils/number-parser.js';

/**
 * Count the patterns compiled while `run` runs. Regex literals are compiled once at parse time and never reach
 * the constructor, so what this counts is the `new RegExp` calls.
 * @param {Function} run - What to measure
 * @returns {{result: *, compiled: number}}
 */
function countCompiled(run) {
    const Original = globalThis.RegExp;
    let compiled = 0;
    globalThis.RegExp = new Proxy(Original, {
        construct(target, args) {
            compiled += 1;
            return Reflect.construct(target, args);
        },
        apply(target, thisArg, args) {
            compiled += 1;
            return Reflect.apply(target, thisArg, args);
        },
    });
    try {
        return { result: run(), compiled };
    } finally {
        globalThis.RegExp = Original;
    }
}

/**
 * A Trials tab of several cards, with a points line, a sign-up count and a bar on each.
 * @returns {Element} The trials content element
 */
function buildTab() {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    root.className = 'GuildPanel_trialsContent__a';
    for (const [index, name] of ['Trial Chameleon', 'Trial Badger', 'Trial Alchemy', 'Trial Cooking'].entries()) {
        const tile = document.createElement('div');
        tile.className = 'GuildPanel_tile__c';
        tile.innerHTML =
            `<div class="GuildPanel_tileName__d">${name}</div>` +
            `<div class="GuildPanel_tileSummary__e">Lv.${140 + index * 10}</div>` +
            `<div class="Card_points__p">${1200 + index} pts</div>` +
            `<div class="Card_signups__s">${index + 1}/28 signed up</div>` +
            `<div class="ProgressBar_text__f">${30857 + index} / 618,000</div>`;
        root.appendChild(tile);
    }
    document.body.appendChild(root);
    return root;
}

describe('a repeat read of the trials panel', () => {
    afterEach(() => {
        localStorage.removeItem('i18nextLng');
        _resetGameNumberSeparators();
        document.body.innerHTML = '';
    });

    test('compiles no pattern the first read already compiled, and reads the same cards', () => {
        const root = buildTab();
        const first = readTrialTiles(root);
        const { result: second, compiled } = countCompiled(() => readTrialTiles(root));
        expect(compiled).toBe(0);
        expect(second.map(({ element: _element, ...tile }) => tile)).toEqual(
            first.map(({ element: _element, ...tile }) => tile)
        );
        expect(second).toHaveLength(4);
        expect(second[1]).toMatchObject({ name: 'Trial Badger', points: 1201, signups: { signed: 2, total: 28 } });
        expect(second[1].readings[0]).toMatchObject({ current: 30858, max: 618000 });
    });

    test('each parser reuses its pattern, and a global one starts from the beginning every call', () => {
        parseBarReadings('1,000 / 2,000');
        parseAmount('618K');
        parsePoints('600 pts');
        parseSignups('3/28 signed up');
        const { result, compiled } = countCompiled(() => [
            parseBarReadings('1,000 / 2,000 and 3,000 / 4,000'),
            parseBarReadings('5,000 / 6,000'),
            parseAmount('1.2M'),
            parsePoints('840 pts'),
            parseSignups('5/28 signed up'),
        ]);
        expect(compiled).toBe(0);
        expect(result).toEqual([
            [
                { current: 1000, max: 2000 },
                { current: 3000, max: 4000 },
            ],
            [{ current: 5000, max: 6000 }],
            1200000,
            840,
            { signed: 5, total: 28 },
        ]);
    });

    test('a language switch is read with the new language’s pattern', () => {
        localStorage.setItem('i18nextLng', 'en-US');
        _resetGameNumberSeparators();
        expect(parseBarReadings('1,500 / 2,000')).toEqual([{ current: 1500, max: 2000 }]);
        localStorage.setItem('i18nextLng', 'de-DE');
        expect(parseBarReadings('1.500 / 2.000')).toEqual([{ current: 1500, max: 2000 }]);
        expect(parseAmount('1,5M')).toBe(1500000);
    });
});
