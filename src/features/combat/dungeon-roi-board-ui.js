/**
 * Dungeon ROI board — the drawn half.
 *
 * Gathers what `dungeon-roi-board.js` needs (runs, sessions, the sim snapshot,
 * prices, reward tables) from the modules that own each, builds the rows, and
 * draws them as a sortable table inside the dungeon tracker panel. Every
 * figure the table shows carries a tooltip saying where it came from and a
 * `sim` mark when it was simulated rather than measured.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import marketAPI from '../../api/marketplace.js';
import expectedValueCalculator from '../market/expected-value-calculator.js';
import { calculateExpectedDrops, taxedDropValue } from '../combat-sim/combat-sim-adapter.js';
import { loadSessions } from '../combat-stats/combat-session-history.js';
import { ownDropQuantity } from './dungeon-key-runway.js';
import dungeonTrackerStorage, { filterRunsForCharacter, currentCharacter } from './dungeon-tracker-storage.js';
import { buildDungeonRoiRows, sortRoiRows, whatIfFigures, ROI_SORT_COLUMNS } from './dungeon-roi-board.js';
import { loadAllZonesSnapshot } from '../../utils/all-zones-snapshot.js';
import { describeKeyCosts } from '../../utils/key-cost.js';
import { calculateDungeonTokenValueDetail } from '../../utils/token-valuation.js';
import { describeChestValue, valueMark } from '../../utils/chest-value-minimum.js';
import { entryKeyFor } from '../../utils/key-ledger.js';
import { DUNGEON_CHEST_ENTRY_KEYS, DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { formatKMB } from '../../utils/formatters.js';
import { patientTickPrice } from '../../utils/patient-tick.js';
import { captureOwner, stillOurs } from '../../utils/init-ownership.js';
import { ironCowBook } from '../../utils/ironcow-valuation.js';
import { getItemPriceInfo } from '../../utils/market-data.js';

/** The tokens the dungeon shops take, which the expected-value calculator also special-cases */
const DUNGEON_TOKENS = new Set([
    '/items/chimerical_token',
    '/items/sinister_token',
    '/items/enchanted_token',
    '/items/pirate_token',
    '/items/constellation_token',
]);

const COLUMNS = [
    { key: 'dungeon', label: 'Dungeon', title: 'Dungeon and tier. "T?" holds runs recorded without a tier.' },
    { key: 'runs', label: 'Runs', title: 'Recorded runs for this dungeon and tier (this character).' },
    {
        key: 'clearSeconds',
        label: 'Clear',
        title: 'Median clear time of recorded runs with the party this row prices; "sim" when from the combat sim.',
    },
    { key: 'wavesPerMinute', label: 'Waves/min', title: 'Dungeon waves per minute at that clear time.' },
    {
        key: 'keyCostPerRun',
        label: 'Keys/run',
        title: 'Entry keys for regular chests and chest keys for all chests, at your key-pricing setting.',
    },
    {
        key: 'tokenValuePerRun',
        label: 'Tokens/run',
        title: 'Tokens per completion, priced at the best shop line per token.',
    },
    {
        key: 'chestEvPerRun',
        label: 'Chest EV/run',
        title: 'Chests per completion times their expected value (net of tax).',
    },
    {
        key: 'consumableCostPerRun',
        label: 'Food/run',
        title: 'Consumables burned per run: measured from session history, else sim.',
    },
    { key: 'netPerRun', label: 'Net/run', title: 'Rewards minus keys and consumables, per completion.' },
    { key: 'netPerHour', label: 'Gold/hr', title: 'Net per run at the clear time shown.' },
    { key: 'xpPerHour', label: 'XP/hr', title: 'Combat XP per hour: measured from session history, else sim.' },
    {
        key: 'confidence',
        label: 'Conf.',
        title: 'From the runs behind Clear: high ≥ 20, medium ≥ 5, low ≥ 1, sim = no timed runs but simulated. T? is never above low.',
    },
];

/**
 * Every dungeon the game data knows, in its own display order.
 * @returns {Array<{hrid: string, name: string, maxWaves: number, maxDifficulty: number}>}
 */
export function listDungeons() {
    const actionDetailMap = dataManager.getInitClientData()?.actionDetailMap || {};
    const dungeons = [];
    for (const [hrid, action] of Object.entries(actionDetailMap)) {
        if (action?.type !== '/action_types/combat' || action.combatZoneInfo?.isDungeon !== true) continue;
        dungeons.push({
            hrid,
            name: action.name || dungeonTrackerStorage.getDungeonInfo(hrid)?.name || hrid,
            maxWaves:
                action.combatZoneInfo?.dungeonInfo?.maxWaves ||
                dungeonTrackerStorage.getDungeonInfo(hrid)?.maxWaves ||
                0,
            maxDifficulty: action.maxDifficulty || 0,
            sortIndex: action.sortIndex ?? 0,
        });
    }
    dungeons.sort((a, b) => a.sortIndex - b.sortIndex);
    return dungeons;
}

