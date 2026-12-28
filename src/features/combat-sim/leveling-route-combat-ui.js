/**
 * The Combat Sim's Route tab: which zone, tier and charm to fight in, level by level, to reach a combat goal soonest
 * or with the most coins an hour, beside what staying where you are would give.
 *
 * The search is `leveling-route-combat.js`. This module reads the inputs and the character, runs it, and draws the
 * answer. Built by `combat-sim-ui.js` into its own tab container; everything it owns (nodes, listeners, the run in
 * flight) is let go by {@link CombatRouteTab#detach}.
 *
 * - Always the character being played, never the players loaded on Configure.
 * - One run at a time in the whole panel: it refuses while anything else runs, and {@link CombatRouteTab#refuses}
 *   refuses the panel's other runs while it does.
 * - Its own AbortController stops it: Stop, teardown and a character switch. Closing the panel leaves it running.
 * - The answer is kept while the panel is open, never saved. The inputs are saved per character, on this device only.
 * - Names from game data are set as text.
 */

import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { captureAccountState } from '../../utils/account-state.js';
import { combatLevel } from '../../utils/combat-level.js';
import { runningAction } from '../../utils/combat-actions.js';
import { formatKMB, parseKMB } from '../../utils/formatters.js';
import { GAME_COLORS, styleGameButton } from '../../utils/game-look.js';
import { maxLevel } from '../../utils/game-maximums.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { combatRoute, routeAge } from './leveling-route-combat.js';
import { getCombatZones } from './combat-sim-adapter.js';
import { simEntityIconHtml } from './sim-entity-label.js';

const COMBAT = '/action_types/combat';
/** `toolasha_local_` keys stay on this device: see `sync-payload.js` */
export const ROUTE_INPUTS_KEY = 'toolasha_local_combatRouteInputs';
const INPUTS_VERSION = 1;
const SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
/** A route of the engine's own measurement takes 200 to 250 fights of 100 hours */
export const TYPICAL_FIGHTS = 220;

const PHASES = {
    charms: 'Reading your charms',
    zones: 'Trying zones',
    confirm: 'Checking the best again',
    stay: 'Working out staying',
};

/**
 * The rules of a section of this panel, under its own class: wrapping, fields, boxes, dim text and touch heights.
 * The Best build section shares them.
 * @param {string} root - The class of the section's root
 * @returns {string} CSS
 */
export const panelStyle = (root) => `
.${root}, .${root} * { box-sizing:border-box; min-width:0; max-width:100%; overflow-wrap:anywhere; }
.${root} { display:flex; flex-direction:column; gap:8px; padding:10px 14px; font-size:12px;
    color:${GAME_COLORS.text}; }
.${root} [data-row] { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.${root} select, .${root} input { background:${GAME_COLORS.inputBackground}; color:${GAME_COLORS.text};
    border:1px solid ${GAME_COLORS.inputBorder}; border-radius:4px; padding:3px 6px; font-size:12px; min-height:24px; }
.${root} [data-box] { border:1px solid ${GAME_COLORS.border}; border-radius:4px; padding:6px 8px;
    background:${GAME_COLORS.box}; display:flex; flex-direction:column; gap:2px; }
.${root} [data-dim] { color:${GAME_COLORS.textDim}; font-size:11px; }
.${root} summary { cursor:pointer; min-height:24px; line-height:24px; }
@media (pointer: coarse) {
    .${root} button, .${root} select, .${root} input, .${root} summary {
        min-height:32px !important; }
}
`;
const STYLE = `${panelStyle('mwi-csim-route')}
#mwi-csim-tabbar button { min-width:0; padding-left:2px; padding-right:2px; }
`;

// --- Words ---------------------------------------------------------------------------------------------------------

/** `more`: digits past the usual */
const hoursText = (hours, more = 0) => `${Number(hours.toFixed((hours < 10 ? 1 : 0) + more)).toLocaleString()} h`;
export const coinsText = (coins, more = 0) => formatKMB(Math.round(coins), 1 + more);
/** Two figures that are not the same in words that are not the same either, with as many more digits as that takes */
function apart(a, b, words) {
    let pair;
    for (let more = 0; more <= 3; more++) {
        pair = [words(a, more), words(b, more)];
        if (a === b || pair[0] !== pair[1]) break;
    }
    return pair;
}
/** Deaths an hour; those over the limit read as over it */
const deathsText = (deaths, limit = null) => {
    const words = (value, more) => String(Number(value.toFixed(1 + more)));
    return limit !== null && deaths > limit ? apart(deaths, limit, words)[0] : words(deaths, 0);
};
const gameData = () => dataManager.getInitClientData?.() || {};
export const tail = (hrid) =>
    String(hrid || '')
        .split('/')
        .pop();
