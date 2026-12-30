/**
 * Net worth valuation markers: steps caused by a setting, not by play or the market.
 *
 * Turning on "Include labyrinth tokens" adds the tokens' value to the next history point at once, and
 * nothing on the chart says why. The history now notes, at the first reading made under changed
 * settings, what changed and how big the step was, keeps the raw line as recorded, and leaves the
 * separable steps out of the figures that describe growth.
 *
 * A marker rides on the history point (`point.marker`), so it syncs with it and an older build, which
 * reads only the fields it knows, ignores it. Each change also carries its own share of the step
 * (`changes[i].step`, `.stepCounted`), so one setting marked by two devices in different batches can be counted
 * once; a marker written before that has only the sums, and is read as far as they allow. What a device last saw is a device-local state record
 * (`networthMarkerState_<id>`, see sync-ownership.js), compared at every reading, so a change made
 * while the page was closed is found at the next reading and a change is found once.
 *
 * What can be separated: the include switches (task, labyrinth and guild tokens, guild credits,
 * cowbells) act on whole rows that were valued 0 and now are not (or the reverse), so the step is
 * those rows' value in the two readings' item maps, an exact answer for unchanged holdings. A setting
 * that reprices many items at once (pricing side, value source, the enhancement and cape rules, Iron
 * Cow valuation) cannot be told apart from market movement with what is stored, and the marker says so
 * rather than inventing a figure.
 */

import config from '../../core/config.js';
import { IRONCOW_VALUATION_SETTING } from '../../utils/ironcow-valuation.js';
import { DUNGEON_CHEST_CHEST_KEYS } from '../../utils/dungeon-keys.js';
import { GUILD_CREDIT_HRIDS } from '../../utils/guild-credit-hrids.js';

/**
 * Every setting the net worth calculation reads. The feature recalculates when any of them changes.
 * Covered by markers: all of them. Steps are separable for the include switches only.
 */
export const VALUATION_SETTINGS = [
    'networth_pricingMode',
    'networth_valueSource',
    'networth_highEnhancementUseCost',
    'networth_highEnhancementMinLevel',
    'networth_includeCowbells',
    'networth_includeTaskTokens',
    'networth_includeLabyrinthTokens',
    'networth_includeGuildTokens',
    'networth_includeGuildCredits',
    'networth_abilityBooksAsInventory',
    // The guild token exchange rate stand-in prices held guild tokens
    'guildTokenCreditRate',
    // Labyrinth tokens are priced through the profit calculator's pricing settings
    'profitCalc_pricingMode',
    'profitCalc_patientTickSell',
    // A held chest comes off the price of its key, which reads these two
    'profitCalc_keyPricingMode',
    'profitCalc_patientTickBuy',
    // A base item can be priced at its craft cost, which moves every enhanced piece valued by cost
    'enhanceSim_baseItemCraftingCost',
    IRONCOW_VALUATION_SETTING,
    // What an unrefined untradable cape is assumed to be worth
    'untradableCapeBaseValue',
    // Which side seals are priced at. A state stored without it says nothing about it (see diffSignatures)
    'expectedValue_respectPricingMode',
    // Whether an offer far from the usual price is valued as it is or held near that price
    'market_priceChecks',
];

/**
 * Which server's market a reading was priced from (true: the live server's, on the test server). Kept beside the
 * settings in a signature, but as the source in use rather than the setting: the setting applies on reload, and one
 * that could not be read leaves the page on the test server's own prices. Always false on the live server.
 */
export const PRICE_SOURCE = 'pricing_useLivePrices';

const LAB_SWITCH = 'networth_includeLabyrinthTokens';

const isSealScroll = (hrid) => /^\/items\/seal_of_/.test(String(hrid || ''));

const isTaskCrystal = (hrid) => hrid === '/items/task_crystal';

const isPurdorasBox = (hrid) => /^\/items\/purdoras_box_/.test(String(hrid || ''));

/** Which held rows each include switch decides; the rows are the whole of its effect */
const SEPARABLE = {
    networth_includeTaskTokens: (hrid) => hrid === '/items/task_token' || isTaskCrystal(hrid),
    // The token and the seal scrolls valued through it (same test as LABYRINTH_VALUED_HRIDS in token-valuation.js,
    // kept here so the history does not load the valuation module)
    networth_includeLabyrinthTokens: (hrid) => hrid === '/items/labyrinth_token' || isSealScroll(hrid),
    // Same test as isGuildTokenHrid (guild-token-value.js), kept here so the history does not load the guild feature
    networth_includeGuildTokens: (hrid) => /guild_token/.test(String(hrid || '')),
    networth_includeGuildCredits: (hrid) => GUILD_CREDIT_HRIDS.has(hrid),
    networth_includeCowbells: (hrid) => hrid === '/items/cowbell',
};

/**
 * The rows an include switch decides, for the test that pins each one to its coverage version.
 * @param {string} id - An include switch
 * @returns {((hrid: string) => boolean)|null} Its predicate, or null for a setting that is not an include switch
 */
export function separableRows(id) {
    return SEPARABLE[id] || null;
}

/**
 * When 3.92.0, the release that made "Include labyrinth tokens" value the seal scrolls, shipped. A reading stored
 * before it is read as valued without them. (The port landed on main on 2026-11-21, so a dev build between the two
 * could already value them; reading such a state as the token alone only re-marks the seals' price move since.)
 */
export const SEALS_COVERED_SINCE = Date.UTC(2026, 10, 23, 23, 40);

/** How long after the release a reading can be the first one under it, for the repair */
export const SEAL_REPAIR_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** What a signature stored before rule versions existed is read as, unless the rule says otherwise */
export const BASELINE_RULE_VERSION = 1;

/**
 * How far each include switch's coverage has been widened. A release that makes a switch value more rows bumps its
 * `version`, names the rows the new version adds in `added[version]`, and says what changed in `notes[version]`;
 * `networth-markers.rules.test.js` fails until it does. The version rides in the valuation signature
 * (`rule:<id>`), so the next reading under the new build is marked like a setting change, and its step is the newly
 * covered rows only.
 *
 * `whenOff[version]` names rows the version moves while the switch is off; `onlyWhenOff` lists the versions that move
 * nothing while it is on.
 *
 * `unversioned(t)` reads a stored signature that has no versions (written before they existed) by the time it was
 * stored at. Version 1 is the coverage when versions arrived; labyrinth version 0 is the token alone.
 */
