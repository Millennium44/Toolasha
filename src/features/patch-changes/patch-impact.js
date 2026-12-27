/**
 * Which of a game update's changes touch one character, and in what words.
 *
 * Pure: what the character has is handed in (`patch-mine.js` collects it), and so is the profit calculation.
 */

import { diffValue, sameNumber } from './patch-tables.js';
import { amountText, changeText, describeChange, statLabel, unitOf } from './patch-wording.js';
import { getAlchemyCoinCost } from '../../utils/alchemy-fees.js';
import { COINIFY_COINS_PER_SELL_PRICE } from '../../utils/ironcow-valuation.js';
import { resolveBeltHrid } from '../../utils/talisman-belt-aliases.js';

const STAT_FIELDS = [
    ['combatStats', 'combatEnhancementBonuses'],
    ['noncombatStats', 'noncombatEnhancementBonuses'],
];
/** What a change is not worth rechecking a plan or a loadout for */
const MINOR = new Set(['sellPrice', 'alchemyDetail']);
/** What an alchemy action reads of its item. The vendor price is said as the coins it makes, not as a price */
const ALCHEMY = new Set(['alchemyDetail', 'itemLevel']);
/** The coins of an alchemy action, by the part of the item that says it can be done */
const ALCHEMY_COINS = [
    ['isCoinifiable', 'coinify, coins made on success', (item) => coinifyCoins(item)],
    ['decomposeItems', 'decompose, coins paid', (item) => getAlchemyCoinCost(item, 'decompose')],
    ['transmuteDropTable', 'transmute, coins paid', (item) => getAlchemyCoinCost(item, 'transmute')],
    ['unrefineDetail', 'unrefine, coins paid', (item) => getAlchemyCoinCost(item, 'unrefine')],
];
const coinifyCoins = (item) =>
    (item.sellPrice || 0) * (item.alchemyDetail.bulkMultiplier || 1) * COINIFY_COINS_PER_SELL_PRICE;

/** Fields of a drop the copy leaves out when they are 0, and the profit code multiplies by */
const EMPTY_DROP = { dropRate: 0, minCount: 0, maxCount: 0 };
const DROP_TABLES = ['dropTable', 'essenceDropTable', 'rareDropTable'];

/** Stat lines of a piece of gear at the level it is worn: base + per-level bonus x the level's steps */
function gearLines(before, after, level, stepsBefore, stepsAfter) {
    const lines = [];
    const [old, next] = [before?.equipmentDetail || {}, after?.equipmentDetail || {}];
    for (const [stats, bonuses] of STAT_FIELDS) {
        const names = new Set([old, next].flatMap((d) => [stats, bonuses].flatMap((k) => Object.keys(d[k] || {}))));
        for (const stat of names) {
            const at = (detail, steps) => {
                const [base, bonus] = [detail[stats]?.[stat] ?? 0, detail[bonuses]?.[stat] ?? 0];
                const times = level > 0 ? steps?.[level] : 0;
                return typeof base === 'number' && typeof times === 'number' ? base + bonus * times : null;
            };
            const [a, b] = [at(old, stepsBefore), at(next, stepsAfter)];
            if (a !== null && b !== null) {
                if (!sameNumber(a, b)) lines.push(changeText(statLabel(stat), a, b, unitOf(stat)));
                continue;
            }
            // Not a number: the style of a weapon, the kind of its damage
            for (const change of diffValue(old[stats]?.[stat], next[stats]?.[stat], [], [stat])) {
                lines.push(describeChange(change, String));
            }
        }
    }
    return lines;
}

const isStat = ({ path }) => path[0] === 'equipmentDetail' && STAT_FIELDS.flat().includes(path[1]);

const listed = (names, most = 3) => {
    const unique = [...new Set(names)];
    return unique.length > most
        ? `${unique.slice(0, most).join(', ')} and ${unique.length - most} more`
        : unique.join(', ');
};

/**
 * @param {Object} net - From `netChanges`
 * @param {Object} now - The kept copy's tables
 * @param {Object} mine - From `collectMine`
 * @returns {{rows: Array<{title: string, where: string, lines: string[]}>, recheck: Array<{what: string, why: string}>,
 *   alchemy: Array<{title: string, where: string, lines: string[]}>, fresh: {items: number, actions: number},
 *   changed: number}}
 */
