/**
 * The Roadmap view of the Goal Planner panel: what to buy next so that net worth grows the most.
 *
 * It draws what `roadmap-planner.js` says and does no planning arithmetic of its own. A plan runs only when the button
 * is pressed, shows that it is running and can be stopped. A run belongs to the view that started it and to the
 * character it read: closing the panel, switching character, turning the Goal Planner off or logging in again drops it
 * and what it drew. A drawn plan is kept until then, and says so once the character or the prices have moved on.
 *
 * Nothing is bought, sold or queued here, and a figure that is not known is never written as 0.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import networthHistory from '../networth/networth-history.js';
import bundledLoadoutSnapshot from '../combat/loadout-snapshot.js';
import { loadoutSnapshot } from '../../utils/bundle-bridge.js';
import { ambientKey, captureAccountState } from '../../utils/account-state.js';
import { formatKMB, parseKMB } from '../../utils/formatters.js';
import { GAME_COLORS, setButtonVariant, styleGameButton } from '../../utils/game-look.js';
import { hasCoarsePointer } from '../../utils/mobile.js';
import { pricingInputs } from '../planner/pricing-inputs.js';
import { cachedDailyVolume } from '../planner/market-liquidity.js';
import { liveAdapters, livePricings, planBasis, planRoadmap } from './roadmap-planner.js';
import { PLANNED_SKILLS, plannedSkillOf } from './skilling-adapter.js';
import {
    excludedIds,
    HISTORY_DAYS,
    loadRoadmapInputs,
    MAX_SKILLS,
    MIN_HISTORY_DAYS,
    planInputs,
    saveRoadmapInputs,
    sharesFromQueue,
} from './roadmap-inputs.js';

/** How often a running plan's clock moves, and how many of those pass between looks at whether a drawn plan is old */
const TICK_MS = 1000;
const STALE_EVERY = 5;

/** Why nothing is "Buy next" */
const NEXT_HELD = {
    'no-clear-gain': 'In some of the cases tried the plan ends no better than carrying on.',
    'close-call': 'The first step is a close call.',
    'not-paid-back': 'The first step earns back its price at your prices, but not in every case tried.',
    'buff-unknown': 'A running buff ends, and what the plan is worth without it could not be tried.',
    'not-alone': 'The first step pays only together with one after it.',
    'prices-disagree': 'Different prices put a different step first.',
};

const DOUBTS = {
    'crosses-zero': 'under some prices or incomes it brings back less than it costs',
    'not-priced': 'one set of prices has no price for it',
    'not-reached': 'under some prices or incomes you never get to it',
    buffs: 'not worth it once a running buff has ended',
    'buff-unknown': 'a running buff ends whose effect cannot be worked out',
};

const KEPT = {
    'not-owned': 'it is not in your items',
    ironcow: 'Iron Cows cannot sell',
    unsellable: 'it cannot be sold',
    unpriced: 'nobody bids on it',
    loadout: 'a saved loadout uses it',
};

const ENDINGS = {
    'nothing-worth-buying': 'Nothing on offer adds to your net worth before the plan ends. Carrying on is the plan.',
    'nothing-to-buy':
        'There is nothing to buy for these skills: nothing on offer that you do not already have or have not ruled out.',
    'purchases-unpriced': 'Something could be bought, but none of it has a price right now, so nothing was planned.',
    'rates-unpriced': 'None of your planned skills has a known income right now, so nothing could be compared.',
    'no-schedule':
        'Nothing to plan. Put milking, foraging or woodcutting in your action queue, or choose one above, then plan.',
    'skills-not-planned': 'None of the skills chosen is planned. The roadmap plans milking, foraging and woodcutting.',
    ironCow: 'The roadmap does not plan for an Iron Cow: it has no market, so what you gather never turns into coins.',
    stopped: 'Stopped. Nothing was drawn.',
    changed:
        'Your character, your buffs or the prices changed while it was planning, so the result was thrown away. ' +
        'Plan again.',
    'not-loaded': 'Your character is not fully loaded yet. Try again in a moment.',
    'no-inputs': 'Your saved roadmap choices could not be read, so nothing was planned. Reload the page to try again.',
    error: 'Planning failed. See the console.',
};

/** Said once, under the choices: why the other skills are left out */
const ONLY_GATHERING =
    "Only milking, foraging and woodcutting are planned: one hour's trades do not say what other skills can really sell.";

const STALE = {
    moved: 'Your character or the prices have changed since this plan. Plan again before acting on it.',
    choices: 'You changed what goes into the plan. Plan again to see its effect.',
};

// --- Words -----------------------------------------------------------------------------------------------------------

const known = (value) => Number.isFinite(value);

/** Coins as text; anything that is not a number is said to be unknown, never 0 */
const coins = (value) => (known(value) ? formatKMB(value) : 'unknown');

const signed = (value) => (known(value) ? `${value > 0 ? '+' : ''}${formatKMB(value)}` : 'unknown');

/** "a to b", one figure when both read the same, and what is missing said */
function spread(range, format = coins) {
    if (!range || !known(range.mid)) return 'unknown';
    if (!known(range.low) || !known(range.high))
        return `about ${format(range.mid)} (unknown in some of the cases tried)`;
    const low = format(range.low);
    const high = format(range.high);
    return low === high ? low : `${low} to ${high}`;
}

const cap = (name) => name.charAt(0).toUpperCase() + name.slice(1);
const lastPart = (hrid) => cap(String(hrid).split('/').pop().replace(/_/g, ' '));
const gameData = () => dataManager.getInitClientData() || {};

function itemName(itemHrid, enhancementLevel = 0) {
    const name = gameData().itemDetailMap?.[itemHrid]?.name || lastPart(itemHrid);
    return enhancementLevel > 0 ? `${name} +${enhancementLevel}` : name;
}