export const RULE_VERSIONS = {
    // Version 2: held Task Crystals, which counted whatever the switch said, are left out with the tokens
    networth_includeTaskTokens: {
        version: 2,
        added: { 2: isTaskCrystal },
        whenOff: { 2: isTaskCrystal },
        onlyWhenOff: [2],
        notes: { 2: 'now also covers Task Crystals' },
    },
    // Version 2 revalues what it covers: a seal at its decompose route instead of the tokens it costs, and the
    // boxes holding tokens and seals. Its step is negative for held seals
    networth_includeLabyrinthTokens: {
        version: 2,
        added: { 1: isSealScroll, 2: (hrid) => isSealScroll(hrid) || isPurdorasBox(hrid) },
        // Boxes also gain capes, the compass and lodestones, which count whether or not the switch is on
        whenOff: { 2: isPurdorasBox },
        notes: {
            1: 'now also covers seal scrolls',
            // Read with the switch on and with it off (the marker does not store which), so it has to hold for both
            2:
                "now counts more of what is in Purdora's Boxes, and values seal scrolls at what they decompose " +
                'into when labyrinth tokens are included',
        },
        unversioned: (t) => (Number.isFinite(t) && t < SEALS_COVERED_SINCE ? 0 : 1),
    },
    networth_includeGuildTokens: { version: 1, added: {}, notes: {} },
    networth_includeGuildCredits: { version: 1, added: {}, notes: {} },
    networth_includeCowbells: { version: 1, added: {}, notes: {} },
};

const RULE_PREFIX = 'rule:';

/**
 * @param {string} id - An include switch
 * @returns {string} The signature key (and marker change id) of its coverage version
 */
export const ruleKey = (id) => `${RULE_PREFIX}${id}`;

/**
 * @param {string} changeId - A signature key or marker change id
 * @returns {string|null} The include switch whose coverage version it names, or null for a plain setting
 */
export function ruleOf(changeId) {
    if (typeof changeId !== 'string' || !changeId.startsWith(RULE_PREFIX)) return null;
    const id = changeId.slice(RULE_PREFIX.length);
    return RULE_VERSIONS[id] ? id : null;
}

/**
 * Whether a switch's value counts its rows, the way the calculation reads it: cowbells only when on, the token kinds
 * unless explicitly off.
 * @param {string} id - An include switch
 * @param {*} value - Its value in a signature
 * @returns {boolean} True when the rows count
 */
function switchIncludes(id, value) {
    return id === 'networth_includeCowbells' ? Boolean(value) : value !== false;
}

/**
 * A stored signature with every rule version filled in. One written before versions existed is read by when it was
 * stored, so a reading made before the seal scrolls were covered compares as the token alone.
 * @param {Record<string, *>} settings - A stored signature
 * @param {number} t - When the reading it belongs to was stored
 * @returns {Record<string, *>} A copy with every `rule:` key present
 */
export function withRuleVersions(settings, t) {
    if (!settings || typeof settings !== 'object') return settings;
    const filled = { ...settings };
    for (const [id, rule] of Object.entries(RULE_VERSIONS)) {
        const key = ruleKey(id);
        if (Number.isFinite(filled[key])) continue;
        filled[key] = rule.unversioned ? rule.unversioned(t) : BASELINE_RULE_VERSION;
    }
    return filled;
}

/**
 * The rows a coverage change between two versions added, or null when nothing names them.
 * @param {string} id - An include switch
 * @param {number} from - Version before
 * @param {number} to - Version after; only a widening (to above from) is separable
 * @returns {((hrid: string) => boolean)|null} Predicate over the newly covered rows
 */
function addedRows(id, from, to) {
    const rule = RULE_VERSIONS[id];
    if (!rule || !Number.isInteger(from) || !Number.isInteger(to) || !(to > from)) return null;
    const parts = [];
    for (let v = from + 1; v <= to; v += 1) {
        if (typeof rule.added?.[v] !== 'function') return null;
        parts.push(rule.added[v]);
    }
    return (hrid) => parts.some((test) => test(hrid));
}

/**
 * Whether a coverage change can have moved a reading.
 * @param {string} id - An include switch
 * @param {number} from - Version before
 * @param {number} to - Version after
 * @param {boolean} on - Whether the switch counts its rows
 * @param {{boxHeld?: boolean, crystalHeld?: boolean}} context - From {@link relevanceContext}
 * @returns {boolean} On: true unless every new version only moves rows while it is off. Off: true when a new version
 *   moves rows then (`whenOff`) and such a row is held
 */
function coverageMoves(id, from, to, on, context) {
    const rule = RULE_VERSIONS[id];
    const versions = [];
    for (let v = from + 1; v <= to; v += 1) versions.push(v);
    if (on) return versions.length === 0 || versions.some((v) => !rule.onlyWhenOff?.includes(v));
    const held = [
        ...(context.boxHeld === true ? ['/items/purdoras_box_combat'] : []),
        ...(context.crystalHeld === true ? ['/items/task_crystal'] : []),
    ];
    return versions.some((v) => held.some((hrid) => rule.whenOff?.[v]?.(hrid)));
}

/**
 * Moves value between Inventory and Abilities and leaves the total alone. The non-excluded line moves only when the
 * Ability Books asset type is excluded: then the switch is what decides whether those books count at all.
 */
const TOTAL_NEUTRAL = new Set(['networth_abilityBooksAsInventory']);

const LABELS = {
    networth_pricingMode: 'Net worth pricing side',
    networth_valueSource: 'Net worth value source',
    networth_highEnhancementUseCost: 'Value high enhancements at cost',
    networth_highEnhancementMinLevel: 'High enhancement level',
    networth_includeCowbells: 'Include cowbells',
    networth_includeTaskTokens: 'Include task tokens',
    networth_includeLabyrinthTokens: 'Include labyrinth tokens',
    networth_includeGuildTokens: 'Include guild tokens',
    networth_includeGuildCredits: 'Value guild credits',
    networth_abilityBooksAsInventory: 'Ability books as inventory',
    guildTokenCreditRate: 'Guild token credit rate',
    profitCalc_pricingMode: 'Profit pricing mode',
    profitCalc_patientTickSell: 'Patient tick on sells',
    profitCalc_keyPricingMode: 'Key pricing',
    profitCalc_patientTickBuy: 'Patient tick on buys',
    enhanceSim_baseItemCraftingCost: 'Base item crafting cost',
    [IRONCOW_VALUATION_SETTING]: 'Iron Cow valuation',
    untradableCapeBaseValue: 'Untradable cape base value',
    expectedValue_respectPricingMode: 'Use pricing mode for token valuation',
    market_priceChecks: 'Check offers against the usual price',
    [PRICE_SOURCE]: 'Live-server prices on the test server',
};

/**
 * The values of every valuation setting right now, read the way the calculation reads them.
 *
 * `getSetting` and not `getSettingValue`: the calculation falls back to the schema default for a switch
 * nobody has touched, and `getSettingValue` answers null there. Reading with the second would turn a first
 * explicit "on" (the default) into a change from null to true.
 * @returns {Record<string, *>} setting id to value (null when unset and without a default)
 */
export function readValuationSignature() {
    const signature = {};
    for (const id of VALUATION_SETTINGS) {
        let value = null;
        try {
            value = config.getSetting(id, null);
        } catch {
            value = null;
        }
        signature[id] = value === undefined ? null : value;
    }
    // What each include switch covers in this build: a release that widens one changes the signature, so the next
    // reading is marked. An older build reads only the settings above and ignores these
    for (const [id, rule] of Object.entries(RULE_VERSIONS)) signature[ruleKey(id)] = rule.version;
    return signature;
}