export const titled = (name) =>
    name
        .split('_')
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
const skillName = (hrid) => gameData().skillDetailMap?.[hrid]?.name || titled(tail(hrid));
export const itemName = (hrid) => gameData().itemDetailMap?.[hrid]?.name || titled(tail(hrid));
const zoneName = (hrid) => gameData().actionDetailMap?.[hrid]?.name || titled(tail(hrid));
export const placeText = ({ zoneHrid, difficultyTier }) => `${zoneName(zoneHrid)} T${difficultyTier}`;
const pieceText = (piece) =>
    `${itemName(piece.itemHrid)}${piece.enhancementLevel ? ` +${piece.enhancementLevel}` : ''}`;
const charmText = (piece) => (piece ? pieceText(piece) : 'no charm');
export const names = (hrids) => {
    const list = hrids.slice(0, 3).map(itemName);
    return hrids.length > 3 ? `${list.join(', ')} and ${hrids.length - 3} more` : list.join(', ');
};

/**
 * Coins an hour of a stage or of staying, in words. Never 0 for unknown.
 * @param {Object} coins - `{known, perHour, unpriced?, partial?, estimated?, limitedBy?, unmeasured?, valuedAt?}`
 * @returns {string}
 */
export function coinRateText(coins) {
    if (!coins?.known || !Number.isFinite(coins.perHour)) {
        return coins?.unpriced?.length
            ? `coins unknown (no price for ${names(coins.unpriced)})`
            : 'coins not worked out';
    }
    const marks = [];
    if (coins.estimated?.length) marks.push('estimated prices');
    if (coins.limitedBy?.length) marks.push('held to what the market buys');
    if (coins.unmeasured?.length) marks.push(`market size unknown for ${names(coins.unmeasured)}`);
    const floor = coins.partial?.length ? 'at least ' : '';
    const rate = coins.valuedAt
        ? `drops worth ${floor}${coinsText(coins.perHour)}/h (${NOT_COINS})`
        : `${floor}${coinsText(coins.perHour)} coins/h`;
    return marks.length ? `${rate} (${marks.join(', ')})` : rate;
}

/** For an Iron Cow drops are worth something and are not sold: said the same way wherever coins would be */
export const NOT_COINS = 'Iron Cow value, not coins';
const isValued = (route) => Boolean(route.coins?.valuedAt ?? route.stay?.coins?.valuedAt ?? route.valuedAt);

const DOUBTS = {
    partial: (items) => `part of what is in ${items} has no price`,
    unmeasured: (items) => `it is not known how much ${items} the market buys`,
    estimated: (items) => `the price of ${items} is only an estimate`,
};
const SIDES = { route: ' (on the route)', stay: ' (where you are)', both: '' };

const stayMissing = (stay) => {
    if (!stay) return 'it was not measured';
    if (stay.status === 'never') return 'your charm gives this goal no XP';
    if (stay.status === 'cannot_clear') return 'you do not clear it at every level of the way';
    if (stay.status !== 'ok') return 'the fights could not be simulated';
    const what = stay.coins?.unpriced?.length ? ` (no price for ${names(stay.coins.unpriced)})` : '';
    return stay.coins?.valuedAt ? `its drops have no known value${what}` : `its coins are not known${what}`;
};

/**
 * The first line of an answer. Empty for a route with no verdict.
 * @param {Object} route - From `combatRoute`
 * @returns {string}
 */
export function verdictText(route) {
    const { verdict, stay, objective } = route;
    if (!verdict) return '';
    const stayed = stay?.status === 'ok';
    const told = verdict === 'better' || verdict === 'worse';
    const coins = objective === 'coins';
    const [hours, stayShort] =
        stayed && told && !coins
            ? apart(route.hours, stay.hours, hoursText)
            : [hoursText(route.hours), stayed ? hoursText(stay.hours) : ''];
    const stayHours = stayed ? `${stay.atLeast ? 'more than ' : ''}${stayShort}` : null;
    const both = coins && stayHours ? ` Route ${hours}, staying ${stayHours}.` : '';

    if (verdict === 'only_route') {
        const why =
            stay?.status === 'never' ? 'Staying never gets there' : 'Staying dies more often than your limit allows';
        return `${why}. The route takes ${hours}.${coins && stayHours ? ` Staying would take ${stayHours}.` : ''}`;
    }
    if (verdict === 'stay_unknown') {
        return `The route takes ${hours}. Nothing to compare with: ${stayMissing(stay)}.${both}`;
    }
    if (verdict === 'no_baseline') return `The route takes ${hours}. No zone picked to compare with.`;
    if (verdict === 'same') {
        return coins
            ? `Stay where you are: it is already the best way, ${coinRateText(route.coins)}. ${hours}.`
            : `Stay where you are: it is already the best way, about ${hours}.`;
    }
    if (coins) return `${coinsVerdict(route)}${both}`;
    const least = stay?.atLeast ? 'At least' : 'About';
    if (verdict === 'better') {
        const [ahead] = apart(stay.hours - route.hours, 0, hoursText);
        return `${least} ${ahead} faster than staying: ${hours} against ${stayHours}.`;
    }
    if (verdict === 'worse') return `Stay where you are: the route takes ${hours}, staying ${stayHours}.`;
    return `No real difference from staying: ${hours} against ${stayHours}. Staying is fine.`;
}

