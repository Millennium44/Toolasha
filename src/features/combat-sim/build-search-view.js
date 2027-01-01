/**
 * "Best build for this fight", at the foot of the Combat Sim's Upgrade tab: a search over the whole build for the
 * fight, objective and budget of that tab.
 *
 * The search is `build-search-runner.js` on the moves of `build-moves.js`. This module reads the character, hands it
 * today's plan as a start and a rival, runs it and draws the answer. Built by `combat-sim-ui.js`; everything it owns
 * (nodes, listeners, the run in flight) is let go by {@link BestBuildSection#detach}.
 *
 * The unacceptable outcome is a build shown as better that is worse, or that the player cannot wear or afford. So:
 * - only the build the player has is searched from: a piece, ability or level that is not theirs is refused
 * - the Analyze rows are used only when they were measured on this very build, fight, prices and buffs; else the search
 *   runs without them and says so
 * - only figures of the final check are shown, never a sum of gains, and a stopped search shows no build
 *
 * One run at a time in the whole panel, both ways ({@link BestBuildSection#refuses}). Its own AbortController stops
 * it: Stop, teardown and a character switch. Closing the panel leaves it running. The last answer for each fight is
 * kept per character on this device.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { formatRelativeTime } from '../../utils/formatters.js';
import { GAME_COLORS, styleGameButton } from '../../utils/game-look.js';
import { cannotBuy, isIronCowCharacter } from '../../utils/ironcow-valuation.js';
import { isMobileMode } from '../../utils/mobile.js';
import { toSimTalismans } from '../../utils/talisman-bonuses.js';
import { yieldToBrowser } from '../../utils/yield-to-browser.js';
import { getCustomPriceOverridesAsync } from '../settings/custom-price-overrides.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { createTalismanOwnership, talismanChanges, talismanSharedWith } from './build-moves-talismans.js';
import { bookOf, booksPrice, buildMoves, listedPrice } from './build-moves.js';
import {
    BUILD_SEARCH_SIZES,
    BUILD_VERIFY,
    bestSingleRow,
    runBuildSearch,
    todaysPlanStart,
} from './build-search-runner.js';
import { EXTRAS_SHARE } from './build-search.js';
import {
    buildGameDataPayload,
    buildPlayerDTO,
    calculateSimRevenue,
    dropUnitValue,
    readGuildShrineLevels,
    seedSimPriceCache,
} from './combat-sim-adapter.js';
import { runSimulation } from './combat-sim-runner.js';
import { describeTriggerRows } from './lab-condition-search.js';
import {
    NOT_COINS,
    coinsText,
    element,
    iconLine,
    itemName,
    names,
    panelStyle,
    placeText,
    tail,
    titled,
} from './leveling-route-combat-ui.js';
import { heldCopies } from './self-enhance-ladder.js';
import { talismanListSignature } from './sim-talisman-edit.js';
import { linesText } from './talisman-upgrade-candidates.js';
import {
    applyCandidateToDTO,
    basketAsBuild,
    explainUpgradeCost,
    hasSalePrice,
    ownedAbilityLevel,
    sellValue,
} from './upgrade-advisor.js';

const ROOT = 'mwi-csim-best-build';
const COMBAT = '/action_types/combat';
/** `toolasha_local_` keys stay on this device: see `sync-payload.js` */
export const BEST_BUILD_KEY = 'toolasha_local_combatBestBuild';
export const BEST_BUILD_INPUTS_KEY = 'toolasha_local_combatBestBuildInputs';
/** Of the two pickers' record */
const VERSION = 2;
/**
 * Of the kept answers. The store is 3 while any of them changes a talisman or the belt, which a build reading 2 would
 * load without
 * listing (it then ignores them all, and does not write over them), else 2. 1 kept today's plan at its cost less the
 * resale, and never left the test server.
 */
const ANSWER_VERSION = 3;
const READABLE_ANSWERS = [2, ANSWER_VERSION];
/** Why not one talisman or belt change was simulated, for the card */
const UNTRIED = Object.freeze({
    none: 'there was no change to make',
    cost: 'every change to the answer above is over the budget or has a part with no price',
    time: 'there was no time',
    sims: 'none of the changes could be simulated',
    failed: 'that part of the search failed',
});
/** What the answer shows, in the objective's unit */
const shownFigure = (record) => record.figures?.[record.shown]?.figure;
const beltOf = (build) => {
    const belt = build.equipment?.['/equipment_types/belt'];
    return belt?.hrid ? `${belt.hrid}+${belt.enhancementLevel || 0}` : '';
};
const changesTalismans = ({ base, build }) =>
    talismanListSignature(base.talismans) !== talismanListSignature(build.talismans) || beltOf(base) !== beltOf(build);
/** Fights whose last answer is kept */
const KEPT_FIGHTS = 12;
/** A figure of a kept answer that today's prices would move by more than this share makes it out of date */
const PRICE_MOVE = 0.05;
/** Longest the page is held while the rows are read, in ms */
const SLICE_MS = 12;
const SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
const SIZES = { quick: 'Quick', standard: 'Standard', thorough: 'Thorough' };
const OBJECTIVES = { profit: 'Profit/hr', xp: 'EXP/hr' };
const ABILITY_LABELS = ['Special ability', 'Ability 1', 'Ability 2', 'Ability 3', 'Ability 4'];

const gameData = () => dataManager.getInitClientData?.() || {};
const abilityName = (hrid) => gameData().abilityDetailMap?.[hrid]?.name || titled(tail(hrid));
const pieceText = (piece) =>
    piece?.hrid
        ? `${itemName(piece.hrid)}${piece.enhancementLevel ? ` +${piece.enhancementLevel}` : ''}`
        : 'nothing worn';
const dayOf = (time) => (Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null);
const fightKey = ({ zoneHrid, difficultyTier }) => `${zoneHrid}|${difficultyTier}`;

// --- Words ---------------------------------------------------------------------------------------------------------

/** Figures in words, with as many more digits as it takes for two that differ to read differently */
function tellApart(values, words) {
    const at = (more) => values.map((value) => words(value, more));
    const clear = (texts) => new Set(texts).size === new Set(values).size;
    return [0, 1, 2].map(at).find(clear) ?? at(3);
}

const deathWords = (value, more) => String(Number(value.toFixed(1 + more)));

/** What it takes to buy, and beside it what the gear it replaces would bring; `atLeast` when a piece has no price */
function costText(cost, sale = 0, atLeast = false) {
    if (!Number.isFinite(cost)) return 'cost unknown';
    if (!(cost > 0)) return 'nothing to buy';
    const back = `${atLeast ? 'at least' : 'about'} ${coinsText(sale)} back if you sell what comes off`;
    const said = sale > 0 ? ` (${back})` : atLeast ? ' (what comes off has no sale price)' : '';
    return `cost ${coinsText(cost)}${said}`;
}

/** Food and coffee an hour. Never 0 for unknown */
function runningText({ running, runningUnpriced = [] }) {
    const missing = runningUnpriced.length ? `no price for ${names(runningUnpriced)}` : '';
    if (missing && !(running > 0)) return `food and coffee unknown (${missing})`;
    return `food and coffee ${missing ? 'at least ' : ''}${coinsText(running || 0)}/h${missing ? ` (${missing})` : ''}`;
}

/** Trigger rows as the trigger tuner words them, less its opening */
const conditionText = (rows) => describeTriggerRows(rows, gameData()).replace(/^Activate when: /, '');
const rowsKey = (rows) =>
    JSON.stringify([rows.map((t) => [t.dependencyHrid, t.conditionHrid, t.comparatorHrid]), conditionText(rows)]);

/** The conditions a slot fights with: null means the game's own for that item or ability */
function conditionsOf(hrid, triggers) {
    if (Array.isArray(triggers)) return triggers;
    const data = gameData();
    const own =
        data.abilityDetailMap?.[hrid]?.defaultCombatTriggers ??
        data.itemDetailMap?.[hrid]?.consumableDetail?.defaultCombatTriggers;
    return own || [];
}

/**
 * The whole condition to set for a slot, when it is not what it is set to already: in the build searched from, or for
 * something not on it, in the game.
 */
function triggerText(entry, before) {
    const { abilityCombatTriggersMap, consumableCombatTriggersMap } = dataManager.characterData || {};
    const set = before
        ? before.triggers
        : (abilityCombatTriggersMap?.[entry.hrid] ?? consumableCombatTriggersMap?.[entry.hrid]);
    const [was, now] = [conditionsOf(entry.hrid, set), conditionsOf(entry.hrid, entry.triggers)];
    return rowsKey(was) === rowsKey(now) ? '' : `, activate when: ${conditionText(now)} (was: ${conditionText(was)})`;
}