/**
 * One completion's expected rewards, through the sim's own expected-drop routine.
 *
 * A one-completion synthetic result is handed to `calculateExpectedDrops` so the
 * per-completion chest split, the quantity bonus and the per-tier rates are the
 * ones the sim's revenue already uses, rather than a second reading of the table.
 *
 * @param {string} dungeonHrid - The dungeon action
 * @param {number} tier - Difficulty tier
 * @param {number} partySize - How many split the payout
 * @param {number} dropQuantity - Combat drop quantity bonus, as a fraction
 * @returns {Map<string, number>|null} itemHrid → expected count per completion, or null when the dungeon's reward
 *   table is missing from the client data
 */
export function rewardsPerCompletion(dungeonHrid, tier, partySize, dropQuantity) {
    const actionDetailMap = dataManager.getInitClientData()?.actionDetailMap || {};
    // The sim returns an empty Map when it cannot find a reward table, which
    // would make missing client data look like a known chest-free completion.
    const rewardTable = actionDetailMap[dungeonHrid]?.combatZoneInfo?.dungeonInfo?.rewardDropTable;
    if (!Array.isArray(rewardTable)) return null;
    const simResult = {
        isDungeon: true,
        dungeonsCompleted: 1,
        zoneName: dungeonHrid,
        numberOfPlayers: partySize > 0 ? partySize : 1,
        difficultyTier: tier || 0,
        dropRateMultiplier: { player1: 1 },
        rareFindMultiplier: { player1: 1 },
        combatDropQuantity: { player1: dropQuantity || 0 },
        debuffOnLevelGap: { player1: 0 },
        deaths: {},
    };
    return calculateExpectedDrops(simResult, { actionDetailMap, combatMonsterDetailMap: {} }, 'player1');
}

/**
 * The entry key a dungeon takes: the game's own field where it names one, the
 * script's table otherwise.
 * @param {string} dungeonHrid - The dungeon action
 * @returns {string|null}
 */
function entryKeyOf(dungeonHrid) {
    const fromData = dataManager.getActionDetails(dungeonHrid)?.combatZoneInfo?.dungeonInfo?.keyItemHrid;
    if (typeof fromData === 'string' && fromData.startsWith('/items/')) return fromData;
    return entryKeyFor(dungeonHrid);
}

/**
 * The character's combat drop quantity bonus: the live battle first (it exists without
 * Combat Stats), then the latest combat snapshot.
 * @returns {number} A fraction; 0 when nothing has been seen yet
 */
function currentDropQuantity() {
    return ownDropQuantity() ?? 0;
}

/**
 * What a consumable costs to replace, in the user's buy-side pricing mode.
 *
 * A custom buy price wins, as it does in the simulated food bill this column falls back to.
 *
 * An Iron Cow character under 'vendor' or 'best' has no market book for
 * this item, so it takes the Iron Cow value outright — no patient tick,
 * same as `key-cost.js`'s `buyPriceFor`.
 *
 * @param {string} itemHrid - The consumable
 * @returns {number|null}
 */
function consumableBuyPrice(itemHrid) {
    const configured = getItemPriceInfo(itemHrid, { context: 'profit', side: 'buy' });
    if (configured.source === 'custom') return configured.price;

    const ironCow = ironCowBook(itemHrid);
    if (ironCow) return ironCow.ask;

    const prices = marketAPI.getPrice(itemHrid);
    if (!prices) return null;
    const mode = config.getSettingValue('profitCalc_pricingMode', 'hybrid');
    const patient = mode === 'optimistic' || mode === 'patientBuy';
    // A side held at the usual price is no order: the bill is not known, rather than a price nobody offers
    if (patient && prices.bid > 0) {
        if (prices.bidEstimated) return null;
        // The same +1 tick the action panel applies to a patient buy
        return patientTickPrice(prices.bid, 'buy', 'bid', {
            ask: prices.ask,
            askEstimated: prices.askEstimated === true,
            itemHrid,
        });
    }
    return prices.ask > 0 && !prices.askEstimated ? prices.ask : null;
}

/**
 * The price functions the board multiplies by, bound to the live modules.
 * @param {Map<string, Object>} keyCosts - From `describeKeyCosts`, for every key the board may ask about
 * @returns {Object} `pricing` for `buildDungeonRoiRows`
 */