/** The verdict of a route for the most coins that has both sides' figures, in words */
function coinsVerdict(route) {
    const { verdict, stay, unsure = [] } = route;
    const valued = isValued(route);
    const [mine, theirs] = [route.coins, stay.coins];
    const [a, b] = apart(mine.perHour, theirs.perHour, coinsText);
    const floor = (coins) => (coins.partial?.length ? 'at least ' : '');
    const [here, there] = [`${floor(mine)}${a}/h`, `${floor(theirs)}${b}/h`];
    const note = valued ? `; ${NOT_COINS}` : '';
    if (verdict === 'better') {
        const more = `${mine.partial?.length ? 'at least' : 'about'} ${coinsText(mine.perHour - theirs.perHour)}`;
        return valued
            ? `Drops are worth ${more} more an hour than staying (${here} against ${there}${note}).`
            : `Earns ${more} more coins an hour than staying (${here} against ${there}).`;
    }
    if (verdict === 'worse') {
        const what = valued ? 'its drops are worth more an hour' : 'it earns more coins an hour';
        return `Stay where you are: ${what} (${there} against ${here}${note}).`;
    }
    const what = valued ? 'drop value' : 'coins';
    if (verdict === 'not_comparable') {
        const why = unsure.map((each) => `${DOUBTS[each.why](names(each.items))}${SIDES[each.side]}`).join('; ');
        return `The ${what} cannot be compared with staying: ${why}. By what is known, ${here} against ${there}${note}.`;
    }
    return `No real difference in ${what} from staying (${here} against ${there}${note}).`;
}

/**
 * What a run that did not finish as asked has to say; empty for `done`.
 * @param {Object} route
 * @returns {string}
 */
export function statusText(route) {
    const { status, stages = [], reached, goal, fromLevel } = route;
    const what = goal?.skillHrid ? skillName(goal.skillHrid) : 'Combat level';
    const upTo = stages.length ? ' The stages up to there are below.' : ' No stage could be built.';
    switch (status) {
        case 'done':
            return '';
        case 'reached':
            return `You are already at ${what} ${fromLevel}.`;
        case 'above_cap':
            return `${what} ${goal.level ?? goal.combatLevel} cannot be reached: the most is ${route.cap}.`;
        case 'not_trained':
            return `Your weapon and the charms you allow give no ${what} XP. Change the weapon, pick another goal or raise the charm budget.`;
        case 'nothing_clears':
            return `No zone is cleared with your gear from ${what} ${reached} on.${upTo}`;
        case 'too_deadly': {
            const least = Number.isFinite(route.leastDeaths)
                ? ` (the least is ${deathsText(route.leastDeaths, route.maxDeathsPerHour)})`
                : '';
            return `From ${what} ${reached} on every zone you clear is over ${route.maxDeathsPerHour} deaths an hour${least}. Allow more deaths or improve your gear.${upTo}`;
        }
        case 'unpriced':
            return `From ${what} ${reached} on no zone's ${isValued(route) ? 'drops have a known value' : 'coins are known'}. No price for ${names(route.unpriced || [])}.${upTo}`;
        case 'failed':
            return `The simulation failed from ${what} ${reached} on: ${route.reason || 'unknown error'}.${upTo}`;
        case 'stopped':
            if (!stages.length) return 'Stopped before any stage was found.';
            return stages[0].confirmed
                ? `Stopped. The stages reach ${what} ${reached}; they were not compared with staying.`
                : `Stopped. This is the choice so far, to ${what} ${reached}: not checked again and not compared with staying.`;
        case 'character_changed':
            return 'Your character changed, so the search was dropped.';
        default:
            return `The search ended: ${status}.`;
    }
}

const WHY_NOT = {
    budget: ({ cost, after }) =>
        after
            ? `costs ${coinsText(cost)}, more than your charm budget has left after the charms bought first`
            : `costs ${coinsText(cost)}, over your charm budget`,
    coins: ({ cost, after }) =>
        after
            ? `costs ${coinsText(cost)}, more than your coins after the charms bought first`
            : `costs ${coinsText(cost)}, more than your coins`,
    level: () => 'your levels do not allow it',
    no_price: () => 'no price',
    not_bought: ({ cost }) => `costs ${coinsText(cost)}; only a fastest route buys charms`,
    changes_fight: () => 'changes the fight, not only XP',
    not_a_charm: () => 'not a charm',
    failed: ({ reason }) => `its fight could not be simulated (${reason})`,
};
/** Verdicts by which the route is not worth following: nothing is to be bought for it, and it saves nothing */
const NOT_WORTH = new Set(['tie', 'worse', 'same', 'not_comparable']);

/** What the route's charms give apart from what its zones give, against staying */
function splitText({ stay, sameZone, hours }) {
    const part = (saved, least = '') =>
        saved >= 0 ? `saves ${least}${hoursText(saved)}` : `costs ${hoursText(-saved)}`;
    const charm = stay.hours - sameZone.hours;
    // Staying was not followed to the goal: its hours are a floor, so a loss against them says nothing
    const charmPart = stay.atLeast && charm < 0 ? '' : ` The charm ${part(charm, stay.atLeast ? 'at least ' : '')};`;
    return `This zone with the route's charms: ${hoursText(sameZone.hours)}.${charmPart} Moving zones ${part(sameZone.hours - hours)}.`;
}