/**
 * What to change, slot by slot, to get from one build to another.
 * @param {Object} from - The build searched from
 * @param {Object} to - The build shown
 * @param {Array<Object>} [bought] - `explainCost(to).lines`
 * @param {Array<{hrid: string, level: number, names: string[]}>} [sharedWith] - The other combat loadouts a piece is in
 * @param {Array<{sig: string, names: string[]}>} [talismanShared] - The same for talismans
 * @returns {Array<{hrid: string|null, text: string}>}
 */
export function buildChanges(from, to, bought = [], sharedWith = [], talismanShared = []) {
    const changes = [];
    const price = (hrid, level) => bought.find((line) => line.hrid === hrid && line.level === level);
    const say = (hrid, text) => changes.push({ hrid, text });

    const slots = new Set([...Object.keys(from.equipment || {}), ...Object.keys(to.equipment || {})]);
    // Copies still to buy: one item in two slots can be one owned and one bought
    const toBuy = new Map(bought.map((line) => [line, line.count || 1]));
    for (const slot of slots) {
        const [was, now] = [from.equipment?.[slot], to.equipment?.[slot]];
        const level = now?.enhancementLevel || 0;
        if ((was?.hrid || null) === (now?.hrid || null) && (was?.enhancementLevel || 0) === level) continue;
        const label = titled(tail(slot));
        if (!now?.hrid) {
            say(was.hrid, `${label}: take off ${pieceText(was)}`);
            continue;
        }
        const line = price(now.hrid, level);
        const buys = line && toBuy.get(line) > 0;
        if (buys) toBuy.set(line, toBuy.get(line) - 1);
        const shared = sharedWith.find((piece) => piece.hrid === now.hrid && piece.level === level);
        const source = buys
            ? `buy for ${coinsText(line.coins / (line.count || 1))}`
            : `you have it${shared ? `, also worn by ${names(shared.names)}` : ''}`;
        say(now.hrid, `${label}: ${pieceText(was)} → ${pieceText(now)} (${source})`);
    }
    for (const text of talismanChanges(from, to, gameData(), talismanShared)) say(null, text);

    for (const [field, nameOf, labelOf] of [
        ['abilities', abilityName, (i) => ABILITY_LABELS[i] || `Ability ${i}`],
        ['food', itemName, (i) => `Food ${i + 1}`],
        ['drinks', itemName, (i) => `Coffee ${i + 1}`],
    ]) {
        const count = Math.max(from[field]?.length || 0, to[field]?.length || 0);
        for (let i = 0; i < count; i++) {
            const [was, now] = [from[field]?.[i], to[field]?.[i]];
            const [wasName, nowName] = [was, now].map((entry) => (entry?.hrid ? nameOf(entry.hrid) : 'empty'));
            if (!was?.hrid && !now?.hrid) continue;
            const before = now?.hrid && (from[field] || []).find((entry) => entry?.hrid === now.hrid);
            const trigger = now?.hrid ? triggerText(now, before) : '';
            if (was?.hrid !== now?.hrid) {
                const line = now?.hrid && price(now.hrid, now.level);
                const books = line ? ` (books for ${coinsText(line.coins)})` : '';
                say(now?.hrid || was.hrid, `${labelOf(i)}: ${wasName} → ${nowName}${books}${trigger}`);
            } else if (trigger) {
                say(now.hrid, `${labelOf(i)}: ${nowName}${trigger}`);
            }
        }
    }
    return changes;
}

/** What the search answered, in one line */
function verdictText(record) {
    const more = record.stoppedBy === 'hours' && record.size !== 'thorough' ? ' A longer search may find more.' : '';
    switch (record.ending) {
        case 'better': {
            const from = record.notWorn ? record.baseName : 'what you have now';
            const than = record.figures.plan ? `${from} and today's plan` : from;
            return `Better than ${than}: checked on fights the search had not used.${more}`;
        }
        case 'plan':
            if (record.mode === 'budget' && record.plan.cost > record.budget) {
                const { cost, sale } = record.plan;
                const [costs, set] = tellApart([cost, record.budget], coinsText);
                const unless = cost - sale <= record.budget ? ' unless you sell what comes off first' : '';
                return `Today's plan costs ${costs} to buy, over your budget of ${set}${unless}. It is the best found: the search found nothing clearly better.${more}`;
            }
            return `Today's plan is the best found: the search found nothing clearly better.${more}`;
        case 'no-moves':
            // Where talismans were tried there was something to try after all: the line below
            if (!record.talismansSearched)
                return record.mode === 'owned'
                    ? 'Nothing to try: you have no other gear, ability, food or coffee for this fight.'
                    : 'Nothing to try: nothing else for this fight is on the market within your budget.';
        // falls through
        default:
            return record.notWorn
                ? `Nothing clearly better than ${record.baseName} was found.${more}`
                : `Keep what you have: nothing clearly better was found.${more}`;
    }
}

/**
 * Everything a kept answer says, line by line; the panel and the text copy both read it.
 * @param {Object} record - A kept answer
 * @param {string[]} [stale] - Why it is out of date
 * @returns {Array<{role: string, text: string, hrid?: string|null}>}
 */
export function answerLines(record, stale = []) {
    const lines = [];
    const add = (role, text, hrid = null) => lines.push({ role, text, hrid });
    const { figures, shown } = record;
    const spend = record.mode === 'budget' ? `up to ${coinsText(record.budget)}` : 'what I own';
    const unit = record.objective === 'xp' ? 'EXP/h' : record.ironCow ? 'value/h' : 'profit/h';

    add('fight', `${placeText(record.fight)}, ${OBJECTIVES[record.objective]}, ${spend}`, record.fight.zoneHrid);
    for (const why of stale) add('stale', why);
    add('verdict', verdictText(record));

    const rows = [
        ['worn', record.baseLabel, figures.worn],
        ['plan', record.mode === 'owned' ? "Today's plan (owned only)" : "Today's plan", figures.plan],
        ...(shown === 'search' ? [['best', 'Best build', figures.search]] : []),
    ];
    const measured = rows.filter(([, , figure]) => figure);
    const figureTexts = tellApart(
        measured.map(([, , figure]) => figure.figure),
        coinsText
    );
    const deathTexts = tellApart(
        measured.map(([, , figure]) => figure.deaths),
        deathWords
    );
    const at = (role) => measured.findIndex(([name]) => name === role);
    for (const [role, label, figure] of rows) {
        if (!figure) {
            add(role, `${label}: ${record.plan.note}`);
            continue;
        }
        const i = at(role);
        const money = role === 'plan' ? record.plan : { ...record, cost: figure.cost };
        const parts = [
            `${figureTexts[i]} ${unit}`,
            `${deathTexts[i]} deaths/h`,
            ...(role === 'worn' ? [] : [costText(money.cost, money.sale, money.saleAtLeast)]),
            runningText(figure),
        ];
        add(role, `${label}: ${parts.join(' · ')}`);
    }
    if (shown !== 'search' && record.ending !== 'no-moves') add('best', 'Best build: nothing better to show.');
    if (figures.plan && record.plan.note) add('note', record.plan.note);

    if (shown !== 'worn') {
        const mine = at(shown === 'search' ? 'best' : 'plan');
        if (record.diesMore) {
            add(
                'deaths',
                `Dies more: ${deathTexts[mine]} deaths an hour, against ${deathTexts[at('worn')]} ${record.notWorn ? `for ${record.baseName}` : 'now'}.`
            );
        }
        const changes =
            shown === 'plan' && !record.plan.priced
                ? record.plan.picks.map(({ hrid, text, cost }) => ({ hrid, text: `${text} (${costText(cost)})` }))
                : buildChanges(record.base, record.build, record.bought, record.sharedWith, record.talismanSharedWith);
        add('heading', changes.length === 1 ? 'What changes (1 slot)' : `What changes (${changes.length} slots)`);
        for (const change of changes) add('change', change.text, change.hrid);
    }

    if (record.objective === 'profit') {
        if (record.ironCow) add('note', `Profit is what the drops are worth: ${NOT_COINS}.`);
        if (record.unpricedDrops.length) {
            add('note', `Drops with no price count as 0: ${names(record.unpricedDrops)}.`);
        }
    }
    if (record.estimatedCosts.length) {
        add('note', `Rests on an estimated price for ${names(record.estimatedCosts)}.`);
    }
    if (record.mode === 'budget' && !record.ironCow) {
        add('note', 'Bought gear is priced at levels listed on the market. Enhancing a piece yourself is not priced.');
    }
    if (record.talismansSearched) {
        const belts = record.mode === 'budget' ? 'belts you have or the market lists' : 'belts you have';
        add('note', `Tried: ${belts}, and the talismans you have. No talisman is rerolled or bought.`);
        if (record.leftOut > 0) {
            const many = record.leftOut === 1 ? 'change was' : 'changes were';
            add('note', `${record.leftOut.toLocaleString()} talisman and belt ${many} left out: there was no time.`);
        }
        add('note', 'Your house rooms and shrines are taken as they are.');
    } else {
        if (record.extrasStopped) {
            add('note', 'Stopped before your talismans and belts were tried. The answer above was already checked.');
        } else if (Object.hasOwn(UNTRIED, record.untried || '')) {
            add('note', `Your talismans and belts were not tried: ${UNTRIED[record.untried]}.`);
        }
        add('note', 'Your belt, talismans, house rooms and shrines are taken as they are.');
    }
    return lines;
}