export function touching(net, now, mine) {
    const { changed, gone, name } = net;
    const current = (hrid) => {
        const next = net.renamed.get(hrid) || hrid;
        return next.startsWith('/items/') ? resolveBeltHrid(next, now.items) : next;
    };
    const isGone = (table, hrid) => gone[table].includes(hrid);

    /** The lines of one item in use, `level` for gear. The vendor price is last, and said to be minor */
    const itemLines = (hrid, level = 0) => {
        if (isGone('items', hrid)) return { lines: ['no longer in the game'], minor: [] };
        const after = now.items[hrid];
        if (!after) return { lines: [], minor: [] };
        const change = changed.items.get(hrid);
        const lines = after.equipmentDetail
            ? gearLines(change?.before ?? after, after, level, net.bonusSteps, now.bonusSteps)
            : [];
        const rest = (change?.changes || []).filter(
            (c) => !isStat(c) && !['enhancementCosts', 'alchemyDetail', 'itemLevel'].includes(c.path[0])
        );
        const said = (list) => list.map((c) => describeChange(c, name));
        return {
            lines: [...lines, ...said(rest.filter((c) => !MINOR.has(c.path[0])))],
            minor: said(rest.filter((c) => MINOR.has(c.path[0]))),
        };
    };
    const abilityLines = (hrid) => {
        if (isGone('abilities', hrid)) return ['no longer in the game'];
        return (changed.abilities.get(hrid)?.changes || []).map((c) => describeChange(c, name));
    };

    /* What is in use, each thing once: worn first, then what a loadout puts on */
    const uses = new Map();
    const use = (kind, hrid, where, level = 0) => {
        if (!hrid) return;
        const id = current(hrid);
        // Two copies of one piece at different levels are two readings of it
        const key = `${id}::${level}`;
        const at = uses.get(key) || { kind, hrid: id, level, where: [], loadouts: [] };
        if (where.loadout) at.loadouts.push(where.loadout);
        else if (!at.where.includes(where)) at.where.push(where);
        uses.set(key, at);
    };
    for (const { hrid, level } of mine.worn) use('item', hrid, 'worn', level);
    for (const hrid of mine.abilities) use('ability', hrid, 'equipped');
    for (const hrid of mine.consumables) use('item', hrid, 'in your food and drink slots');
    for (const loadout of mine.loadouts) {
        const where = { loadout: loadout.name };
        for (const { hrid, level } of loadout.gear) use('item', hrid, where, level);
        for (const hrid of loadout.abilities) use('ability', hrid, where);
        for (const hrid of loadout.consumables) use('item', hrid, where);
    }

    const rows = [];
    for (const { kind, hrid, level, where, loadouts } of uses.values()) {
        const { lines, minor } = kind === 'item' ? itemLines(hrid, level) : { lines: abilityLines(hrid), minor: [] };
        if (!lines.length && !minor.length) continue;
        const places = [...where];
        if (loadouts.length) places.push(`in ${loadouts.length > 1 ? 'loadouts' : 'loadout'} ${listed(loadouts)}`);
        rows.push({
            title: `${name(hrid)}${level ? ` +${level}` : ''}`,
            where: places.join('; '),
            lines: [...lines, ...minor],
            rank: (where.length ? 2 : 0) + (lines.length ? 1 : 0),
        });
    }
    for (const { hrid, grade } of mine.talismans) {
        const line = changed.talismanLines.get(hrid);
        const [a, b] = [line?.before.gradeValues?.[grade - 1], line?.after.gradeValues?.[grade - 1]];
        if (typeof a !== 'number' || typeof b !== 'number' || sameNumber(a, b)) continue;
        const unit = line.after.isPercent ? '%' : '';
        const text = `at grade ${grade}: ${amountText(a, unit)} -> ${amountText(b, unit)}`;
        rows.push({ title: name(hrid), where: 'talisman line in your belt', lines: [text], rank: 3 });
    }
    // Ties keep the order they came in: gear, abilities, food and drinks, loadouts
    rows.sort((a, b) => b.rank - a.rank);

    /* What alchemy does with an item now: only of items the character has or means to use */
    const alchemyLines = (hrid) => {
        const change = changed.items.get(hrid);
        if (!change) return [];
        const [was, is] = [change.before.alchemyDetail, change.after.alchemyDetail];
        // An item alchemy does nothing with has a level all the same
        const lines = change.changes
            .filter(({ path }) => ALCHEMY.has(path[0]) && (was || is))
            .map((c) => describeChange(c, name));
        for (const [part, label, coins] of ALCHEMY_COINS) {
            if (!was?.[part] || !is?.[part]) continue;
            const [a, b] = [coins(change.before), coins(change.after)];
            if (!sameNumber(a, b)) lines.push(changeText(label, a, b, ''));
        }
        return lines;
    };
    const alchemized = new Map();
    const wants = (hrid, where) => {
        const id = current(hrid);
        alchemized.set(id, [...new Set([...(alchemized.get(id) || []), where])]);
    };
    for (const row of mine.queue) if (row.alchemy && row.itemHrid) wants(row.itemHrid, 'queued');
    for (const hrid of mine.alchemyPins) wants(hrid, 'pinned');
    for (const hrid of mine.held) wants(hrid, 'held');
    const alchemy = [...alchemized]
        .map(([hrid, where]) => ({ title: name(hrid), where: where.join(', '), lines: alchemyLines(hrid) }))
        .filter(({ lines }) => lines.length);

    /* What is planned with something that changed */
    const recheck = [];
    const add = (what, reasons) => {
        if (reasons.length) recheck.push({ what, why: listed(reasons) });
    };
    const said = (hrid, table) => `${name(hrid)} ${isGone(table, hrid) ? 'is no longer in the game' : 'changed'}`;
    const differs = (hrid, table) => isGone(table, hrid) || changed[table].has(hrid);
    const itemDiffers = (hrid) =>
        isGone('items', hrid) || (changed.items.get(hrid)?.changes || []).some((c) => !MINOR.has(c.path[0]));
    const actionWhy = (hrid) => (isGone('actions', hrid) ? 'no longer in the game' : 'the action changed');

    for (const row of mine.queue) {
        const hrid = current(row.actionHrid);
        const reasons = differs(hrid, 'actions') ? [actionWhy(hrid)] : [];
        for (const monster of row.monsters) if (differs(monster, 'monsters')) reasons.push(said(monster, 'monsters'));
        const item = row.itemHrid && current(row.itemHrid);
        if (item && (row.alchemy ? alchemyLines(item).length || isGone('items', item) : itemDiffers(item))) {
            reasons.push(said(item, 'items'));
        }
        add(`Queued: ${name(hrid)}`, reasons);
    }
    for (const pinned of mine.pinned) {
        const hrid = current(pinned);
        if (differs(hrid, 'actions')) add(`Pinned: ${name(hrid)}`, [actionWhy(hrid)]);
    }
    for (const loadout of mine.loadouts) {
        const reasons = [];
        for (const { hrid, level } of [...loadout.gear, ...loadout.consumables.map((h) => ({ hrid: h, level: 0 }))]) {
            if (itemLines(current(hrid), level).lines.length) reasons.push(said(current(hrid), 'items'));
        }
        for (const hrid of loadout.abilities) {
            if (differs(current(hrid), 'abilities')) reasons.push(said(current(hrid), 'abilities'));
        }
        add(`Loadout: ${loadout.name}`, reasons);
    }
    const recipesOf = (item) =>
        [...changed.actions.entries()].filter(([, { after }]) => after.outputItems?.some((o) => o.itemHrid === item));
    for (const goal of mine.goals) {
        const hrid = current(goal.hrid);
        const reasons = [];
        if (goal.kind === 'item') {
            if (itemDiffers(hrid)) reasons.push(said(hrid, 'items'));
            if (recipesOf(hrid).length) reasons.push('its recipe changed');
        } else if (goal.kind === 'ability' && differs(hrid, 'abilities')) reasons.push(said(hrid, 'abilities'));
        else if (goal.kind === 'room') {
            // Only the levels still to be built cost anything
            const levels = (changed.rooms.get(hrid)?.changes || []).map((c) => Number(c.path[1]));
            if (isGone('rooms', hrid)) reasons.push('no longer in the game');
            else if (levels.some((level) => level > goal.level && level <= goal.target)) {
                reasons.push('its building cost changed');
            }
        }
        add(`Goal: ${name(hrid)}`, reasons);
    }

    const all = Object.values(changed).reduce((sum, map) => sum + map.size, 0);
    return {
        rows: rows.map(({ title, where, lines }) => ({ title, where, lines })),
        alchemy,
        recheck: [...new Map(recheck.map((row) => [`${row.what}|${row.why}`, row])).values()],
        fresh: { items: net.added.items.length, actions: net.added.actions.length },
        changed: all + Object.values(gone).reduce((sum, list) => sum + list.length, 0),
    };
}

