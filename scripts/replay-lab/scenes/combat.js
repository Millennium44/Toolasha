/**
 * Scenes for src/features/combat panels, fed with the game's own messages where the panel measures a fight.
 *
 * Not drawn here: labyrinth-room-distribution and labyrinth-clear-rate (both open from a labyrinth tile of the game
 * page, which the stand-in does not have). The fight measurements (stun, tick, wave gap, replay check) are drawn only
 * before anything is measured: a verdict needs many fights with real arrival times, and the scene's clock stands.
 */
import {
    buildLabyrinthNewBattle,
    buildLabyrinthRoomProgress,
    buildLabyrinthUpdated,
} from '../../../src/__fixtures__/wire/labyrinth.js';
import { command, feed, press, SCENE_NOW, sizedScenes, defineScene } from './helpers-b.js';
import { fight, newBattle, playerName } from './combat-feed.js';

/** The queue with a fight at its head: what the party's luck is measured against */
const fighting = (login) => ({
    ...login,
    characterActions: [{ ...login.characterActions[2], ordinal: 1, currentCount: 40 }],
});

const fed = (size, name) => async (handle) => {
    if (size !== 'empty') await feed(handle, fight(size));
    await command(name)(handle);
};

const DPS = '#toolasha-combatDpsPanel-panel';
const dps = sizedScenes(
    { folder: 'combat', name: 'dps-panel', panels: ['combat/combat-dps-panel.js'], settings: { combatDpsPanel: true } },
    Object.fromEntries(
        ['empty', 'normal', 'huge', 'long'].map((size) => [
            size,
            {
                drive: fed(size, 'Party damage'),
                expect:
                    size === 'empty'
                        ? { root: DPS, min: 100, has: ['party dps 0'] }
                        : {
                              root: DPS,
                              min: 100,
                              has: [playerName(size, 0), playerName(size, 1)],
                              ...(size === 'huge' ? { match: ['party dps \\d+\\.\\dT'] } : {}),
                          },
            },
        ])
    )
);

const MANA = '#toolasha-manaPanel-panel';
const mana = sizedScenes(
    { folder: 'combat', name: 'mana', panels: ['combat/mana-tracker.js'] },
    {
        empty: { drive: fed('empty', 'Mana'), expect: { root: MANA, min: 100, has: ['Nothing cast yet'] } },
        normal: {
            drive: fed('normal', 'Mana'),
            expect: { root: MANA, min: 200, has: ['Where it goes', 'Mystic Aura'] },
        },
    }
);

const LUCK = '#toolasha-partyLuck-panel';
/** The fight, with what each seat has looted so far */
const looted = (size) => {
    const messages = fight(size);
    for (const player of messages[0].players) {
        player.totalLootMap = {
            coin: { itemHrid: '/items/coin', count: size === 'huge' ? 1e13 : 123456 },
            cheese: { itemHrid: '/items/cheese', count: size === 'huge' ? 1e9 : 77 },
        };
    }
    return messages;
};
const luck = sizedScenes(
    { folder: 'combat', name: 'party-luck', panels: ['combat/party-luck-panel.js'] },
    Object.fromEntries(
        ['empty', 'normal', 'huge', 'long'].map((size) => [
            size,
            size === 'empty'
                ? {
                      drive: command('Party Luck'),
                      expect: { root: LUCK, min: 80, has: ['No run measured yet'] },
                  }
                : {
                      login: fighting,
                      drive: async (handle) => {
                          await feed(handle, looted(size));
                          await command('Party Luck')(handle);
                      },
                      expect: {
                          root: LUCK,
                          min: 300,
                          has: ['Verdict', playerName(size, 0)],
                          ...(size === 'huge' ? { match: ['\\d[TQ]\\b'] } : {}),
                      },
                  },
        ])
    )
);

const CHECK = '#toolasha-monster-stat-check';
const longestMonster = (gameData) =>
    Object.values(gameData.combatMonsterDetailMap).sort((a, b) => b.name.length - a.name.length)[0] ??
    gameData.combatMonsterDetailMap['/monsters/magnetic_golem'];

/** Opens on the game's answer to a press on a monster, so there is no empty state to draw */
const monster = ['normal', 'huge', 'long'].map((size) => {
    const scene = defineScene({
        folder: 'combat',
        name: 'monster-check',
        size,
        panels: ['combat/monster-stat-check-ui.js'],
        settings: { labyrinthMonsterStatCheck: true },
        expect: {
            root: CHECK,
            min: 300,
            has: [size === 'long' ? '__long__' : 'Magnetic Golem', 'Max HP'],
            ...(size === 'huge' ? { has: ['Magnetic Golem', 'Max HP'], match: ['\\d{3}(,\\d{3}){4}'] } : {}),
        },
        drive: async (handle, self) => {
            const battle = newBattle(size);
            const unit = battle.monsters[0];
            if (size === 'long') {
                const longest = longestMonster(self.gameData);
                Object.assign(unit, { hrid: longest.hrid, name: longest.name });
                self.expect.has[0] = longest.name;
            }
            await feed(handle, [battle, { type: 'battle_unit_fetched', unit }]);
        },
    });
    const inputs = scene.inputs;
    scene.inputs = (gameData) => ((scene.gameData = gameData), inputs(gameData));
    return scene;
});

