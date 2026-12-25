/**
 * Time-to-level overlay row
 *
 * Which skill is going up, and when it next will.
 *
 * The game shows a progress bar with no rate behind it, so "am I an hour from
 * the next level or a week?" is a question you answer by watching the bar. The
 * XP tracker already answers it in skill tooltips; this puts it where you can
 * see it without hovering anything.
 *
 * ## Which question it answers
 *
 * Three. While a skilling action is running it follows the skill the queue is
 * training, the line the retired Skill Time to Level tile drew. Otherwise it
 * reports whichever skill is going up fastest, and once a target has been chosen
 * in the Combat Level panel it reports that instead — otherwise the selector
 * drives nothing you can see, which is indistinguishable from a selector that
 * does not work. A combat action running, or nothing running, leaves those
 * second and third answers exactly as they were.
 *
 * ## Why it keeps its own readings
 *
 * Its own instance of `skill-history`, so opening or closing the Combat Level
 * panel cannot reset this row's measurement. Readings are taken from the same
 * `characterSkills` the game keeps current, so nothing here is polled out of the
 * DOM.
 *
 * The rate is measured over a rolling window rather than since the session
 * started. A rate measured from the start of an eight-hour idle answers "how
 * fast has this gone on average", when the question is "how fast is it going
 * now" — and they differ by the whole of any break you took.
 *
 * The row is GWhiz's TTL, from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`. The code is
 * Toolasha's own.
 */

import dataManager from '../../core/data-manager.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { row, blank, shortDuration, ROW_COLORS } from '../../utils/overlay-format.js';
import { timeToNextLevel, fastestGaining, skillName } from '../../utils/skill-progress.js';
import { createSkillHistory } from '../../utils/skill-history.js';
import { COMBAT_SKILLS } from '../../utils/combat-level.js';
import { combatLevelPanel, combatSkillRates, selectedTarget } from '../ui/combat-level-panel.js';
import { activeSkillProgress, activeSkillHrid } from './skill-level-row.js';

const COMBAT_SKILL_HRIDS = new Set(COMBAT_SKILLS.map((name) => `/skills/${name}`));

/** How far back the rate is measured over */
const WINDOW_MS = 10 * 60 * 1000;

/** No point re-reading the skill list faster than the overlay redraws */
const SAMPLE_MS = 5000;

/**
 * This row's own record, kept apart from the Combat Level panel's.
 *
 * The awkward parts — a clock that goes backwards leaving readings stamped in
 * the future, a reading from a different character that is not a loss — live in
 * `utils/skill-history.js` rather than in a copy of the loop here. There were
 * two copies, and only one of them had been fixed.
 */
const history = createSkillHistory({ windowMs: WINDOW_MS, sampleMs: SAMPLE_MS, startAtFirstGain: true });

// skill-history.js only self-corrects a reading that goes *backwards* — a
// switch to a character further along in a skill (an iron cow to the main,
// the ordinary direction on this account) looks exactly like a burst of real
// progress, not a different character, until the ten-minute window rolls the
// old reading out on its own. This row keeps its own history instance
// deliberately apart from combat-level-panel.js's (see the module note above),
// so combat-level-panel.js's own character_switching reset does not reach it —
// it needs the same reset for the same reason, or Time to Level can report an
// enormous xp/hr and a nonsense ETA under the arriving character's name for up
// to ten minutes after every switch.
dataManager.on('character_switching', () => history.clear());

/**
 * Take a reading of every skill, if one is due.
 *
 * Called from `render`, which is the only thing that runs on a clock here — a
 * row nobody is looking at costs nothing, which is the right trade for a figure
 * that is only ever read off the screen.
 */
function sample() {
    history.sample(dataManager.getSkills?.());
}

/**
 * The skill going up fastest, and when it levels.
 * @returns {{name: string, level: number, seconds: number|null, xpPerHour: number}|null}
 */