function livePricing(keyCosts) {
    // One pass's chest figures, so the value and its flag come from one computation
    const chests = new Map();
    const chestValue = (itemHrid) => {
        if (chests.has(itemHrid)) return chests.get(itemHrid);
        let chest = null;
        if (dataManager.getItemDetails(itemHrid)?.isOpenable) {
            // Containers are priced at their expected value; the calculator caches
            // one once it has been asked, so ask before resolving
            const ev =
                expectedValueCalculator.getCachedValue(itemHrid) ||
                expectedValueCalculator.calculateSingleContainer(itemHrid);
            if (ev > 0) {
                // A chest holding a price only the game's value map supplied is valued on its real-priced
                // contents and flagged a minimum. The figure is net of tax already, so it is not taxed again
                const counts = expectedValueCalculator.getContainerCounts?.(itemHrid);
                chest = describeChestValue(
                    {
                        expectedValue: ev,
                        estimatedCount: counts?.estimatedCount || 0,
                        isPartial: (counts?.missingCount || 0) > 0,
                    },
                    () => expectedValueCalculator.calculateFirmContainerValue?.(itemHrid)
                );
            } else if ((expectedValueCalculator.getContainerCounts?.(itemHrid)?.missingCount || 0) > 0) {
                // Nothing in it is priced: with no price of its own either, it is a flagged 0 (a minimum),
                // not an exact 0
                const own = expectedValueCalculator.resolveSellSideValue(itemHrid);
                if (own?.estimated || !(own?.value > 0)) chest = { value: 0, minimum: true };
            }
        }
        chests.set(itemHrid, chest);
        return chest;
    };
    const tokenDetails = new Map();
    const tokenDetail = (itemHrid) => {
        if (!tokenDetails.has(itemHrid)) tokenDetails.set(itemHrid, calculateDungeonTokenValueDetail(itemHrid));
        return tokenDetails.get(itemHrid);
    };
    return {
        rewardsPerRun: rewardsPerCompletion,
        isToken: (itemHrid) => DUNGEON_TOKENS.has(itemHrid),
        tokenValue: (itemHrid) => tokenDetail(itemHrid)?.value ?? null,
        isGuess: (itemHrid) => Boolean(tokenDetail(itemHrid)?.estimated),
        isMinimum: (itemHrid) => Boolean(chestValue(itemHrid)?.minimum),
        valueOf: (itemHrid) => {
            // A chest with a figure (even a flagged 0) never falls through to its own market price
            const chest = chestValue(itemHrid);
            if (chest) return chest.value;
            const resolved = expectedValueCalculator.resolveSellSideValue(itemHrid);
            // A price only the game's value map supplies is none, as in the Combat Sim: the reward is left out and
            // the figures built on it are marked a minimum
            if (!resolved || resolved.estimated || !(resolved.value > 0)) return null;
            return resolved.needsTax ? taxedDropValue(itemHrid, resolved.value) : resolved.value;
        },
        keyCost: (keyHrid) => {
            const cost = keyCosts.get(keyHrid);
            return Number.isFinite(cost?.unitCost) ? cost.unitCost : null;
        },
        // A key costed from crafting materials priced from the game's value map is a guess
        keyEstimated: (keyHrid) => Boolean(keyCosts.get(keyHrid)?.estimated),
        entryKeyFor: entryKeyOf,
        consumablePrice: consumableBuyPrice,
    };
}

/**
 * Seconds as m:ss, or h:mm:ss past an hour.
 * @param {number} seconds - Duration
 * @returns {string}
 */