/**
 * What the readings hold that decides whether a setting can have changed anything. Absent fields mean
 * "not known", and an unknown reading keeps the setting relevant.
 * @param {Object} data - The calculation
 * @param {boolean} ironCow - Whether this is an Iron Cow character
 * @returns {{ironCow: boolean, chestHeld?: boolean, guildTokenHeld?: boolean, capeHeld?: boolean, boxHeld?: boolean,
 *   crystalHeld?: boolean}} Relevance context
 */
export function relevanceContext(data, ironCow = false) {
    const held = data?.currentAssets?.inventory?.breakdown;
    return {
        ironCow,
        ...(Array.isArray(held)
            ? {
                  // Excluded ones may be hidden in a category, as with the boxes below
                  chestHeld:
                      held.some((item) => DUNGEON_CHEST_CHEST_KEYS[item?.itemHrid]) ||
                      (data.excluded?.items || []).some((e) =>
                          e?.type === 'item' ? Boolean(DUNGEON_CHEST_CHEST_KEYS[e.value]) : (e?.amount || 0) !== 0
                      ),
                  guildTokenHeld: held.some((item) => /guild_token/.test(String(item?.itemHrid))),
                  // An excluded box is still in the total; an excluded category may hide one
                  boxHeld:
                      held.some((item) => isPurdorasBox(item?.itemHrid)) ||
                      (data.excluded?.items || []).some((e) =>
                          e?.type === 'item' ? isPurdorasBox(e.value) : (e?.amount || 0) !== 0
                      ),
              }
            : {}),
        ...(typeof data?.valuationFacts?.capeHeld === 'boolean' ? { capeHeld: data.valuationFacts.capeHeld } : {}),
        ...(typeof data?.valuationFacts?.crystalHeld === 'boolean'
            ? { crystalHeld: data.valuationFacts.crystalHeld }
            : {}),
    };
}

/**
 * Whether a setting change can have moved this reading at all. A change that cannot is not a change worth
 * marking, and not worth a "not yet marked" note either.
 * @param {string} id - Setting id
 * @param {Record<string, *>} before - Settings before
 * @param {Record<string, *>} after - Settings after
 * @param {Object} context - From {@link relevanceContext}
 * @returns {boolean} False when the change is a no-op for this character and holdings
 */
export function isRelevant(id, before, after, context = {}) {
    switch (id) {
        case IRONCOW_VALUATION_SETTING:
            // Reprices nothing on a character that is not an Iron Cow
            return context.ironCow === true;
        case 'networth_highEnhancementMinLevel':
            // Only read while enhanced pieces are valued at cost
            return before.networth_highEnhancementUseCost === true || after.networth_highEnhancementUseCost === true;
        case 'networth_pricingMode':
            // Documented as ignored once the value source is the game's own market value
            return !(before.networth_valueSource === 'officialValue' && after.networth_valueSource === 'officialValue');
        case 'guildTokenCreditRate':
            // Prices held guild tokens and nothing else
            return context.guildTokenHeld !== false;
        case 'untradableCapeBaseValue':
            return context.capeHeld !== false;
        case 'profitCalc_keyPricingMode':
            // Takes a key off each held dungeon chest and nothing else
            return context.chestHeld !== false;
        case 'profitCalc_patientTickBuy':
            // Moves a key's price only while keys follow the global buy side
            return (
                context.chestHeld !== false &&
                [before.profitCalc_keyPricingMode, after.profitCalc_keyPricingMode].some(
                    (mode) => mode === 'synced' || mode === 'craft'
                )
            );
        default:
            return true;
    }
}

/**
 * Settings whose value differs between two signatures and can have moved the reading.
 * @param {Record<string, *>|null} before - What was last seen (null: nothing seen yet)
 * @param {Record<string, *>} after - What the reading was valued under
 * @param {Object} [context] - From {@link relevanceContext}
 * @returns {Array<{id: string, from: *, to: *}>} Changes, in list order; empty when nothing was seen before
 */
export function diffSignatures(before, after, context = {}) {
    if (!before || typeof before !== 'object' || !after) return [];
    const changes = [];
    for (const id of [...VALUATION_SETTINGS, PRICE_SOURCE]) {
        if (!(id in before)) continue;
        const from = before[id] ?? null;
        const to = after[id] ?? null;
        if (from === to) continue;
        if (!isRelevant(id, before, after, context)) continue;
        changes.push({ id, from, to });
    }
    for (const [id, rule] of Object.entries(RULE_VERSIONS)) {
        const key = ruleKey(id);
        if (!(id in before)) continue;
        // A signature without versions (a partial one) is the baseline; one being valued now is this build's
        const from = Number.isFinite(before[key]) ? before[key] : BASELINE_RULE_VERSION;
        const to = Number.isFinite(after[key]) ? after[key] : rule.version;
        if (from === to) continue;
        // A switch turned on or off in the same span is marked over every row the new coverage holds, so the
        // widening is already inside that step
        if ((before[id] ?? null) !== (after[id] ?? null)) continue;
        // Coverage of a kind that is not counted moves nothing, unless the version also changes rows outside the kind
        if (!coverageMoves(id, from, to, switchIncludes(id, after[id]), context)) continue;
        changes.push({ id: key, from, to });
    }
    return changes;
}

/**
 * Which rows a set of changes moves, for a reader that must not take the change for a price move. The rows a marker's
 * step already holds are named one by one; a change nothing can be separated for reaches every row.
 * @param {Array<{id: string, from: *, to: *}>} changes - From {@link diffSignatures}
 * @returns {{all: boolean, governs: (hrid: string) => boolean}} `all` when any change cannot be told apart from the
 *   market on any row, and the rows whose whole move is in the marker's step
 */
export function changeReach(changes) {
    const tests = [];
    let all = false;
    for (const change of changes || []) {
        const rule = ruleOf(change.id);
        // Only moves books between two parts of the total
        if (TOTAL_NEUTRAL.has(change.id)) continue;
        const rows = rule ? addedRows(rule, change.from, change.to) : SEPARABLE[change.id];
        if (!rows) {
            all = true;
            continue;
        }
        tests.push(rows);
        // The switch also reprices what is inside held boxes, and the step counts those
        if (change.id === LAB_SWITCH) tests.push(isPurdorasBox);
    }
    return { all, governs: (hrid) => tests.some((test) => test(hrid)) };
}

const FLAG_UNPRICED = 1;
const FLAG_PARTIAL = 2;

/** A move this small, as a share of the total, is ordinary variation between two readings */
const NOISE_SHARE = 0.001;

const matching = (record, predicate) => (record?.rows || []).filter((row) => row[0] === 'h' && predicate(row[1]));
const sumValue = (rows) => rows.reduce((sum, row) => sum + row[4], 0);
/**
 * The value now of the units of matching rows held at both readings, less what those units were valued at before
 * (0 for rows newly covered). A unit held at only one reading counts for nothing: it was gained or spent.
 * @param {{rows: Array<Array>}} current - This reading's rows
 * @param {{rows: Array<Array>}} prevRecord - The reading before
 * @param {(hrid: string) => boolean} predicate - Which rows
 * @returns {number} Coins
 */