// --- Kept answers --------------------------------------------------------------------------------------------------

const isText = (value) => typeof value === 'string';
const isList = (value, test = isText) => Array.isArray(value) && value.every(test);
const isCost = (value) => value === null || (Number.isFinite(value) && value >= 0);

function isFigure(value) {
    return (
        Number.isFinite(value?.figure) &&
        Number.isFinite(value.deaths) &&
        value.deaths >= 0 &&
        isCost(value.cost) &&
        Number.isFinite(value.running) &&
        isList(value.runningUnpriced)
    );
}

const isTrigger = (row) =>
    isText(row?.dependencyHrid) &&
    isText(row.conditionHrid) &&
    isText(row.comparatorHrid) &&
    (row.value == null || Number.isFinite(row.value));

/** Talismans a build may carry: none, or records with a slot and readable lines */
const isTalismans = (list) =>
    list === undefined ||
    isList(
        list,
        (t) => Number.isInteger(t?.slotIndex) && isList(t.modifiers, (m) => isText(m?.hrid) && Number.isFinite(m.grade))
    );

/** A build whose every piece, ability, food and coffee the game knows, with levels and triggers that can be read */
function isBuild(build, data) {
    const plain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    if (!plain(build) || !plain(build.equipment)) return false;
    const known = (entry, map) => entry == null || (isText(entry.hrid) && Boolean(map?.[entry.hrid]));
    const level = (value) => value == null || (Number.isInteger(value) && value >= 0);
    const armed = (entry) => entry?.triggers == null || isList(entry.triggers, isTrigger);
    return (
        isTalismans(build.talismans) &&
        Object.values(build.equipment).every(
            (piece) => known(piece, data.itemDetailMap) && level(piece?.enhancementLevel)
        ) &&
        isList(
            build.abilities ?? [],
            (entry) => known(entry, data.abilityDetailMap) && level(entry?.level) && armed(entry)
        ) &&
        [build.food, build.drinks].every((bar) =>
            isList(bar ?? [], (entry) => known(entry, data.itemDetailMap) && armed(entry))
        )
    );
}

/** What a build uses up and drops in an hour, each `[item, how many, price it was counted at]` */
const isHourly = (value) =>
    [value?.used, value?.drops].every((rows) =>
        isList(
            rows,
            (row) => Array.isArray(row) && isText(row[0]) && Number.isFinite(row[1]) && Number.isFinite(row[2])
        )
    );

/**
 * Whether a stored answer can be shown. Anything damaged, of another shape or naming what the game does not know is
 * not: it is ignored.
 * @param {*} record
 * @param {Object} data - Game data
 * @returns {boolean}
 */
export function isKeptAnswer(record, data) {
    try {
        const { figures, shown, plan } = record;
        const needed = { better: 'search', plan: 'plan', worn: 'worn', 'no-moves': 'worn' }[record.ending];
        return (
            // A clock set back can make an answer a little young, not days
            Number.isFinite(record.at) &&
            record.at < Date.now() + 86_400_000 &&
            Boolean(data.actionDetailMap?.[record.fight.zoneHrid]) &&
            Number.isInteger(record.fight.difficultyTier) &&
            needed === shown &&
            Boolean(OBJECTIVES[record.objective]) &&
            Boolean(SIZES[record.size]) &&
            ['owned', 'budget'].includes(record.mode) &&
            Number.isFinite(record.budget) &&
            isText(record.baseLabel) &&
            isText(record.baseName) &&
            isCost(record.sale) &&
            isCost(plan.sale) &&
            isList(record.hourly, isHourly) &&
            isList(record.sharedWith, (piece) => isText(piece?.hrid) && isList(piece.names)) &&
            (record.talismanSharedWith === undefined ||
                isList(record.talismanSharedWith, (piece) => isText(piece?.sig) && isList(piece.names))) &&
            isFigure(figures.worn) &&
            (figures.plan === null || isFigure(figures.plan)) &&
            isFigure(figures[shown]) &&
            isText(plan.note) &&
            isCost(plan.cost) &&
            isList(plan.picks, (pick) => isText(pick?.text) && isCost(pick.cost)) &&
            isList(record.bought, (line) => isText(line?.hrid) && Number.isFinite(line.coins)) &&
            isList(record.unpricedDrops) &&
            isList(record.estimatedCosts) &&
            // Absent from an answer kept before these were told apart
            (record.leftOut === undefined || Number.isFinite(record.leftOut)) &&
            (record.untried === undefined || typeof record.untried === 'string') &&
            Boolean(record.stamp) &&
            typeof record.stamp === 'object' &&
            isBuild(record.base, data) &&
            isBuild(record.build, data)
        );
    } catch {
        return false;
    }
}

/** The answers of a stored map that can be shown, by fight */
function keptAnswers(stored, data) {
    const readable = READABLE_ANSWERS.includes(stored?.v) && stored.fights && typeof stored.fights === 'object';
    const fights = readable ? stored.fights : {};
    return Object.entries(fights).filter(
        ([key, record]) => isKeptAnswer(record, data) && fightKey(record.fight) === key
    );
}

// --- What is searched ----------------------------------------------------------------------------------------------

/**
 * What of a build is not the player's: worn pieces they hold no copy of at that level, abilities not learned that
 * far, and skill, house room and shrine levels above theirs, and talismans they do not own. A search counts all of it
 * as free, so it is not searched from.
 * @param {Object} base - Player DTO
 * @returns {string[]} In words
 */
export function notYours(base) {
    const held = dataManager.getInventory?.() || [];
    const skills = dataManager.getSkills?.() || [];
    const missing = [];
    for (const piece of Object.values(base.equipment || {})) {
        if (!piece?.hrid) continue;
        const level = piece.enhancementLevel || 0;
        if (!heldCopies(piece.hrid, held).some((copy) => copy.level === level)) missing.push(pieceText(piece));
    }
    for (const ability of base.abilities || []) {
        if (!ability?.hrid || ownedAbilityLevel(ability.hrid, true) >= (ability.level || 0)) continue;
        missing.push(`${abilityName(ability.hrid)} level ${ability.level}`);
    }
    for (const name of SKILLS) {
        const live = skills.find((row) => row.skillHrid === `/skills/${name}`)?.level;
        if (live && base[`${name}Level`] > live) missing.push(`${titled(name)} level ${base[`${name}Level`]}`);
    }
    const data = gameData();
    const rooms = dataManager.getHouseRooms?.();
    for (const [hrid, level] of Object.entries(base.houseRooms || {})) {
        if (level > (Number(rooms?.get?.(hrid)?.level) || 0)) {
            missing.push(`${data.houseRoomDetailMap?.[hrid]?.name || titled(tail(hrid))} level ${level}`);
        }
    }
    const shrines = readGuildShrineLevels() || {};
    for (const [hrid, level] of Object.entries(base.guildShrineLevels || {})) {
        if (level > (shrines[hrid] || 0)) {
            missing.push(`${data.guildBuffDetailMap?.[hrid]?.name || titled(tail(hrid))} shrine level ${level}`);
        }
    }
    missing.push(...talismansNotYours(base.talismans));
    return missing;
}

/** Talismans of a build no owned one covers line for line, each owned one used once */
function talismansNotYours(talismans) {
    const wanted = toSimTalismans(talismans).filter((talisman) => talisman.modifiers.length);
    const owned = toSimTalismans(dataManager.getCharacterTalismans?.()).map(({ modifiers }) => modifiers);
    const covers = (lines, { modifiers }) =>
        modifiers.every(({ hrid, grade }) => lines.some((line) => line.hrid === hrid && line.grade >= grade));
    // A belt holds three at most, so every way to hand them out can be tried
    const place = ([first, ...rest], left) =>
        !first ||
        left.some(
            (lines, i) =>
                covers(lines, first) &&
                place(
                    rest,
                    left.filter((_, at) => at !== i)
                )
        );
    if (place(wanted, owned)) return [];
    const lone = wanted.filter((talisman) => !owned.some((lines) => covers(lines, talisman)));
    return (lone.length ? lone : wanted).map(({ slotIndex }) => `the talisman in slot ${slotIndex}`);
}

/**
 * Gear, food and coffee an answer counted as owned and the character no longer has: sold, listed or used up since.
 * What it names as bought is not theirs yet, and is left out.
 * @param {Object} record - A kept answer
 * @returns {string[]} In words
 */
