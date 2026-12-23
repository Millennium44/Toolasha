/** @vitest-environment happy-dom
 *
 * Recorded fights, replayed through Combat Text and the damage tracker side by side: a number drawn over a
 * monster is the hit the damage panel counts, with the same owner, critical style and misses.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import echo from '../../utils/__fixtures__/combat-echo.json';
import five from '../../utils/__fixtures__/combat-five.json';
import party from '../../utils/__fixtures__/combat-party.json';
import partyEcho from '../../utils/__fixtures__/combat-party-echo.json';
import partyParry from '../../utils/__fixtures__/combat-party-parry.json';
import partyReflect from '../../utils/__fixtures__/combat-party-reflect.json';
import spikeShell from '../../utils/__fixtures__/combat-spike-shell-recast.json';

const listeners = vi.hoisted(() => ({}));
const seen = vi.hoisted(() => ({ events: [] }));

vi.mock('../../core/data-manager.js', () => ({ default: { getInitClientData: () => ({ abilityDetailMap: {} }) } }));
vi.mock('../../utils/simple-panel.js', () => ({ createPanel: () => ({ toggle: () => {} }) }));
vi.mock('../../utils/overlay-rows.js', () => ({ registerRow: () => {} }));
vi.mock('../../core/profile-manager.js', () => ({ sharedClassEvidenceFor: () => null }));
vi.mock('../../core/config.js', () => ({
    default: {
        getSetting: (key) => key === 'combatText_scrolling',
        onSettingChange: () => () => {},
    },
}));
vi.mock('../../core/websocket.js', () => ({
    default: { on: (type, handler) => (listeners[type] ||= []).push(handler), off: () => {} },
}));
vi.mock('../../core/dom-observer.js', () => ({ default: { onClass: () => () => {} } }));
vi.mock('../combat-stats/combat-stats-data-collector.js', () => ({ default: { getLatestData: () => null } }));
vi.mock('../../utils/damage-attribution.js', async (importOriginal) => {
    const original = await importOriginal();
    return { ...original, attributeTick: (...args) => (seen.events = original.attributeTick(...args)) };
});

const { default: combatText, combatLog, clearCombatLog } = await import('./combat-text.js');
const { default: tracker } = await import('../combat/damage-tracker.js');

const START = Date.parse('2026-09-12T00:00:00Z');

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    for (const type of Object.keys(listeners)) delete listeners[type];
    combatText.initialize();
    // Second, so its reading of the tick is the one left in `seen`
    tracker.initialize();
});

afterEach(() => {
    combatText.cleanup();
    tracker.cleanup();
    vi.useRealTimers();
});

/** @returns {string[]} Hits as `owner>monster amount`, with a mark for a crit and a miss */
const written = (hits) =>
    hits.map(
        ([owner, monster, hit]) =>
            `${owner}>${monster} ${hit.amount.toFixed(1)}${hit.isCrit ? ' crit' : ''}${hit.isMiss ? ' miss' : ''}`
    );

describe('a recorded fight shows the hits the damage tracker counts', () => {
    test.each([
        ['combat-echo', echo],
        ['combat-five', five],
        ['combat-party', party],
        ['combat-party-echo', partyEcho],
        ['combat-party-parry', partyParry],
        ['combat-party-reflect', partyReflect],
        ['combat-spike-shell-recast', spikeShell],
    ])('%s', (_name, recording) => {
        const shown = [];
        const counted = [];
        for (const [index, { at, type, payload }] of recording.ticks.entries()) {
            // A trimmed recording states no time for its `new_battle`: it opens on the tick after it
            const time = at ?? recording.ticks.slice(index).find((later) => later.at !== undefined)?.at;
            // A recording's times are since it started, or since the epoch
            vi.setSystemTime(time > START ? time : START + (time || 0));
            clearCombatLog();
            seen.events = [];
            for (const handler of listeners[type] || []) handler(payload);
            const hits = combatLog().filter((entry) => entry.side === 'enemy');
            shown.push(written(hits.map((hit) => [hit.attacker, hit.id, hit])).sort());
            const events = seen.events.filter((event) => !event.isKill);
            counted.push(written(events.map((hit) => [hit.playerIndex, hit.monsterIndex, hit])).sort());
        }
        expect(counted.flat().length).toBeGreaterThan(20);
        expect(shown).toEqual(counted);
    });
});