const hridsOf = (rows) => (rows || []).map((row) => row.itemHrid);

/**
 * A recipe out of a kept entry: today's action with the entry's fields in it.
 * @param {Object} action - The game's current action detail
 * @param {Object} entry - The kept entry, as it was or as it is
 * @param {string[]} fields - What the entry was cut to; a field it lacks was empty
 * @param {Map<string, string>} renamed
 * @returns {Object}
 */
export function keptRecipe(action, entry, fields, renamed) {
    const row = (part) => ({ ...part, itemHrid: renamed.get(part.itemHrid) || part.itemHrid });
    const old = Object.fromEntries(
        fields.map((field) => {
            const value = entry[field] ?? null;
            if (!Array.isArray(value)) return [field, value];
            const drops = DROP_TABLES.includes(field);
            return [field, value.map((part) => ({ ...(drops ? EMPTY_DROP : {}), ...row(part) }))];
        })
    );
    if (old.upgradeItemHrid) old.upgradeItemHrid = renamed.get(old.upgradeItemHrid) || old.upgradeItemHrid;
    return { ...action, ...old };
}

/**
 * The recipes the character can do whose profit changed sign, both sides at today's prices.
 * @param {Object} net - From `netChanges`
 * @param {Object} io
 * @param {Object} io.clientData - The game's current data
 * @param {string[]} io.fields - The action fields compared
 * @param {Map<string, number>} io.skills - Skill hrid to level
 * @param {string[]} io.types - Action types that are recipes
 * @param {(recipe: Object) => Promise<number|null>} io.profitPerHour - Null when unpriced
 * @param {() => Promise<void>} [io.breathe] - Awaited between recipes, to let the page draw
 * @returns {Promise<{flipped: Array<{name: string, before: number, after: number}>, unpriced: string[], same: number}>}
 */
