/**
 * Scenes for src/features/guild panels.
 *
 * Not drawn here: guild-trial-input-capture, which opens only from a button the script puts on the game's own guild
 * trials page. The ability checker is drawn without a roster, which is fed to it by that same page.
 */
import {
    buildEndGuildBattle,
    buildGuildBattleUpdated,
    buildNewGuildBattle,
} from '../../../src/__fixtures__/wire/guild-trial.js';
import { CHARACTER_ID, NAMES } from '../data/scene.js';
import { command, defineScene, feed, sizedScenes, SIZES } from './helpers-b.js';
import { hitFor, playerName } from './combat-feed.js';

const guildName = (size) => (size === 'long' ? NAMES.longGuild : NAMES.guild);
const each = (fn, sizes = SIZES) => Object.fromEntries(sizes.map((size) => [size, fn(size)]));

/** A combat trial: the first seats are this lab's members, each casts in turn and the first monster loses health */
function trialFight(size) {
    const opening = buildNewGuildBattle();
    opening.players = opening.players.slice(0, 4);
    opening.players.forEach((player, seat) => {
        const name = playerName(size, seat);
        player.name = name;
        player.character = { ...player.character, id: CHARACTER_ID + seat, name };
    });
    const health = hitFor(size) * 1000;
    for (const monster of opening.monsters) monster.currentHitpoints = monster.maxHitpoints = health;
    const messages = [opening, buildGuildBattleUpdated('opening')];
    const late = buildGuildBattleUpdated('late');
    const caster = Object.values(late.pMap)[0];
    const hit = Object.values(late.mMap)[0];
    let damage = 0;
    for (let tick = 0; tick < 16; tick++) {
        const seat = tick % 4;
        const pMap = { [seat]: { ...caster, atkCounter: 100 + tick } };
        damage += hitFor(size) * (seat + 1);
        const mMap = { 0: { ...hit, cHP: Math.max(0, health - damage), mHP: health, dmgCounter: tick + 1 } };
        messages.push({ ...late, tier: 1, pMap, mMap });
    }
    return [...messages, buildEndGuildBattle()];
}

const ROSTER = '#toolasha-guildRoster-panel';
const roster = sizedScenes(
    { folder: 'guild', name: 'roster', panels: ['guild/guild-roster-view.js'] },
    each((size) => ({
        drive: command('Guild Roster'),
        expect:
            size === 'empty'
                ? { root: ROSTER, min: 20, match: ['[Nn]o guild|[Nn]ot in a guild'] }
                : {
                      root: ROSTER,
                      min: 200,
                      has: [guildName(size), 'Level'],
                      ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?T'] } : {}),
                  },
    }))
);

const LEDGER = '#toolasha-guildTrialLedger-panel';
const ledger = sizedScenes(
    { folder: 'guild', name: 'trial-ledger', panels: ['guild/guild-trial-ledger-view.js'] },
    each(
        (size) => ({
            drive: command('Trial Ledger'),
            expect:
                size === 'empty'
                    ? { root: LEDGER, min: 20, match: ['[Nn]o cycles|[Nn]o guild'] }
                    : { root: LEDGER, min: 200, has: [guildName(size), playerName(size, 0)] },
        }),
        ['empty', 'normal', 'long']
    )
);

const BOARD = '.mwi-trial-scoreboard';
const scoreboard = sizedScenes(
    { folder: 'guild', name: 'trial-damage', panels: ['guild/guild-trial-scoreboard.js'] },
    each((size) => ({
        drive: async (handle) => {
            if (size !== 'empty') await feed(handle, trialFight(size), 500);
            await command('Trial Damage')(handle);
        },
        expect:
            size === 'empty'
                ? { root: BOARD, min: 40, has: ['party dps 0'] }
                : {
                      root: BOARD,
                      min: 100,
                      has: [playerName(size, 1), playerName(size, 0)],
                      ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?[TB]\\b'] } : {}),
                  },
    }))
);

const ABILITIES = '#toolasha-guildTrialAbilities-panel';
const abilities = defineScene({
    folder: 'guild',
    name: 'trial-abilities',
    size: 'empty',
    panels: ['guild/guild-trial-abilities-ui.js'],
    drive: command('Trial Abilities'),
    expect: { root: ABILITIES, min: 200, has: ['No trial roster yet'] },
});

const SHRINE = '.mwi-shrine-planner-popout';
const shrine = sizedScenes(
    { folder: 'guild', name: 'shrine-popout', panels: ['guild/guild-shrine-popout.js'] },
    each(
        (size) => ({
            drive: command('Shrine Upgrade Planner'),
            expect:
                size === 'empty'
                    ? { root: SHRINE, min: 300, has: ['Shrine Upgrade Planner'], match: ['Guild Token: 0'] }
                    : { root: SHRINE, min: 300, has: ['Suggested Next Buys', 'Guild Token'] },
        }),
        ['empty', 'normal']
    )
);

export default [...roster, ...ledger, ...scoreboard, abilities, ...shrine];