function heldAcrossValue(current, prevRecord, predicate) {
    const before = new Map(matching(prevRecord, predicate).map((row) => [`${row[1]}|${row[2]}`, row]));
    let sum = 0;
    for (const row of matching(current, predicate)) {
        const was = before.get(`${row[1]}|${row[2]}`);
        if (!was) continue;
        const kept = Math.min(was[3], row[3]);
        if (!(kept > 0)) continue;
        // A box at 0 on either side is a reading that could not price it, not a price: counting it would put a
        // false step in the history
        if (isPurdorasBox(row[1]) && !(was[4] > 0 && row[4] > 0)) continue;
        sum += (row[4] * kept) / row[3] - (was[3] > 0 ? (was[4] * kept) / was[3] : 0);
    }
    return sum;
}

const sumExcluded = (record, predicate) =>
    Object.entries(record?.ex || {}).reduce((sum, [hrid, amount]) => (predicate(hrid) ? sum + amount : sum), 0);

/**
 * How far matching items excluded and valued at both readings were revalued, over the units held at both: a unit
 * gained or sold in between is play. They are in the total and never in the counted step. A reading stored before
 * units were kept (`exN`) cannot tell the two apart, so its move is left out and `unknown` says so.
 * @param {{ex?: Object, exN?: Object}} current - This reading
 * @param {{ex?: Object, exN?: Object}} prevRecord - The reading before
 * @param {(hrid: string) => boolean} predicate - Which items
 * @param {boolean} [leftOut] - The items stopped counting, so a 0 now is their value and not a missing price
 * @returns {{value: number, unknown: boolean}} Coins, and whether some move had to be left out
 */
function revaluedExcluded(current, prevRecord, predicate, leftOut = false) {
    let value = 0;
    let unknown = false;
    for (const [hrid, amount] of Object.entries(current?.ex || {})) {
        const was = prevRecord?.ex?.[hrid];
        if (!predicate(hrid) || !(amount > 0 || (leftOut && amount === 0)) || !(was > 0)) continue;
        const now = current.exN?.[hrid];
        const before = prevRecord.exN?.[hrid];
        if (now > 0 && before > 0) value += Math.min(now, before) * (amount / now - was / before);
        else if (amount !== was) unknown = true;
    }
    return { value, unknown };
}

/**
 * Whether a box was left out of a step because one of the two readings had it at 0. The step is then a floor.
 * @param {{rows: Array<Array>, ex?: Object}} current - This reading
 * @param {{rows: Array<Array>, ex?: Object}} prevRecord - The reading before
 * @returns {boolean} True when a box held or excluded at both readings is at 0 in one of them
 */
function boxLeftOut(current, prevRecord) {
    const before = new Map(matching(prevRecord, isPurdorasBox).map((row) => [`${row[1]}|${row[2]}`, row[4]]));
    const held = matching(current, isPurdorasBox).some((row) => {
        const was = before.get(`${row[1]}|${row[2]}`);
        return was !== undefined && !(was > 0 && row[4] > 0);
    });
    return (
        held ||
        Object.entries(current?.ex || {}).some(([hrid, amount]) => {
            const was = prevRecord?.ex?.[hrid];
            return isPurdorasBox(hrid) && was !== undefined && !(was > 0 && amount > 0);
        })
    );
}

/**
 * The marker for a reading made under changed settings.
 *
 * Each include switch's step is the value of the rows it decides in this reading's map minus the
 * same rows in the reading before (those were valued 0 while the switch was off, and are valued
 * under the new setting now, so the difference is the switch's effect). Items excluded by name are
 * not in the rows but are in the total, so their amounts are added to the total step (`step`) and
 * left out of the non-excluded one (`stepCounted`). Anything else that changed cannot be separated
 * and is listed in `unseparated`; it is left in the growth figures.
 *
 * A step measured over a row nothing priced, or over a category exclusion that may hide more, is
 * only a floor and the marker lists the setting in `floor`: it is never read as an exact zero.
 *
 * @param {Object} params - Inputs
 * @param {Array<{id: string, from: *, to: *}>} params.changes - From {@link diffSignatures}
 * @param {Object|null} params.prevRecord - Item map of the reading before (networth-movers record), or null
 * @param {{rows: Array<Array>, ex?: Object, exOther?: boolean, switchedBooks?: {value: number, partial: boolean}}}
 *   params.current - This reading's rows and exclusions, and the ability books whose counting hangs on the
 *   "Ability books as inventory" switch, valued now (the calculation's `valuationFacts`)
 * @param {number|null} params.prevTotal - Total of the reading before, when known
 * @param {number} params.total - Total of this reading
 * @param {number|null} [params.prevT] - When the reading before was taken. A coverage change keeps it (`prevT`), so a
 *   point that later turns up between the two (another device's, from a pull) shows the step was not here
 * @returns {Object} `{changes, step, stepCounted, unseparated, floor, small, raw}`; `step` is null when nothing could
 *   be separated. A separated change carries its own share as `step` and `stepCounted`
 */