/**
 * Where the player fights now, or why there is nothing to compare with.
 * @returns {{place: {zoneHrid: string, difficultyTier: number}|null, why: string, skilling?: boolean}} `skilling`: what
 *   is worn now is worn for another skill
 */
export function fightingNow() {
    const action = runningAction(dataManager.getCurrentActions?.() || []);
    if (!action) return { place: null, why: 'You are not doing anything.' };
    const detail = gameData().actionDetailMap?.[action.actionHrid];
    if (detail?.type !== COMBAT) {
        const labyrinth =
            detail?.type === '/action_types/labyrinth' || String(action.actionHrid).startsWith('/actions/labyrinth/');
        return labyrinth
            ? { place: null, why: 'You are in the labyrinth.' }
            : { place: null, why: 'You are not fighting.', skilling: true };
    }
    if (detail.combatZoneInfo?.isDungeon) return { place: null, why: 'You are in a dungeon.' };
    if ((action.partyID ?? 0) !== 0) return { place: null, why: 'You are fighting in a party; a route is solo.' };
    return { place: { zoneHrid: action.actionHrid, difficultyTier: action.difficultyTier || 0 }, why: '' };
}

export const element = (tag, text, attributes = {}) => {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = text;
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    return node;
};

/** A line with a game icon before its text */
export const iconLine = (hrid, text, attributes) => {
    const node = element('div', null, attributes);
    if (hrid) node.innerHTML = simEntityIconHtml(hrid);
    node.appendChild(element('span', text));
    return node;
};

// --- The tab -------------------------------------------------------------------------------------------------------

export class CombatRouteTab {
    constructor(host) {
        this.host = host;
        this.root = null;
        this._onSwitch = () => this._reset();
        this._onArrive = () => this._readCharacter();
        this._token = 0;
        this._blank();
    }

    /** Everything that belongs to one character */
    _blank() {
        this._route = null;
        this._error = '';
        this._running = false;
        this._abort = null;
        this._progress = '';
        /** Fights of earlier runs, good for one login */
        this._kept = new Map();
        /** The inputs were changed by hand, so a saved record read later does not replace them */
        this._touched = false;
        this._picked = null;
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
        this.host?._setStatus?.('A route search is running. Stop it on the Route tab first.');
        return true;
    }

    /** "Trying zones: fight 40 of about 220" */
    progressText() {
        return this._progress;
    }

    mount(container) {
        if (this.root) return;
        this.root = element('div', null, { class: 'mwi-csim-route' });
        this.root.appendChild(element('style', STYLE));
        this.root.appendChild(this._form());
        this._answer = element('div', null, { 'data-answer': '' });
        this._answer.style.cssText = 'display:flex; flex-direction:column; gap:8px;';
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
    }

    /** Stop the search, keeping what it found */
    stop() {
        this._abort?.abort();
    }

    /** The tab was opened */
    onShow() {
        if (!this.root) return;
        if (!this._running) this._defaults();
        this._renderCompare();
        this._render();
    }

    _reset({ draw = true } = {}) {
        this._abort?.abort();
        this._token++;
        this._blank();
        if (!draw || !this.root) return;
        this._field('skill').value = 'attack';
        this._field('level').value = '';
        this._field('objective').value = 'fastest';
        this._field('deaths').value = '1';
        this._field('budget').value = '0';
        this._setRunning(false);
        this._renderCompare();
        this._render();
    }

    /** Fill the form for the character being played. Never rejects: nothing awaits it */
    async _readCharacter() {
        try {
            this._defaults();
            this._syncObjective();
            this._renderCompare();
            const characterId = dataManager.getCurrentCharacterId();
            const token = this._token;
            if (characterId == null) return;
            const saved = await storage.getJSON(`${ROUTE_INPUTS_KEY}_${characterId}`, 'settings', null);
            this._applySaved(saved, characterId, token);
        } catch (error) {
            console.error('[CombatRoute] Reading the inputs failed:', error);
        }
    }

    _applySaved(saved, characterId, token) {
        if (!this.root || token !== this._token || dataManager.getCurrentCharacterId() !== characterId) return;
        if (saved?.v !== INPUTS_VERSION || this._touched || this._running) return;
        // What was saved is the player's own choice: opening the tab must not put the defaults over it
        this._touched = true;
        if (saved.skill === 'combat' || SKILLS.includes(saved.skill)) this._field('skill').value = saved.skill;
        this._field('objective').value = saved.objective === 'coins' ? 'coins' : 'fastest';
        if (saved.maxDeaths >= 0) this._field('deaths').value = String(saved.maxDeaths);
        if (saved.charmBudget >= 0) this._field('budget').value = String(saved.charmBudget);
        const now = this._levelNow(this._field('skill').value);
        this._field('level').value = saved.level > now ? String(saved.level) : String(this._nextTen(now));
        this._syncObjective();
    }

