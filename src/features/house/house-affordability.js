/**
 * House affordability
 *
 * How many house upgrades your coins currently cover, and what the cheapest one
 * is.
 *
 * The costing is `utils/house-cost-calculator.js` — this only asks it a
 * different question. That calculator returns the **cumulative** cost of taking
 * a room from nothing to a level, so the price of the next upgrade alone is the
 * difference between two of its answers rather than anything new. It prices
 * materials at the buy side, so the headline upgrade cost is the same figure as
 * the `ask` shown beside it rather than a third number between the two.
 *
 * The figure is worth having because the alternative is opening each room in
 * turn to see what it wants, and the answer changes with the market rather than
 * only when you spend.
 */

import config from '../../core/config.js';
import dataManager from '../../core/data-manager.js';
import storage from '../../core/storage.js';
import marketAPI from '../../api/marketplace.js';
import { PATIENT_TICK_SETTING_KEYS } from '../../utils/patient-tick.js';
import {
    calculateHouseBuildCost,
    materialUnitPrice,
    vendorPricedNames,
    vendorPriceNote,
} from '../../utils/house-cost-calculator.js';
import { heldInInventory } from '../../utils/inventory-reservations.js';
import { unclaimedBoughtCount } from '../../utils/material-calculator.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { rows, blank, itemIcon, skillIcon, linkToMarketplace, ROW_COLORS } from '../../utils/overlay-format.js';
import { formatLargeNumber } from '../../utils/formatters.js';
import { registerFloatingPanel, unregisterFloatingPanel, bringPanelToFront } from '../../utils/panel-z-index.js';
import { makeDraggable, makeResizable, panelHeightCap } from '../../utils/floating-panel.js';
import { restoreGeometry, saveGeometry, saveOpenState, reopenIfLeftOpen } from '../../utils/panel-geometry.js';
import { attachMinimize } from '../../utils/panel-minimize.js';
import { navigateToMarketplace } from '../../utils/marketplace-tabs.js';
import { getItemPrice } from '../../utils/market-data.js';
import { characterKey, readScopedChecked } from '../../utils/character-key.js';
import { roomSkill } from '../../utils/room-skills.js';
import { GAME_COLORS, GAME_FRAME } from '../../utils/game-look.js';
import { maxHouseRoomLevel } from '../../utils/game-maximums.js';
import { registerCommand } from '../../utils/command-registry.js';
import { MARKET_MOBILE_QUERY } from '../market/market-mobile-layout.js';

const PANEL_ID = 'toolasha-houses-panel';
/** Where this panel's size and position are remembered */
const GEOMETRY_KEY = 'housesPanel';
/** Where the rooms you have switched off are remembered */
const UNTRACKED_KEY = 'housesUntracked';
/** What it opens at before anyone has resized it */
const DEFAULT_PANEL = { width: 560, height: 420 };

const COLORS = {
    border: GAME_COLORS.border,
    text: GAME_COLORS.text,
    textDim: GAME_COLORS.textDim,
    // Marks data (a cost, a selected room), never the frame
    accent: '#7fd6a3',
    affordable: 'rgba(60, 140, 90, 0.35)',
    tooDear: 'rgba(120, 60, 60, 0.3)',
    maxed: 'rgba(60, 60, 70, 0.35)',
};

/**
 * What one unit of a material costs.
 *
 * Ask by default, because the commonest question here prices what is *missing* —
 * the thing you would have to go and buy rather than something you are deciding
 * whether to sell.
 *
 * @param {string} itemHrid - The material
 * @param {string} [side] - `ask` or `bid`
 * @returns {number} Price, or 0 when the market has no answer
 */
function priceOfMaterial(itemHrid, side = 'ask') {
    // `mode`, not `context` + `side`: `getPricingMode` only recognises the
    // 'profit' and 'networth' contexts and otherwise falls through to its
    // default branch, which always resolves to 'ask' regardless of `side`.
    // That silently made the bid column identical to the ask column.
    return getItemPrice(itemHrid, { mode: side, side: 'buy' }) || 0;
}

/**
 * What a level's whole material list costs at one side of the book.
 *
 * Coins in the list are counted at face value rather than looked up — a coin
 * has no bid and no ask, and leaving it out would understate the level by
 * exactly the coin part.
 *
 * @param {Array<Object>} materials - From `upgradeCostsMap`
 * @param {string} side - `ask` or `bid`
 * @returns {number}
 */
export function materialsCost(materials, side) {
    let total = 0;
    for (const material of materials || []) {
        const count = material?.count || 0;
        if (!count) continue;
        total += material.itemHrid === '/items/coin' ? count : priceOfMaterial(material.itemHrid, side) * count;
    }
    return total;
}

/**
 * How many materials in a level's list {@link materialsCost} could not price at one side of the book.
 *
 * `materialsCost` adds those as nothing, so its total is only part of the bill when this is above zero
 * and has to say so where it is shown.
 *
 * @param {Array<Object>} materials - From `upgradeCostsMap`
 * @param {string} side - `ask` or `bid`
 * @returns {number}
 */
export function unpricedMaterials(materials, side) {
    let unpriced = 0;
    for (const material of materials || []) {
        if (!material?.count || material.itemHrid === '/items/coin') continue;
        if (!(priceOfMaterial(material.itemHrid, side) > 0)) unpriced++;
    }
    return unpriced;
}

/**
 * The cheapest room to buy next among rooms whose whole cost is priced.
 *
 * @param {Array<Object>} rooms - From `roomUpgrades`, sorted cheapest first
 * @returns {Object|null} The room, or null when none qualifies (every cost has an unpriced material)
 */