export function buildMarker({ changes, prevRecord, current, prevTotal, total, prevT = null }) {
    const span = Number.isFinite(prevT) ? { prevT } : {};
    let step = 0;
    let stepCounted = 0;
    let separated = 0;
    const unseparated = [];
    const floor = [];
    const shared = [];
    for (const change of changes) {
        const predicate = SEPARABLE[change.id];
        const rule = ruleOf(change.id);
        const added = rule ? addedRows(rule, change.from, change.to) : null;
        if (rule && added && prevRecord) {
            // Only the rows the new coverage adds, and of those only the units held at both readings: a unit gained
            // in between is play, and the rows covered before (the token itself) move with the market
            const counted = heldAcrossValue(current, prevRecord, added);
            // Excluded items valued under the version before were in the total already, so their revaluation is
            // part of the step (from version 0 they were not, and what they add stays in growth)
            const leftOut = RULE_VERSIONS[rule].onlyWhenOff?.some((v) => v > change.from && v <= change.to) === true;
            const whole =
                counted + (change.from >= 1 ? revaluedExcluded(current, prevRecord, added, leftOut).value : 0);
            step += whole;
            stepCounted += counted;
            separated += 1;
            shared.push({ ...change, step: Math.round(whole), stepCounted: Math.round(counted), ...span });
            // Excluded by name: an older reading has no units for them, so the step is a floor
            const hidden = sumExcluded(current, added) !== 0 || sumExcluded(prevRecord, added) !== 0;
            const unsure = matching(current, added).some(
                (row) => ((row[5] || 0) & (FLAG_UNPRICED | FLAG_PARTIAL)) !== 0
            );
            const skipped = added('/items/purdoras_box_combat') && boxLeftOut(current, prevRecord);
            if (
                unsure ||
                hidden ||
                skipped ||
                current?.exOther === true ||
                prevRecord.exOther === true ||
                prevRecord.cut > 0
            ) {
                floor.push(change.id);
            }
        } else if (rule) {
            unseparated.push(change.id);
            shared.push({ ...change, ...span });
        } else if (TOTAL_NEUTRAL.has(change.id)) {
            const moved = current?.switchedBooks;
            const counted = Number.isFinite(moved?.value) ? (change.to === true ? moved.value : -moved.value) : 0;
            stepCounted += counted;
            separated += 1;
            // The gross total is untouched, but the tax it would owe moves by the books' tax; the after-tax
            // forecast takes that out too
            const taxStep = Number.isFinite(current?.bookTax)
                ? Math.round(change.to === true ? current.bookTax : -current.bookTax)
                : null;
            shared.push({
                ...change,
                step: 0,
                stepCounted: Math.round(counted),
                ...(taxStep !== null ? { taxStep } : {}),
            });
            if (moved?.partial === true) floor.push(change.id);
        } else if (predicate && prevRecord) {
            const now = matching(current, predicate);
            const was = matching(prevRecord, predicate);
            // The labyrinth switch also reprices what is inside held boxes: those rows are valued either way, so
            // only their units held at both readings move the step
            const boxes = change.id === LAB_SWITCH ? isPurdorasBox : () => false;
            const inBoxes = heldAcrossValue(current, prevRecord, boxes);
            const counted = sumValue(now) - sumValue(was) + inBoxes;
            const excludedBoxes = revaluedExcluded(current, prevRecord, boxes);
            const whole =
                counted + sumExcluded(current, predicate) - sumExcluded(prevRecord, predicate) + excludedBoxes.value;
            step += whole;
            stepCounted += counted;
            separated += 1;
            shared.push({ ...change, step: Math.round(whole), stepCounted: Math.round(counted) });
            // The side that was valued is the one switched on: this reading when turned on, the last when off
            // (for the boxes too: with the switch off, the tokens it leaves out make every box partial)
            const valued = change.to === true ? now : was;
            const unsure = [...valued, ...matching(change.to === true ? current : prevRecord, boxes)].some(
                (row) => ((row[5] || 0) & (FLAG_UNPRICED | FLAG_PARTIAL)) !== 0
            );
            const skipped = excludedBoxes.unknown || (change.id === LAB_SWITCH && boxLeftOut(current, prevRecord));
            if (unsure || skipped || current?.exOther === true || prevRecord.exOther === true) floor.push(change.id);
        } else {
            unseparated.push(change.id);
            shared.push(change);
        }
    }
    const raw = Number.isFinite(prevTotal) ? Math.round(total - prevTotal) : null;
    const marker = {
        changes: shared,
        step: separated > 0 ? Math.round(step) : null,
        stepCounted: separated > 0 ? Math.round(stepCounted) : null,
        unseparated,
        raw,
    };
    if (floor.length > 0) marker.floor = floor;
    // Nothing separated and the reading barely moved: the change is on record, but "could not be
    // separated" would overstate a move that is within ordinary variation
    if (
        separated === 0 &&
        raw !== null &&
        Number.isFinite(prevTotal) &&
        Math.abs(raw) <= Math.abs(prevTotal) * NOISE_SHARE
    ) {
        marker.small = true;
    }
    return marker;
}

const LAB_TOKEN = '/items/labyrinth_token';

/**
 * The one reading where the seal scrolls first counted, found in this device's item maps, for the jump the 3.92.0
 * widening left unmarked. The step is what the same marker would have said at the time: the seal units held at both
 * readings, valued now, the token itself left out (it was covered before).
 *
 * Every condition has to hold, and any doubt answers with no repair (an unmarked old jump is the mild failure; a real
 * gain taken out of growth is not):
 * - the reading carries neither the coverage change nor a labyrinth switch change of its own;
 * - the earliest retained map with a valued seal is within {@link SEAL_REPAIR_WINDOW_MS} after
 *   {@link SEALS_COVERED_SINCE}, and the map before it is retained and is the reading it was recorded against (`prevT`);
 * - the history holds that reading with the same total, and nothing between the two readings (another device's point
 *   would put the step somewhere else);
 * - no reading since the release that this device has no map of is followed by a drop of half the step or more (it may
 *   be another device's, already widened);
 * - the token is held and valued at both readings: a token valued while the seals beside it were not is the old
 *   rule, where a shop that could not be priced would have left both at 0. Without the token nothing stored tells the
 *   old rule from a price outage, so there is no repair.
 *
 * `widenedAt` names the reading this page load just took as the device's first under the widening, its reading before
 * having been under a build without the seals (see {@link valuedUnderOldRule}). A map that young is not one retention
 * left behind, so it may be the first valued one after the window has closed; every other condition still holds.
 * @param {Array<Object>} records - This device's item maps (networth-movers records), any order
 * @param {Array<Object>} history - The series
 * @param {{widenedAt?: number}} [options] - This load's own first reading under the widening
 * @returns {{state: 'repair', t: number, marker: Object}|{state: 'already'|'none'|'missing'|'ambiguous'}} What to do
 */
export function sealWideningRepair(records, history, { widenedAt } = {}) {
    const ruleId = ruleKey(LAB_SWITCH);
    const points = Array.isArray(history) ? history.filter((point) => point && Number.isFinite(point.t)) : [];
    const sorted = (records || [])
        .filter((record) => record && Number.isFinite(record.t) && Array.isArray(record.rows))
        .sort((a, b) => a.t - b.t);
    const sealValued = (record) => record.rows.some((row) => row[0] === 'h' && isSealScroll(row[1]) && row[4] > 0);
    const first = sorted.findIndex(sealValued);
    if (first === -1) return { state: 'none' };
    // Only the first readings under the release: later, the earliest map left (once retention dropped the real
    // pair) can be a recovery from a price outage, and marking it would leave a lasting false loss
    const firstT = sorted[first].t;
    const ownFirst = Number.isFinite(widenedAt) && firstT === widenedAt;
    if (!(firstT >= SEALS_COVERED_SINCE && (ownFirst || firstT <= SEALS_COVERED_SINCE + SEAL_REPAIR_WINDOW_MS))) {
        return { state: 'missing' };
    }
    if (first === 0) return { state: 'missing' };
    const cur = sorted[first];
    const prev = sorted[first - 1];
    if (cur.prevT !== prev.t) return { state: 'missing' };

    const point = points.find((p) => p.t === cur.t);
    if (!point || point.total !== cur.total) return { state: 'missing' };
    if (points.some((p) => p.t > prev.t && p.t < cur.t)) return { state: 'ambiguous' };
    // Already marked here (an earlier run), or the switch turned on at this reading. A coverage change marked on some
    // other point (a device that had not pulled this jump yet) does not stop it: that one stops counting once this
    // point sits inside its span (see countedShares)
    if (point.marker?.changes?.some((change) => change.id === LAB_SWITCH || change.id === ruleId)) {
        return { state: 'already' };
    }
    // A reading since the release that this device has no map of may be another device's, valued under the widening:
    // the step then happened there, and this device's old readings after it are a drop that only this reading's rise
    // cancels. Marking the rise would leave that drop as a lasting loss
    const mine = new Set(sorted.map((record) => record.t));
    const since = points.filter((p) => p.t >= SEALS_COVERED_SINCE && p.t <= prev.t);
    const before = since.filter((p) => p.t < prev.t);
    if (ownFirst) {
        // Any such reading, or one already carrying the coverage change, leaves the step unmarked
        if (before.some((p) => p.marker?.changes?.some((change) => change.id === ruleId))) return { state: 'already' };
        if (before.some((p) => !mine.has(p.t))) return { state: 'ambiguous' };
    }

    const token = (record) => record.rows.find((row) => row[0] === 'h' && row[1] === LAB_TOKEN && row[2] === 0);
    // Positive evidence only: the token held and valued at both readings shows the labyrinth shop could be priced
    // while the seals sat at 0, which is the old rule. Without it, 0 then valued is also what a price outage and its
    // recovery look like, and no other stored fact tells the two apart, so the jump stays unmarked
    for (const row of [token(prev), token(cur)]) {
        if (!row || !(row[4] > 0) || ((row[5] || 0) & FLAG_UNPRICED) !== 0) return { state: 'missing' };
    }

    const marker = buildMarker({
        changes: [{ id: ruleId, from: 0, to: 1 }],
        prevRecord: prev,
        current: { rows: cur.rows, ex: cur.ex || {}, exOther: cur.exOther === true },
        prevTotal: Number.isFinite(prev.total) ? prev.total : null,
        total: cur.total,
        prevT: prev.t,
    });
    if (!(marker.step > 0)) return { state: 'none' };
    // Retention drops this device's own older maps, so in an older jump a missing map alone says nothing. The drop
    // does: a reading without a map, then one lower by at least half the step, is how the other device's looks here
    let peak = -Infinity;
    for (const p of [...since].sort((a, b) => a.t - b.t)) {
        if (peak - p.total >= marker.step / 2) return { state: 'ambiguous' };
        if (!mine.has(p.t) && p.total > peak) peak = p.total;
    }
    return { state: 'repair', t: cur.t, marker };
}