    _field(name) {
        return this.root.querySelector(`[data-field="${name}"]`);
    }

    _levelNow(skill) {
        const rows = dataManager.getSkills?.() || [];
        const at = (name) => rows.find((row) => row.skillHrid === `/skills/${name}`)?.level || 1;
        if (skill !== 'combat') return at(skill);
        return combatLevel(Object.fromEntries(SKILLS.map((name) => [name, at(name)]))).level;
    }

    _nextTen(level) {
        return Math.min(maxLevel(), (Math.floor(level / 10) + 1) * 10);
    }

    /** The skill being trained now (the charm's, else the weapon's own) and its next ten, until the player picks */
    _defaults() {
        if (!this.root || this._touched) return;
        const equipment = dataManager.getEquipment?.();
        const items = gameData().itemDetailMap || {};
        const stat = (slot, name) =>
            items[equipment?.get?.(`/item_locations/${slot}`)?.itemHrid]?.equipmentDetail?.combatStats?.[name];
        const trained = tail(
            stat('charm', 'focusTraining') ||
                stat('two_hand', 'primaryTraining') ||
                stat('main_hand', 'primaryTraining')
        );
        const skill = SKILLS.includes(trained) ? trained : 'attack';
        this._field('skill').value = skill;
        this._field('level').value = String(this._nextTen(this._levelNow(skill)));
    }

    _form() {
        const form = element('div');
        form.style.cssText = 'display:flex; flex-direction:column; gap:6px;';
        const row = (...nodes) => {
            const line = element('div', null, { 'data-row': '' });
            line.append(...nodes);
            form.appendChild(line);
            return line;
        };
        const select = (field, options) => {
            const node = element('select', null, { 'data-field': field, class: 'toolasha-select' });
            for (const [value, label] of options) node.appendChild(element('option', label, { value }));
            return node;
        };
        const input = (field, value, width, attributes = {}) => {
            const node = element('input', null, { 'data-field': field, ...attributes });
            node.value = value;
            node.style.width = width;
            return node;
        };
        const skill = select('skill', [
            ...SKILLS.map((name) => [name, skillName(`/skills/${name}`)]),
            ['combat', 'Combat level'],
        ]);
        skill.value = 'attack';
        row(element('span', 'Goal'), skill, input('level', '', '64px', { type: 'number', min: '1' }));
        const objective = select('objective', [
            ['fastest', 'Fastest'],
            ['coins', 'Most coins an hour'],
        ]);
        row(objective);
        row(
            element('span', 'At most'),
            input('deaths', '1', '56px', { type: 'number', min: '0', step: 'any' }),
            element('span', 'deaths an hour')
        );
        row(element('span', 'Spend on charms at most'), input('budget', '0', '80px'));
        const note = element('div', '', { 'data-dim': '', 'data-budget-note': '' });
        form.appendChild(note);
        form.appendChild(element('div', null, { 'data-compare': '' }));

        const find = element('button', 'Find route', { type: 'button', 'data-action': 'find' });
        const stop = element('button', 'Stop', { type: 'button', 'data-action': 'stop' });
        for (const [button, variant] of [
            [find, 'primary'],
            [stop, 'quiet'],
        ]) {
            styleGameButton(button, variant, true);
            button.style.height = 'auto';
            button.style.minHeight = '24px';
        }
        stop.style.display = 'none';
        find.addEventListener('click', () => this.start());
        stop.addEventListener('click', () => this.stop());
        row(find, stop, element('span', '', { 'data-progress': '', 'data-dim': '' }));
        form.appendChild(
            element('div', 'Searches for your own character, solo. It takes some minutes.', {
                'data-dim': '',
            })
        );

        skill.addEventListener('change', () => {
            this._touched = true;
            form.querySelector('[data-field="level"]').value = String(this._nextTen(this._levelNow(skill.value)));
            this._save();
        });
        for (const node of form.querySelectorAll('input, select[data-field="objective"]')) {
            node.addEventListener('change', () => {
                this._touched = true;
                this._syncObjective(form);
                this._save();
            });
        }
        this._syncObjective(form);
        return form;
    }

    _syncObjective(form = this.root) {
        const objective = form.querySelector('[data-field="objective"]');
        const coins = objective.value === 'coins';
        const ironCow = String(dataManager.getCurrentCharacterGameMode?.() || '').includes('ironcow');
        objective.querySelector('[value="coins"]').textContent = ironCow
            ? 'Most drop value an hour'
            : 'Most coins an hour';
        form.querySelector('[data-field="budget"]').disabled = coins;
        form.querySelector('[data-budget-note]').textContent = coins
            ? 'Only a fastest route buys charms.'
            : '0: only charms you already own. 5M means five million.';
    }