export function cheapestPricedRoom(rooms) {
    return (rooms || []).find((room) => !room.maxed && room.cost > 0 && !room.unpriced) || null;
}

/**
 * Rooms the player has said they are not saving for.
 *
 * Held in memory and mirrored to storage, because the affordability count is
 * recomputed on a timer and on every overlay tick — an await per room per tick
 * is not a thing to put behind a number that has to be there when it is drawn.
 * `loadUntrackedRooms` fills it once at start-up.
 */
let untracked = new Set();

/**
 * The character whose stored list `untracked` is known to match, or null.
 *
 * Null until a read has answered, and after one that failed: the set is then a guess (empty), and saving
 * from it would put a near-empty list over a stored one nobody has seen. {@link setRoomTracked} refuses
 * to write until a read works.
 */
let untrackedKnownFor = null;

/** The list as last read from or saved to disk for `untrackedKnownFor`: what a failed save goes back to */
let untrackedOnDisk = new Set();

/**
 * @returns {Set<string>} Room hrids left out of the count
 */
export function untrackedRooms() {
    return untracked;
}

/**
 * @param {string} houseRoomHrid - A room
 * @returns {boolean} Whether it counts towards "affordable"
 */
export function isRoomTracked(houseRoomHrid) {
    return !untracked.has(houseRoomHrid);
}

/** Counts this tab's saves, so only the newest one to answer replaces the in-memory list */
let untrackedWriteSeq = 0;

/**
 * Bumped by every change made through {@link setRoomTracked}. A stored-list read that started before the
 * latest bump is older than the player's change and must not replace the in-memory list with it.
 */
let untrackedChangeGen = 0;

/** Each room's newest save: a failed save takes back its own change only when nothing newer set that room */
const roomWriteSeq = new Map();

/**
 * Start or stop counting a room.
 *
 * Refused while the stored list is unknown (its read failed, or has not answered for this character
 * yet): nothing changes, and the read is tried again so a later press can go through.
 *
 * The change shows at once and is saved as one read-change-write of the stored list that touches only
 * this room, so a room another tab switched meanwhile is kept rather than overwritten by this tab's
 * older copy. The in-memory list is then replaced with what was stored.
 *
 * @param {string} houseRoomHrid - The room
 * @param {boolean} tracked - Whether it should count
 * @returns {Promise<boolean>} False when the change was refused or could not be saved
 */
export async function setRoomTracked(houseRoomHrid, tracked) {
    const charId = dataManager.getCurrentCharacterId();
    if (!charId || untrackedKnownFor !== charId) {
        console.warn('[Houses] Which rooms to count could not be read, so this change was not saved. Try again.');
        loadUntrackedRooms();
        return false;
    }
    // Taken before any await: a switch landing mid-save must not file this room under the arriving character
    const key = characterKey(UNTRACKED_KEY);
    // What this tab holds, for a stored list that is absent (a legacy list adopted for this session only)
    const held = [...untracked];
    if (tracked) untracked.delete(houseRoomHrid);
    else untracked.add(houseRoomHrid);
    const seq = ++untrackedWriteSeq;
    untrackedChangeGen += 1;
    roomWriteSeq.set(houseRoomHrid, seq);

    let result = null;
    try {
        result = await storage.update(
            key,
            (stored) => {
                const next = new Set(Array.isArray(stored) ? stored : held);
                if (tracked) next.delete(houseRoomHrid);
                else next.add(houseRoomHrid);
                return [...next];
            },
            'settings'
        );
    } catch (error) {
        console.error('[Houses] Saving which rooms to count failed:', error);
    }
    const stillHere = dataManager.getCurrentCharacterId() === charId && untrackedKnownFor === charId;
    if (!result) {
        console.error('[Houses] Which rooms to count could not be saved; showing what is stored.');
        // Not saved: show what is stored rather than a change that did not land. Taken back here first, since the
        // read below keeps the list in memory when it fails too (a database that stopped answering)
        if (stillHere && roomWriteSeq.get(houseRoomHrid) === seq) {
            if (untrackedOnDisk.has(houseRoomHrid)) untracked.add(houseRoomHrid);
            else untracked.delete(houseRoomHrid);
        }
        if (stillHere) loadUntrackedRooms();
        return false;
    }
    if (stillHere && Array.isArray(result.value)) {
        untrackedOnDisk = new Set(result.value);
        if (seq === untrackedWriteSeq) untracked = new Set(result.value);
    }
    return true;
}

/**
 * A read of the list failed. A set already known for this character is still right and stays; anything
 * else (another character's, or none) is dropped, and writes are held until a read works.
 * @param {string|null} charId - Who the read was for
 */
function unreadable(charId) {
    if (charId && untrackedKnownFor === charId) return;
    untracked = new Set();
    untrackedKnownFor = null;
    console.warn('[Houses] Which rooms to count could not be read; changes are held until it can be.');
}

/**
 * Read back which rooms were switched off.
 *
 * Each character has their own house, so each has their own list — the key is
 * built when this runs rather than once at import, and it runs again on a
 * switch.
 * @returns {Promise<Set<string>>}
 */