export async function recipeFlips(net, { clientData, fields, skills, types, profitPerHour, breathe }) {
    const out = { flipped: [], unpriced: [], same: 0 };
    for (const [hrid, { before, after }] of net.changed.actions) {
        const action = clientData.actionDetailMap?.[hrid];
        if (!action || !types.includes(action.type) || !action.outputItems?.length) continue;
        const need = action.levelRequirement;
        if (need && !(skills.get(need.skillHrid) >= need.level)) continue;
        const old = keptRecipe(action, before, fields, net.renamed);
        // The profit code passes over an item it does not know, which would make the old recipe look cheaper
        const parts = ['inputItems', 'outputItems', ...DROP_TABLES].flatMap((field) => hridsOf(old[field]));
        if (old.upgradeItemHrid) parts.push(old.upgradeItemHrid);
        const known = parts.every((item) => clientData.itemDetailMap?.[item]) && old.outputItems?.length;
        await breathe?.();
        const was = known ? await profitPerHour(old) : null;
        // Built the same way, so that nothing the copy leaves out can tell the two sides apart
        const is = await profitPerHour(keptRecipe(action, after, fields, net.renamed));
        if (was === null || is === null) out.unpriced.push(net.name(hrid));
        else if (was > 0 !== is > 0) out.flipped.push({ name: net.name(hrid), before: was, after: is });
        else out.same++;
    }
    out.flipped.sort((a, b) => Math.abs(b.after - b.before) - Math.abs(a.after - a.before));
    return out;
}

/**
 * The lines of plans to recheck. Loadouts with the same reason share one: a tool is in most of a player's loadouts,
 * and a line for each buried the rest.
 * @param {Array<{what: string, why: string}>} recheck
 * @returns {string[]}
 */
export function recheckLines(recheck) {
    const KIND = 'Loadout: ';
    const sharing = new Map();
    for (const { what, why } of recheck) {
        if (what.startsWith(KIND)) sharing.set(why, [...(sharing.get(why) || []), what.slice(KIND.length)]);
    }
    const lines = recheck.map(({ what, why }) => {
        const names = what.startsWith(KIND) ? sharing.get(why) : [];
        if (names.length < 2) return `${what}: ${why}`;
        return `${names.length} loadouts: ${why} (${names.join(', ')})`;
    });
    return [...new Set(lines)];
}
