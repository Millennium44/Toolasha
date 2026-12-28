/**
 * Scenes for src/features/combat-sim panels: the simulator, its editor popups, the lab simulator and the trial
 * simulator with its sign-up planner. A run's figures are not asserted, only that results were drawn.
 *
 * Not drawn here: sim-entity-select-fallback, which a browser with the customizable select (Chrome) never builds.
 */
import { assertShown, command, defineScene, press, sizedScenes, SIZES } from './helpers-b.js';
import { playerName } from './combat-feed.js';

const SIM = '#mwi-combat-sim-panel';
const LAB = '#mwi-lab-sim-panel';
const TRIAL = '#toolasha-toolasha-guild-trial-sim-panel';
const GEAR = { empty: 0, normal: 3, huge: 3, long: 3 };
const level = (size) => (size === 'empty' ? 1 : size === 'huge' ? 200 : 100);

const each = (fn) => Object.fromEntries(SIZES.map((size) => [size, fn(size)]));

const configure = sizedScenes(
    { folder: 'combat-sim', name: 'configure', panels: ['combat-sim/combat-sim-ui.js'] },
    each((size) => ({
        drive: command('Combat Simulator'),
        expect: {
            root: SIM,
            min: 400,
            has: [playerName(size, 0), `Equipment (${GEAR[size]} item`, `Sta ${level(size)}`],
        },
    }))
);

const lab = sizedScenes(
    { folder: 'combat-sim', name: 'lab-configure', panels: ['combat-sim/lab-sim-ui.js'] },
    each((size) => ({
        drive: command('Lab Simulator'),
        expect: {
            root: LAB,
            min: 300,
            has: [playerName(size, 0), `Equipment (${GEAR[size]} item`, `Sta ${level(size)}`],
        },
    }))
);

/** Opens the simulator and presses the first button reading `text` in one of its sections */
const inSim = (section, text) => async (handle) => {
    await command('Combat Simulator')(handle);
    await assertShown(handle, 'combat-sim/editor', { root: SIM, min: 300, has: ['Equipment ('] });
    await press(section, text)(handle);
};

const popups = [
    ['gear-picker', '#mwi-csim-equip-section', 'change', '#mwi-csim-equipment-picker', 'Empty (remove slot)'],
    ['ability-picker', '#mwi-csim-ability-section', 'change', '#mwi-csim-ability-picker', 'Critical Aura'],
    ['trigger-editor', '#mwi-csim-ability-section', '⚡', '#mwi-csim-trigger-editor', 'Triggers —'],
].map(([name, section, button, root, token]) => {
    const expect = { root, min: 40, has: [token] };
    const scene = defineScene({
        folder: 'combat-sim',
        name,
        size: 'normal',
        panels: ['combat-sim/sim-editor.js'],
        drive: inSim(section, button),
        expect,
    });
    // Closing shuts the picker alone: the simulator's command would now close the simulator under it
    scene.reopen = async (handle) => {
        await press(section, button)(handle);
        await assertShown(handle, scene.id, expect);
    };
    return scene;
});

/** Runs in the page: sets the hours and presses Simulate. The workers keep the real clock; the run is seeded */
function simulate(hours) {
    const input = document.querySelector('#mwi-csim-hours');
    input.value = String(hours);
    for (const type of ['input', 'change']) input.dispatchEvent(new Event(type, { bubbles: true }));
    document.querySelector('#mwi-csim-run').click();
}

const results = defineScene({
    folder: 'combat-sim',
    name: 'results',
    size: 'normal',
    panels: ['combat-sim/combat-sim-ui.js'],
    settings: { combatSim_sharedSeed: true },
    drive: async (handle) => {
        await command('Combat Simulator')(handle);
        await handle.run(simulate, 100);
    },
    expect: {
        root: '#mwi-csim-results-content',
        min: 200,
        has: ['XP'],
        match: ['Encounters|Kills|Deaths'],
        wait: 25000,
    },
});

const upgrade = defineScene({
    folder: 'combat-sim',
    name: 'upgrade',
    size: 'normal',
    panels: ['combat-sim/combat-sim-ui.js'],
    drive: async (handle) => {
        await command('Combat Simulator')(handle);
        await press('#mwi-csim-tabbar', 'Upgrade')(handle);
    },
    expect: { root: SIM, min: 200, has: ['Analyze', 'click Analyze', playerName('normal', 0)] },
});

const openTrial = async (handle) => command('Guild Trial Simulator')(handle);

const trial = sizedScenes(
    {
        folder: 'combat-sim',
        name: 'guild-trial',
        panels: ['combat-sim/guild-trial-sim.js'],
        settings: { guildTrialSim: true },
    },
    {
        empty: {
            drive: openTrial,
            expect: { root: TRIAL, min: 300, has: ['Combat roster · 0 members'] },
        },
        ...Object.fromEntries(
            ['normal', 'long'].map((size) => [
                size,
                {
                    drive: async (handle) => {
                        await openTrial(handle);
                        await press(TRIAL, 'Add current build')(handle);
                    },
                    expect: { root: TRIAL, min: 300, has: ['Combat roster · 1 member', playerName(size, 0)] },
                },
            ])
        ),
    }
);

/** Runs in the page: picks the mode by its label */
function pickMode({ root, label }) {
    const option = [...document.querySelectorAll(`${root} option`)].find((o) => o.textContent === label);
    option.parentElement.value = option.value;
    option.parentElement.dispatchEvent(new Event('change', { bubbles: true }));
}

const assign = sizedScenes(
    {
        folder: 'combat-sim',
        name: 'trial-assign',
        panels: ['combat-sim/guild-trial-assign-ui.js'],
        settings: { guildTrialSim: true },
    },
    Object.fromEntries(
        ['empty', 'normal', 'long'].map((size) => [
            size,
            {
                drive: async (handle) => {
                    await openTrial(handle);
                    await handle.run(pickMode, { root: TRIAL, label: 'Assign skilling' });
                },
                expect: {
                    root: TRIAL,
                    min: 200,
                    has: ['Recommends who should sign up', ...(size === 'empty' ? [] : [playerName(size, 0)])],
                },
            },
        ])
    )
);

export default [...configure, ...popups, results, upgrade, ...lab, ...trial, ...assign];