export function noLongerHeld({ mode, base, build, bought }) {
    const held = dataManager.getInventory?.();
    if (!Array.isArray(held)) return [];
    const wanted = new Map();
    for (const piece of Object.values(build.equipment || {})) {
        if (!piece?.hrid) continue;
        const key = `${piece.hrid}@${piece.enhancementLevel || 0}`;
        wanted.set(key, { piece, count: (wanted.get(key)?.count || 0) + 1 });
    }
    const missing = [];
    for (const { piece, count } of wanted.values()) {
        const level = piece.enhancementLevel || 0;
        const line = bought.find((entry) => entry.hrid === piece.hrid && entry.level === level);
        const buys = line ? line.count || 1 : 0;
        const copies = heldCopies(piece.hrid, held)
            .filter((copy) => copy.level === level)
            .reduce((sum, copy) => sum + copy.weight, 0);
        if (copies < count - buys) missing.push(pieceText(piece));
    }
    // A talisman the character rerolled or lost since. An unread list says nothing
    if (dataManager.hasTalismansLoaded?.()) {
        const ownership = createTalismanOwnership(base.talismans, dataManager.getCharacterTalismans());
        for (const { modifiers } of ownership.missing(build.talismans)) {
            missing.push(`Talisman (${linesText(modifiers, gameData().talismanModifierDetailMap)})`);
        }
    }
    // Up to budget, food and coffee may be bought as they are used, and are priced so
    return mode === 'owned' ? missing.concat(goneFromBar(base, build, held)) : missing;
}

/** New food and coffee of a build the character holds none of */
function goneFromBar(base, build, held) {
    const bar = ({ food, drinks }) => [...(food || []), ...(drinks || [])].map((e) => e?.hrid).filter(Boolean);
    const had = new Set(bar(base));
    return [...new Set(bar(build))]
        .filter((hrid) => !had.has(hrid) && !heldCopies(hrid, held).length)
        .map((hrid) => itemName(hrid));
}

/** The other loadouts, skilling ones too. The game lets one copy serve them all, so what they wear is free to use */
function otherLoadouts(store, { id, name }) {
    const wornNow = (saved) => (id ? String(saved.id) === String(id) : Boolean(name) && saved.name === name);
    return (store.getAllSnapshots?.() || [])
        .filter((saved) => !(saved.actionTypeHrid === COMBAT && wornNow(saved)))
        .map((saved) => ({
            name: String(saved.name || 'a loadout with no name'),
            isCombat: saved.actionTypeHrid === COMBAT,
            talismanIds: new Set(
                Object.values(saved.talismanIdMap || {})
                    .filter(Boolean)
                    .map(String)
            ),
            pieces: new Set(
                store
                    .resolveEquipment(saved)
                    .map((piece) => pieceKey({ hrid: piece.itemHrid, enhancementLevel: piece.enhancementLevel }))
            ),
        }));
}

const pieceKey = (piece) => `${piece.hrid}@${piece.enhancementLevel || 0}`;

/** Pieces of `build` that `from` does not have on, copy by copy */
function newPieces(from, build) {
    const on = Object.values(from.equipment || {})
        .filter((piece) => piece?.hrid)
        .map(pieceKey);
    return Object.values(build.equipment || {}).filter((piece) => {
        if (!piece?.hrid) return false;
        const at = on.indexOf(pieceKey(piece));
        if (at >= 0) on.splice(at, 1);
        return at < 0;
    });
}

/**
 * The gear a build takes off that is free to sell: a copy stays for the other loadouts that wear it, of any kind, and
 * for the build itself.
 */
function freeToSell(base, build, others) {
    const inventory = dataManager.getInventory?.() || [];
    const left = new Map();
    return newPieces(build, base).filter((piece) => {
        const key = pieceKey(piece);
        if (!left.has(key)) {
            const held = heldCopies(piece.hrid, inventory)
                .filter((copy) => copy.level === (piece.enhancementLevel || 0))
                .reduce((sum, copy) => sum + copy.weight, 0);
            const inBuild = Object.values(build.equipment).filter((on) => on?.hrid && pieceKey(on) === key).length;
            const kept = Math.max(inBuild, others.some(({ pieces }) => pieces.has(key)) ? 1 : 0);
            left.set(key, held - kept);
        }
        left.set(key, left.get(key) - 1);
        return left.get(key) >= 0;
    });
}

/** Whether a piece could be sold but has no price now. One the market does not take brings nothing, for certain */
const isUnpricedSale = (hrid, level) => gameData().itemDetailMap?.[hrid]?.isTradable && !hasSalePrice(hrid, level);

/**
 * What the gear a build takes off would sell for.
 * @returns {{sale: number, saleAtLeast: boolean}} `saleAtLeast` when some of it has no price now
 */
function saleOf(base, build, others) {
    const pieces = freeToSell(base, build, others).map((piece) => [piece.hrid, piece.enhancementLevel || 0]);
    return {
        sale: pieces.reduce((sum, piece) => sum + sellValue(...piece), 0),
        saleAtLeast: pieces.some((piece) => isUnpricedSale(...piece)),
    };
}

/** The same by the rows' own bills, which leave out a piece an upgrade uses up */
function saleOfBills(bills, free) {
    const left = free.map(pieceKey);
    const sold = { sale: 0, saleAtLeast: false };
    for (const { credits, credit } of bills) {
        const lines = (credits || []).filter((line) => {
            const at = left.indexOf(pieceKey(line));
            if (at >= 0) left.splice(at, 1);
            return at >= 0;
        });
        const worth = lines.reduce((sum, line) => sum + (line.price || 0), 0);
        sold.sale += Math.min(worth, credit || 0);
        sold.saleAtLeast ||= lines.some((line) => line.noSalePrice && isUnpricedSale(line.hrid, line.enhancementLevel));
    }
    return sold;
}

const NO_SALE = { sale: 0, saleAtLeast: false };

/**
 * What a plan takes to buy, and what the gear it replaces would bring. On the search's own prices, like the other
 * builds; a plan it cannot price in full (a piece enhanced yourself, a house room) by the rows' own bills.
 * @returns {{priced: boolean, cost: number|null, sale: number, saleAtLeast: boolean, costs: Array<number|null>}} `costs` a pick, bills only
 */
function planMoney(plan, { base, ledger, others, data }) {
    const { known, coins } = ledger.explainCost(plan.build);
    if (known) {
        return { priced: true, cost: coins, ...(coins > 0 ? saleOf(base, plan.build, others) : NO_SALE), costs: [] };
    }
    const bills = plan.picks.map(({ candidate }) => explainUpgradeCost(candidate, data, true));
    const costs = bills.map((bill) => (Number.isFinite(bill?.net) && Number.isFinite(bill.gross) ? bill.gross : null));
    const cost = costs.includes(null) ? null : costs.reduce((sum, gross) => sum + gross, 0);
    return {
        priced: false,
        cost,
        ...(cost > 0 ? saleOfBills(bills, freeToSell(base, plan.build, others)) : NO_SALE),
        costs,
    };
}

// --- Prices since --------------------------------------------------------------------------------------------------

/** What one simulated build uses up and drops in an hour, at the prices the search held */
function hourlyOf(result, { data, hrid, priceCache, objective }) {
    const hours = result.simulatedTime / 3600e9;
    const { dropEntries } = calculateSimRevenue(result, data, hrid, hours, { priceCache });
    return {
        used: Object.entries(result.consumablesUsed?.[hrid] || {}).map(([item, count]) => [
            item,
            count / hours,
            priceCache.get(`buy|${item}`)?.unitCost || 0,
        ]),
        // On EXP no figure shown counts what drops
        drops:
            objective === 'profit'
                ? dropEntries.map(({ itemHrid, countPerHour, unitValue }) => [itemHrid, countPerHour, unitValue])
                : [],
    };
}

/** Whether the character holds every copy of a piece a build wears */
function isHeldFor(build, hrid, level) {
    const wanted = Object.values(build.equipment).filter(
        (piece) => piece?.hrid === hrid && (piece.enhancementLevel || 0) === level
    ).length;
    const held = heldCopies(hrid, dataManager.getInventory?.() || [])
        .filter((copy) => copy.level === level)
        .reduce((sum, copy) => sum + copy.weight, 0);
    return held >= wanted;
}

/**
 * Whether today's prices tell another story than a kept answer: something to buy is no longer listed, or what it all
 * costs to buy, the food and coffee an hour or the profit an hour of a build shown would move by more than 5%.
 * @param {Object} record - A kept answer
 * @param {Object} data - Game data payload
 * @returns {string|null} In words
 */