export function trainingSkill() {
    const skills = dataManager.getSkills?.();
    const table = dataManager.getInitClientData?.()?.levelExperienceTable;
    if (!skills || !table) return null;

    // A combat skill is read from the Combat Level panel's history, which starts with the fight. This row's own
    // starts just before the first gain, and a slow fight pays in lumps: the first then read as if it took seconds
    const rates = Object.fromEntries(
        Object.entries(history.rates()).filter(([skillHrid]) => !COMBAT_SKILL_HRIDS.has(skillHrid))
    );
    Object.assign(rates, combatSkillRates());
    const hrid = fastestGaining(rates);
    if (!hrid) return null;

    const skill = skills.find((entry) => entry.skillHrid === hrid);
    if (!skill) return null;

    return {
        name: skillName(hrid),
        level: skill.level,
        xpPerHour: rates[hrid],
        seconds: timeToNextLevel({
            experience: skill.experience,
            level: skill.level,
            levelExperienceTable: table,
            xpPerHour: rates[hrid],
        }),
    };
}

/**
 * What the character is skilling right now, and how fast the skill is going up.
 *
 * The one place Experience/hr's skilling reading comes from, so a player who
 * divides it into Time to Level's experience-to-go gets Time to Level's answer:
 * the same rolling window, the same history instance. Reached from the combat
 * bundle through the bridge, since the instance lives here in the UI bundle.
 *
 * @returns {{hrid: string, name: string, xpPerHour: number|null}|null} Null when
 *   no skilling action is running (combat, labyrinth, or nothing); `xpPerHour`
 *   is null until two readings exist to measure between
 */
export function runningSkillReading() {
    const hrid = activeSkillHrid();
    if (!hrid) return null;

    // Sampled here as well as in the tiles, so the window fills while only this
    // reading is wanted; the history's own throttle makes a second call free
    sample();
    return { hrid, name: skillName(hrid), xpPerHour: history.rates()[hrid] || null };
}

/**
 * Draw the skill the queue is training: the level being worked towards and the
 * time to reach it.
 *
 * @param {HTMLElement} container - The tile
 * @param {Object} [options]
 * @param {boolean} [options.follows] - Say in the tooltip that the tile is following the running skill
 * @param {Object|null} [options.chosen] - The Combat Level panel's target, if one is set; named in
 *   the tooltip so a tile that is not showing it says why
 */
function drawRunningSkill(container, { follows = false, chosen = null } = {}) {
    const active = activeSkillProgress();
    if (!active) return blank(container);

    const rate = history.rates()[active.hrid] || 0;
    const atCap = active.remaining === null;
    const seconds = !atCap && rate > 0 ? (active.remaining / rate) * 3600 : null;

    row(container, [
        // The level being worked towards, not the one in hand — except at
        // the cap, where there is no next number to introduce
        {
            text: `${active.name} ${atCap ? active.level : active.level + 1}:`,
            color: ROW_COLORS.gold,
            ellipsis: true,
        },
        {
            text: seconds === null ? '—' : shortDuration(seconds),
            color: ROW_COLORS.accent,
            push: true,
        },
    ]);
    container.title =
        (atCap
            ? `${active.name} is at the level cap.`
            : rate > 0
              ? `${Math.round(rate).toLocaleString()} xp/hr since ${active.name} started gaining (up to the last ten minutes).\nTime to ${active.name} ${active.level + 1}.`
              : 'No experience rate measured yet — it needs a few seconds of experience gains to measure between.') +
        (follows
            ? (chosen
                  ? `\nFollowing the skill you are training; the ${chosen.name} ${chosen.target} target shows when you are not skilling.`
                  : '\nFollowing the skill you are training.') + '\nDouble-click for every skill, with targets.'
            : '');
}

