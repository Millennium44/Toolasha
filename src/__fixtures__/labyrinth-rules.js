/**
 * Game data on either side of the Constellation patch, cut down to what tells the rules apart. The field names are
 * the game's own, and so are the version and time of `before`, the live data of 2026-11-28. `after` puts the test
 * server's `gameVersion` of 2026-12-23 beside a made-up time: the patched live data was not captured.
 */

import { countingRules, labyrinthRulesNow, rulesStamp } from '../features/combat/labyrinth-rules.js';

const monster = (maxHitpoints) => ({
    hrid: '/monsters/cyclops',
    name: 'Cyclops',
    isLabyrinthMonster: true,
    combatDetails: { maxHitpoints, combatStats: { attackInterval: 3_000_000_000, stabAccuracy: 0.1 } },
    abilities: [{ abilityHrid: '/abilities/smack', level: 40, minDifficultyTier: 0 }],
});

const data = (over) => ({
    combatMonsterDetailMap: { '/monsters/cyclops': monster(1400) },
    abilityDetailMap: {
        '/abilities/smack': { name: 'Smack', manaCost: 12, abilityEffects: [{ damageRatio: 0.6 }] },
        '/abilities/puncture': { name: 'Puncture', manaCost: 40, abilityEffects: [{ damageRatio: 0.9 }] },
    },
    itemDetailMap: {
        '/items/gobo_stabber': { name: 'Gobo Stabber', equipmentDetail: { combatStats: { stabAccuracy: 0.05 } } },
    },
    ...over,
});

export const beforePatchData = () =>
    data({
        gameVersion: 'v1.20260927.0',
        versionTimestamp: '2026-11-28T19:47:26Z',
        actionDetailMap: { '/actions/combat/fly': {} },
    });

export const afterPatchData = (over) =>
    data({
        gameVersion: 'v1.20261223.0',
        versionTimestamp: '2026-12-23T11:21:12.287026858Z',
        actionDetailMap: { '/actions/combat/fly': {}, '/actions/combat/constellation_temple': {} },
        ...over,
    });

/** The stamp a fight gets under this data */
export const stampFor = (clientData, fight) => rulesStamp(labyrinthRulesNow(clientData), fight);

/** The same outcome record with every count also filed under the rules of this data */
export const countedUnder = (clientData, totals) => {
    const rules = countingRules(labyrinthRulesNow(clientData));
    return Object.fromEntries(
        Object.entries(totals).map(([key, bucket]) => [
            key,
            { ...bucket, byRules: { [rules.keyFor(bucket.subjectHrid)]: { ...bucket } } },
        ])
    );
};