export async function loadUntrackedRooms() {
    // Captured before the first await: `character_initialized` and
    // `character_switched` both call this, unawaited, so a fast switch (or a
    // switch landing while the previous character's read is still in flight)
    // can have two calls outstanding at once. Whichever started for this
    // character is the one that gets to decide whether its answer still
    // applies once it comes back.
    const charId = dataManager.getCurrentCharacterId();
    const genAtStart = untrackedChangeGen;
    // Called at module scope, which is long before the database is open. Read
    // there unguarded it came back with the default — every room counted, and a
    // "Database not available" line in the console saying so.
    try {
        await storage.ready;
        // A checked read: a database that could not be read is not "nothing switched off", and the next
        // untick would save a list built from that guess over the stored one
        const read = await readScopedChecked(UNTRACKED_KEY, 'settings', { migrate: 'adopt' });
        // The character has moved on since this read started — a slower call
        // for the departed character resolving after a faster call for the
        // new one would otherwise overwrite the new character's set with the
        // old one's, silently applying the wrong exclusions to the wrong house.
        if (dataManager.getCurrentCharacterId() !== charId) return untracked;
        // A room was switched after this read started: its answer predates that change, and applying it
        // would drop the change from memory so the next toggle saves a list without it. The change's own
        // save (or its failure path) sets the list.
        if (read.ok && untrackedKnownFor === charId && genAtStart !== untrackedChangeGen) return untracked;
        if (read.ok) {
            untracked = Array.isArray(read.value) ? new Set(read.value) : new Set();
            untrackedOnDisk = new Set(untracked);
            untrackedKnownFor = charId ?? null;
        } else {
            unreadable(charId);
        }
    } catch (error) {
        console.error('[Houses] Reading which rooms to count failed:', error);
        if (dataManager.getCurrentCharacterId() === charId) unreadable(charId);
    }
    // Whatever is on screen was drawn against the wrong set
    housesPanel._render();
    return untracked;
}

/**
 * What the next level of one room costs, on its own.
 * @param {string} houseRoomHrid - Room
 * @param {number} currentLevel - Level it is at now
 * @returns {number} Cost of the next level, or 0 when there is none
 */
export function nextLevelCost(houseRoomHrid, currentLevel) {
    if (currentLevel >= maxHouseRoomLevel()) return 0;

    const toNext = calculateHouseBuildCost(houseRoomHrid, currentLevel + 1);
    const toHere = calculateHouseBuildCost(houseRoomHrid, currentLevel);
    const cost = toNext - toHere;
    return cost > 0 ? cost : 0;
}

/**
 * How many materials of a room's next level the build cost could not price.
 *
 * `nextLevelCost` adds those as nothing, so for a level with one of them the figure is only part of the
 * bill. Coins are face value and never unpriced.
 *
 * @param {string} houseRoomHrid - Room
 * @param {number} currentLevel - Level it is at now
 * @returns {number}
 */
export function unpricedNextLevelMaterials(houseRoomHrid, currentLevel) {
    const materials =
        dataManager.getInitClientData()?.houseRoomDetailMap?.[houseRoomHrid]?.upgradeCostsMap?.[currentLevel + 1];
    let unpriced = 0;
    for (const material of materials || []) {
        if (!material?.count || material.itemHrid === '/items/coin') continue;
        if (!(materialUnitPrice(material.itemHrid) > 0)) unpriced++;
    }
    return unpriced;
}

/**
 * The materials of a room's next level that are counted at vendor price, which makes its cost a floor.
 * @param {string} houseRoomHrid - Room
 * @param {number} currentLevel - Level it is at now
 * @returns {string[]} Item names
 */
function vendorPricedNextLevel(houseRoomHrid, currentLevel) {
    return vendorPricedNames(
        dataManager.getInitClientData()?.houseRoomDetailMap?.[houseRoomHrid]?.upgradeCostsMap?.[currentLevel + 1]
    );
}

/**
 * Which upgrades your coins cover right now.
 *
 * Counted per room rather than as a shopping basket: buying the cheapest
 * upgrade changes what you can afford next, so "you could buy all six" would be
 * false. Each entry answers "could I buy this one now", which stays true.
 *
 * @param {Object} houseRooms - `characterHouseRoomMap`
 * @param {number} coins - Coins in hand
 * @returns {{affordable: number, total: number, cheapest: {name: string, cost: number, vendorPriced?: string[]}|null,
 *   vendorAffordable: number}} `vendorAffordable` of the affordable rooms are judged on a cost that is a floor
 */
export function affordableUpgrades(houseRooms, coins) {
    const gameData = dataManager.getInitClientData();
    const roomDetails = gameData?.houseRoomDetailMap || {};

    let affordable = 0;
    let total = 0;
    let cheapest = null;
    let vendorAffordable = 0;
    const ignored = untrackedRooms();

    // Walk the game's full room list, not the character's. `characterHouseRoomMap`
    // holds only rooms you have already bought, so a character with one maxed
    // room and fifteen unbuilt ones looks like a character with nothing left to
    // buy — when the unbuilt ones are the whole point of the figure.
    for (const houseRoomHrid of Object.keys(roomDetails)) {
        // A room you have said you are not saving for is not one you are failing
        // to afford. Left out of both halves of the count, so "3 of 5" stays a
        // sentence about rooms you actually want.
        if (ignored.has(houseRoomHrid)) continue;

        const level = (houseRooms || {})[houseRoomHrid]?.level || 0;
        const cost = nextLevelCost(houseRoomHrid, level);
        // A maxed room, or one whose materials cannot be priced, is not an
        // upgrade you are choosing not to buy
        if (cost <= 0) continue;

        total++;
        // A room with only some of its materials priced has a figure that is a part of the bill: it stays in the
        // count, but is not claimed as affordable on a part, and cannot win "cheapest" (short by that material)
        const unpriced = unpricedNextLevelMaterials(houseRoomHrid, level);
        const vendorPriced = vendorPricedNextLevel(houseRoomHrid, level);
        if (cost <= coins && !unpriced) {
            affordable++;
            if (vendorPriced.length) vendorAffordable++;
        }
        if (!unpriced && (!cheapest || cost < cheapest.cost)) {
            const name = roomDetails[houseRoomHrid]?.name || houseRoomHrid.replace('/house_rooms/', '');
            cheapest = { name, cost, ...(vendorPriced.length && { vendorPriced }) };
        }
    }

    return { affordable, total, cheapest, vendorAffordable };
}