registerRow({
    key: 'timeToLevel',
    empty: 'No experience rate yet',
    name: 'Time to Level',
    defaultSize: { width: 200, height: 30 },
    // No `version()`, deliberately: render is what takes the readings, and a
    // memo would stop them on every tick it skipped.
    render: (container) => {
        sample();

        // A skilling action running: follow the skill the queue is training, the
        // line Skill Time to Level drew. Ahead of the target and the fastest
        // gainer, which answer for combat and for an idle queue below. Picked by
        // `runningAction`, so a skilling action queued behind a fight does not
        // take the tile.
        if (activeSkillHrid()) return drawRunningSkill(container, { follows: true, chosen: selectedTarget() });

        // The panel's Target Selector wins when it has been set. Otherwise this
        // row would keep answering about whichever skill happens to be going up
        // fastest, which is not the question you asked by choosing a target —
        // and a selector that changes nothing you can see is a selector that
        // looks broken.
        //
        // Unless the target is gaining nothing while a *skilling* skill
        // visibly climbs: then the target holds only the tooltip, not the
        // tile. A combat target pinning "Melee: —" over a week of tailoring is
        // a dead tile, which looks more broken than a selector that waits its
        // turn. Only a non-combat skill can displace it — inside combat, a
        // Defense target must keep the tile even when nothing is pointed at
        // Defense yet, which is the selector bug this row was built to fix.
        const chosen = selectedTarget();
        const training = trainingSkill();
        const skillingOver = !!training && !COMBAT_SKILLS.includes(training.name.toLowerCase());
        if (chosen && (chosen.perHour || !skillingOver)) return drawChosen(container, chosen);

        if (!training) return blank(container);

        // At the cap there is no next level, which is a different answer from
        // "not yet measurable" but reads the same on one line — the tooltip
        // carries the difference
        row(container, [
            // The level being worked towards, not the one in hand — the time
            // beside it is time until that number
            {
                text: `${training.name} ${training.seconds === null ? training.level : training.level + 1}:`,
                color: ROW_COLORS.gold,
                ellipsis: true,
            },
            {
                text: training.seconds === null ? '—' : shortDuration(training.seconds),
                color: ROW_COLORS.accent,
                push: true,
            },
        ]);
        container.title =
            `${Math.round(training.xpPerHour).toLocaleString()} xp/hr over the last ten minutes.\n` +
            (training.seconds === null ? 'No next level — this skill is at the cap.' : 'Time to the next level.') +
            (chosen ? `\nTarget ${chosen.name} ${chosen.target} is set but gaining nothing right now.` : '') +
            '\nDouble-click for every skill, with targets.';
    },
    // One line about the skill going up fastest; the panel behind it is the
    // same question asked of all of them, with targets you can move
    onOpen: () => combatLevelPanel.toggle(),
});

/**
 * Draw the row for a target chosen in the panel.
 *
 * The number is the level being *worked towards*, never the one already held.
 * It used to show the current level whenever the target was simply the next one,
 * on the reasoning that an arrow saying "135 → 136" adds nothing — but the
 * consequence was a tile reading "Melee 135" beside a time, for a level you have
 * already got. The duration is the giveaway: it is time until the number, so the
 * number has to be the one you do not have yet.
 *
 * No arrow, even for a target several levels off. It cost three characters of a
 * tile that has none to spare — "Defense → 130:" ellipsised to "Defense → 1…"
 * and lost the very number it was introducing. The level is in the tooltip along
 * with where it came from, and the tile keeps the figure.
 *
 * @param {HTMLElement} container - The tile
 * @param {Object} chosen - From `selectedTarget`
 */
function drawChosen(container, chosen) {
    const label = `${chosen.name} ${chosen.target}:`;

    row(container, [
        { text: label, color: ROW_COLORS.gold, ellipsis: true },
        {
            text: chosen.seconds === null ? '—' : shortDuration(chosen.seconds),
            color: ROW_COLORS.accent,
            push: true,
        },
    ]);
    container.title =
        `Level ${chosen.level} → ${chosen.target}, chosen in the Combat Level panel.\n` +
        (chosen.perHour
            ? `At ${Math.round(chosen.perHour).toLocaleString()} exp/hr.`
            : 'Nothing is pointed at this skill, so there is no time to give.') +
        '\nDouble-click to change it.';
}

registerRow({
    key: 'skillTimeToLevel',
    empty: 'No skilling action',
    name: 'Skill Time to Level',
    defaultSize: { width: 200, height: 30 },
    // Retired from the picker: Time to Level follows the running skill while a
    // skilling action runs, which is the whole of what this tile said. Anyone who
    // has it on keeps it and can still switch it off.
    retired: true,
    // The same question as Time to Level, asked only of the queue. Where that
    // row follows the fastest-gaining skill — combat included — and yields to
    // the Combat Level panel's target, this one reports the skill the front
    // queued action trains and nothing else: no target can redirect it, and a
    // combat or labyrinth action blanks it rather than borrowing combat's
    // numbers. The pairing keeps combat and skilling answers on separate tiles.
    render: (container) => {
        sample();

        drawRunningSkill(container);
    },
});