/**
 * Whether an item map was valued under the rule before the seal scrolls counted: a seal held at 0 beside a labyrinth
 * token that is valued and priced. Under the widened rule a seal is valued through the token, so a priced token
 * leaves no held seal at 0 (short of a token too cheap to cover the decompose fee). Any doubt (no token, an unpriced token, no seal held) answers false.
 * @param {Object|null} record - A networth-movers record
 * @returns {boolean} True only on that positive evidence
 */
export function valuedUnderOldRule(record) {
    if (!record || !Array.isArray(record.rows)) return false;
    const token = record.rows.find((row) => row[0] === 'h' && row[1] === LAB_TOKEN && row[2] === 0);
    if (!token || !(token[4] > 0) || ((token[5] || 0) & FLAG_UNPRICED) !== 0) return false;
    return record.rows.some((row) => row[0] === 'h' && isSealScroll(row[1]) && row[3] > 0 && !(row[4] > 0));
}

/**
 * How a marker's value reads: on/off for switches.
 * @param {*} value - A setting value
 * @returns {string} Display text
 */
export function formatSettingValue(value) {
    if (value === true) return 'on';
    if (value === false) return 'off';
    return value == null ? 'unset' : String(value);
}

/**
 * One line naming what a marker's changes were.
 * @param {Object} marker - A history point's marker
 * @returns {string} For example "Include labyrinth tokens: off to on"
 */
export function describeChanges(marker) {
    return (marker?.changes || []).map(describeChange).join('; ');
}

/**
 * One change in words. A coverage change says what the switch now covers, from its notes.
 * @param {{id: string, from: *, to: *}} c - A marker change
 * @returns {string} For example "Include labyrinth tokens now also covers seal scrolls (Toolasha update)"
 */
function describeChange(c) {
    const rule = ruleOf(c.id);
    if (!rule) return `${LABELS[c.id] || c.id}: ${formatSettingValue(c.from)} to ${formatSettingValue(c.to)}`;
    const notes = [];
    for (let v = Number(c.from) + 1; v <= Number(c.to); v += 1) {
        if (RULE_VERSIONS[rule].notes?.[v]) notes.push(RULE_VERSIONS[rule].notes[v]);
    }
    const what = notes.length > 0 ? notes.join(', ') : `now values a different set of items`;
    return `${LABELS[rule] || rule} ${what} (Toollennium update)`;
}

/** How long two markers for the same change are taken to be one change seen by two devices or tabs */
export const SAME_CHANGE_WINDOW_MS = 6 * 60 * 60 * 1000;

const changeKey = (c) => `${c.id}|${String(c.from)}|${String(c.to)}`;
const reverseKey = (c) => `${c.id}|${String(c.to)}|${String(c.from)}`;

/**
 * What one change contributed to its marker's step, as far as can be told.
 *
 * A marker written before changes carried their own shares has only the sums. Those still answer when the change
 * is the only one on it, or was never in the sum at all; with several in the sum, nothing says how it divides.
 * @param {Object} marker - A marker
 * @param {Object} change - One of its changes
 * @returns {{step: number, stepCounted: number}|null} The share, or null when it cannot be told
 */
function changeShare(marker, change) {
    if (Number.isFinite(change.step)) {
        return {
            step: change.step,
            stepCounted: Number.isFinite(change.stepCounted) ? change.stepCounted : change.step,
        };
    }
    if (!Number.isFinite(marker.step) || (marker.unseparated || []).includes(change.id)) {
        return { step: 0, stepCounted: 0 };
    }
    if ((marker.changes || []).length !== 1) return null;
    return { step: marker.step, stepCounted: Number.isFinite(marker.stepCounted) ? marker.stepCounted : marker.step };
}

/**
 * Merge two markers on one point (a deleted point's marker carried onto the next, or a prune carrying a
 * dropped point's). Changes are joined without repeating an identity; steps add, on the marker and on a change
 * both hold; a null step stays null only when both are.
 * @param {Object|null} a - A marker
 * @param {Object|null} b - A marker
 * @returns {Object|null} The merged marker
 */
export function mergeMarkers(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    const byKey = new Map();
    for (const marker of [a, b]) {
        for (const change of marker.changes || []) {
            const key = changeKey(change);
            const share = changeShare(marker, change);
            const held = byKey.get(key);
            if (!held) {
                byKey.set(key, { change, share, stated: Number.isFinite(change.step), taxStep: change.taxStep });
                continue;
            }
            // Unseparated on one side is a known nothing, not an unknown: the other side's share is the whole
            // of what the sum holds for this change. Only a side that cannot say makes the total unknowable.
            held.share =
                held.share && share
                    ? { step: held.share.step + share.step, stepCounted: held.share.stepCounted + share.stepCounted }
                    : null;
            held.stated = held.stated || Number.isFinite(change.step);
            // Two markings of one change in a prune: the tax they moved adds, like their steps
            if (Number.isFinite(change.taxStep)) {
                held.taxStep = (Number.isFinite(held.taxStep) ? held.taxStep : 0) + change.taxStep;
            }
        }
    }
    const changes = [...byKey.values()].map(({ change, share, stated, taxStep }) => {
        const { step: _step, stepCounted: _stepCounted, taxStep: _taxStep, ...base } = change;
        const plain = Number.isFinite(taxStep) ? { ...base, taxStep } : base;
        if (!share) return plain;
        // A share of nothing nobody stated stays unstated: an unseparated change carries no figure
        return stated || share.step !== 0 || share.stepCounted !== 0 ? { ...plain, ...share } : plain;
    });
    const add = (x, y) =>
        Number.isFinite(x) || Number.isFinite(y) ? (Number.isFinite(x) ? x : 0) + (Number.isFinite(y) ? y : 0) : null;
    const merged = {
        changes,
        step: add(a.step, b.step),
        stepCounted: add(a.stepCounted ?? a.step, b.stepCounted ?? b.step),
        unseparated: [...new Set([...(a.unseparated || []), ...(b.unseparated || [])])],
        raw: add(a.raw, b.raw),
    };
    const floor = [...new Set([...(a.floor || []), ...(b.floor || [])])];
    if (floor.length > 0) merged.floor = floor;
    if (a.small && b.small) merged.small = true;
    return merged;
}