const roomName = (roomHrid) => gameData().houseRoomDetailMap?.[roomHrid]?.name || lastPart(roomHrid);
const actionName = (actionHrid) => gameData().actionDetailMap?.[actionHrid]?.name || lastPart(actionHrid);
const skillName = (actionTypeOrSkill) => lastPart(actionTypeOrSkill);

function purchaseName(purchase) {
    return purchase.kind === 'room'
        ? `${roomName(purchase.roomHrid)} level ${purchase.toLevel}`
        : itemName(purchase.itemHrid, purchase.enhancementLevel);
}

/** A purchase id (`gear:<item>:<level>`, `room:<room>:<level>`) as a name */
function idName(id) {
    const [kind, hrid, level] = String(id).split(':');
    if (kind === 'gear') return itemName(hrid, Number(level));
    if (kind === 'room') return `${roomName(hrid)} level ${level}`;
    return id;
}

function dayText(day, days) {
    const one = (value) => (value < 1 ? 'today' : `day ${Math.round(value)}`);
    if (!known(day?.mid)) return `not within ${days} days`;
    if (!known(day.high)) return `${one(day.low)} at the earliest, in some of the cases tried not within ${days} days`;
    const low = one(day.low);
    const high = one(day.high);
    return low === high ? low : `${low} to ${high}`;
}