function priceMove(record, data) {
    const moved = (was, now) => Math.abs(now - was) > PRICE_MOVE * Math.abs(was);
    let [was, now] = [0, 0];
    for (const { hrid, level, count = 1, coins, unit } of record.bought) {
        const isAbility = Boolean(data.abilityDetailMap?.[hrid]);
        // Bought since, or learned: its price no longer matters
        if (isAbility ? booksPrice(hrid, level, data) === 0 : isHeldFor(record.build, hrid, level)) continue;
        const price = listedPrice(isAbility ? bookOf(hrid) : hrid, isAbility ? 0 : level, data);
        if (price == null) {
            const what = isAbility ? `books for ${abilityName(hrid)}` : pieceText({ hrid, enhancementLevel: level });
            return `There is no market price for ${what} now. Search again.`;
        }
        was += coins;
        // By the price of one book, so that some of them bought or read since is no move of the price
        now += isAbility ? (unit > 0 ? (coins * price) / unit : coins) : price * count;
    }
    if (moved(was, now)) {
        return `Prices moved since this search: what to buy now costs ${coinsText(now)}, not ${coinsText(was)}. Search again.`;
    }
    const items = record.hourly.flatMap(({ used }) => used.map(([hrid]) => hrid));
    const prices = seedSimPriceCache(new Map(), data, { zoneHrid: null, consumableHrids: items });
    for (const { used, drops } of record.hourly) {
        const sum = (rows, priceOf) => rows.reduce((total, [hrid, count, at]) => total + count * priceOf(hrid, at), 0);
        const [spent, spend] = [
            sum(used, (_hrid, at) => at),
            sum(used, (hrid) => prices.get(`buy|${hrid}`)?.unitCost || 0),
        ];
        const profit = record.objective === 'profit';
        const [made, make] = [
            sum(drops, (_hrid, at) => at) - spent,
            sum(drops, (hrid) => dropUnitValue(hrid).unitValue) - spend,
        ];
        if (moved(spent, spend) || (profit && moved(made, make))) {
            return `Prices moved since this search: ${profit ? 'profit or ' : ''}food and coffee an hour would change by more than ${PRICE_MOVE * 100}%. Search again.`;
        }
    }
    return null;
}

/** Whether the character's levels allow the belt a row would put on; a row that does not apply is left to fail later */
function wearsAllowedBelt(base, candidate, ledger, data) {
    try {
        return ledger.mayWear(applyCandidateToDTO(base, candidate, data));
    } catch {
        return true;
    }
}

/**
 * The analysis rows as builds this search could reach, at the ledger's own cost.
 * @returns {Promise<Array<Object>>} Rows within the budget, `cost` as the ledger has it
 */
async function reachableRows({ rows, base, ledger, budget, onHand, data, stopped }) {
    const within = [];
    let began = performance.now();
    for (const row of rows) {
        if (performance.now() - began > SLICE_MS) {
            await yieldToBrowser();
            if (stopped()) return [];
            began = performance.now();
        }
        let build;
        try {
            build = applyCandidateToDTO(base, row.candidate, data);
        } catch {
            continue;
        }
        const cost = ledger.costOf(build);
        if (!Number.isFinite(cost) || cost > budget) continue;
        if (onHand && ![...(build.food || []), ...(build.drinks || [])].every((e) => !e?.hrid || onHand.has(e.hrid))) {
            continue;
        }
        within.push({ ...row, cost, candidate: { ...row.candidate, cost } });
    }
    return within;
}

// --- The section ---------------------------------------------------------------------------------------------------

export class BestBuildSection {
    /**
     * @param {Object} host - The Combat Sim panel: `_bestBuildSetup`, `_bestBuildPlan`, `_isBusy`,
     *   `_budgetConfirmRunning`, `_testRulesRefusal`, `_setStatus`, `_refreshAnalysisNote`, `_editor`
     * @param {Object} tools - From the panel's module, which this one cannot import
     * @param {(dto: Object) => string} tools.signatureOf - `buildDtoSignature`
     * @param {() => Object} tools.pricingStamp - `triggerPricingStamp`
     */
    constructor(host, { signatureOf, pricingStamp }) {
        this.host = host;
        this._signatureOf = signatureOf;
        this._pricingStamp = pricingStamp;
        this.root = null;
        this._token = 0;
        this._onSwitch = () => this._reset();
        this._onArrive = () => this._readCharacter();
        this._blank();
    }

    /** Everything that belongs to one character */
    _blank() {
        this._running = false;
        this._abort = null;
        this._progress = '';
        this._message = '';
        /** Fight → its last answer */
        this._answers = new Map();
        /** The two pickers were changed by hand, so a saved record read later does not replace them */
        this._touched = false;
    }

    /** Whether a search is in flight */
    isBusy() {
        return this._running;
    }

    /**
     * For the panel's other run buttons: true, with a line in the panel's footer, while a search runs.
     * @returns {boolean}
     */
    refuses() {
        if (!this._running) return false;
        this.host?._setStatus?.('A best build search is running. Stop it at the foot of the Upgrade tab first.');
        return true;
    }

    /** "Searching: 1,200 of up to 6,000 h simulated" */
    progressText() {
        return this._progress;
    }

    mount(container) {
        if (this.root) return;
        this.root = element('div', null, { class: ROOT });
        this.root.style.flexShrink = '0';
        this.root.style.borderTop = `1px solid ${GAME_COLORS.border}`;
        this.root.appendChild(element('style', panelStyle(ROOT)));
        this.root.appendChild(this._form());
        this._answer = element('div', null, { 'data-answer': '' });
        this._answer.style.cssText = 'display:flex; flex-direction:column; gap:6px;';
        this.root.appendChild(this._answer);
        container.appendChild(this.root);
        dataManager.on?.('character_switching', this._onSwitch);
        dataManager.on?.('character_initialized', this._onArrive);
        this._readCharacter();
    }

    /** Let go of everything: the run, the nodes and the listeners */
    detach() {
        this._reset({ draw: false });
        dataManager.off?.('character_switching', this._onSwitch);
        dataManager.off?.('character_initialized', this._onArrive);
        this.root?.remove();
        this.root = null;
        this._answer = null;
    }

    /** Stop the search. No build is shown from it */
    stop() {
        this._abort?.abort();
    }

    /** The tab was opened, or the budget or the analysis above changed */
    onShow() {
        if (this.root) this._render();
    }

    _reset({ draw = true } = {}) {
        this._abort?.abort();
        this._token++;
        this._blank();
        if (!draw || !this.root) return;
        this._field('mode').value = 'owned';
        this._field('size').value = isMobileMode() ? 'quick' : 'standard';
        this._setRunning(false);
        this._render();
    }

    /** What was kept for the character being played. Never rejects: nothing awaits it */
    async _readCharacter() {
        const characterId = dataManager.getCurrentCharacterId?.();
        const token = this._token;
        if (characterId == null) return;
        try {
            const [inputs, stored] = await Promise.all([
                storage.getJSON(`${BEST_BUILD_INPUTS_KEY}_${characterId}`, 'settings', null),
                storage.getJSON(`${BEST_BUILD_KEY}_${characterId}`, 'settings', null),
                // Whether the player's own prices changed since can only be told once they are read
                getCustomPriceOverridesAsync(),
            ]);
            // A search begun since moved the token; what was kept is still this character's
            if (!this.root || dataManager.getCurrentCharacterId?.() !== characterId) return;
            for (const [key, record] of keptAnswers(stored, gameData())) {
                if (!this._answers.has(key)) this._answers.set(key, record);
            }
            if (token === this._token && !this._touched && inputs?.v === VERSION) {
                if (['owned', 'budget'].includes(inputs.mode)) this._field('mode').value = inputs.mode;
                if (SIZES[inputs.size]) this._field('size').value = inputs.size;
            }
            this._render();
        } catch (error) {
            console.error('[BestBuild] Reading what was kept failed:', error);
        }
    }

    _field(name) {
        return this.root.querySelector(`[data-field="${name}"]`);
    }

    _form() {
        const form = element('div');
        form.style.cssText = 'display:flex; flex-direction:column; gap:6px;';
        const title = element('strong', 'Best build for this fight');
        title.style.color = GAME_COLORS.text;
        form.appendChild(title);

        const select = (field, label, options) => {
            const node = element('select', null, {
                'data-field': field,
                'aria-label': label,
                class: 'toolasha-select',
            });
            for (const [value, text] of options) node.appendChild(element('option', text, { value }));
            node.addEventListener('change', () => {
                this._touched = true;
                this._saveInputs();
                this._render();
            });
            return node;
        };
        const mode = select('mode', 'What the build may use', [
            ['owned', 'What I own'],
            ['budget', 'Up to budget'],
        ]);
        const size = select('size', 'How long to search', Object.entries(SIZES));
        size.value = isMobileMode() ? 'quick' : 'standard';

        const search = element('button', 'Search', { type: 'button', 'data-action': 'search' });
        const stop = element('button', 'Stop', { type: 'button', 'data-action': 'stop' });
        this._style(search, 'primary');
        this._style(stop, 'quiet');
        stop.style.display = 'none';
        search.addEventListener('click', () => this.start());
        stop.addEventListener('click', () => this.stop());

        const row = element('div', null, { 'data-row': '' });
        row.append(mode, size, search, stop, element('span', '', { 'data-progress': '', 'data-dim': '' }));
        form.appendChild(row);
        form.appendChild(element('div', '', { 'data-basis': '', 'data-dim': '' }));
        return form;
    }