/**
 * Every room, with what its next level costs and whether you can afford it.
 *
 * Sorted cheapest first, because the panel exists to answer "what can I buy
 * next" and the cheapest upgrade is almost always the answer.
 *
 * @param {Object} houseRooms - `characterHouseRoomMap`
 * @param {number} coins - Coins in hand
 * @returns {Array<Object>} `{ hrid, name, level, cost, affordable, maxed, unpriced, vendorPriced, materials }`
 */
export function roomUpgrades(houseRooms, coins) {
    const gameData = dataManager.getInitClientData();
    const roomDetails = gameData?.houseRoomDetailMap || {};

    const rooms = Object.keys(roomDetails).map((hrid) => {
        const level = (houseRooms || {})[hrid]?.level || 0;
        const cost = nextLevelCost(hrid, level);
        const maxed = level >= maxHouseRoomLevel();
        const unpriced = maxed ? 0 : unpricedNextLevelMaterials(hrid, level);

        return {
            hrid,
            name: roomDetails[hrid]?.name || hrid.replace('/house_rooms/', ''),
            level,
            cost,
            maxed,
            // Materials with no price, so `cost` is only part of the bill and never "affordable"
            unpriced,
            // Materials counted at vendor price, so `cost` is a floor
            vendorPriced: maxed ? [] : vendorPricedNextLevel(hrid, level),
            affordable: !maxed && !unpriced && cost > 0 && cost <= coins,
            materials: roomDetails[hrid]?.upgradeCostsMap?.[level + 1] || [],
        };
    });

    rooms.sort((a, b) => {
        // Maxed rooms last; there is nothing to decide about them
        if (a.maxed !== b.maxed) return a.maxed ? 1 : -1;
        return a.cost - b.cost;
    });
    return rooms;
}

/**
 * Coins in hand.
 * @returns {number} Coin count, or 0 when the inventory is not loaded
 */
function coinBalance() {
    const items = dataManager.getCombinedData()?.characterItems || [];
    const coin = items.find((item) => item.itemHrid === '/items/coin');
    return coin?.count || 0;
}

/**
 * Report why the Houses row is or is not showing anything.
 *
 * The row draws nothing when it cannot price a single upgrade, and "nothing" is
 * indistinguishable from the feature being off. This says which step came back
 * empty: the room list, the level, the game's cost table, or the market prices
 * those costs are valued at.
 *
 * Console: `Toolasha.Debug.houses()`
 * @returns {Object} What was found
 */
export function describeHouses() {
    const combined = dataManager.getCombinedData();
    const initData = dataManager.getInitClientData();
    const rooms = combined?.characterHouseRoomMap || {};
    const roomDetails = initData?.houseRoomDetailMap || {};

    const rows = Object.keys(roomDetails).map((hrid) => {
        const level = rooms[hrid]?.level || 0;
        const detail = roomDetails[hrid];
        const costsMap = detail?.upgradeCostsMap;
        const nextCosts = costsMap?.[level + 1];
        return {
            room: hrid.replace('/house_rooms/', ''),
            level,
            hasDetail: !!detail,
            hasCostsMap: !!costsMap,
            costsMapKeys: costsMap ? Object.keys(costsMap).join(',') : '(none)',
            nextLevelHasCosts: Array.isArray(nextCosts) ? nextCosts.length : '(missing)',
            cumulativeToHere: calculateHouseBuildCost(hrid, level),
            cumulativeToNext: calculateHouseBuildCost(hrid, level + 1),
            upgradeCost: nextLevelCost(hrid, level),
        };
    });

    const coins = coinBalance();
    const summary = affordableUpgrades(rooms, coins);

    console.log(
        `[Toolasha] ${Object.keys(roomDetails).length} room(s) in the game, ${Object.keys(rooms).length} owned; ` +
            `coins = ${coins}. ` +
            `houseRoomDetailMap present = ${!!initData?.houseRoomDetailMap}. ` +
            `Row shows: ${summary.total ? `${summary.affordable} of ${summary.total}` : 'nothing (no upgrade could be priced)'}.\n` +
            'upgradeCost of 0 on every row means the cost table was read wrong or its materials have no market price.'
    );
    if (rows.length) console.table(rows);

    return { coins, rooms: rows, summary };
}

/**
 * The Houses panel: a grid of rooms and what each one's next level costs.
 *
 * The overlay row is a headline — how many you can afford, and the cheapest. The
 * question it provokes is "which ones, and what do they need", and that needs a
 * list. So the row opens this on a double-click and stays one line itself.
 *
 * Rooms are ordered cheapest first, with maxed ones last, because the panel is
 * read to decide what to buy next rather than to audit what you own.
 */
class HousesPanel {
    constructor() {
        this.panel = null;
        this.gridEl = null;
        this.detailEl = null;
        this.selected = null;
        this.detachDrag = null;
        this.refreshId = null;
    }