function agoText(since, now = Date.now()) {
    const minutes = Math.floor(Math.max(0, now - since) / 60_000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min ago`;
}

// --- Elements --------------------------------------------------------------------------------------------------------

function el(tag, text = '', style = {}) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    Object.assign(element.style, style);
    return element;
}

const line = (text, style = {}) =>
    el('div', text, { marginTop: '3px', minWidth: '0', overflowWrap: 'anywhere', ...style });
const dim = (text, style = {}) => line(text, { color: GAME_COLORS.textDim, fontSize: '11px', ...style });
/** Something to mind, in the full text color: green and red are kept for verdicts */
const warn = (text) => line(text, { color: GAME_COLORS.text, fontSize: '11px' });
const heading = (text) => line(text, { fontWeight: 'bold', marginTop: '10px' });

function button(label, onClick, variant = 'quiet') {
    const element = el('button', label);
    element.type = 'button';
    styleGameButton(element, variant, true);
    // The game's button style takes the padding away, so the height is said here
    Object.assign(element.style, {
        height: 'auto',
        minHeight: hasCoarsePointer() ? '32px' : '24px',
        padding: '4px 10px',
    });
    element.addEventListener('click', (event) => {
        event.stopPropagation();
        onClick();
    });
    return element;
}

function field(value, width, placeholder = '') {
    const element = el('input', '', {
        width,
        background: GAME_COLORS.inputBackground,
        border: `1px solid ${GAME_COLORS.inputBorder}`,
        borderRadius: '3px',
        color: GAME_COLORS.text,
        fontSize: hasCoarsePointer() ? '16px' : '11px',
        padding: '2px 6px',
    });
    element.type = 'text';
    element.value = value;
    element.placeholder = placeholder;
    return element;
}

const rowOf = (...children) => {
    const row = el('div', '', {
        display: 'flex',
        flexWrap: 'wrap',
        gap: '6px',
        alignItems: 'center',
        marginTop: '5px',
    });
    row.append(...children);
    return row;
};

// --- The chart -------------------------------------------------------------------------------------------------------

const SVG = 'http://www.w3.org/2000/svg';

function shape(tag, attributes) {
    const element = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
    return element;
}

/** The first day from which the plan stays ahead at the player's own prices; null when it does not end ahead */
function aheadFrom(days) {
    const behind = days.findLastIndex((row) => !(row.lead.mid > 0));
    return days[behind + 1]?.day ?? null;
}

/** How far ahead of carrying on the plan is, day by day: one band over every price and income, and your own prices */
function lead(days) {
    const low = (band) => (known(band.low) ? band.low : band.mid);
    const values = days.flatMap((row) => [low(row.lead), row.lead.mid, row.lead.high]);
    if (!values.every(known)) return [];
    const top = Math.max(0, ...values);
    const bottom = Math.min(0, ...values);
    const span = top - bottom || 1;
    const last = days.at(-1).day || 1;
    const x = (day) => ((day / last) * 320).toFixed(1);
    const y = (value) => (4 + ((top - value) / span) * 112).toFixed(1);

    const svg = shape('svg', { viewBox: '0 0 320 120', width: '100%', preserveAspectRatio: 'none', role: 'img' });
    svg.style.display = 'block';
    svg.style.background = GAME_COLORS.raised;
    svg.setAttribute('aria-label', 'How far ahead of carrying on the plan is, by day');
    // Colors are CSS variables, which a style takes and a presentation attribute may not
    const upper = days.map((row) => `${x(row.day)},${y(row.lead.high)}`);
    const lower = days.map((row) => `${x(row.day)},${y(low(row.lead))}`).reverse();
    const band = shape('polygon', { points: [...upper, ...lower].join(' '), opacity: '0.22' });
    band.style.fill = GAME_COLORS.text;
    const zero = shape('line', {
        x1: 0,
        x2: 320,
        y1: y(0),
        y2: y(0),
        'stroke-dasharray': '4 3',
        'vector-effect': 'non-scaling-stroke',
    });
    zero.style.stroke = GAME_COLORS.textDim;
    zero.dataset.roadmapZero = '1';
    const middle = shape('polyline', {
        points: days.map((row) => `${x(row.day)},${y(row.lead.mid)}`).join(' '),
        fill: 'none',
        'stroke-width': '1.5',
        'vector-effect': 'non-scaling-stroke',
    });
    middle.style.stroke = GAME_COLORS.text;
    svg.append(band, zero, middle);

    const edge = (left, right) => {
        const row = el('div', '', {
            display: 'flex',
            justifyContent: 'space-between',
            color: GAME_COLORS.textDim,
            fontSize: '10px',
        });
        row.append(el('span', left), el('span', right));
        return row;
    };
    const parts = [
        dim('Ahead of carrying on (dashed line: level with it)'),
        edge(signed(top), ''),
        svg,
        edge(signed(bottom), ''),
        edge('today', `day ${Math.round(last)}`),
    ];
    const day = aheadFrom(days);
    if (day !== null) parts.push(line(`At your prices ahead from day ${Math.max(1, Math.ceil(day))}.`));
    return parts;
}

/** The chart of the plan's lead, and where both ways end */
function chart(result) {
    const days = result.days || [];
    if (days.length < 2) return null;
    const planned = result.steps?.length > 0;
    const end = days.at(-1);
    const wrap = el('div', '', { marginTop: '6px' });
    wrap.dataset.roadmapChart = '1';
    if (planned) wrap.append(...lead(days));
    wrap.appendChild(dim(`Net worth gained from today by day ${Math.round(end.day)}`));
    if (planned) wrap.appendChild(line(`With the plan: ${spread(end.plan, signed)}`));
    wrap.appendChild(line(`Carrying on as now: ${spread(end.carry, signed)}`, { color: GAME_COLORS.textDim }));
    return wrap;
}

// --- The view --------------------------------------------------------------------------------------------------------

/** Gear owned, by piece: buying or selling one makes a plan old even when nothing is put on */
function ownedGearKey() {
    const items = gameData().itemDetailMap || {};
    return (dataManager.getInventory() || [])
        .filter((row) => row.count > 0 && items[row.itemHrid]?.equipmentDetail)
        .map((row) => `${row.itemHrid}+${row.enhancementLevel || 0}`)
        .sort()
        .join(',');
}

/** When a counted buff ends, as a clause after its name */
function endOfBuff({ endsAt }) {
    if (!known(endsAt)) return 'whose end is not stated';
    const hours = (endsAt - Date.now()) / 3_600_000;
    if (hours <= 0) return 'which has ended';
    if (hours < 48) return `which ends in ${Math.max(1, Math.round(hours))} h`;
    return `which ends in ${Math.round(hours / 24)} days`;
}

/** The buffs whose end was tried, when some of them could not be */
const endingBuffs = ({ buffsUntried }) => (buffsUntried?.length ? 'the other running buffs' : 'the running buffs');

/** What moves before a plan does: the buffs, and everything a price rests on */
function fingerprint() {
    return [ambientKey(), pricingInputs()].join('\n');
}

/** What the character holds that a plan could have said to buy: a change makes the plan old whatever the prices */
function heldKey() {
    const rooms = [...(dataManager.getHouseRooms?.()?.values() || [])]
        .map((room) => `${room.houseRoomHrid}=${room.level}`)
        .sort();
    return `${ownedGearKey()};${rooms.join(',')}`;
}

/** The recorded net worth for this character, and why there is none when there is none */
function readHistory(characterId) {
    if (!config.getSetting('networth') || !config.getSetting('networth_historyChart')) {
        return { points: null, why: 'off' };
    }
    const points = networthHistory.characterId === characterId ? networthHistory.getGrowthHistory() : [];
    // A loaded history holds at least the reading taken as it loaded
    return points.length ? { points, why: null } : { points: null, why: 'loading' };
}

/** Whether something on a purchase's bill is bought on the market and how often it trades was never looked up */
function unmeasured(purchase) {
    return (purchase.cost?.lines || []).some(
        (row) => row.side && row.side !== 'shop' && !cachedDailyVolume(row.itemHrid, row.enhancementLevel || 0)?.known
    );
}

/**
 * What a step costs: the price to pay first, then what is left of it once what it replaces is sold. How far the second
 * moves across the prices tried is in its hover.
 */
function costOf(step) {
    const price = step.purchase.cost?.coins;
    const net = step.netCost;
    const sold = (step.sold || []).map((piece) => itemName(piece.itemHrid, piece.enhancementLevel));
    let text = `cost ${coins(price)}`;
    if (sold.length && known(net?.mid)) {
        const left = net.mid < 0 ? `brings in ${coins(-net.mid)}` : coins(net.mid);
        text += ` (${left} after selling your ${sold.join(', ')})`;
    }
    const element = el('span', text, { minWidth: '0', overflowWrap: 'anywhere' });
    if (spread(net) !== coins(price)) element.title = `After any sale, across the prices tried: ${spread(net)}.`;
    return element;
}

class RoadmapView {
    constructor(container) {
        this.container = container;
        this.token = 0;
        this.destroyed = false;
        this.timer = null;
        this.ticks = 0;
        /** Choices saved so far, so a run knows one was saved after it read them */
        this.saves = 0;
        /** Which reading of the character this is: moved by reset(), not by a run */
        this.epoch = 0;
        this.onLogin = () => this.reset();
        dataManager.on('character_initialized', this.onLogin);

        this.controlsEl = el('div');
        this.runEl = el('div', '', { marginTop: '10px' });
        this.outputEl = el('div');
        container.replaceChildren(this.controlsEl, this.runEl, this.outputEl);
        this.reset();
    }

    /** Drop everything shown and running, and read the saved choices again */
    reset() {
        if (this.destroyed) return;
        this.token += 1;
        this.epoch += 1;
        this.checking = false;
        this._stopTimer();
        this.running = false;
        this.progress = null;
        this.ending = null;
        this.result = null;
        this.run = null;
        this.stale = null;
        this.inputs = null;
        this.inputsState = 'reading';
        this.saveNotice = null;
        this.editing = null;
        this.owner = dataManager.getCurrentCharacterId();
        this._draw();
        this._readInputs();
    }

    destroy() {
        this.destroyed = true;
        this.token += 1;
        this._stopTimer();
        dataManager.off('character_initialized', this.onLogin);
        this.container.replaceChildren();
    }

    _current(token) {
        return !this.destroyed && token === this.token && dataManager.getCurrentCharacterId() === this.owner;
    }

    async _readInputs() {
        const epoch = this.epoch;
        let inputs = null;
        try {
            inputs = await loadRoadmapInputs(this.owner);
        } catch (error) {
            console.error('[Roadmap] Reading the saved choices failed:', error);
        }
        // Only a reset() or destroy() drops a reading: a run, or a Stop, leaves it wanted
        if (this.destroyed || epoch !== this.epoch || dataManager.getCurrentCharacterId() !== this.owner) return;
        // A save answered first has the newer record
        if (this.inputsState === 'reading') {
            this.inputs = inputs;
            this.inputsState = inputs ? 'read' : 'unread';
        }
        this._drawControls();
    }

    // --- Running -----------------------------------------------------------------------------------------------------

    async plan() {
        if (this.running) return;
        // A character that arrived without the view being told starts clean
        if (dataManager.getCurrentCharacterId() !== this.owner) this.reset();
        const token = ++this.token;
        this.running = true;
        this.startedAt = Date.now();
        this.progress = null;
        this.restarted = false;
        this.ending = null;
        this.result = null;
        this.stale = null;
        this.run = null;
        this.checking = false;
        this._draw();
        this._startTimer();
        try {
            const outcome = await this._plan(token);
            if (!outcome) return;
            if (!this._current(token)) {
                // The character moved under the run with nobody telling the view
                if (!this.destroyed && token === this.token) this.reset();
                return;
            }
            if (outcome.result.status === 'stopped' || outcome.result.status === 'changed') {
                this.ending = outcome.result.status;
            } else {
                this.result = outcome.result;
                this.run = outcome.run;
                if (this.saves !== outcome.run.saves) this.stale = 'choices';
            }
        } catch (error) {
            if (!this._current(token)) return;
            console.error('[Roadmap] Planning failed:', error);
            this.ending = 'error';
        }
        this.running = false;
        if (!this.result) this._stopTimer();
        this._drawRun();
        this._drawOutput();
    }

    /**
     * @returns {Promise<{result: Object, run?: Object}|null>} Null when the run was dropped on the way
     */
    async _plan(token) {
        const saves = this.saves;
        const inputs = await loadRoadmapInputs(this.owner);
        if (!this._current(token)) return this._dropped(token);
        if (!inputs) {
            this.inputsState = 'unread';
            this._drawControls();
            return this._end('no-inputs');
        }
        this.inputs = inputs;
        this.inputsState = 'read';
        this._drawControls();
        await (loadoutSnapshot() || bundledLoadoutSnapshot).whenReady();
        // The button's press has painted before the first long stretch of work
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (!this._current(token)) return this._dropped(token);

        // From here to the first pause inside the planner is one tick: the state, the buffs and the prices agree
        const state = captureAccountState();
        const stamp = ambientKey();
        if (!state || state.characterId !== this.owner) return this._end('not-loaded');
        const history = readHistory(this.owner);
        const planned = planInputs(state, inputs, { points: history.points });
        const seen = fingerprint();
        const held = heldKey();
        const options = {
            horizonHours: planned.horizonHours,
            pricings: livePricings(),
            excluded: planned.excluded,
        };
        const result = await planRoadmap(planned.state, liveAdapters(), {
            ...options,
            stamp,
            stopped: () => token !== this.token,
            onProgress: (progress) => {
                if (token !== this.token) return;
                this.progress = progress;
                // 0 is the planner starting over, on prices that moved
                if (progress.done === 0) this.restarted = true;
                this._drawProgress();
            },
        });
        return {
            result,
            run: {
                seen,
                held,
                state: planned.state,
                options,
                history: history.why,
                saves,
                at: Date.now(),
                income: planned.state.otherIncomePerDay,
                incomeWhy: planned.incomeWhy,
                shares: planned.state.schedule.shares,
                sharesFrom: planned.sharesFrom,
            },
        };
    }

    /** A run whose character left without anybody telling the view */
    _dropped(token) {
        if (!this.destroyed && token === this.token) this.reset();
        return null;
    }

    /** Finish a run on an ending of the view's own */
    _end(ending) {
        this.ending = ending;
        this.running = false;
        this._stopTimer();
        this._drawRun();
        this._drawOutput();
        return null;
    }

    stop() {
        if (!this.running) return;
        this.token += 1;
        this._end('stopped');
    }

    _startTimer() {
        this._stopTimer();
        this.ticks = 0;
        this.timer = setInterval(() => this._tick(), TICK_MS);
    }

    _stopTimer() {
        if (this.timer !== null) clearInterval(this.timer);
        this.timer = null;
    }

    _tick() {
        if (this.running) {
            this._drawProgress();
            return;
        }
        this.ticks += 1;
        if (this.ticks % STALE_EVERY) return;
        if (dataManager.getCurrentCharacterId() !== this.owner) {
            this.reset();
            return;
        }
        this._drawAge();
        this._checkStale();
    }

    /**
     * Whether the drawn plan still holds. Gear or a room bought since makes it old at once. Anything else that moved
     * makes it old only when what the plan rests on moved with it, which is worked out once per change.
     */
    async _checkStale() {
        const { run, result, token } = this;
        if (!run || this.stale === 'moved' || this.checking) return;
        try {
            if (heldKey() !== run.held) {
                this._moved();
                return;
            }
            const seen = fingerprint();
            if (seen === run.seen) return;
            run.seen = seen;
            this.checking = true;
            const basis = result.basis ? await planBasis(run.state, liveAdapters(), run.options) : null;
            if (!this._current(token) || this.run !== run) return;
            if (!result.basis || basis !== result.basis) this._moved();
        } catch (error) {
            // Another character: the next tick starts clean
            if (error?.problem === 'character') return;
            console.error('[Roadmap] Looking at whether the plan is old failed:', error);
        } finally {
            if (this.run === run) this.checking = false;
        }
    }

    _moved() {
        this.stale = 'moved';
        this._drawStale();
    }

    // --- Saved choices -----------------------------------------------------------------------------------------------

    async _save(changes) {
        const token = this.token;
        const owner = this.owner;
        let stored = null;
        try {
            stored = await saveRoadmapInputs(owner, changes);
        } catch (error) {
            console.error('[Roadmap] Saving the choices failed:', error);
        }
        // A run pressed meanwhile has its own reading; only another character or a closed view drops this one
        if (this.destroyed || owner !== this.owner || dataManager.getCurrentCharacterId() !== owner) return false;
        if (!stored) {
            this.saveNotice = 'That could not be saved, so nothing was changed.';
        } else {
            this.saveNotice = null;
            this.saves += 1;
            this.inputs = stored;
            this.inputsState = 'read';
            this.editing = null;
            if (this.result && token === this.token) this.stale ??= 'choices';
        }
        this._drawControls();
        this._drawStale();
        this._drawExcluded();
        return Boolean(stored);
    }

    exclude(id) {
        return this._save({ exclude: [id] });
    }

    include(id) {
        return this._save({ include: [id] });
    }

    // --- Drawing -----------------------------------------------------------------------------------------------------

    _draw() {
        this._drawControls();
        this._drawRun();
        this._drawOutput();
    }

    _drawControls() {
        const root = this.controlsEl;
        root.replaceChildren();
        root.appendChild(dim('What to buy so your net worth grows the most. It only suggests: nothing is bought.'));
        root.appendChild(dim(ONLY_GATHERING));
        if (this.inputsState === 'reading') {
            root.appendChild(dim('Reading your choices…'));
            return;
        }
        if (this.inputsState === 'unread') {
            root.appendChild(warn('Your saved roadmap choices could not be read. They are not lost.'));
            return;
        }
        try {
            this._drawSkillsControl(root);
            this._drawIncomeControl(root);
        } catch (error) {
            console.error('[Roadmap] Drawing the choices failed:', error);
            root.appendChild(warn('The choices could not be drawn.'));
        }
        if (this.saveNotice) root.appendChild(line(this.saveNotice, { color: GAME_COLORS.bad }));
    }

    _drawSkillsControl(root) {
        const picked = this.inputs.shares?.value;
        const shares = picked ?? sharesFromQueue(dataManager.getCurrentActions());
        const names = Object.entries(shares)
            .filter(([, share]) => share > 0)
            .map(([type, share]) => {
                const left = plannedSkillOf(type) ? '' : ' (not planned)';
                return `${skillName(type)} ${Math.round(share * 100)}%${left}`;
            });
        const label = el('span', '', { minWidth: '0', overflowWrap: 'anywhere' });
        label.textContent =
            `Skills (${picked ? 'your choice' : 'from your queue'}): ` + (names.length ? names.join(', ') : 'none');
        root.appendChild(
            rowOf(
                label,
                button(this.editing === 'shares' ? 'Cancel' : 'Change', () => {
                    this.editing = this.editing === 'shares' ? null : 'shares';
                    this._drawControls();
                })
            )
        );
        if (this.editing !== 'shares') return;

        const boxes = [];
        const grid = el('div', '', {
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))',
            gap: '4px',
            marginTop: '5px',
        });
        for (const skill of PLANNED_SKILLS) {
            const type = `/action_types/${skill}`;
            const share = shares[type];
            const input = field(share > 0 ? String(Math.round(share * 100)) : '', '48px', '0');
            input.inputMode = 'decimal';
            input.dataset.roadmapShare = type;
            boxes.push([type, input]);
            const cell = el('label', '', { display: 'flex', gap: '4px', alignItems: 'center' });
            cell.append(input, el('span', `% ${cap(skill)}`));
            grid.appendChild(cell);
        }
        root.appendChild(grid);
        root.appendChild(dim(`Share of the day for up to ${MAX_SKILLS} skills.`));
        const problem = el('div', '', { color: GAME_COLORS.bad, fontSize: '11px' });
        const save = button('Save skills', () => {
            const value = {};
            for (const [type, input] of boxes) {
                const text = input.value.trim();
                if (!text) continue;
                const percent = Number(text);
                if (!(percent >= 0 && percent <= 100)) {
                    problem.textContent = 'Each share is a number from 0 to 100.';
                    return;
                }
                if (percent > 0 && plannedSkillOf(type)) value[type] = percent / 100;
            }
            const count = Object.keys(value).length;
            const total = Object.values(value).reduce((sum, share) => sum + share, 0);
            if (!count || count > MAX_SKILLS || total > 1.001) {
                problem.textContent = `Give 1 to ${MAX_SKILLS} skills a share, 100% at most together.`;
                return;
            }
            this._save({ shares: value });
        });
        root.appendChild(
            rowOf(
                save,
                button('Use my queue', () => this._save({ shares: null }))
            )
        );
        root.appendChild(problem);
    }

    _drawIncomeControl(root) {
        const typed = this.inputs.otherIncomePerDay?.value;
        const label = el('span', '', { minWidth: '0', overflowWrap: 'anywhere' });
        if (known(typed)) label.textContent = `Other income: ${coins(typed)} a day (typed by you)`;
        else label.textContent = `Other income: from your net worth history (last ${HISTORY_DAYS} days)`;
        root.appendChild(
            rowOf(
                label,
                button(this.editing === 'income' ? 'Cancel' : 'Edit', () => {
                    this.editing = this.editing === 'income' ? null : 'income';
                    this._drawControls();
                })
            )
        );
        if (this.editing !== 'income') return;

        root.appendChild(dim('What comes in besides the planned skills: combat, tasks, trading. Coins a day.'));
        const input = field(known(typed) ? formatKMB(typed) : '', '110px', '1.2M');
        input.dataset.roadmapIncome = '1';
        const problem = el('div', '', { color: GAME_COLORS.bad, fontSize: '11px' });
        const save = button('Save income', () => {
            const value = parseKMB(input.value);
            if (!(value >= 0) || !known(value)) {
                problem.textContent = 'Type an amount such as 0, 250k or 1.2M.';
                return;
            }
            this._save({ otherIncomePerDay: value });
        });
        root.appendChild(
            rowOf(
                input,
                save,
                button('Use my history', () => this._save({ otherIncomePerDay: null }))
            )
        );
        root.appendChild(problem);
    }

    _drawRun() {
        const root = this.runEl;
        root.replaceChildren();
        this.progressEl = null;
        if (this.running) {
            this.progressEl = el('span', '', { color: GAME_COLORS.textDim, minWidth: '0' });
            root.appendChild(
                rowOf(
                    button('Stop', () => this.stop()),
                    this.progressEl
                )
            );
            this._drawProgress();
            return;
        }
        const days = this.inputs?.horizonDays?.value > 0 ? this.inputs.horizonDays.value : 30;
        const again = this.result || this.ending ? 'Plan again' : `Plan the next ${days} days`;
        const press = button(again, () => this.plan());
        setButtonVariant(press, 'primary');
        root.appendChild(rowOf(press));
    }

    _drawProgress() {
        if (!this.progressEl) return;
        const seconds = Math.floor((Date.now() - this.startedAt) / 1000);
        let done = '';
        if (this.progress?.done) done = `, ${this.progress.done} of ${this.progress.of} sets of prices done`;
        const again = this.restarted ? ' Prices changed, starting again.' : '';
        this.progressEl.textContent = `Planning… ${seconds}s${done}.${again}`;
    }

    _drawOutput() {
        const root = this.outputEl;
        root.replaceChildren();
        this.staleEl = null;
        this.ageEl = null;
        this.excludedEl = el('div');
        if (this.running) return;
        if (this.ending) {
            const bad = this.ending === 'error' || this.ending === 'no-inputs';
            root.appendChild(
                line(ENDINGS[this.ending], { marginTop: '8px', color: bad ? GAME_COLORS.bad : GAME_COLORS.text })
            );
        }
        if (this.result) {
            try {
                this._drawResult(root);
            } catch (error) {
                console.error('[Roadmap] Drawing the plan failed:', error);
                root.appendChild(line('The plan could not be drawn. See the console.', { color: GAME_COLORS.bad }));
            }
        }
        root.appendChild(this.excludedEl);
        this._drawExcluded();
    }

    _drawStale() {
        if (!this.staleEl) return;
        this.staleEl.textContent = this.stale ? STALE[this.stale] : '';
    }

    _drawAge() {
        if (this.ageEl && this.run) this.ageEl.textContent = `Planned ${agoText(this.run.at)}.`;
    }

    _drawExcluded() {
        const root = this.excludedEl;
        if (!root) return;
        root.replaceChildren();
        const ids = [...excludedIds(this.inputs)].sort();
        if (!ids.length) return;
        root.appendChild(heading(`Never suggested, by your choice (${ids.length})`));
        for (const id of ids) {
            const name = el('span', idName(id), { minWidth: '0', overflowWrap: 'anywhere' });
            root.appendChild(
                rowOf(
                    name,
                    button('Suggest again', () => this.include(id))
                )
            );
        }
    }

    _drawResult(root) {
        const { result, run } = this;
        const days = Math.round(result.horizonHours / 24);

        this.staleEl = line('', { color: GAME_COLORS.text, marginTop: '6px', fontWeight: 'bold' });
        root.appendChild(this.staleEl);
        this._drawStale();
        this.ageEl = dim('');
        root.appendChild(this.ageEl);
        this._drawAge();

        this._drawHeadline(root, result, days, run);
        // Nothing was read for an Iron Cow: there is nothing more to say
        if (result.status === 'ironCow') return;
        this._drawBuffs(root, result);
        const drawn = chart(result);
        if (drawn) root.appendChild(drawn);
        if (known(result.shortAt)) {
            root.appendChild(
                warn(
                    `A skill that loses coins runs out of them around day ${Math.ceil(result.shortAt / 24)}. ` +
                        'The chart stops counting its losses there; the gain figures go on counting them.'
                )
            );
        }
        if (result.steps?.length) this._drawSteps(root, result, days);
        this._drawUnpaid(root, result, days);
        this._drawSkills(root, result, days);
        this._drawCounted(root, result, run);
    }

    _drawHeadline(root, result, days, run) {
        const { status, gain, buffsUntried = [] } = result;
        const head = (text, color = GAME_COLORS.text) =>
            root.appendChild(line(text, { fontWeight: 'bold', fontSize: '13px', color, marginTop: '8px' }));
        const incomes = run.income?.high > run.income?.low;
        const tried =
            (incomes ? 'every set of prices and level of other income tried' : 'every set of prices tried') +
            (result.buffsTried ? `, and with ${endingBuffs(result)} ending` : '');
        const rooms = () =>
            root.appendChild(
                dim(`Leaving out what goes into house rooms, which cannot be sold: ${spread(gain.sellable, signed)}.`)
            );

        if (status === 'plan') {
            head(
                `By day ${days} the plan ends ${spread(gain.netWorth, signed)} ahead of carrying on.`,
                GAME_COLORS.good
            );
            root.appendChild(dim(`At your prices ${signed(gain.netWorth.mid)}. Ahead under ${tried}.`));
            rooms();
        } else if (status === 'not-paid-back') {
            head(`Nothing on offer earns back its price in ${days} days. Carrying on is the plan.`);
        } else if (status === 'no-clear-gain') {
            const ends = `the plan ends ${spread(gain.netWorth, signed)}`;
            if (gain.sellable.low > 0) {
                // Ahead in all that was tried: only a buff that could not be tried speaks against it
                head(`Against carrying on, ${ends} by day ${days}.`);
                root.appendChild(dim(`At your prices ${signed(gain.netWorth.mid)}. Tried under ${tried}.`));
            } else {
                head(`No clear gain in ${days} days.`);
                root.appendChild(dim(`Against carrying on, ${ends} across ${tried}.`));
            }
            for (const row of buffsUntried) {
                root.appendChild(
                    warn(`Counts ${row.what}, ${endOfBuff(row)}; what the plan is worth without it could not be tried.`)
                );
            }
            // A room counts at its cost there: without it the plan can end below
            if (spread(gain.sellable) !== spread(gain.netWorth)) rooms();
        } else if (status === 'out-of-reach') {
            const { coins: forCoins = 0, level = 0 } = result.outOfReach || {};
            const waits = [];
            if (forCoins) waits.push(`${forCoins} wait for coins`);
            if (level) waits.push(`${level} wait for a skill level`);
            head(`Nothing can be bought within ${days} days: ${waits.join(', ') || 'out of reach'}.`);
        } else {
            root.appendChild(line(ENDINGS[status] || `No plan (${status}).`, { marginTop: '8px' }));
        }
    }

    _drawBuffs(root, result) {
        for (const row of result.ending || []) {
            root.appendChild(warn(`The figures count ${row.what}, ${endOfBuff(row)}: plan again after.`));
        }
    }

    _drawSteps(root, result, days) {
        const groups = { next: [], then: [], inOrder: [], later: [] };
        for (const step of result.steps) (groups[step.group] || groups.later).push(step);
        const clear = result.status === 'plan';
        const rest = 'Compared, not advised';

        root.appendChild(heading('Buy next'));
        if (groups.next.length) {
            for (const step of groups.next) root.appendChild(this._step(step, result, days));
        } else {
            const why = NEXT_HELD[result.nextHeld] || 'No step is sure enough.';
            root.appendChild(warn(`Nothing yet. ${why}`));
        }
        if (groups.then.length) {
            root.appendChild(heading(clear ? 'Then, in any order' : `${rest}: any order`));
            root.appendChild(dim('At your prices their order changes the result by 1% at most.'));
            for (const step of groups.then) root.appendChild(this._step(step, result, days));
        }
        if (groups.inOrder.length) {
            root.appendChild(heading('Then'));
            for (const step of groups.inOrder) root.appendChild(this._step(step, result, days));
        }
        if (groups.later.length) {
            root.appendChild(heading(clear ? 'Later, if prices hold' : rest));
            for (const step of groups.later) root.appendChild(this._step(step, result, days));
        }
    }

    /** Rooms left out of the plan: net worth counts them at cost, so what they are short by has to be said */
    _drawUnpaid(root, result, days) {
        const rows = result.notPaidBack || [];
        if (!rows.length) return;
        root.appendChild(heading(`Would not earn back its price in ${days} days`));
        for (const { id, purchase, price, short } of rows) {
            const row = line(`${purchaseName(purchase)}: cost ${coins(price)}, short by about ${coins(short)}.`, {
                fontSize: '11px',
            });
            row.dataset.roadmapUnpaid = id;
            root.appendChild(row);
        }
    }

    _step(step, result, days) {
        const { purchase } = step;
        const clear = result.status === 'plan';
        const card = el('div', '', {
            background: GAME_COLORS.box,
            border: `1px solid ${GAME_COLORS.border}`,
            borderRadius: '4px',
            padding: '5px 7px',
            marginTop: '5px',
            minWidth: '0',
            borderLeft: `3px solid ${clear && step.group === 'next' ? GAME_COLORS.good : GAME_COLORS.border}`,
        });
        card.dataset.roadmapStep = step.id;

        const title = el('div', '', { display: 'flex', flexWrap: 'wrap', gap: '2px 10px' });
        title.appendChild(
            el('span', purchaseName(purchase), { fontWeight: 'bold', minWidth: '0', overflowWrap: 'anywhere' })
        );
        title.appendChild(costOf(step));
        title.appendChild(el('span', dayText(step.day, days), { color: GAME_COLORS.textDim }));
        card.appendChild(title);

        // Why
        const wearers = purchase.kind === 'room' ? gameData().houseRoomDetailMap?.[purchase.roomHrid]?.skillHrid : null;
        const serves = wearers ? skillName(wearers) : (purchase.wearers || []).map(skillName).join(', ');
        const what = purchase.kind === 'room' ? 'House room' : 'Gear';
        card.appendChild(dim(`${what} for ${serves || 'your skills'}.`));
        const worse = known(step.worth?.mid) && step.worth.mid < 0;
        const good = clear && step.paysBack && !worse;
        card.appendChild(
            line(`Worth ${spread(step.worth, signed)} net worth by day ${days}, compared with leaving it out.`, {
                color: good ? GAME_COLORS.good : GAME_COLORS.text,
                fontSize: '11px',
            })
        );
        const back = step.paysBack
            ? 'Earns back its price before the plan ends.'
            : 'Earns back its price at your prices, but not in every case tried.';
        card.appendChild(dim(back));

        const level = (skillHrid) => dataManager.getSkills()?.find((skill) => skill.skillHrid === skillHrid)?.level;
        for (const need of purchase.requires || []) {
            const have = level(need.skillHrid);
            if (!known(have) || have < need.level) {
                card.appendChild(dim(`Waits for ${skillName(need.skillHrid)} ${need.level}.`));
            }
        }
        if (step.sold?.length) {
            const names = step.sold.map(
                (piece) => `${itemName(piece.itemHrid, piece.enhancementLevel)} (${coins(piece.coins)})`
            );
            card.appendChild(dim(`Counts selling your ${names.join(', ')}.`));
        }
        for (const piece of step.kept || []) {
            const why = KEPT[piece.why] || 'it is still in use';
            card.appendChild(dim(`Keeps ${itemName(piece.itemHrid, piece.enhancementLevel)}: ${why}.`));
        }
        if (step.used?.length) {
            const names = step.used.map(
                (piece) => `${piece.count} ${itemName(piece.itemHrid, piece.enhancementLevel)}`
            );
            card.appendChild(dim(`Uses what you hold: ${names.join(', ')}.`));
        }
        if (step.resaleUnknown) {
            card.appendChild(warn('It cannot be sold, or has no bid under some prices: counted as 0 there.'));
        }
        if (step.thin) card.appendChild(warn('Barely trades: the price may jump.'));
        if (step.doubts?.length) {
            card.appendChild(warn(`Close call: ${step.doubts.map((code) => DOUBTS[code] || code).join('; ')}.`));
        }
        card.appendChild(rowOf(button("Don't suggest this", () => this.exclude(step.id))));
        return card;
    }

    _drawSkills(root, result, days) {
        const rows = [];
        for (const skill of result.skills || []) {
            const name = skillName(skill.actionType);
            const unsold = (skill.unsold || []).map(
                (row) => `${actionName(row.actionHrid)} (${(row.items || []).map((h) => itemName(h)).join(', ')})`
            );
            if (!skill.known) {
                const items = [...new Set((skill.unpriced || []).flatMap((row) => row.items || []))];
                const why = [];
                if (items.length) why.push(`no price for ${items.map((h) => itemName(h)).join(', ')}`);
                if (unsold.length) why.push(`hardly traded: ${unsold.join(', ')}`);
                const reason = why.length ? ` (${why.join('; ')})` : '';
                rows.push(warn(`${name}: income unknown${reason}, so nothing for it is planned.`));
                continue;
            }
            if (unsold.length)
                rows.push(
                    dim(`${name}: some actions are left out, as what they make hardly trades: ${unsold.join(', ')}.`)
                );
            const [first, ...later] = skill.switches || [];
            if (first?.actionHrid) {
                const moves = later
                    .filter((row) => row.actionHrid)
                    .map((row) => `, then ${actionName(row.actionHrid)} about day ${Math.ceil(row.day)}`);
                rows.push(dim(`${name}: does ${actionName(first.actionHrid)}${moves.join('')}.`));
            }
            if (skill.losesGold) rows.push(warn(`${name} loses coins at these prices.`));
            const { now, carry, plan } = skill.levels || {};
            if (known(now) && known(plan) && (plan !== now || carry !== now)) {
                rows.push(dim(`${name} level ${now} now, ${plan} by day ${days} (${carry} carrying on).`));
            }
        }
        if (rows.length) {
            root.appendChild(heading('What both lines assume (free, no purchase)'));
            root.append(...rows);
        }
        if (result.wearFirst?.length) {
            const names = result.wearFirst.map(
                (row) => `${itemName(row.itemHrid, row.enhancementLevel)} for ${skillName(row.actionType)}`
            );
            root.appendChild(line(`Put on what you already own: ${names.join(', ')}.`, { fontSize: '11px' }));
        }
    }

    _drawCounted(root, result, run) {
        root.appendChild(heading('How sure, and what is left out'));
        if (result.steps?.length) {
            const orders = result.orders || {};
            root.appendChild(
                dim(
                    orders.checked
                        ? `Every order of the ${orders.choices} choices was checked.`
                        : `${orders.choices} things could be bought, too many to try in every order, so a better ` +
                              'order may exist.'
                )
            );
            if (result.steps.some((step) => unmeasured(step.purchase))) {
                root.appendChild(dim('How often some of what would be bought trades was not measured.'));
            }
            const incomes = run.income?.high > run.income?.low ? ' Each also with less and more other income.' : '';
            const buffs = result.buffsTried ? ` And each of those with ${endingBuffs(result)} ending.` : '';
            root.appendChild(
                dim(
                    'Checked at three sets of prices: yours; buying at ask and selling at bid; sales 15% lower.' +
                        incomes +
                        buffs
                )
            );
        }
        const income = run.income || {};
        if (income.from === 'typed') {
            root.appendChild(dim(`Other income: ${coins(income.value)} a day, typed by you.`));
        } else if (income.from === 'history') {
            root.appendChild(
                dim(
                    `Other income: about ${coins(income.value)} a day, from your last ${HISTORY_DAYS} days of net ` +
                        'worth.'
                )
            );
        } else {
            let why = `there are fewer than ${MIN_HISTORY_DAYS} days of net worth history`;
            if (run.history === 'off') why = 'net worth history is turned off';
            else if (run.history === 'loading') why = 'net worth history has not loaded yet';
            else if (run.incomeWhy === 'unpriced') why = 'a planned skill has no known income';
            root.appendChild(warn(`No other income counted, because ${why}. You can type it above.`));
        }
        root.appendChild(dim('Gear counts at what buyers bid now, after tax. Gear with no bid counts as 0.'));

        const names = (rows) => rows.map(purchaseName).join(', ');
        if (result.notPriced?.length) {
            root.appendChild(warn(`Could not price, so not planned: ${names(result.notPriced)}.`));
        }
        if (result.notJudged?.length) {
            root.appendChild(warn(`Not judged, for skills with unknown income: ${names(result.notJudged)}.`));
        }
        for (const row of result.notCounted || []) {
            const text = notCountedText(row);
            if (text) root.appendChild(dim(text));
        }
        root.appendChild(dim('Never counted: combat, alchemy, enhancing your own gear, changing teas.'));
    }
}

function notCountedText(row) {
    switch (row.kind) {
        case 'skill':
            return row.why === 'sales'
                ? `${skillName(row.actionType)} is not planned: what it can really sell is not known.`
                : `${skillName(row.actionType)} is not planned yet.`;
        case 'belt':
            return 'No belt is suggested; yours stays as it is.';
        case 'missing':
            return (
                `Your ${skillName(row.actionType)} loadout names ` +
                `${itemName(row.itemHrid, row.enhancementLevel)}, which you do not have.`
            );
        case 'missingDrink':
            return `Out of stock for ${skillName(row.actionType)}: ${itemName(row.itemHrid)}. It is not counted.`;
        case 'upgradeCrafts':
            return `${skillName(row.actionType)} upgrade crafts of other skills use your gear and level as they are now.`;
        default:
            return null;
    }
}

/**
 * Draw the roadmap into an element of the Goal Planner's panel.
 * @param {HTMLElement} container - Emptied and filled
 * @returns {RoadmapView} With `destroy()`, which the panel must call when it is put away
 */
export function createRoadmapView(container) {
    return new RoadmapView(container);
}