    /** The inputs as they are to be used: 0 is a real answer for deaths and for the budget */
    _inputs() {
        const skill = this._field('skill').value;
        const level = Math.floor(Number(this._field('level').value));
        const deaths = this._field('deaths').value.trim();
        const died = deaths === '' || !Number.isFinite(Number(deaths)) ? 1 : Math.max(0, Number(deaths));
        const budget = parseKMB(this._field('budget').value);
        return {
            skill,
            level: level >= 1 ? level : null,
            objective: this._field('objective').value === 'coins' ? 'coins' : 'fastest',
            maxDeaths: died,
            charmBudget: Number.isFinite(budget) && budget > 0 ? budget : 0,
        };
    }

    async _save() {
        const characterId = dataManager.getCurrentCharacterId();
        if (characterId == null) return;
        try {
            await storage.setJSON(
                `${ROUTE_INPUTS_KEY}_${characterId}`,
                { v: INPUTS_VERSION, ...this._inputs() },
                'settings'
            );
        } catch (error) {
            console.error('[CombatRoute] Saving the inputs failed:', error);
        }
    }

    /** The zone to compare with: the one being fought, or the player's pick */
    _renderCompare() {
        const box = this.root?.querySelector('[data-compare]');
        if (!box) return;
        const { place, why } = fightingNow();
        box.textContent = '';
        if (place) {
            box.appendChild(iconLine(place.zoneHrid, `Compare with: ${placeText(place)}, where you fight now.`));
            return;
        }
        box.appendChild(element('div', `${why} Pick the zone to compare with:`));
        const line = element('div', null, { 'data-row': '' });
        const zone = element('select', null, { 'data-field': 'zone', class: 'toolasha-select' });
        zone.appendChild(element('option', 'None', { value: '' }));
        const zones = getCombatZones(gameData()).filter((each) => !each.isDungeon);
        for (const each of zones) zone.appendChild(element('option', each.name, { value: each.hrid }));
        const tier = element('select', null, { 'data-field': 'tier', class: 'toolasha-select' });
        const fill = () => {
            const most = zones.find((each) => each.hrid === zone.value)?.maxDifficulty || 0;
            tier.textContent = '';
            for (let at = 0; at <= most; at++) tier.appendChild(element('option', `T${at}`, { value: String(at) }));
        };
        zone.value = this._picked?.zoneHrid || '';
        fill();
        tier.value = String(this._picked?.difficultyTier || 0);
        const pick = () => {
            this._picked = zone.value ? { zoneHrid: zone.value, difficultyTier: Number(tier.value) || 0 } : null;
        };
        zone.addEventListener('change', () => {
            fill();
            pick();
        });
        tier.addEventListener('change', pick);
        line.append(zone, tier);
        box.appendChild(line);
    }

    _setRunning(running) {
        if (!this.root) return;
        this.root.querySelector('[data-action="find"]').style.display = running ? 'none' : '';
        this.root.querySelector('[data-action="stop"]').style.display = running ? '' : 'none';
        this._showProgress(running ? this._progress : '');
    }

    _showProgress(text) {
        const node = this.root?.querySelector('[data-progress]');
        if (node) node.textContent = text;
    }

    _onProgress({ phase, point, points, fights }) {
        const where = points > 1 ? ` (point ${point + 1} of ${points})` : '';
        const of =
            fights <= TYPICAL_FIGHTS
                ? `${fights} of about ${TYPICAL_FIGHTS}`
                : `${fights}, more than the usual ${TYPICAL_FIGHTS}`;
        this._progress = `${PHASES[phase] || 'Searching'}${where}: fight ${of}`;
        this._showProgress(this._progress);
    }

    /** The Find route button */
    async start() {
        if (!this.root || this._running) return;
        this._error = '';
        const refusal = this.host?._testRulesRefusal?.('The Route search');
        if (refusal) return this._say(refusal);
        if (this.host?._isBusy?.() || this.host?._budgetConfirmRunning?.()) {
            return this._say('Another simulation is running. Stop it or wait for it to finish.');
        }
        const inputs = this._inputs();
        if (inputs.level === null) return this._say('Enter the level to reach.');
        // What is searched is what the fields show: a budget that could not be read shows as 0
        this._field('deaths').value = String(inputs.maxDeaths);
        this._field('budget').value = String(inputs.charmBudget);

        const characterId = dataManager.getCurrentCharacterId();
        const token = ++this._token;
        const current = () =>
            token === this._token && Boolean(this.root) && dataManager.getCurrentCharacterId() === characterId;
        const controller = new AbortController();
        this._abort = controller;
        this._running = true;
        this._route = null;
        this._progress = 'Starting';
        this._setRunning(true);
        this._renderCompare();
        this._render();
        this.host?._setStatus?.('Searching for a route…');
        this._save();
        const now = fightingNow();
        const today = now.place ?? this._picked;

        try {
            const store = loadoutSnapshot() || bundledLoadoutSnapshot;
            await store.whenReady?.();
            if (!current()) return;
            const state = captureAccountState();
            if (!state) throw Object.assign(new Error('no character'), { problem: 'loading' });
            const goal =
                inputs.skill === 'combat'
                    ? { combatLevel: inputs.level }
                    : { skillHrid: `/skills/${inputs.skill}`, level: inputs.level };
            const route = await combatRoute(
                state,
                {
                    goal,
                    objective: inputs.objective,
                    today,
                    maxDeathsPerHour: inputs.maxDeaths,
                    charmBudget: inputs.charmBudget,
                },
                { signal: controller.signal, kept: this._kept, onProgress: (at) => current() && this._onProgress(at) }
            );
            if (!current()) return;
            this._route = { ...route, skilling: now.skilling === true };
        } catch (error) {
            if (!current()) return;
            console.error('[CombatRoute] The search failed:', error);
            this._error = this._errorText(error);
        } finally {
            if (token === this._token) {
                this._running = false;
                this._abort = null;
                this._setRunning(false);
            }
        }
        if (!current()) return;
        this.host?._setStatus?.(this._error ? 'The route search failed.' : 'The route search ended.');
        this._render();
    }

