/** @vitest-environment happy-dom
 *
 * A recorded five-player fight replayed through the real trackers with the
 * meters kept from tick to tick, as they are in the game, against meters built
 * from nothing for every tick. The kept ones write only what changed, and must
 * say exactly the same.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import five from '../../utils/__fixtures__/combat-five.json';

const listeners = vi.hoisted(() => ({}));
const reads = vi.hoisted(() => ({ count: 0 }));

vi.mock('../../core/config.js', () => ({ default: { getSetting: () => true, getSettingValue: () => 'above' } }));
vi.mock('../../core/data-manager.js', () => ({
    default: { getInitClientData: () => ({ abilityDetailMap: {}, itemDetailMap: {} }) },
}));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/websocket.js', () => ({
    default: {
        on: (type, handler) => (listeners[type] ||= []).push(handler),
        off: (type, handler) => (listeners[type] = (listeners[type] || []).filter((entry) => entry !== handler)),
    },
}));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLatestData: () => null } }));
vi.mock('./damage-tracker.js', async (importOriginal) => {
    const original = await importOriginal();
    return {
        ...original,
        damageBreakdown: () => {
            reads.count += 1;
            return original.damageBreakdown();
        },
    };
});

const { default: domObserver } = await import('../../core/dom-observer.js');
const { default: damageTracker } = await import('./damage-tracker.js');
const { default: takenTracker } = await import('./damage-taken-tracker.js');
const { _instance: instance, default: portraitDps } = await import('./portrait-dps.js');

const START = Date.parse('2026-12-23T00:00:00Z');
const METER = '[data-toolasha-portrait-dps]';

/** @param {string} className @param {Element} parent @param {string} [text] @returns {HTMLElement} */
const add = (className, parent, text = '') => {
    const element = document.createElement('div');
    element.className = className;
    element.textContent = text;
    parent.appendChild(element);
    return element;
};

const areaOf = (kind) => document.querySelector(`[class*="BattlePanel_${kind}Area"]`);

/** When the last message came; this recording gives its `new_battle`s no time of their own */
let clock = 0;

/** Send one recorded message to everything listening, on the recording's clock */
const send = (tick) => {
    clock = tick.at ?? clock;
    vi.setSystemTime(START + clock);
    for (const handler of [...(listeners[tick.type] || [])]) handler(tick.payload);
    if (tick.type !== 'new_battle') return;
    for (const [kind, units] of [
        ['players', tick.payload.players],
        ['monsters', tick.payload.monsters],
    ]) {
        const area = areaOf(kind);
        area.replaceChildren();
        for (const unit of Object.values(units)) {
            add('CombatUnit_name__1', add('CombatUnit_combatUnit__1', area), unit.name || unit.character?.name);
        }
    }
};

const markup = () => [...document.querySelectorAll(METER)].map((meter) => meter.outerHTML);

beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    vi.setSystemTime(START);
    document.body.innerHTML = '';
    const panel = add('BattlePanel_battlePanel__1', document.body);
    add('BattlePanel_playersArea__1', panel);
    add('BattlePanel_monstersArea__1', panel);
    domObserver.start();
    damageTracker.initialize();
    takenTracker.initialize();
    portraitDps.initialize();
});

afterEach(() => {
    portraitDps.cleanup();
    takenTracker.cleanup();
    damageTracker.cleanup();
    vi.useRealTimers();
});

describe('meters kept across a recorded fight', () => {
    test('say on every tick what meters built from nothing say', () => {
        let compared = 0;
        five.ticks.forEach((tick, index) => {
            send(tick);
            instance._draw();
            if (index % 5) return;

            // The kept meters step aside for fresh ones and then go back where they were
            const kept = [...document.querySelectorAll(METER)].map((meter) => ({ meter, spot: meter.nextSibling }));
            const units = kept.map(({ meter }) => meter.parentElement);
            const said = markup();
            for (const { meter } of kept) meter.remove();
            instance._draw();
            expect(markup()).toEqual(said);
            for (const meter of document.querySelectorAll(METER)) meter.remove();
            kept.forEach(({ meter, spot }, at) => units[at].insertBefore(meter, spot));
            compared += kept.length;
        });
        expect(compared).toBeGreaterThan(1000);
    }, 20_000);

    test('a changed figure rewrites its own text and replaces no node', () => {
        // Into the second fight (messages 177 to 383), once everybody has a row
        for (const tick of five.ticks.slice(0, 300)) send(tick);
        instance._draw();
        const meter = areaOf('players').querySelector(METER);
        const texts = [...meter.children].map((row) => row.firstChild);
        const before = meter.textContent;

        for (const tick of five.ticks.slice(300, 384)) {
            send(tick);
            instance._draw();
        }

        expect(meter.isConnected).toBe(true);
        expect(meter.textContent).not.toBe(before);
        expect([...meter.children].every((row, index) => row.firstChild === texts[index])).toBe(true);
    });

    test('a frame with no battle message since the last read does not read the tallies again', () => {
        for (const tick of five.ticks.slice(0, 100)) send(tick);
        instance._drawFrame();
        const after = reads.count;
        for (let frame = 0; frame < 20; frame++) instance._drawFrame();
        expect(reads.count).toBe(after);

        // A message brings one read, however many frames follow it
        const drawn = markup();
        for (const tick of five.ticks.slice(100, 130)) send(tick);
        for (let frame = 0; frame < 20; frame++) instance._drawFrame();
        expect(reads.count).toBe(after + 1);
        expect(markup()).not.toEqual(drawn);

        // A tile that lost its meter is drawn again without one
        document.querySelector(METER).remove();
        instance._drawFrame();
        expect(markup()).toHaveLength(drawn.length);
    });

    test('switching the feature off leaves no listener and no meter', () => {
        for (const tick of five.ticks.slice(0, 20)) send(tick);
        instance._draw();
        expect(markup().length).toBeGreaterThan(0);

        const counts = () =>
            ['battle_updated', 'new_battle', 'battle_unit_fetched', 'labyrinth_updated'].map(
                (type) => listeners[type].length
            );
        const on = counts();
        portraitDps.cleanup();
        expect(markup()).toEqual([]);
        expect(counts()).toEqual(on.map((count) => count - 1));
    });
});