/**
 * What each marked point counts for, one setting change at a time.
 *
 * The same change on two markers less than {@link SAME_CHANGE_WINDOW_MS} apart is one change that two devices (or
 * tabs) each marked before their points met; the earliest counts and the later ones do not, whatever order the
 * points were merged in. They need not have marked the same batch: one device can record labyrinth tokens at one
 * reading and another labyrinth tokens and cowbells at the next, and only the tokens are the same change. A flip
 * and flip back is not collapsed: the opposite change (same setting, from and to swapped) between two equal ones
 * makes the later one real.
 *
 * A repeat comes out of its marker's step by its own share, or failing that (a marker with only the sums) by the
 * share the marker it repeats carries. When neither can say, the marker counts whole, as it did before changes
 * carried shares. A marker made up entirely of repeats needs no shares and counts for nothing.
 *
 * A coverage change that kept the reading it was measured against (`prevT`) is dropped the same way when another point
 * lies between the two and some other point carries the same change with nothing between its own readings: the step
 * happened there, and is counted once, there.
 * @param {Array<Object>} history - Points, any order
 * @returns {Map<number, {step: number|null, stepCounted: number, unseparated: Array<string>, floor: Array<string>}>}
 *   By point `t`, what each counting marker contributes; a point whose marker is all repeats is absent
 */
export function countedShares(history) {
    const marked = (history || [])
        .filter((point) => point?.marker && Number.isFinite(point.t))
        .sort((x, y) => x.t - y.t);
    const shares = new Map();
    const times = (history || []).filter((point) => Number.isFinite(point?.t)).map((point) => point.t);
    /** A coverage change measured against a reading with another point between them now */
    const intervened = (change, t) =>
        ruleOf(change.id) !== null && Number.isFinite(change.prevT) && times.some((x) => x > change.prevT && x < t);
    /** Coverage changes some point carries with nothing between its two readings: the step is placed there */
    const placed = new Set();
    for (const point of marked) {
        for (const change of point.marker.changes || []) {
            // Only with a separated share: a marker that could not measure the step (no item map of the reading
            // before) holds nothing that could take over another's
            // nor does one that measured nothing (a device whose reading before was already valued under the widening)
            // (a revaluation from version 1 on can be a fall; a widening from 0 only ever counted as a rise)
            const measured = change.step > 0 || (change.from >= 1 && change.step);
            if (ruleOf(change.id) !== null && measured && !intervened(change, point.t)) {
                placed.add(changeKey(change));
            }
        }
    }
    /** Change key to the point that last counted it, and that change's share there */
    const lastCounted = new Map();
    for (const point of marked) {
        const marker = point.marker;
        const changes = marker.changes || [];
        const fresh = [];
        const repeats = [];
        for (const change of changes) {
            // A coverage change with a point between its two readings (another device's, merged in after it was
            // marked) gives way when another point carries the same change with nothing between: that device's
            // reading is where the step happened. Without one, a point between is no evidence the step happened
            // anywhere else (it may be a reading from before the release), so the marker keeps counting
            if (intervened(change, point.t) && placed.has(changeKey(change))) {
                repeats.push({ change, prior: { share: null } });
                continue;
            }
            const prior = lastCounted.get(changeKey(change));
            const reversed = reverseKey(change);
            const repeat =
                prior !== undefined &&
                // A coverage change happens once in a character's history: each device marks its own first reading
                // under the new build, maybe days apart, and only the earliest is the step
                (ruleOf(change.id) !== null || point.t - prior.t <= SAME_CHANGE_WINDOW_MS) &&
                !marked.some(
                    (other) =>
                        other.t > prior.t &&
                        other.t < point.t &&
                        (other.marker.changes || []).some((c) => changeKey(c) === reversed)
                );
            if (repeat) {
                repeats.push({ change, prior });
            } else {
                fresh.push(change);
                lastCounted.set(changeKey(change), { t: point.t, share: changeShare(marker, change) });
            }
        }
        if (changes.length > 0 && fresh.length === 0) continue;

        let step = marker.step;
        let stepCounted = Number.isFinite(marker.stepCounted) ? marker.stepCounted : marker.step;
        const left = new Set(fresh.map((change) => change.id));
        for (const { change, prior } of repeats) {
            const share = changeShare(marker, change) ?? prior.share;
            if (!share) {
                left.add(change.id);
                continue;
            }
            step -= share.step;
            stepCounted -= share.stepCounted;
        }
        const repeated = new Set(repeats.map(({ change }) => change.id).filter((id) => !left.has(id)));
        const unseparated = (marker.unseparated || []).filter((id) => !repeated.has(id));
        // Only unseparated changes left: nothing of this marker's step is still this marker's to claim. A change
        // can be on that list and hold a share too, once two markers have been merged
        const anySeparated =
            changes.length === 0 ||
            changes.some(
                (change) => left.has(change.id) && (Number.isFinite(change.step) || !unseparated.includes(change.id))
            );
        shares.set(point.t, {
            step: Number.isFinite(marker.step) && anySeparated ? step : null,
            stepCounted: Number.isFinite(marker.step) && anySeparated ? stepCounted : 0,
            unseparated,
            floor: (marker.floor || []).filter((id) => !repeated.has(id)),
            fresh,
        });
    }
    return shares;
}

/**
 * The marked points that count at all.
 * @param {Array<Object>} history - Points, any order
 * @returns {Set<number>} The `t` of each point whose marker counts for something
 */
export function countedMarkerTimes(history) {
    return new Set(countedShares(history).keys());
}

/**
 * A marker with the changes another marker on the same point already holds taken out, so carrying one onto the
 * other does not add a shared change's step twice.
 * @param {Object} marker - The marker being carried
 * @param {Object|null} other - The marker already there
 * @returns {Object|null} What is left to carry (the same marker when nothing is shared or a share cannot be told),
 *   or null when the other holds every change
 */