    /**
     * Open the panel, or raise it if it is already up.
     * @param {Object} [options] - `remember: false` when reopening at start-up,
     *   so restoring a panel is not itself recorded as opening one
     */
    show({ remember = true } = {}) {
        if (remember) saveOpenState(GEOMETRY_KEY, true);
        if (this.panel && document.body.contains(this.panel)) {
            bringPanelToFront(this.panel);
            return;
        }
        this._create();
    }

    hide({ remember = true } = {}) {
        if (remember) saveOpenState(GEOMETRY_KEY, false);
        this._remove();
    }

    /** Reopen if the page was left with this panel up */
    restore() {
        reopenIfLeftOpen(GEOMETRY_KEY, () => this.show({ remember: false }));
    }

    toggle() {
        if (this.panel) this.hide();
        else this.show();
    }

    _create() {
        this.panel = document.createElement('div');
        this.panel.id = PANEL_ID;
        Object.assign(this.panel.style, {
            position: 'fixed',
            top: '100px',
            left: '60px',
            zIndex: String(config.Z_FLOATING_PANEL),
            // Clamped so the first open on a phone is not wider than the screen
            width: `min(${DEFAULT_PANEL.width}px, 92vw)`,
            height: panelHeightCap(DEFAULT_PANEL.height),
            ...GAME_FRAME,
            color: COLORS.text,
            fontSize: '12px',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
        });

        const header = this._header();
        this.panel.appendChild(header);

        const body = document.createElement('div');
        Object.assign(body.style, { display: 'flex', gap: '10px', padding: '10px', flex: '1', minHeight: '0' });

        this.gridEl = document.createElement('div');
        Object.assign(this.gridEl.style, {
            display: 'grid',
            gridTemplateColumns: 'repeat(3, 1fr)',
            gap: '6px',
            flex: '0 0 auto',
            overflow: 'auto',
        });

        this.detailEl = document.createElement('div');
        Object.assign(this.detailEl.style, { flex: '1', overflow: 'auto', minWidth: '0' });

        // A phone holds neither the three fixed columns nor the detail beside them: stack the two, each scrolling
        if (window.matchMedia?.(MARKET_MOBILE_QUERY)?.matches) {
            body.style.flexDirection = 'column';
            Object.assign(this.gridEl.style, {
                gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                flex: '1 1 0',
                minHeight: '0',
            });
            Object.assign(this.detailEl.style, { flex: '0 0 auto', maxHeight: '50%' });
        }

        body.appendChild(this.gridEl);
        body.appendChild(this.detailEl);
        this.panel.appendChild(body);

        this.detachDrag = makeDraggable(this.panel, header, (position) => {
            saveGeometry(GEOMETRY_KEY, { left: parseFloat(position.left), top: parseFloat(position.top) });
        });
        this.detachResize = makeResizable(this.panel, {
            minWidth: 380,
            minHeight: 200,
            onResize: (size) => saveGeometry(GEOMETRY_KEY, size),
        });

        document.body.appendChild(this.panel);
        registerFloatingPanel(this.panel);
        restoreGeometry(this.panel, GEOMETRY_KEY, { width: 380, height: 200 });

        this.minimizeCtl = attachMinimize({
            panel: this.panel,
            header,
            body,
            panelKey: GEOMETRY_KEY,
            beforeEl: header.lastElementChild,
            accent: COLORS.text,
        });

        this._render();
        // Costs move with the market, and coins move as you play
        this.refreshId = setInterval(() => {
            if (document.hidden) return;
            this._render();
        }, 5000);
    }

    _header() {
        const header = document.createElement('div');
        Object.assign(header.style, {
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'baseline',
            gap: '10px',
            cursor: 'move',
            padding: '7px 8px 7px 11px',
            borderBottom: `1px solid ${GAME_COLORS.border}`,
            userSelect: 'none',
        });

        this.titleEl = document.createElement('span');
        this.titleEl.style.fontWeight = 'bold';
        this.titleEl.style.color = COLORS.text;

        const close = document.createElement('button');
        close.textContent = '✕';
        Object.assign(close.style, {
            background: 'none',
            border: 'none',
            color: COLORS.text,
            cursor: 'pointer',
            fontSize: '13px',
            padding: '2px 5px',
        });
        close.addEventListener('click', (event) => {
            event.stopPropagation();
            this.hide();
        });

        header.appendChild(this.titleEl);
        header.appendChild(close);
        return header;
    }

    _render() {
        if (!this.gridEl) return;

        const coins = coinBalance();
        const rooms = roomUpgrades(dataManager.getCombinedData()?.characterHouseRoomMap, coins);
        // The header is the Houses tile's own headline, so it leaves out the rooms switched off the count:
        // a room nobody is saving for is neither affordable nor the cheapest thing to buy next
        const counted = rooms.filter((room) => isRoomTracked(room.hrid));
        const buyable = counted.filter((room) => room.affordable).length;
        const cheapest = counted.find((room) => !room.maxed && room.cost > 0);
        // The headline names a room only when its whole cost is priced; with none, it says nothing
        const cheapestPriced = cheapestPricedRoom(counted);

        // A room exists but none is fully priced: the count stands, the cheapest clause is left off
        const floored = counted.filter((room) => room.affordable && room.vendorPriced.length);
        const flooredCount = floored.length ? ` (${floored.length} on vendor prices)` : '';
        const floor = cheapestPriced?.vendorPriced.length ? '≥ ' : '';
        this.titleEl.textContent = cheapestPriced
            ? `Houses — ${buyable} affordable${flooredCount} · cheapest ${cheapestPriced.name} ${floor}${formatLargeNumber(Math.round(cheapestPriced.cost))}`
            : cheapest
              ? `Houses — ${buyable} affordable${flooredCount}`
              : 'Houses';
        const named = new Set(floored.flatMap((room) => room.vendorPriced));
        for (const name of floor ? cheapestPriced.vendorPriced : []) named.add(name);
        this.titleEl.title = named.size ? vendorPriceNote([...named]) : '';

        this.gridEl.replaceChildren();
        for (const room of rooms) this.gridEl.appendChild(this._tile(room));

        // Keep whatever was selected across a refresh, or fall back to the one
        // you are most likely to want
        const chosen = rooms.find((room) => room.hrid === this.selected) || cheapest || rooms[0];
        this._renderDetail(chosen, coins);
    }