    _style(button, variant) {
        styleGameButton(button, variant, true);
        button.style.height = 'auto';
        button.style.minHeight = '24px';
    }

    async _saveInputs() {
        const characterId = dataManager.getCurrentCharacterId?.();
        if (characterId == null) return;
        const record = { v: VERSION, mode: this._field('mode').value, size: this._field('size').value };
        try {
            await storage.setJSON(`${BEST_BUILD_INPUTS_KEY}_${characterId}`, record, 'settings');
        } catch (error) {
            console.error('[BestBuild] Saving the choices failed:', error);
        }
    }

    _setRunning(running) {
        if (!this.root) return;
        this.root.querySelector('[data-action="search"]').style.display = running ? 'none' : '';
        this.root.querySelector('[data-action="stop"]').style.display = running ? '' : 'none';
        this._showProgress(running ? this._progress : '');
    }

    _showProgress(text) {
        this._progress = text;
        const node = this.root?.querySelector('[data-progress]');
        if (node) node.textContent = text;
    }

    _say(text) {
        this._message = text;
        this._render();
    }

    /**
     * Why the setup on screen cannot be searched, in the player's words, or null.
     * @param {Object} setup - `_bestBuildSetup()`
     * @param {'owned'|'budget'} mode
     * @returns {string|null}
     */
    _refusal(setup, mode) {
        const { players, selfHrid, metric } = setup;
        if (dataManager.getCurrentCharacterId?.() == null || !gameData().itemDetailMap || !players?.length) {
            return 'Your character or the game data has not loaded yet. Try again in a moment.';
        }
        if (!setup.zoneHrid) return 'Pick a zone on the Configure tab first.';
        if (setup.isDungeon) {
            return 'This searches a solo fight in a zone, not a dungeon. Pick another zone on the Configure tab.';
        }
        if (setup.comparingZones) return 'Compare zones is ticked. Untick it: this searches one fight.';
        if (players.length > 1) {
            return `This searches for one player, and ${players.length} are loaded. Press Reset to Me on the Configure tab first.`;
        }
        if (selfHrid == null || players[0].hrid !== selfHrid) {
            return 'The player loaded is not the character you are playing. Press Reset to Me on the Configure tab first.';
        }
        if (!OBJECTIVES[metric.key]) {
            return `The budget is set to improve ${metric.label}. This searches for Profit/hr or EXP/hr: pick one of them in the Budget section of the Analyze results.`;
        }
        if (mode === 'budget') {
            if (cannotBuy()) {
                const who = isIronCowCharacter() ? 'An Iron Cow cannot' : 'Iron Cow Mode is on, so you do not';
                return `${who} buy on the market. Pick What I own.`;
            }
            if (setup.budget === null) {
                return 'No budget is set. Press Analyze, then enter one in the Budget section, or pick What I own.';
            }
        }
        if ((mode === 'budget' || metric.key === 'profit') && !marketAPI.isLoaded?.()) {
            return 'Market prices have not loaded yet. Try again in a moment.';
        }
        const missing = notYours(players[0]);
        if (missing.length) {
            const rest = missing.length > 3 ? ` and ${missing.length - 3} more` : '';
            return `The build on Configure has things you do not have: ${missing.slice(0, 3).join(', ')}${rest}. Press Reset to Me there first.`;
        }
        return null;
    }

    /** The Search button */
    async start() {
        if (!this.root || this._running) return;
        this._message = '';
        const rules = this.host._testRulesRefusal?.('The best build search');
        if (rules) return this._say(rules);
        if (this.host._isBusy?.() || this.host._budgetConfirmRunning?.()) {
            return this._say('Another simulation is running. Stop it or wait for it to finish.');
        }
        const mode = this._field('mode').value === 'budget' ? 'budget' : 'owned';
        const size = SIZES[this._field('size').value] ? this._field('size').value : 'standard';
        const setup = this.host._bestBuildSetup();
        const refusal = this._refusal(setup, mode);
        if (refusal) return this._say(refusal);

        const characterId = dataManager.getCurrentCharacterId();
        const token = ++this._token;
        const controller = new AbortController();
        const current = () =>
            token === this._token && Boolean(this.root) && dataManager.getCurrentCharacterId?.() === characterId;
        this._abort = controller;
        this._running = true;
        this._progress = 'Starting';
        this._setRunning(true);
        this._render();
        this.host._setStatus?.('Searching for the best build…');
        this._saveInputs();

        let record = null;
        try {
            record = await this._search({ setup, mode, size, current, signal: controller.signal });
        } catch (error) {
            if (current()) {
                console.error('[BestBuild] The search failed:', error);
                this._message = `The search failed: ${error?.message || 'unknown error'}`;
            }
        } finally {
            if (token === this._token) {
                this._running = false;
                this._abort = null;
                this._setRunning(false);
            }
        }
        if (!current()) return;
        const earlier = record && this._answers.get(fightKey(record.fight));
        // Searching again from the build found earlier and finding nothing more is no reason to lose it. Once it is
        // worn in the game, though, it is what the player has, and the new answer says to keep it
        if (
            earlier &&
            earlier.shown !== 'worn' &&
            record.shown === 'worn' &&
            record.notWorn &&
            this._signatureOf(record.base) === this._signatureOf(earlier.build)
        ) {
            // The answer it came from stays on screen, so this is the only place to say the talismans went untried
            const cut = record.extrasStopped
                ? ' You stopped it before your talismans and belts were all tried.'
                : record.untried === 'failed' || record.untried === 'sims'
                  ? ' Trying your talismans and belts failed.'
                  : '';
            this._message = `Searched on from the build below, for ${OBJECTIVES[record.objective]}: nothing clearly better was found, so it stays.${cut} To measure it against your own build again, press Reset to Me on Configure, then Search.`;
        } else if (
            earlier?.talismansSearched &&
            // This one never got through its talismans, so it says nothing against one that did
            (record.extrasStopped || record.untried === 'failed' || record.untried === 'sims') &&
            earlier.objective === record.objective &&
            this._signatureOf(earlier.base) === this._signatureOf(record.base) &&
            shownFigure(earlier) > shownFigure(record)
        ) {
            const why = record.extrasStopped ? 'Stopped' : 'Trying talismans and belts failed';
            this._message = `${why}. The answer from your earlier search, which tried them, is better, so it stays.`;
        } else if (record) {
            this._answers.set(fightKey(record.fight), record);
            this._keep(characterId, record);
        }
        this.host._setStatus?.(record ? 'The best build search ended.' : this._message);
        this._render();
    }