    _say(text) {
        this._error = text;
        this._render();
    }

    _errorText(error) {
        if (error?.problem === 'game_data' || error?.problem === 'loading') {
            return 'The game data has not loaded yet. Try again in a moment.';
        }
        if (error?.problem === 'fighter') return 'Your combat gear could not be read yet. Try again in a moment.';
        if (error instanceof RangeError) return `That cannot be searched: ${error.message.replace(/^\[\w+\] /, '')}`;
        return `The search failed: ${error?.message || 'unknown error'}`;
    }

    // --- The answer ------------------------------------------------------------------------------------------------

    _render() {
        if (!this._answer) return;
        this._answer.textContent = '';
        if (this._error) this._answer.appendChild(element('div', this._error, { 'data-error': '' }));
        const route = this._route;
        if (!route) return;
        const add = (node) => this._answer.appendChild(node);

        const age = this._ageLine(route);
        if (age) add(element('div', age, { 'data-age': '' }));
        const verdict = verdictText(route);
        if (verdict) {
            const line = element('div', verdict, { 'data-verdict': route.verdict });
            line.style.cssText = `font-size:13px; font-weight:700; color:${route.verdict === 'better' ? GAME_COLORS.good : GAME_COLORS.text};`;
            add(line);
        }
        const status = statusText(route);
        if (status) add(element('div', status, { 'data-status': route.status }));

        route.stages?.forEach((stage, index) => add(this._stageBox(route, stage, index)));
        if (route.stages?.length || route.stay) add(this._stayBox(route));
        this._renderBelow(route, add);
    }

    _ageLine(route) {
        if (!route.basis) return '';
        const state = captureAccountState();
        if (!state) return '';
        const age = routeAge(route, state);
        if (age.otherCharacter) return 'This route belongs to another character: find it again.';
        if (age.passed === 'goal') return 'You have reached the goal since this route was found.';
        if (age.otherGear) {
            return 'Your gear, food, abilities, rooms or buffs changed since this was found: find it again.';
        }
        if (age.passed === 'first') return 'You have leveled past the first part: find it again.';
        return age.stale ? 'This route is more than a week old: find it again.' : '';
    }

    _stageBox(route, stage, index) {
        const box = element('div', null, { 'data-box': '', 'data-stage': String(index + 1) });
        const skillGoal = route.goal?.skillHrid;
        const what = skillGoal ? skillName(skillGoal) : 'Combat';
        let head = `${index + 1}. ${what} ${stage.fromLevel} to ${stage.toLevel}`;
        if (!skillGoal) {
            const moved = Object.keys(stage.to)
                .filter((hrid) => stage.to[hrid] !== stage.from[hrid])
                .map((hrid) => `${skillName(hrid)} ${stage.from[hrid]} to ${stage.to[hrid]}`);
            if (moved.length) head += ` (${moved.join(', ')})`;
        }
        box.appendChild(element('strong', head));
        box.appendChild(iconLine(stage.zoneHrid, `${placeText(stage)}, ${hoursText(stage.hours)}`));
        const toBuy = NOT_WORTH.has(route.verdict) ? ' (not owned)' : ' (to buy)';
        const buy = stage.charm && !stage.charmOwned ? toBuy : '';
        box.appendChild(iconLine(stage.charm?.itemHrid, `Charm: ${charmText(stage.charm)}${buy}`));
        const xp = skillGoal
            ? (stage.xpPerHour[skillGoal] ?? 0)
            : Object.values(stage.xpPerHour).reduce((sum, each) => sum + each, 0);
        const deaths = deathsText(stage.deathsPerHour);
        box.appendChild(
            element(
                'div',
                `${coinsText(xp)} ${skillGoal ? `${what} XP/h` : 'XP/h in all'} · ${coinRateText(stage.coins)} · ${deaths} deaths/h`
            )
        );
        const tied = (stage.rivals || []).filter((rival) => rival.tied).map(placeText);
        if (stage.sure === 'tied' && tied.length) {
            box.appendChild(element('div', `As good, too close to call: ${tied.join(', ')}.`, { 'data-dim': '' }));
        }
        if (!stage.confirmed) {
            box.appendChild(element('div', 'Not checked again (the search was stopped).', { 'data-dim': '' }));
        }
        return box;
    }