    /**
     * @param {Object} room - From `roomUpgrades`
     * @returns {HTMLElement} A tile
     */
    _tile(room) {
        const tile = document.createElement('div');
        const background = room.maxed ? COLORS.maxed : room.affordable ? COLORS.affordable : COLORS.tooDear;
        Object.assign(tile.style, {
            padding: '5px 6px',
            borderRadius: '4px',
            background,
            border: `1px solid ${room.hrid === this.selected ? COLORS.accent : 'transparent'}`,
            cursor: 'pointer',
            minWidth: '92px',
            lineHeight: '1.3',
        });
        tile.title = room.maxed
            ? `${room.name} is at the maximum level`
            : `${room.name} → level ${room.level + 1}: ${room.vendorPriced.length ? '≥ ' : ''}` +
              formatLargeNumber(Math.round(room.cost)) +
              (room.unpriced ? ` (+${room.unpriced} unpriced, so only part of the cost)` : '') +
              (room.vendorPriced.length ? `\n${vendorPriceNote(room.vendorPriced)}` : '');

        const top = document.createElement('div');
        Object.assign(top.style, { display: 'flex', alignItems: 'center', gap: '5px' });

        // The switch that keeps a room out of the count. A room nobody intends
        // to buy — a skill they do not train — otherwise sits in the denominator
        // forever, so "14 of 17" is answering a question about somebody else's
        // character.
        const track = document.createElement('input');
        track.type = 'checkbox';
        track.checked = isRoomTracked(room.hrid);
        Object.assign(track.style, { margin: '0', cursor: 'pointer', accentColor: COLORS.accent, flex: '0 0 auto' });
        track.title = track.checked ? 'Counted — click to stop counting this room' : 'Not counted — click to count it';
        track.addEventListener('click', async (event) => {
            // Without this the click also selects the tile, so switching a room
            // off jumps the detail pane to it
            event.stopPropagation();
            await setRoomTracked(room.hrid, track.checked);
            this._render();
        });

        const name = document.createElement('div');
        name.textContent = room.name;
        Object.assign(name.style, {
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            flex: '1',
            minWidth: '0',
        });

        // The game's own skill artwork, as JHouse has it: the icon identifies the
        // room before the name has been read, which is what makes a grid of
        // seventeen scannable at all
        top.append(track, skillIcon(roomSkill(room.hrid), 16), name);

        const level = document.createElement('div');
        level.textContent = room.maxed ? `Lv ${room.level} · max` : `Lv ${room.level} → ${room.level + 1}`;
        if (room.vendorPriced.length) level.textContent += ' · ≥ cost';
        level.style.color = COLORS.textDim;
        level.style.fontSize = '11px';

        // An untracked room is still shown — you have to be able to switch it
        // back on — but dimmed, so the grid reads as the set being counted
        if (!isRoomTracked(room.hrid)) tile.style.opacity = '0.45';

        tile.appendChild(top);
        tile.appendChild(level);
        tile.addEventListener('click', () => {
            this.selected = room.hrid;
            this._render();
        });
        return tile;
    }