function clock(seconds) {
    const total = Math.round(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Gold, signed, or a dash.
 * @param {number|null} value - Coins
 * @returns {string}
 */
function gold(value) {
    if (!Number.isFinite(value)) return '—';
    return formatKMB(value);
}

/**
 * A figure with its minimum or guess mark in front, when it has a figure to mark.
 * @param {number|null} value - Coins
 * @param {{prefix: string}} mark - From `valueMark`
 * @returns {string}
 */
function markedGold(value, mark) {
    return Number.isFinite(value) ? `${mark.prefix}${gold(value)}` : gold(value);
}

/**
 * Tooltip lines, skipping the empty ones.
 * @param {...string} notes - Tooltip pieces
 * @returns {string}
 */
function joinNotes(...notes) {
    return notes.filter(Boolean).join('\n');
}

/** Why a measured food bill was set aside, when it was */
const UNPRICED_MEASURED_FOOD = 'something your recorded sessions here consumed has no market price';

/** Why a simulated food bill was set aside, when it was */
const UNPRICED_SIM_FOOD = 'something the simulated run consumed has no market price';

/**
 * Why a row has no net figure.
 *
 * A missing cost is not a zero cost, so the board says "—" and says why rather
 * than quietly reporting the revenue as profit.
 * @param {Object} row - A board row
 * @returns {string} Tooltip text
 */
function costGapNote(row) {
    if (row.costGap === 'rewards') {
        return 'No net: the dungeon reward table is unavailable, so its revenue and key cost are unknown';
    }
    if (row.costGap === 'keys') {
        return 'No net: at least one key this run needs has no market price, so the cost is unknown';
    }
    if (row.simConsumableUnpriced) {
        const why = row.consumableUnpriced ? `${UNPRICED_MEASURED_FOOD}, and ${UNPRICED_SIM_FOOD}` : UNPRICED_SIM_FOOD;
        return `No net: ${why}, so the food bill is unknown`;
    }
    return row.consumableUnpriced
        ? `No net: ${UNPRICED_MEASURED_FOOD}, and there is no simulated consumable cost for this tier`
        : 'No net: no measured or simulated consumable cost for this tier, so the food bill is unknown';
}

/**
 * The arithmetic behind a net figure.
 * @param {Object} row - A board row
 * @returns {string} Tooltip text
 */
function netNote(row) {
    return (
        `Revenue ${gold(row.revenuePerRun)} − keys ${gold(row.keyCostPerRun ?? 0)} ` +
        `− food ${gold(row.consumableCostPerRun ?? 0)}`
    );
}

const CONFIDENCE_COLORS = {
    good: '#5fda5f',
    ok: '#ffc107',
    dim: '#aaa',
    sim: '#4a9eff',
    none: '#666',
};

class DungeonRoiBoardUI {
    constructor(state) {
        this.state = state;
        this.rows = [];
        this.sortColumn = 'netPerHour';
        this.sortAsc = false;
        this.filterTier = 'all';
        this.filterParty = 'all';
        // The what-if pace the player typed, as text; empty means "use the row's own clear time"
        this.whatIfMinutes = '';
        this.whatIfRuns = '';
        this.container = null;
        this._rendering = null;
    }

    /**
     * Gather everything and draw the board into its section.
     *
     * Rebuilt from scratch on every call: the inputs are a few hundred runs and
     * four reward tables, and the panel only asks when its history changed or the
     * section was opened.
     *
     * @param {HTMLElement} container - The tracker panel
     * @returns {Promise<void>}
     */
    async render(container) {
        const host = container?.querySelector('#mwi-dt-roi-container');
        if (!host) return;
        this.container = container;

        // Renders queue in arrival order, so the last one asked for is the last
        // one drawn. Awaiting `this._rendering` and *then* claiming the slot let
        // two callers that were both parked on the same in-flight render resume
        // together: each overwrote the other's claim and both loads ran at once,
        // so whichever storage read happened to finish last drew — the older
        // filter as often as the newer one. Claiming the slot before suspending
        // makes each render wait for the one ahead of it instead of racing it.
        const previous = this._rendering;
        const run = (async () => {
            if (previous) {
                try {
                    await previous;
                } catch {
                    // A render that failed must not stop the one queued behind it
                }
            }
            await this._renderInto(host);
        })();
        this._rendering = run;
        try {
            await run;
        } finally {
            // Only if nothing has queued behind us: clearing unconditionally
            // would let the next render skip the wait for one still in flight
            if (this._rendering === run) this._rendering = null;
        }
    }

    /**
     * @param {HTMLElement} host - The section body
     * @private
     */
    async _renderInto(host) {
        let rows;
        try {
            rows = await this.buildRows();
        } catch (error) {
            console.error('[DungeonRoiBoard] Building the board failed:', error);
            host.innerHTML =
                '<div style="color: #ff6b6b; font-style: italic; text-align: center; padding: 8px;">The ROI board could not be drawn</div>';
            return;
        }
        // Null is `buildRows` saying the character changed while it was loading,
        // not "no dungeons". Leaving the previous board on screen is the honest
        // outcome: the switch builds a fresh panel, and drawing an empty table
        // here would read as "you have run nothing" for the character arriving.
        if (rows === null) return;
        this.rows = rows;
        this.draw(host);
    }

    /**
     * The rows, from the live modules.
     * @returns {Promise<Array<Object>|null>} Null when the character changed
     *   while the history was loading, so nothing should be drawn
     */
    async buildRows() {
        const dungeons = listDungeons();
        if (!dungeons.length) return [];

        // Who the board is answering for, taken before the loads suspend.
        //
        // The three reads below take seconds of wall clock between them — the
        // run store indexes a few hundred records and both of the others are
        // character-scoped storage reads that resolve their key *now* — and a
        // character switch lands inside that window. Reading `currentCharacter()`
        // after the await narrowed this character's run list to whoever had
        // arrived, and then drew those runs against the sessions and the sim
        // snapshot belonging to the character who left: one board, two
        // characters, every gold-per-hour figure on it built across the seam.
        const ticket = captureOwner(this);
        const character = currentCharacter();
        const filterCharacter = this.state?.filterCharacter || 'mine';

        const [allRuns, sessions, snapshot] = await Promise.all([
            dungeonTrackerStorage.getAllRuns(),
            loadSessions(),
            loadAllZonesSnapshot(),
        ]);
        // Before the first thing that reads live character state — the filter
        // below, the drop quantity and the prices further down all do
        if (!stillOurs(ticket)) return null;
        const runs = filterRunsForCharacter(allRuns, filterCharacter, character);

        // Every key the board could ask about, costed in one pass so the shared
        // recipe materials are priced once
        const keyHrids = new Set([
            ...Object.values(DUNGEON_CHEST_ENTRY_KEYS),
            ...Object.values(DUNGEON_CHEST_CHEST_KEYS),
        ]);
        for (const dungeon of dungeons) {
            const entry = entryKeyOf(dungeon.hrid);
            if (entry) keyHrids.add(entry);
        }
        const keyCosts = describeKeyCosts([...keyHrids]);

        return buildDungeonRoiRows({
            dungeons,
            runs,
            sessions,
            snapshot,
            filters: { tier: this.filterTier, partySize: this.filterParty },
            dropQuantity: currentDropQuantity(),
            pricing: livePricing(keyCosts),
        });
    }

    /**
     * Draw the rows as they stand, sorted and filtered.
     * @param {HTMLElement} host - The section body
     */
    draw(host) {
        host.innerHTML = '';

        host.appendChild(this.buildControls());

        if (!this.rows.length) {
            const empty = document.createElement('div');
            empty.style.cssText = 'color: #888; font-style: italic; text-align: center; padding: 8px;';
            empty.textContent = 'No dungeons to show yet';
            host.appendChild(empty);
            return;
        }

        const scroller = document.createElement('div');
        scroller.style.cssText = 'overflow-x: auto; max-height: 260px; overflow-y: auto;';
        scroller.appendChild(this.buildTable(sortRoiRows(this.rows, this.sortColumn, this.sortAsc)));
        host.appendChild(scroller);

        const note = document.createElement('div');
        note.style.cssText = 'color: #888; font-size: 10px; padding: 4px 0 0;';
        const hasSim = this.rows.some((row) => row.clearSource === 'sim');
        const anySnapshotless = this.rows.some((row) => row.runs === 0 && row.clearSource !== 'sim');
        const anyFailed = this.rows.some((row) => row.simFailed);
        note.textContent =
            (hasSim ? 'Rows marked "sim" use the last All Zones run of the combat sim. ' : '') +
            (anyFailed ? 'Some dungeon tiers failed to simulate in that run and have no sim figures. ' : '') +
            (anySnapshotless
                ? "Run the combat sim's All Zones pass to fill clear time and food for dungeons you have not run."
                : '');
        if (note.textContent) host.appendChild(note);
    }

    /**
     * Tier and party-size filters.
     * @returns {HTMLElement}
     */
    buildControls() {
        const bar = document.createElement('div');
        bar.style.cssText =
            'display: flex; gap: 12px; align-items: center; font-size: 11px; color: #ccc; padding: 0 0 6px;';

        const tierOptions = new Set(['all']);
        for (const row of this.rows) tierOptions.add(row.tier === null ? '?' : String(row.tier));
        const tierSelect = this.buildSelect(
            'mwi-dt-roi-filter-tier',
            'Tier',
            [...tierOptions].map((value) => ({ value, label: value === 'all' ? 'All tiers' : `T${value}` })),
            this.filterTier
        );
        tierSelect.querySelector('select').addEventListener('change', (event) => {
            const value = event.target.value;
            this.filterTier = value === 'all' ? 'all' : value === '?' ? null : Number(value);
            this.render(this.container);
        });
        bar.appendChild(tierSelect);

        const partySelect = this.buildSelect(
            'mwi-dt-roi-filter-party',
            'Party',
            [
                { value: 'all', label: 'Any size' },
                ...[1, 2, 3, 4, 5].map((n) => ({ value: String(n), label: `${n} player${n === 1 ? '' : 's'}` })),
            ],
            this.filterParty
        );
        partySelect.querySelector('select').addEventListener('change', (event) => {
            const value = event.target.value;
            this.filterParty = value === 'all' ? 'all' : Number(value);
            this.render(this.container);
        });
        bar.appendChild(partySelect);

        bar.appendChild(
            this.buildNumberInput(
                'mwi-dt-roi-whatif-minutes',
                'What if: min/run',
                this.whatIfMinutes,
                "Minutes one run takes. Blank uses each row's own clear time. Food scales with it.",
                (value) => (this.whatIfMinutes = value)
            )
        );
        bar.appendChild(
            this.buildNumberInput(
                'mwi-dt-roi-whatif-runs',
                'runs/day',
                this.whatIfRuns,
                'Runs in a day. Blank fills the day with back-to-back runs at the pace above.',
                (value) => (this.whatIfRuns = value)
            )
        );

        return bar;
    }

    /**
     * A small number box that redraws the board when its value is committed.
     * @param {string} id - Element id
     * @param {string} label - Text before the box
     * @param {string} current - Current text
     * @param {string} title - Hover text
     * @param {function(string): void} onCommit - Stores the new text
     * @returns {HTMLElement}
     */
    buildNumberInput(id, label, current, title, onCommit) {
        const wrap = document.createElement('label');
        wrap.style.cssText = 'display: inline-flex; gap: 6px; align-items: center;';
        wrap.title = title;
        wrap.appendChild(document.createTextNode(`${label}:`));
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '0';
        input.step = 'any';
        input.id = id;
        input.value = current;
        input.style.cssText =
            'width: 60px; background: #333; color: #fff; border: 1px solid #555; border-radius: 3px; padding: 2px 4px; font-size: 11px;';
        // On commit, not on every keystroke: the redraw rebuilds this bar and would drop the caret
        input.addEventListener('change', (event) => {
            onCommit(event.target.value.trim());
            const host = this.container?.querySelector('#mwi-dt-roi-container');
            if (host) this.draw(host);
        });
        wrap.appendChild(input);
        return wrap;
    }

    /**
     * @param {string} id - Element id
     * @param {string} label - Text before the select
     * @param {Array<{value: string, label: string}>} options - Choices
     * @param {string|number|null} current - The selected value
     * @returns {HTMLElement}
     */
    buildSelect(id, label, options, current) {
        const wrap = document.createElement('label');
        wrap.style.cssText = 'display: inline-flex; gap: 6px; align-items: center;';
        wrap.appendChild(document.createTextNode(`${label}:`));

        const select = document.createElement('select');
        select.classList.add('toolasha-select');
        select.id = id;
        select.style.cssText =
            'background: #333; color: #fff; border: 1px solid #555; border-radius: 3px; padding: 2px 4px; font-size: 11px;';
        const currentValue = current === null ? '?' : String(current);
        for (const option of options) {
            const el = document.createElement('option');
            el.value = option.value;
            el.textContent = option.label;
            if (option.value === currentValue) el.selected = true;
            select.appendChild(el);
        }
        wrap.appendChild(select);
        return wrap;
    }

    /**
     * The table itself.
     * @param {Array<Object>} rows - Sorted rows
     * @returns {HTMLTableElement}
     */
    buildTable(rows) {
        const table = document.createElement('table');
        table.id = 'mwi-dt-roi-table';
        table.style.cssText =
            'border-collapse: collapse; font-size: 11px; color: #ccc; white-space: nowrap; width: 100%;';

        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        for (const column of COLUMNS) {
            const th = document.createElement('th');
            th.textContent = column.label + (this.sortColumn === column.key ? (this.sortAsc ? ' ▲' : ' ▼') : '');
            th.title = column.title;
            th.dataset.column = column.key;
            th.style.cssText =
                'text-align: right; padding: 3px 6px; border-bottom: 1px solid #555; color: #aaa; font-weight: bold; position: sticky; top: 0; background: rgba(0,0,0,0.95);' +
                (ROI_SORT_COLUMNS[column.key] ? ' cursor: pointer;' : '');
            if (column.key === 'dungeon') th.style.textAlign = 'left';
            if (ROI_SORT_COLUMNS[column.key]) {
                th.addEventListener('click', () => this.sortBy(column.key));
            }
            headRow.appendChild(th);
        }
        if (this.whatIfActive()) {
            const th = document.createElement('th');
            th.textContent = 'What-if net/day';
            th.title = "Net per day at the min/run and runs/day typed above. Revenue and keys are the row's own.";
            th.dataset.column = 'whatIf';
            th.style.cssText =
                'text-align: right; padding: 3px 6px; border-bottom: 1px solid #555; color: #4a9eff; font-weight: bold; position: sticky; top: 0; background: rgba(0,0,0,0.95);';
            headRow.appendChild(th);
        }
        thead.appendChild(headRow);
        table.appendChild(thead);

        const tbody = document.createElement('tbody');
        for (const row of rows) tbody.appendChild(this.buildRow(row));
        table.appendChild(tbody);
        return table;
    }

    /**
     * The typed what-if pace, as numbers.
     * @returns {{minutesPerRun: number|null, runsPerDay: number|null}}
     */
    whatIfInput() {
        const num = (text) => (text === '' ? null : Number(text));
        return { minutesPerRun: num(this.whatIfMinutes), runsPerDay: num(this.whatIfRuns) };
    }

    /**
     * Whether a usable pace is typed, so the what-if column shows.
     * @returns {boolean}
     */
    whatIfActive() {
        return this.rows.some((row) => whatIfFigures(row, this.whatIfInput()) !== null);
    }

    /**
     * Change the sort, flipping direction on a repeat click.
     * @param {string} column - A key of `ROI_SORT_COLUMNS`
     */
    sortBy(column) {
        if (this.sortColumn === column) {
            this.sortAsc = !this.sortAsc;
        } else {
            this.sortColumn = column;
            this.sortAsc = ROI_SORT_COLUMNS[column]?.asc ?? false;
        }
        const host = this.container?.querySelector('#mwi-dt-roi-container');
        if (host) this.draw(host);
    }

    /**
     * One dungeon×tier line.
     * @param {Object} row - From `buildDungeonRoiRows`
     * @returns {HTMLTableRowElement}
     */
    buildRow(row) {
        const tr = document.createElement('tr');
        tr.className = 'mwi-dt-roi-row';
        tr.dataset.key = row.key;
        tr.style.borderBottom = '1px solid #333';

        const cell = (text, { title = '', color = '#ccc', align = 'right', mark = null } = {}) => {
            const td = document.createElement('td');
            td.style.cssText = `padding: 3px 6px; text-align: ${align}; color: ${color};`;
            td.textContent = text;
            if (mark) {
                const tag = document.createElement('span');
                tag.textContent = ` ${mark}`;
                tag.style.cssText = 'color: #4a9eff; font-size: 9px; font-weight: bold;';
                td.appendChild(tag);
            }
            if (title) td.title = title;
            tr.appendChild(td);
            return td;
        };

        const partyNote = `Party of ${row.partySize} (${
            {
                filter: 'from the filter',
                runs: 'most common in your runs',
                sim: 'as simulated',
                default: 'assumed solo',
            }[row.partySizeSource]
        })`;

        cell(`${row.dungeonName} ${row.tierLabel}`, {
            align: 'left',
            color: '#fff',
            title: row.tierAssumed
                ? `Runs recorded without a tier; rewards priced as T0. ${partyNote}.`
                : `${row.maxWaves} waves. ${partyNote}.`,
        });
        cell(String(row.runs), { title: row.runs ? 'Recorded runs on this row' : 'No recorded runs' });
        cell(row.clearSeconds ? clock(row.clearSeconds) : '—', {
            title:
                row.clearSource === 'measured'
                    ? `Median of ${row.clearRuns} recorded run${row.clearRuns === 1 ? '' : 's'} with a party of ${row.partySize}` +
                      (row.clearRuns < row.runs ? `, of ${row.runs} on this row` : '')
                    : row.clearSource === 'sim'
                      ? 'Simulated clear time from the last All Zones run'
                      : row.runs > 0
                        ? 'These runs recorded no clear time, and there is no simulation for this tier'
                        : 'No runs and no simulation for this tier',
            mark: row.clearSource === 'sim' ? 'sim' : null,
        });
        cell(row.wavesPerMinute ? row.wavesPerMinute.toFixed(1) : '—', {
            mark: row.clearSource === 'sim' && row.wavesPerMinute ? 'sim' : null,
        });
        const keyMark = valueMark({ keyGuess: row.keyCostEstimated });
        cell(markedGold(row.keyCostPerRun, keyMark), {
            color: '#ff6b6b',
            title:
                row.rewardsKnown === false
                    ? 'Unknown: the dungeon reward table is unavailable'
                    : joinNotes(
                          row.keyEntries
                              .map((entry) => {
                                  const name =
                                      dataManager.getItemDetails?.(entry.itemHrid)?.name ||
                                      entry.itemHrid.split('/').pop();
                                  const unit = Number.isFinite(entry.unitCost) ? gold(entry.unitCost) : 'unpriced';
                                  return `${entry.count % 1 === 0 ? entry.count : entry.count.toFixed(2)}× ${name} @ ${unit}${entry.estimated ? ' (estimated)' : ''}`;
                              })
                              .join('\n'),
                          keyMark.title
                      ),
        });
        const tokenMark = valueMark({ guess: row.tokenGuess });
        cell(markedGold(row.tokenValuePerRun, tokenMark), {
            color: '#5fda5f',
            title:
                row.rewardsKnown === false
                    ? 'Unknown: the dungeon reward table is unavailable'
                    : joinNotes(
                          row.tokenHrid
                              ? `${row.tokensPerRun.toFixed(1)} tokens per run at the best shop line`
                              : 'No tokens in this reward table',
                          tokenMark.title
                      ),
        });
        const chestMark = valueMark({ minimum: row.chestMinimum });
        cell(markedGold(row.chestEvPerRun, chestMark), {
            color: '#5fda5f',
            title:
                row.rewardsKnown === false
                    ? 'Unknown: the dungeon reward table is unavailable'
                    : joinNotes(
                          `${row.chestsPerRun.toFixed(2)} chest${row.chestsPerRun === 1 ? '' : 's'}` +
                              (row.refinementChestsPerRun > 0
                                  ? ` + ${row.refinementChestsPerRun.toFixed(3)} refinement`
                                  : '') +
                              ' per run, at expected value' +
                              (row.otherValuePerRun > 0 ? `; other rewards ${gold(row.otherValuePerRun)}` : ''),
                          chestMark.title
                      ),
        });
        cell(gold(row.consumableCostPerRun), {
            color: '#ff6b6b',
            title:
                row.consumableSource === 'measured'
                    ? `From your archived sessions in this dungeon, ${gold(row.consumableCostPerHour)}/hr`
                    : row.consumableSource === 'sim'
                      ? `Simulated, ${gold(row.consumableCostPerHour)}/hr` +
                        (row.consumableUnpriced
                            ? ` in place of your sessions' bill, because ${UNPRICED_MEASURED_FOOD}`
                            : '')
                      : row.consumableUnpriced
                        ? `Unknown: ${UNPRICED_MEASURED_FOOD}, and ` +
                          (row.simConsumableUnpriced ? UNPRICED_SIM_FOOD : 'there is no simulated estimate')
                        : row.simConsumableUnpriced
                          ? `Unknown: ${UNPRICED_SIM_FOOD}`
                          : 'No measured or simulated consumption',
            mark: row.consumableSource === 'sim' ? 'sim' : null,
        });
        // Net, gold/hr and the per-day what-if are built from the revenue, so they carry its mark
        const revenueMark = valueMark({
            minimum: row.revenueMinimum,
            guess: row.revenueGuess,
            keyGuess: row.keyCostEstimated,
        });
        cell(markedGold(row.netPerRun, revenueMark), {
            color: row.costComplete === false ? '#666' : row.netPerRun >= 0 ? '#fff' : '#ff6b6b',
            title: row.costComplete === false ? costGapNote(row) : joinNotes(netNote(row), revenueMark.title),
        });
        cell(markedGold(row.netPerHour, revenueMark), {
            color: !Number.isFinite(row.netPerHour) ? '#666' : row.netPerHour >= 0 ? '#5fda5f' : '#ff6b6b',
            title:
                row.costComplete === false
                    ? costGapNote(row)
                    : joinNotes(
                          row.runsPerHour ? `${row.runsPerHour.toFixed(2)} runs/hr` : 'Needs a clear time',
                          revenueMark.title
                      ),
            mark: row.clearSource === 'sim' && Number.isFinite(row.netPerHour) ? 'sim' : null,
        });
        cell(Number.isFinite(row.xpPerHour) ? formatKMB(row.xpPerHour) : '—', {
            title:
                row.xpSource === 'measured'
                    ? 'From your archived sessions in this dungeon'
                    : row.xpSource === 'sim'
                      ? 'Simulated'
                      : 'No measured or simulated XP',
            mark: row.xpSource === 'sim' ? 'sim' : null,
        });
        cell(row.confidence.label, {
            color: row.costComplete === false ? '#666' : CONFIDENCE_COLORS[row.confidence.tone] || '#aaa',
            title:
                row.costComplete === false
                    ? `${costGapNote(row)}\n${COLUMNS[COLUMNS.length - 1].title}`
                    : COLUMNS[COLUMNS.length - 1].title,
        });

        if (this.whatIfActive()) {
            const what = whatIfFigures(row, this.whatIfInput());
            const known = what && Number.isFinite(what.netPerDay);
            let title;
            if (!what) title = 'Type a positive number of minutes or runs';
            else if (!known) {
                title =
                    what.costGap === 'consumables' && what.minutesPerRun === null
                        ? 'Needs a run length: type min/run, or this row needs a clear time'
                        : costGapNote({ ...row, costGap: what.costGap });
            } else {
                title =
                    `${gold(what.netPerRun)} per run × ${what.runsPerDay.toFixed(1)} runs at ` +
                    `${what.minutesPerRun.toFixed(1)} min/run`;
                if (what.runsCappedFrom !== null) {
                    title +=
                        `\nCapped: ${what.runsCappedFrom} runs a day do not fit in 24 h at ` +
                        `${what.minutesPerRun.toFixed(1)} min/run, so ${what.runsPerDay.toFixed(1)} is used`;
                }
            }
            const capMark = known && what.runsCappedFrom !== null ? ` (max ${what.runsPerDay.toFixed(1)})` : '';
            cell(known ? `${revenueMark.prefix}${gold(what.netPerDay)}${capMark}` : '—', {
                color: !known ? '#666' : what.netPerDay >= 0 ? '#5fda5f' : '#ff6b6b',
                title: known ? joinNotes(title, revenueMark.title) : title,
            });
        }

        return tr;
    }
}

export default DungeonRoiBoardUI;
