/** Scenes for src/features/enhancement panels: the calculator and the session tracker */
import { CHARACTER_ID, SCENE_NOW } from '../data/scene.js';
import { command, press, sizedScenes, SIZES } from './helpers-b.js';

const XPH = '#mwi-xph-calc-panel';
const xph = sizedScenes(
    { folder: 'enhancement', name: 'calculator', panels: ['enhancement/xph-calculator.js'] },
    Object.fromEntries(
        // Its names and level come from game data: long names cannot reach it, and 'huge' shows as the level-cap XP rate
        SIZES.filter((size) => size !== 'long').map((size) => [
            size,
            {
                drive: async (handle) => {
                    await command('Enhancing Calculator')(handle);
                    if (size !== 'empty') await press(XPH, 'Calculate')(handle);
                },
                expect: {
                    root: XPH,
                    wait: 20000,
                    ...(size === 'empty'
                        ? { min: 100, has: ['Enter parameters and click Calculate'] }
                        : {
                              min: 400,
                              has: ['Cheese'],
                              ...(size === 'huge' ? { match: ['117,522'] } : {}),
                          }),
                },
            },
        ])
    )
);

const itemName = (size) => (size === 'long' ? 'Grandmaster Cheesesmithing Charm' : 'Cheese Sword');
const itemHrid = (size) => `/items/${itemName(size).toLowerCase().replaceAll(' ', '_')}`;
const big = (size) => (size === 'huge' ? 1e13 : 1000);

/** One running session in the shape `createSession` makes, under this character's key */
const session = (size) => () => {
    const started = SCENE_NOW - (size === 'huge' ? 999 * 86_400_000 : 3_600_000);
    const value = {
        id: `session_${started}`,
        state: 'tracking',
        itemHrid: itemHrid(size),
        itemName: itemName(size),
        startLevel: 0,
        targetLevel: 10,
        currentLevel: 4,
        protectFrom: 2,
        startTime: started,
        lastUpdateTime: SCENE_NOW,
        endTime: null,
        lastAttempt: { attemptNumber: 40, level: 4, timestamp: SCENE_NOW },
        attemptsPerLevel: { 4: { success: 20, fail: 20, blessed: 1, successRate: 0.5 } },
        materialCosts: { '/items/cheese': { count: big(size), totalCost: big(size) * 500 } },
        hasUnpricedInput: false,
        gapAttempts: 0,
        coinCost: big(size) * 100,
        coinCount: 40,
        protectionCost: big(size) * 10,
        protectionCount: 3,
        protectionItemHrid: '/items/mirror_of_protection',
        mirrorCost: 0,
        mirrorCount: 0,
        totalCost: big(size) * 610,
        totalAttempts: 40,
        totalSuccesses: 20,
        totalFailures: 20,
        totalXP: big(size),
        longestSuccessStreak: 4,
        longestFailureStreak: 4,
        currentStreak: { type: 'success', count: 1 },
        milestonesReached: [],
    };
    return {
        settings: {
            [`enhancementTracker_sessions_${CHARACTER_ID}`]: { [value.id]: value },
            [`enhancementTracker_currentSession_${CHARACTER_ID}`]: value.id,
        },
    };
};

const TRACKER = '#enhancementFloatingUI';
/** Runs in the page: the panel shows itself or waits to be asked, by the screen it is on */
function showTracker() {
    const panel = document.querySelector('#enhancementFloatingUI');
    if (panel && panel.style.display !== 'none') return;
    window.Toolasha.Utils.commandRegistry
        .registeredCommands()
        .find((c) => c.name === 'Enhancement Tracker')
        .run();
}
const tracker = sizedScenes(
    {
        folder: 'enhancement',
        name: 'tracker',
        panels: ['enhancement/enhancement-ui.js'],
        settings: { enhancementTracker: true },
    },
    Object.fromEntries(
        SIZES.map((size) => [
            size,
            {
                records: size === 'empty' ? undefined : session(size),
                drive: (handle) => handle.run(showTracker),
                expect: {
                    root: TRACKER,
                    min: 30,
                    ...(size === 'empty'
                        ? { has: ['Begin enhancing to populate data'] }
                        : {
                              has: [itemName(size)],
                              ...(size === 'huge' ? { match: ['\\d(\\.\\d+)?[TQ]\\b'] } : {}),
                          }),
                },
            },
        ])
    )
);

export default [...xph, ...tracker];