    /**
     * What the selected room's next level needs.
     *
     * Materials are listed with what you hold against what it wants, because the
     * cost in coins is only the answer if you intend to buy the materials — and
     * the usual question is whether you already have them.
     *
     * @param {Object} room - The selected room
     * @param {number} coins - Coins in hand
     */
    _renderDetail(room, coins) {
        this.detailEl.replaceChildren();
        if (!room) return;

        const title = document.createElement('div');
        title.textContent = room.maxed ? `${room.name} — maxed` : `${room.name} ${room.level} → ${room.level + 1}`;
        Object.assign(title.style, { fontWeight: 'bold', color: COLORS.accent, marginBottom: '4px' });
        this.detailEl.appendChild(title);

        if (room.maxed) return;

        // Both sides of the book, as JHouse shows them. They are genuinely
        // different answers: ask is what finishing this today costs, bid is what
        // it costs if you are willing to wait for your buy orders to fill, and
        // on a level wanting six thousand milk the gap between them is the
        // decision.
        const ask = materialsCost(room.materials, 'ask');
        const bid = materialsCost(room.materials, 'bid');
        // A material with no quote on a side is not free there: that side's figure is part of the bill
        const askUnpriced = unpricedMaterials(room.materials, 'ask');
        const bidUnpriced = unpricedMaterials(room.materials, 'bid');
        const unpricedNote = (count) => (count ? ` (+${count} unpriced)` : '');

        const cost = document.createElement('div');
        cost.textContent = `Upgrade cost ${room.vendorPriced.length ? '≥ ' : ''}${formatLargeNumber(Math.round(room.cost))}${unpricedNote(room.unpriced)}`;
        if (room.vendorPriced.length) cost.title = vendorPriceNote(room.vendorPriced);
        cost.style.color = room.affordable ? COLORS.accent : '#f87171';
        cost.style.marginBottom = '2px';
        this.detailEl.appendChild(cost);

        if (ask > 0 || bid > 0) {
            const sides = document.createElement('div');
            Object.assign(sides.style, { display: 'flex', gap: '10px', marginBottom: '2px' });

            const askEl = document.createElement('span');
            askEl.textContent = `${formatLargeNumber(Math.round(ask))} ask${unpricedNote(askUnpriced)}`;
            askEl.style.color = '#f87171';

            const bidEl = document.createElement('span');
            bidEl.textContent = `${formatLargeNumber(Math.round(bid))} bid${unpricedNote(bidUnpriced)}`;
            bidEl.style.color = COLORS.accent;

            sides.append(askEl, bidEl);
            sides.title =
                'Materials at both sides of the book: ask is buying them now, bid is waiting for your own ' +
                'buy orders to fill.';
            this.detailEl.appendChild(sides);
        }

        const held = document.createElement('div');
        held.textContent = `You hold ${formatLargeNumber(coins)}`;
        held.style.color = COLORS.textDim;
        held.style.marginBottom = '6px';
        this.detailEl.appendChild(held);

        if (!room.materials.length) return;

        const heading = document.createElement('div');
        heading.textContent = 'Materials';
        heading.style.color = COLORS.textDim;
        heading.style.marginBottom = '2px';
        this.detailEl.appendChild(heading);

        let shortfall = 0;
        // What the missing-materials line has to own up to: a missing material with no quote is not
        // free, and missing coins are not a material to buy
        let unpricedMissing = 0;
        let coinsMissing = 0;
        // Missing materials priced at the vendor, which makes the missing-materials figure a floor
        const vendorMissing = [];
        // Set when a material is only enough counting units a buy order has not handed over yet
        let claimNeeded = false;

        for (const material of room.materials) {
            const line = document.createElement('div');
            Object.assign(line.style, {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                // The figures go under the name where both do not fit, rather than cutting the name
                flexWrap: 'wrap',
                // Between columns only: a material whose figures wrapped reads as one block
                gap: '1px 8px',
                padding: '1px 0',
            });

            const label = document.createElement('span');
            Object.assign(label.style, {
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                minWidth: '0',
                overflow: 'hidden',
            });

            const icon = itemIcon(material.itemHrid, 16);
            const name = document.createElement('span');
            name.textContent =
                dataManager.getItemDetails?.(material.itemHrid)?.name || material.itemHrid.split('/').pop();
            Object.assign(name.style, { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' });
            label.append(icon, name);

            // The bag only (not a worn or listed copy), plus what buy orders have bought and not yet claimed
            const bagged = material.itemHrid === '/items/coin' ? coins : heldInInventory(material.itemHrid);
            const have = bagged + (material.itemHrid === '/items/coin' ? 0 : unclaimedBoughtCount(material.itemHrid));
            const need = material.count || 0;
            const missing = Math.max(0, need - have);
            // The game takes materials from the bag only, so these have to be claimed before it upgrades
            const toClaim = missing ? 0 : Math.max(0, need - bagged);
            if (toClaim) claimNeeded = true;

            // Straight to the listing for the thing you are short of, which is
            // the next thing you were going to do anyway. Coins are not bought.
            if (material.itemHrid !== '/items/coin') {
                linkToMarketplace(icon, material.itemHrid, navigateToMarketplace);
                linkToMarketplace(name, material.itemHrid, navigateToMarketplace);
            }

            const amount = document.createElement('span');
            amount.textContent = missing
                ? `${formatLargeNumber(have)} / ${formatLargeNumber(need)}  −${formatLargeNumber(missing)}`
                : `${formatLargeNumber(have)} / ${formatLargeNumber(need)}`;
            amount.style.color = missing ? '#f87171' : COLORS.accent;
            amount.style.whiteSpace = 'nowrap';
            amount.style.marginLeft = 'auto';

            // The headline upgrade cost's own chain (the Buy side, then ask, bid, vendor price), so the
            // shortfall can never read cheaper or dearer than the cost it is a part of
            const price = missing && material.itemHrid !== '/items/coin' ? materialUnitPrice(material.itemHrid) : 0;
            const atVendor = price > 0 && vendorPricedNames([material]).length > 0;
            if (atVendor) vendorMissing.push(name.textContent);
            if (price > 0) shortfall += price * missing;
            else if (missing && material.itemHrid === '/items/coin') coinsMissing += missing;
            else if (missing) unpricedMissing++;

            line.title = missing
                ? `Short ${formatLargeNumber(missing)} ${name.textContent}` +
                  (price > 0
                      ? `, ${atVendor ? 'at least' : 'about'} ${formatLargeNumber(Math.round(price * missing))} to buy.`
                      : '.') +
                  (atVendor ? `\n${vendorPriceNote([name.textContent])}` : '') +
                  (material.itemHrid === '/items/coin' ? '' : '\nClick to open its marketplace listing.')
                : toClaim
                  ? `Enough ${name.textContent}, ${formatLargeNumber(toClaim)} to claim from your buy orders.`
                  : `Enough ${name.textContent} in hand.`;

            line.append(label, amount);
            this.detailEl.appendChild(line);
        }

        // What finishing this level would actually cost from here, which is not
        // the upgrade cost: that prices every material, and you already own some
        const remaining = document.createElement('div');
        const shortParts = [];
        if (shortfall) {
            shortParts.push(
                `Missing materials cost ${vendorMissing.length ? '≥' : 'about'} ${formatLargeNumber(Math.round(shortfall))}` +
                    (unpricedMissing ? ` (+${unpricedMissing} unpriced)` : '')
            );
        } else if (unpricedMissing) {
            shortParts.push(`${unpricedMissing} missing material${unpricedMissing === 1 ? ' has' : 's have'} no price`);
        }
        if (coinsMissing) shortParts.push(`Short ${formatLargeNumber(coinsMissing)} coins`);
        const covered = claimNeeded
            ? 'Every material is ready once you claim your buy orders'
            : 'Every material is already in hand';
        remaining.textContent = shortParts.length ? shortParts.join(' · ') : covered;
        if (vendorMissing.length) remaining.title = vendorPriceNote(vendorMissing);
        Object.assign(remaining.style, {
            marginTop: '6px',
            paddingTop: '4px',
            borderTop: `1px solid ${COLORS.border}`,
            color: shortParts.length ? COLORS.textDim : COLORS.accent,
        });
        this.detailEl.appendChild(remaining);
    }

    _remove() {
        clearInterval(this.refreshId);
        this.refreshId = null;
        this.detachDrag?.();
        this.detachDrag = null;
        this.detachResize?.();
        this.detachResize = null;
        this.minimizeCtl?.destroy();
        this.minimizeCtl = null;
        if (!this.panel) return;
        unregisterFloatingPanel(this.panel);
        this.panel.remove();
        this.panel = null;
        this.gridEl = null;
        this.detailEl = null;
    }
}

export const housesPanel = new HousesPanel();

// Read at module scope alongside the row registration, because this module has
// no initialize of its own — it is imported for its side effects. Fire and
// forget: until it lands every room counts, which is what an empty set means
// anyway, and the row redraws every second.
loadUntrackedRooms();
// This module has no initialize, so nothing re-reads it on a switch unless it
// asks to be told
dataManager.on('character_initialized', loadUntrackedRooms);
dataManager.on('character_switched', loadUntrackedRooms);
housesPanel.restore();

/**
 * How many times a price feed has landed.
 *
 * An upgrade is costed from the market price of its materials, so a new feed can
 * change the tile without a single room or coin moving. Counted rather than read
 * off the tile's own arithmetic, because that arithmetic — a walk of every room
 * in the game, pricing each one's next level — is exactly what the tile's
 * `version()` exists to avoid doing once a second.
 */
let priceFeed = 0;

marketAPI.on(() => {
    priceFeed++;
});

// The game's value map prices a material with an empty book, and arrives on its own message
dataManager.on('market_item_values_updated', () => {
    priceFeed++;
});

// The build cost follows the player's Buy side: a move of it re-counts the tile and redraws an open panel
for (const key of ['profitCalc_pricingMode', ...PATIENT_TICK_SETTING_KEYS]) {
    config.onSettingChange(key, () => {
        priceFeed++;
        if (housesPanel.panel) housesPanel._render();
    });
}

/**
 * What the Houses tile would count, without counting it.
 *
 * The rooms you own and the level of each, the coins the comparison is against,
 * the rooms you have said you are not saving for, and the price feed. Between
 * them those are every input `affordableUpgrades` has that can change: the
 * game's room list and its build costs are static data, and the pricing of the
 * materials moves with the feed.
 *
 * @returns {string}
 */
function housesVersion() {
    const rooms = dataManager.getCombinedData()?.characterHouseRoomMap;
    if (!rooms) return 'blank';

    const levels = Object.entries(rooms).map(([hrid, room]) => `${hrid}:${room?.level || 0}`);
    return `${levels.join(',')}|${coinBalance()}|${[...untrackedRooms()].sort().join(',')}|${priceFeed}`;
}

// No lifecycle and no setting of its own, so on offer for the life of the tab
registerCommand({
    name: 'Houses',
    row: 'houses',
    hint: 'Every room, and what its next level costs',
    run: () => housesPanel.toggle(),
});

registerRow({
    key: 'houses',
    empty: 'No house data',
    name: 'Houses',
    defaultSize: { width: 200, height: 50 },
    version: housesVersion,
    render: (container) => {
        const rooms = dataManager.getCombinedData()?.characterHouseRoomMap;
        if (!rooms) return blank(container);

        const { affordable, total, cheapest, vendorAffordable } = affordableUpgrades(rooms, coinBalance());
        if (!total) return blank(container);

        rows(container, [
            [
                {
                    text: `${affordable} of ${total} affordable`,
                    // Nothing affordable is information, not an error — it just
                    // means the next one is still being saved for
                    color: affordable > 0 ? ROW_COLORS.good : ROW_COLORS.dim,
                    title: vendorAffordable
                        ? `${vendorAffordable} of these rely on a vendor price for a material with no market price`
                        : undefined,
                },
            ],
            cheapest
                ? [
                      { text: cheapest.name, color: ROW_COLORS.gold, ellipsis: true },
                      {
                          text: `${cheapest.vendorPriced ? '≥ ' : ''}${formatLargeNumber(Math.round(cheapest.cost))}`,
                          title: cheapest.vendorPriced ? vendorPriceNote(cheapest.vendorPriced) : undefined,
                          color: ROW_COLORS.dim,
                          push: true,
                      },
                  ]
                : null,
        ]);
    },
    onOpen: () => housesPanel.toggle(),
});