export function withoutChangesHeldBy(marker, other) {
    if (!marker || !other) return marker || null;
    const held = new Map((other.changes || []).map((change) => [changeKey(change), change]));
    const changes = marker.changes || [];
    const shared = changes.filter((change) => held.has(changeKey(change)));
    if (shared.length === 0) return marker;
    if (shared.length === changes.length) return null;
    let step = marker.step;
    let stepCounted = Number.isFinite(marker.stepCounted) ? marker.stepCounted : marker.step;
    for (const change of shared) {
        const share = changeShare(marker, change) ?? changeShare(other, held.get(changeKey(change)));
        if (!share) return marker;
        step -= share.step;
        stepCounted -= share.stepCounted;
    }
    const gone = new Set(shared.map((change) => change.id));
    const rest = {
        ...marker,
        changes: changes.filter((change) => !held.has(changeKey(change))),
        step: Number.isFinite(marker.step) ? step : null,
        stepCounted: Number.isFinite(marker.step) ? stepCounted : null,
        unseparated: (marker.unseparated || []).filter((id) => !gone.has(id)),
    };
    const floor = (marker.floor || []).filter((id) => !gone.has(id));
    if (floor.length > 0) rest.floor = floor;
    else delete rest.floor;
    return rest;
}

/**
 * The floors that are about the total. A floor on a change that leaves the total alone is about the non-excluded
 * step only: "at least +0" on the total would say something unknown is hiding there, and nothing is.
 * @param {Array<string>} floor - Setting ids whose step is only a floor
 * @returns {Array<string>} Those whose floor is on the total
 */
export function floorsOnTotal(floor) {
    return (floor || []).filter((id) => !TOTAL_NEUTRAL.has(id));
}

/**
 * The steps in a history that growth figures leave out, after a point in time.
 * @param {Array<Object>} history - Points, any order
 * @param {number} afterT - Only markers made after this time count (the baseline already holds earlier ones)
 * @returns {{step: number, stepCounted: number, count: number, inexact: number, floor: number}} Sums of
 *   the separated steps (total, and the non-excluded part), how many markers carried one, how many carried
 *   only an unseparated change that mattered (left in), and how many steps are only a floor
 */
export function stepsAfter(history, afterT, untilT = Infinity) {
    const shares = countedShares(history);
    let step = 0;
    let stepCounted = 0;
    let count = 0;
    let inexact = 0;
    let floor = 0;
    for (const point of history || []) {
        const marker = point?.marker;
        const share = marker ? shares.get(point.t) : null;
        if (!share || !(point.t > afterT) || point.t > untilT) continue;
        if (Number.isFinite(share.step)) {
            step += share.step;
            stepCounted += share.stepCounted;
            count += 1;
            if (floorsOnTotal(share.floor).length > 0) floor += 1;
        }
        if (share.unseparated.length > 0 && marker.small !== true) inexact += 1;
    }
    return { step, stepCounted, count, inexact, floor };
}

/**
 * The series with each marker's step taken out of every later point, so a trend reads play and the
 * market only. Points before the first counted marker are the same objects; nothing stored is
 * changed. Fields shifted: total by the step, nonExcluded and inventory by the part that is counted.
 * @param {Array<Object>} history - Points, oldest first
 * @returns {Array<Object>} The same points, or copies shifted by the steps made so far
 */
export function withoutSteps(history) {
    // A step can sit wholly in the counted part (ability books moved past an excluded asset type) with a total of 0
    const shifts = (p) =>
        (Number.isFinite(p?.marker?.step) && p.marker.step !== 0) ||
        (Number.isFinite(p?.marker?.stepCounted) && p.marker.stepCounted !== 0);
    if (!Array.isArray(history) || !history.some(shifts)) return history;
    const shares = countedShares(history);
    let offset = 0;
    let offsetCounted = 0;
    return history.map((point) => {
        const share = point?.marker ? shares.get(point.t) : null;
        if (Number.isFinite(share?.step)) {
            offset += share.step;
            offsetCounted += share.stepCounted;
        }
        if (offset === 0 && offsetCounted === 0) return point;
        const shifted = { ...point, total: point.total - offset };
        if (point.nonExcluded != null) shifted.nonExcluded = point.nonExcluded - offsetCounted;
        if (point.inventory != null) shifted.inventory = point.inventory - offsetCounted;
        return shifted;
    });
}

/**
 * The series with its steps taken out and then moved back onto the level net worth is at now, for anything that
 * reads percentage changes. Taking 900 of tokens out of a total of 1,000 leaves growth of 10 a day on 100, and
 * reading that against the old 1,000 would shrink it tenfold. A point can land at or under zero here; a reader of
 * returns skips those. Nothing stored is changed.
 * @param {Array<Object>} history - Points, oldest first
 * @returns {Array<Object>} The same points, or copies on the current level
 */
export function rebasedWithoutSteps(history) {
    const shifted = withoutSteps(history);
    if (shifted === history || !shifted.length) return history;
    const gap = history.at(-1).total - shifted.at(-1).total;
    if (!gap) return shifted;
    return shifted.map((point) => ({ ...point, total: point.total + gap }));
}

/**
 * A series read for percentage changes, with every reading before a change of price source scaled to the level after
 * it. The two servers' markets can sit a thousand times apart, so the change is a new unit and not growth; and being
 * a factor it cannot be taken out as a step. What was earned between the two readings goes with it.
 * @param {Array<Object>} history - The stored points (carry the markers), oldest first
 * @param {Array<Object>} points - The same points as read for the trend, same order
 * @returns {Array<Object>} The same array when no price source changed
 */
export function levelAcrossPriceSources(history, points) {
    let factor = 1;
    const levelled = [...points];
    for (let i = points.length - 1; i >= 0; i -= 1) {
        if (factor !== 1) levelled[i] = { ...points[i], total: points[i].total * factor };
        if (i === 0 || !history[i]?.marker?.changes?.some((change) => change.id === PRICE_SOURCE)) continue;
        const ratio = points[i].total / points[i - 1].total;
        if (Number.isFinite(ratio) && ratio > 0) factor *= ratio;
    }
    return factor === 1 ? points : levelled;
}

/**
 * The counted setting-change steps that landed between two times, for a table that explains a change.
 * @param {Array<Object>} history - Points, any order
 * @param {number} fromT - Exclusive start
 * @param {number} toT - Inclusive end
 * @returns {number} Sum of the separated steps
 */
export function stepBetween(history, fromT, toT) {
    const shares = countedShares(history);
    let step = 0;
    for (const point of history || []) {
        const share = point?.marker ? shares.get(point.t) : null;
        if (Number.isFinite(share?.step) && point.t > fromT && point.t <= toT) step += share.step;
    }
    return step;
}

/**
 * The note a growth figure carries when markers were left out of it.
 * @param {{step: number, count: number, inexact: number, floor?: number}} steps - From {@link stepsAfter}
 * @param {(n: number) => string} format - Money formatter
 * @returns {string} Empty when nothing was left out or flagged
 */
export function growthNote(steps, format) {
    const parts = [];
    if (steps.count > 0) {
        const floor = steps.floor > 0 ? ' at least' : '';
        parts.push(
            `excludes ${steps.count} setting change${steps.count === 1 ? '' : 's'}:${floor} ${steps.step >= 0 ? '+' : '-'}${format(Math.abs(steps.step))}`
        );
    }
    if (steps.inexact > 0) {
        parts.push(
            `${steps.inexact} setting change${steps.inexact === 1 ? '' : 's'} could not be separated from market movement and ${steps.inexact === 1 ? 'is' : 'are'} left in`
        );
    }
    return parts.join('; ');
}