    _stayBox(route) {
        const box = element('div', null, { 'data-box': '', 'data-stay': '' });
        const { stay } = route;
        box.appendChild(element('strong', 'Staying where you are'));
        if (!stay) {
            const why = route.verdict === 'no_baseline' ? 'No zone picked.' : 'Not compared.';
            box.appendChild(element('div', why, { 'data-dim': '' }));
            return box;
        }
        const charm = stay.charm ? `with ${charmText(stay.charm)}` : 'with no charm';
        box.appendChild(iconLine(stay.zoneHrid, `${placeText(stay)}, ${charm}`));
        if (stay.status !== 'ok') {
            box.appendChild(element('div', `No figures: ${stayMissing(stay)}.`));
            return box;
        }
        const deaths = deathsText(stay.deathsPerHour, stay.tooDeadly ? route.maxDeathsPerHour : null);
        const over = stay.tooDeadly ? ' (over your limit somewhere on the way)' : '';
        const hours = `${stay.atLeast ? 'more than ' : ''}${hoursText(stay.hours)}`;
        box.appendChild(element('div', `${hours} · ${coinRateText(stay.coins)} · ${deaths} deaths/h${over}`));
        const worn = JSON.stringify(stay.charm ?? null);
        const otherCharm = route.stages.some((stage) => JSON.stringify(stage.charm ?? null) !== worn);
        if (route.sameZone && otherCharm && !NOT_WORTH.has(route.verdict)) {
            box.appendChild(element('div', splitText(route), { 'data-split': '' }));
        }
        return box;
    }

    _renderBelow(route, add) {
        const line = (text, attributes = {}) => add(element('div', text, attributes));
        const worthIt = !NOT_WORTH.has(route.verdict);
        for (const charm of (route.charms || []).filter((each) => worthIt && each.cost > 0)) {
            const saves =
                charm.savesHours === null
                    ? ''
                    : Number.isFinite(charm.savesHours)
                      ? ` Saves about ${hoursText(charm.savesHours)}.`
                      : ' The goal needs it.';
            line(
                `Buy ${charmText(charm.piece)} for ${coinsText(charm.cost)}, worn from level ${charm.fromLevel}.${saves}`,
                { 'data-buy': '' }
            );
        }
        if (worthIt && route.charmCost > 0) line(`Charms to buy: ${coinsText(route.charmCost)} coins in all.`);
        const left = route.notOffered?.charms || [];
        if (left.length) {
            const fold = element('details', null, { 'data-charms-left': '' });
            fold.appendChild(element('summary', `Charms left out (${left.length})`));
            for (const charm of left) {
                fold.appendChild(element('div', `${charmText(charm)}: ${WHY_NOT[charm.why]?.(charm) ?? charm.why}`));
            }
            add(fold);
        }
        const zones = route.notOffered?.zones;
        if (zones) {
            const parts = [
                [zones.tooDeadly.length, 'over your deaths limit'],
                [zones.cannotClear.length, 'not cleared'],
                [zones.failed.length, 'failed to simulate'],
                [zones.unpriced.length, 'with something unpriced'],
            ]
                .filter(([count]) => count)
                .map(([count, why]) => `${count} ${why}`);
            if (parts.length) line(`Zones and tiers at the start: ${parts.join(', ')}.`, { 'data-dim': '' });
        }
        for (const buff of route.endingBuffs || []) {
            const ends =
                buff.endsAt == null
                    ? 'ends at a time the game does not say'
                    : `ends in ${hoursText(Math.max(0, buff.endsAt - Date.now()) / 3600000)}`;
            line(`Counts ${buff.what} for the whole route, though it ${ends}.`, { 'data-buff': '' });
        }
        for (const warning of route.warnings || []) line(warning, { 'data-warning': '' });
        if (route.basis && (route.stages?.length || route.looked?.fights || route.looked?.reused))
            this._renderKit(route, line);
    }

    /** What the fights were fought with, and what of it the player does not have */
    _renderKit({ basis, kit, looked, skilling }, line) {
        const worn = skilling ? 'your skilling outfit, since you have no default combat loadout' : 'what you wear now';
        const gear = basis.fighter === 'worn' ? worn : 'your default combat loadout';
        const fights = `${looked.fights} ${looked.fights === 1 ? 'fight' : 'fights'} simulated`;
        const reused = looked.reused ? `, ${looked.reused} reused from the last search` : '';
        line(`Fought with ${gear}. ${fights}${reused}.`, { 'data-dim': '' });
        for (const { wanted, instead } of kit?.missing || []) {
            const used = instead ? `fought with ${pieceText(instead)} in its place` : 'fought with that slot empty';
            line(`You do not own ${pieceText(wanted)} of that loadout: ${used}.`, { 'data-kit': '' });
        }
        if (kit?.outOfStock.length) {
            const list = kit.outOfStock.map(itemName).join(', ');
            line(`Out of stock: ${list}. The fights count on it all the same.`, { 'data-kit': '' });
        }
    }
}