    /**
     * One search, from the setup taken when Search was pressed.
     * @returns {Promise<Object|null>} The answer to keep, or null with `_message` set (or nothing to say, when the
     *   character changed)
     */
    async _search({ setup, mode, size, current, signal }) {
        const data = buildGameDataPayload();
        const base = structuredClone(setup.players[0]);
        const objective = setup.metric.key;
        const owned = mode === 'owned';
        const budget = owned ? 0 : setup.budget;
        const stopped = () => signal.aborted || !current();
        const say = (text) => {
            // Never on the next character's section
            if (current()) this._message = text;
            return null;
        };
        const notWorn = setup.notWorn && !this._isWornInGame(base, setup.selfHrid);
        const STOPPED = 'Stopped. A build is only shown once it has been checked, so there is none from this search.';

        // Taken before anything is priced: a price set while it runs makes the answer out of date, not current
        const stamp = this._stamp(setup.communityBuffs);
        const store = loadoutSnapshot() || bundledLoadoutSnapshot;
        await store.whenReady?.();
        await yieldToBrowser();
        if (stopped()) return say(STOPPED);

        const others = otherLoadouts(store, setup.loadout);
        const ledger = buildMoves({ base, gameData: data, mode, budget });
        // For the search before the talismans are tried, a build that changes one has no price, so a row of the
        // Analyze above that does is no start for it
        const wornTalismans = JSON.stringify(base.talismans);
        const moved = (build) => JSON.stringify(build.talismans) !== wornTalismans;
        const startLedger = {
            ...ledger,
            costOf: (build) => (moved(build) ? Infinity : ledger.costOf(build)),
            explainCost: (build) => {
                const bill = ledger.explainCost(build);
                return moved(build) ? { ...bill, known: false } : bill;
            },
        };
        await yieldToBrowser();
        if (stopped()) return say(STOPPED);

        const starts = await this._starts({
            setup,
            base,
            ledger: startLedger,
            owned,
            budget,
            objective,
            data,
            stopped,
        });
        if (stopped()) return say(STOPPED);

        // One set of prices for every run, Analyze's included, held from the start
        const priceCache = seedSimPriceCache(new Map(starts.priceCache), data, {
            zoneHrid: setup.zoneHrid,
            consumableHrids: Object.values(data.itemDetailMap)
                .filter((item) => item?.consumableDetail?.usableInActionTypeMap?.[COMBAT])
                .map((item) => item.hrid),
        });
        const plan = starts.plan
            ? planMoney({ build: starts.plan, picks: starts.picks }, { base, ledger: startLedger, others, data })
            : null;

        /** One simulation of the final check for each build, to tell later what its figures were priced at */
        const checked = new Map();
        const most = BUILD_SEARCH_SIZES[size].hours;
        const extra = ledger.extraMoves.length ? Math.floor(most * EXTRAS_SHARE) : 0;
        // What they find is then checked, on hours of its own
        const all = extra ? extra + BUILD_VERIFY.seeds * BUILD_VERIFY.hours : 0;
        let stage = 'search';
        let hours = 0;
        const progress = () => {
            if (!current()) return;
            const done = Math.round(hours).toLocaleString();
            const then = extra ? `, then up to ${all.toLocaleString()} h on talismans and belts` : '';
            const tried = `${done} of up to ${all.toLocaleString()} h simulated`;
            const texts = {
                search: `Searching: ${done} of up to ${most.toLocaleString()} h simulated${then}`,
                verify: `Checking the result: ${done} h simulated`,
                extras: `Trying talismans and belts: ${tried}`,
                confirm: `Checking talismans and belts: ${tried}`,
            };
            this._showProgress(texts[stage]);
        };
        const run = await runBuildSearch({
            base,
            moves: ledger.moves,
            extraMoves: ledger.extraMoves,
            guess: ledger.guess,
            costOf: startLedger.costOf,
            extraCostOf: ledger.costOf,
            budget,
            single: starts.single,
            plan: starts.plan,
            size,
            objective,
            gameData: data,
            playerDTOs: [base],
            zoneHrid: setup.zoneHrid,
            difficultyTier: setup.difficultyTier,
            communityBuffs: setup.communityBuffs,
            priceCache,
            signal,
            simulate: async (params, onProgress, options) => {
                const result = await runSimulation(params, onProgress, options);
                hours += params.hours;
                const id = this._signatureOf(params.playerDTOs[0]);
                if ((stage === 'verify' || stage === 'confirm') && !checked.has(id)) checked.set(id, result);
                progress();
                return result;
            },
            onProgress: (at) => {
                stage = at.stage;
                // The check of the talismans counts on from their search
                if (stage !== 'confirm') hours = 0;
                progress();
            },
        });
        if (!current()) return null;
        if (run.ending === 'stopped') return say(STOPPED);
        if (run.ending === 'unmeasured') {
            return say('This fight could not be simulated with your build, so nothing can be compared.');
        }
        if (run.ending === 'unpriced-cost') {
            return say(
                `Profit cannot be compared: there is no price for ${names(run.unpricedCosts)}, which this build uses. Set a price for it or pick EXP/hr.`
            );
        }

        const { name } = setup.loadout;
        const [baseLabel, baseName] = !notWorn
            ? [name && !setup.edited ? `Now (loadout ${name})` : 'Worn now', '']
            : setup.edited || !name
              ? ['Set on Configure', 'the build on Configure']
              : [`Loadout ${name}`, `loadout ${name}`];
        const bought = ledger.explainCost(run.build).lines;
        return {
            at: Date.now(),
            fight: { zoneHrid: setup.zoneHrid, difficultyTier: setup.difficultyTier },
            mode,
            size,
            objective,
            budget,
            ironCow: isIronCowCharacter(),
            baseLabel,
            baseName,
            notWorn,
            ending: run.ending,
            shown: run.shown,
            stoppedBy: run.stoppedBy,
            base,
            build: run.build,
            figures: { ...run.figures, search: run.shown === 'search' ? run.figures.search : null },
            diesMore: run.diesMore,
            unpricedDrops: run.unpricedDrops,
            estimatedCosts: run.estimatedCosts,
            bought,
            talismansSearched: Boolean(run.extras && !run.extras.stopped && !run.extras.untried),
            untried: run.extras?.untried || '',
            leftOut: run.extras?.leftOut || 0,
            extrasStopped: Boolean(run.extras?.stopped),
            talismanSharedWith: talismanSharedWith(
                base,
                run.build,
                dataManager.getCharacterTalismans?.() || [],
                others
            ),
            ...(bought.length ? saleOf(base, run.build, others) : NO_SALE),
            sharedWith: newPieces(base, run.build)
                .map((piece) => ({
                    hrid: piece.hrid,
                    level: piece.enhancementLevel || 0,
                    names: [
                        ...new Set(
                            others.filter((o) => o.isCombat && o.pieces.has(pieceKey(piece))).map((o) => o.name)
                        ),
                    ],
                }))
                .filter((piece) => piece.names.length),
            hourly: [...new Set([base, run.build].map((build) => this._signatureOf(build)))]
                .filter((id) => checked.has(id))
                .map((id) => hourlyOf(checked.get(id), { data, hrid: base.hrid, priceCache, objective })),
            plan: {
                cost: plan?.cost ?? null,
                sale: plan?.sale ?? 0,
                saleAtLeast: plan?.saleAtLeast ?? false,
                priced: plan?.priced ?? false,
                picks: starts.picks.map(({ candidate }, i) => ({
                    text: String(candidate.description || itemName(candidate.upgradeHrid)),
                    hrid: isText(candidate.upgradeHrid) ? candidate.upgradeHrid : null,
                    cost: plan?.costs[i] ?? null,
                })),
                note: starts.plan
                    ? run.figures.plan
                        ? run.planUnaffordable
                            ? "By this search's prices today's plan is over the budget, or has a part it cannot price (enhancing a piece, a house room or the like), so it was compared but not built on."
                            : ''
                        : 'could not be simulated, so it was not compared.'
                    : starts.note,
            },
            stamp,
        };
    }

    /**
     * What the Analyze above already found, as builds to start from: its best single row and its budget plan. Only
     * when it was measured on exactly what this search is; otherwise none, and why.
     */
    async _starts({ setup, base, ledger, owned, budget, objective, data, stopped }) {
        const none = (note) => ({ single: null, plan: null, picks: [], note });
        const { analysis } = setup;
        if (!analysis.results) return none(analysis.why);
        const { results: rows, baseline, context } = analysis.results;
        // A community buff is not part of a build, and a combat level is not something to put on
        // Nor is a row with a belt over the character's level: a plan is shown even when it has no price here
        const usable = rows.filter(
            (r) =>
                r?.candidate &&
                !['community_buff', 'combat_level'].includes(r.candidate.type) &&
                wearsAllowedBelt(base, r.candidate, ledger, data)
        );
        const onHand = new Set([
            ...(dataManager.getInventory?.() || []).map((item) => item.itemHrid),
            ...[...(base.food || []), ...(base.drinks || [])].map((entry) => entry?.hrid),
        ]);
        const within = await reachableRows({
            rows: usable,
            base,
            ledger,
            budget,
            onHand: owned ? onHand : null,
            data,
            stopped,
        });
        if (stopped()) return none('');
        const single = bestSingleRow({ rows: within, base, baseline, objective, budget, gameData: data });
        const plan = await todaysPlanStart({
            rows: owned ? within : usable,
            budget,
            objective,
            context: { ...context, playerDTOs: [base], playerIndex: 0, gameData: data },
            planBudget: (planRows, coins, options) => this.host._bestBuildPlan(planRows, coins, options, { owned }),
            // Only whether it can be worn at once: the final check simulates it whole, beside the others
            confirm: async (picks, where) => {
                const basket = basketAsBuild(picks, where);
                if (!basket.ok) return basket;
                // What it costs is worked out once it is known to fit: `planMoney`
                return { ok: true, totalCost: 0 };
            },
        });
        return {
            single: single?.build ?? null,
            plan: plan.build,
            picks: plan.build ? plan.picks : [],
            note: plan.build
                ? ''
                : plan.picks.length
                  ? `not used: ${plan.reason}`
                  : `the Analyze above found ${owned ? 'nothing you own' : 'nothing within the budget'} that helps.`,
            priceCache: context.priceCache,
        };
    }

    /**
     * Whether a build that is not the one the editor was opened with is on in the game by now: the same gear, abilities,
     * food, coffee and triggers, and nothing else about it edited.
     */
    _isWornInGame(base, selfHrid) {
        const opened = this.host._editor?.getOriginalDTO?.(selfHrid);
        const live = buildPlayerDTO();
        if (!opened || !live) return false;
        const { equipment, abilities, food, drinks, talismans } = base;
        const asKit = { ...opened, equipment, abilities, food, drinks, talismans };
        if (!talismans) delete asKit.talismans;
        if (this._signatureOf(asKit) !== this._signatureOf(base)) return false;
        const kit = (dto) =>
            JSON.stringify([
                Object.entries(dto.equipment || {})
                    .filter(([, piece]) => piece?.hrid)
                    .map(([slot, piece]) => `${slot} ${pieceKey(piece)}`)
                    .sort(),
                talismanListSignature(dto.talismans),
                ...[dto.abilities, dto.food, dto.drinks].map((bar) =>
                    (bar || []).filter(Boolean).map((e) => [e.hrid, rowsKey(conditionsOf(e.hrid, e.triggers))])
                ),
            ]);
        return kit(live) === kit(base);
    }