const REPLAY = '#toolasha-replayCheck-panel';
const measures = [
    ['replay-check', 'combat-replay-check.js', 'Sim Accuracy', REPLAY, 'Nothing recorded yet', {}],
    [
        'stun',
        'stun-persistence-observer.js',
        'Stun Persistence',
        '#toolasha-stunPersistence-panel',
        'Nothing qualifying yet',
        { stunPersistenceWatch: true },
    ],
    [
        'tick',
        'tick-period-observer.js',
        'Tick Period',
        '#toolasha-tickPeriod-panel',
        'Nothing measured yet',
        { tickPeriodWatch: true },
    ],
    [
        'wave-gap',
        'wave-gap-observer.js',
        'Wave Gap',
        '#toolasha-waveGap-panel',
        'Nothing measured yet',
        { waveGapWatch: true },
    ],
].map(([name, file, title, root, message, settings]) =>
    defineScene({
        folder: 'combat',
        name,
        size: 'empty',
        panels: [`combat/${file}`],
        settings,
        drive: command(title),
        expect: { root, min: 100, has: [message] },
    })
);

const LOGS = '#mwi-lab-logs-panel';
const roomLogs = sizedScenes(
    { folder: 'combat', name: 'room-logs', panels: ['combat/labyrinth-room-logs.js'] },
    {
        empty: {
            drive: command('Labyrinth Room Logs'),
            expect: { root: LOGS, min: 50, has: ['No logs yet'] },
        },
        normal: {
            drive: async (handle) => {
                await feed(handle, [
                    buildLabyrinthUpdated('entry'),
                    buildLabyrinthNewBattle(),
                    buildLabyrinthRoomProgress('first'),
                    buildLabyrinthRoomProgress('last'),
                    buildLabyrinthUpdated('exit'),
                ]);
                await command('Labyrinth Room Logs')(handle);
            },
            expect: { root: LOGS, min: 80, has: ['Floor 1', 'Skilling'] },
        },
    }
);

/** The popup of scroll defaults has one state; its other one opens from a loadout of the game page */
const scroll = defineScene({
    folder: 'combat',
    name: 'scroll-simulator',
    size: 'normal',
    panels: ['combat/scroll-simulator-ui.js'],
    drive: command('Scroll Simulator'),
    expect: { root: '#toolasha-scroll-sim-popup', min: 200, has: ['Scroll of Efficiency', 'Scroll of Gourmet'] },
});

const TRACKER = '#mwi-dungeon-tracker';
const DUNGEON = 'Chimerical Den';
/** Recorded clears, in the store the tracker keeps them in */
const runsOf = (size) => () => {
    const team = [playerName(size, 0), playerName(size, 1), playerName(size, 3)];
    const count = size === 'huge' ? 999 : 12;
    const allRuns = Array.from({ length: count }, (_, i) => ({
        recordedBy: 900001,
        recordedByName: team[0],
        timestamp: new Date(SCENE_NOW - (i + 1) * 3_600_000).toISOString(),
        dungeonName: DUNGEON,
        dungeonHrid: '/actions/combat/chimerical_den',
        tier: 2,
        team,
        teamKey: team.join(','),
        duration: (size === 'huge' ? 999 * 86_400_000 : 600_000) + i * 1000,
        validated: true,
    }));
    return { unifiedRuns: { allRuns } };
};

/** Runs in the page: drags the panel by its top strip until half of it is past the left edge */
function dragHalfOff(root) {
    const panel = document.querySelector(root);
    const box = panel.getBoundingClientRect();
    const at = (type, x, y, on) =>
        on.dispatchEvent(
            new PointerEvent(type, { bubbles: true, pointerId: 1, clientX: x, clientY: y, button: 0, buttons: 1 })
        );
    at('pointerdown', box.left + 60, box.top + 8, panel.querySelector('#mwi-dt-header'));
    at('pointermove', 60 - box.width / 2, box.top + 8, document);
    at('pointerup', 60 - box.width / 2, box.top + 8, document);
    return Math.round(panel.getBoundingClientRect().left);
}

const tracker = ['empty', 'normal', 'huge', 'long'].map((size) =>
    defineScene({
        folder: 'combat',
        name: 'dungeon-tracker',
        size,
        panels: [
            'combat/dungeon-tracker-ui.js',
            'combat/dungeon-tracker-ui-state.js',
            ...(size === 'normal'
                ? ['combat/dungeon-tracker-ui-interactions.js', 'combat/dungeon-tracker-ui-chart.js']
                : []),
        ],
        records: size === 'empty' ? undefined : runsOf(size),
        drive: command('Dungeon Tracker'),
        expect:
            size === 'empty'
                ? { root: TRACKER, min: 100, has: ['Runs: 0'] }
                : {
                      root: TRACKER,
                      min: 100,
                      has: [`Runs: ${size === 'huge' ? 999 : 12}`, `Keys: ${playerName(size, 0)}`],
                      ...(size === 'huge' ? { match: ['999d|23976h|\\d{5,}:\\d\\d'] } : {}),
                  },
        steps:
            size !== 'normal'
                ? []
                : [
                      {
                          name: 'chart',
                          drive: (handle) =>
                              handle.run(() => document.querySelector('#mwi-dt-chart-popout-btn').click()),
                          expect: { root: '#mwi-dt-chart-modal', min: 5, has: ['Chart'] },
                      },
                      {
                          name: 'folded',
                          drive: (handle) =>
                              handle.run(() => {
                                  document.querySelector('#mwi-dt-chart-modal')?.remove();
                                  document.querySelector('#mwi-dt-collapse-btn').click();
                              }),
                          expect: { root: TRACKER, min: 20, has: ['▲'] },
                      },
                      {
                          name: 'half-off',
                          drive: async (handle) => {
                              const left = await handle.run(dragHalfOff, TRACKER);
                              if (!(left < 0)) throw new Error(`replay lab: the tracker did not move off (${left})`);
                          },
                          expect: { root: TRACKER, min: 20, has: ['▲'] },
                      },
                  ],
    })
);

export default [...dps, ...mana, ...luck, ...monster, ...measures, ...roomLogs, scroll, ...tracker];