    /** What the figures of an answer rest on beside the build */
    _stamp(communityBuffs) {
        const { scriptVersion, gameVersion, mode, tickBuy, tickSell, fetchedAt, custom } = this._pricingStamp();
        return {
            script: scriptVersion,
            game: gameVersion,
            pricing: JSON.stringify([mode, Boolean(tickBuy), Boolean(tickSell)]),
            custom: custom ?? null,
            buffs: JSON.stringify(communityBuffs ?? null),
            day: dayOf(fetchedAt),
        };
    }

    /** Keep an answer on this device, beside the other fights' */
    async _keep(characterId, record) {
        const data = gameData();
        try {
            await storage.update(
                `${BEST_BUILD_KEY}_${characterId}`,
                (stored) => {
                    // A newer build's record is not written over
                    if (stored?.v > ANSWER_VERSION) return undefined;
                    const fights = keptAnswers(stored, data).filter(([key]) => key !== fightKey(record.fight));
                    fights.push([fightKey(record.fight), record]);
                    fights.sort(([, a], [, b]) => b.at - a.at);
                    const held = fights.slice(0, KEPT_FIGHTS);
                    const v = held.some(([, answer]) => changesTalismans(answer)) ? ANSWER_VERSION : 2;
                    return { v, fights: Object.fromEntries(held) };
                },
                'settings'
            );
        } catch (error) {
            console.error('[BestBuild] Keeping the answer failed:', error);
        }
    }

    // --- The answer ------------------------------------------------------------------------------------------------

    /** The answer for the fight on screen, whether it is loaded in the editor, and why it is out of date */
    _onScreen(setup) {
        const record = this._answers.get(fightKey(setup));
        if (!record) return null;
        const now = setup.players?.length === 1 ? this._signatureOf(setup.players[0]) : null;
        const loaded = record.shown !== 'worn' && now === this._signatureOf(record.build);
        const same = now === null || now === this._signatureOf(record.base);
        const stamp = this._stamp(setup.communityBuffs);
        const stale = [];
        const picked = this._pickedNow(record, setup);
        if (picked) stale.push(picked);
        if (!same && !loaded) {
            const gear = record.talismansSearched ? 'gear, talismans' : 'gear';
            stale.push(`Your ${gear}, levels, food or abilities on Configure changed since this search. Search again.`);
        }
        // A plan up to a budget can hold pieces still to be enhanced, which are nobody's yet
        const gone =
            record.shown === 'search' || (record.shown === 'plan' && record.mode === 'owned')
                ? noLongerHeld(record)
                : [];
        if (gone.length) stale.push(`You no longer have ${names(gone)}. Search again.`);
        if (stamp.day !== record.stamp.day) stale.push('Prices are from another day than this search. Search again.');
        else if (stamp.pricing !== record.stamp.pricing) {
            stale.push('Your pricing mode or patient tick changed since this search. Search again.');
        } else if (stamp.custom !== null && stamp.custom !== record.stamp.custom) {
            stale.push('Prices you set yourself changed since this search. Search again.');
        } else {
            const move = marketAPI.isLoaded?.() ? priceMove(record, buildGameDataPayload()) : null;
            if (move) stale.push(move);
        }
        if (stamp.buffs !== record.stamp.buffs) {
            stale.push('Community buffs changed since this search. Search again.');
        }
        if (stamp.script !== record.stamp.script || stamp.game !== record.stamp.game) {
            stale.push('Toolasha or the game was updated since this search. Search again.');
        }
        return { record, loaded, stale, canLoad: now !== null && same };
    }

    /** What the pickers and the Budget section ask for now, when the answer on screen is for something else */
    _pickedNow(record, setup) {
        const words = (key, mode, budget) =>
            `${OBJECTIVES[key] || setup.metric.label}, ${mode === 'owned' ? 'what I own' : budget === null ? 'no budget set' : `up to ${coinsText(budget)}`}`;
        const mode = this._field('mode').value;
        const same =
            setup.metric.key === record.objective &&
            mode === record.mode &&
            (mode === 'owned' || setup.budget === record.budget);
        if (same) return '';
        return `This answer is for ${words(record.objective, record.mode, record.budget)}. You now have ${words(setup.metric.key, mode, setup.budget)} picked: press Search for that.`;
    }

    _render() {
        if (!this._answer) return;
        const setup = this.host._bestBuildSetup();
        this.root.querySelector('[data-basis]').textContent = this._basisText(setup);
        this._answer.textContent = '';
        const add = (node) => this._answer.appendChild(node);
        if (this._message) add(element('div', this._message, { 'data-message': '' }));
        const shown = this._running ? null : this._onScreen(setup);
        if (!shown) return;

        const { record, loaded, stale } = shown;
        add(element('div', `Found ${this._ageText(record)}.`, { 'data-dim': '', 'data-age': '' }));
        let box = null;
        for (const { role, text, hrid } of answerLines(record, stale)) {
            const line = hrid
                ? iconLine(hrid, text, { 'data-line': role })
                : element('div', text, { 'data-line': role });
            if (role === 'verdict') {
                line.style.fontWeight = '700';
                if (record.ending === 'better') line.style.color = GAME_COLORS.good;
            }
            if (role === 'stale' || role === 'deaths') line.style.color = GAME_COLORS.bad;
            if (role === 'heading') line.style.fontWeight = '700';
            if (role === 'note') line.setAttribute('data-dim', '');
            if (['worn', 'plan', 'best'].includes(role)) {
                if (!box) box = add(element('div', null, { 'data-box': '' }));
                box.appendChild(line);
            } else {
                add(line);
            }
        }
        if (record.shown === 'worn') return;

        const row = element('div', null, { 'data-row': '' });
        const load = element('button', loaded ? 'Loaded in the editor' : 'Load into the editor', {
            type: 'button',
            'data-action': 'load',
            title: 'Puts this build in the Configure tab. Your loadout in the game is not changed.',
        });
        const copy = element('button', 'Copy as text', { type: 'button', 'data-action': 'copy' });
        this._style(load, 'primary');
        this._style(copy, 'quiet');
        load.disabled = loaded;
        load.addEventListener('click', () => this._load());
        copy.addEventListener('click', () => this._copy());
        row.append(load, copy);
        add(row);
    }

    _basisText({ zoneHrid, difficultyTier, metric, budget }) {
        if (!zoneHrid) return 'Searches your whole build for the zone picked on the Configure tab.';
        const spend =
            this._field('mode').value === 'budget'
                ? budget === null
                    ? ', no budget set'
                    : `, up to ${coinsText(budget)}`
                : '';
        return `Searches your whole build for ${placeText({ zoneHrid, difficultyTier })}, ${metric.label}${spend}. The budget and what to improve come from the Budget section of the Analyze results.`;
    }

    _ageText(record) {
        const age = formatRelativeTime(Math.max(0, Date.now() - record.at));
        return age === 'Just now' ? 'just now' : `${age} ago`;
    }

    /** The Load into the editor button: the sim's editor only, never the game */
    _load() {
        this._message = '';
        if (this.host._isBusy?.() || this.host._budgetConfirmRunning?.()) {
            return this._say('A run is going. Stop it or wait for it to finish, then load the build.');
        }
        const setup = this.host._bestBuildSetup();
        const shown = this._onScreen(setup);
        if (!shown) return this._render();
        const self = setup.players?.[0]?.hrid;
        const loaded =
            shown.canLoad && self === setup.selfHrid && this.host._editor?.applyBuild?.(self, shown.record.build)?.ok;
        if (!loaded) {
            return this._say(
                'Not loaded: the build on Configure is not the one this was searched from. Press Reset to Me there, or search again.'
            );
        }
        this.host._refreshAnalysisNote?.();
        this.host._setStatus?.('Loaded on the Configure tab. Press Simulate to use it. The game is unchanged.');
        this._render();
    }

    async _copy() {
        const shown = this._onScreen(this.host._bestBuildSetup());
        if (!shown) return;
        const { record, stale } = shown;
        const text = [
            'Best build for this fight',
            ...answerLines(record, stale).map(({ role, text: line }) => (role === 'change' ? `- ${line}` : line)),
        ].join('\n');
        try {
            await navigator.clipboard.writeText(text);
            this.host._setStatus?.('Copied the build.');
        } catch (error) {
            console.error('[BestBuild] Copying the build failed:', error);
            this.host._setStatus?.('Could not copy to the clipboard.');
        }
    }
}
