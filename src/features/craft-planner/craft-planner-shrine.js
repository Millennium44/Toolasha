/**
 * Guild shrine targets: what a buff's levels cost and what pays for it. No prices, no UI, no storage.
 *
 * Levels and credits are the player's own: each member buys their own buff levels with credits and tokens from their
 * own bag; the guild's shrine building only caps how high. A credit is got by exchanging items (or tokens) in whole
 * exchanges, so a bill is rounded up to the next one and what is left over pays for the targets below.
 */

import dataManager from '../../core/data-manager.js';
import { shrinePlanner } from '../../utils/bundle-bridge.js';
import { maxGuildShrineLevel } from '../../utils/game-maximums.js';
import { defaultTokenRate, exchangesFromClientData, isGuildTokenHrid } from '../guild/guild-token-value.js';

/** The pick that pays a credit color with guild tokens */
export const TOKEN_PICK = 'tokens';

const titled = (hrid) => {
    const tail = String(hrid || '')
        .split('/')
        .pop();
    return tail.charAt(0).toUpperCase() + tail.slice(1);
};

/** `Tempo (skilling)` */
export const shrineName = (buff) => `${titled(buff?.shrineHrid)} (${buff?.isCombat ? 'combat' : 'skilling'})`;

/** `/items/purple_guild_credit` → `Purple` */
export const creditColor = (creditHrid) => titled(creditHrid).replace(/_guild_credit$/, '');

export const shrineCap = (gameData, buff) =>
    Math.min(Math.max(0, ...Object.keys(buff?.levelCosts || {}).map(Number)), maxGuildShrineLevel(gameData));

export const guildTokenHrid = (gameData) => Object.keys(gameData.itemDetailMap).find(isGuildTokenHrid) || null;

/**
 * Whether the character has a guild and, for a buff, the level they have bought. The level is null until the game has
 * sent the buff levels: an unsent map says nothing, and 0 would bill every level again. It is the level the shrine
 * planner shows, which counts a buy the stored map has not caught up with. `built` is the level the guild has built
 * a shrine to, null while no shrine's level has arrived (0 may only mean nothing has said).
 * @returns {{guild: 'ok'|'none'|'unloaded', level: (buffHrid: string) => number|null,
 *   built: (shrineHrid: string) => number|null}}
 */
export function readShrineState() {
    const guild = dataManager.characterData?.guild;
    let status = 'ok';
    if (guild === undefined) status = 'unloaded';
    else if (guild === null || Object.keys(guild).length === 0) status = 'none';
    return {
        guild: status,
        level: (buffHrid) => {
            if (!dataManager.isGuildBuffMapKnown()) return null;
            return shrinePlanner()?.level?.(buffHrid) ?? dataManager.getCharacterGuildBuffLevel(buffHrid);
        },
        built: (shrineHrid) => {
            const buffs = Object.values(dataManager.getInitClientData()?.guildBuffDetailMap || {});
            const known = buffs.some((buff) => dataManager.getGuildBuildingLevel(buff.shrineHrid) > 0);
            return known ? dataManager.getGuildBuildingLevel(shrineHrid) : null;
        },
    };
}

/**
 * The tokens and credits a buff's levels cost.
 * @returns {{tokens: number, credits: Map<string, number>}|{missing: number}} `missing`: a level with no costs
 */
export function shrineCosts(buff, from, to) {
    let tokens = 0;
    const credits = new Map();
    for (let level = from + 1; level <= to; level++) {
        const cost = buff.levelCosts?.[String(level)];
        if (!cost) return { missing: level };
        tokens += cost.guildTokenCost || 0;
        for (const { itemHrid, count } of cost.creditCosts || []) {
            credits.set(itemHrid, (credits.get(itemHrid) || 0) + count);
        }
    }
    return { tokens, credits };
}

/** @returns {{itemCount: number, creditCount: number}|null} One exchange of what was picked, for one credit color */
function exchangeFor(gameData, creditHrid, pick) {
    if (pick === TOKEN_PICK) {
        const rate =
            exchangesFromClientData(gameData).find(
                (entry) => entry.creditItemHrid === creditHrid && entry.creditsPerToken > 0
            ) || defaultTokenRate(creditHrid);
        if (!(rate?.tokensPerExchange > 0) || !(rate.creditsPerExchange > 0)) return null;
        return { itemCount: rate.tokensPerExchange, creditCount: rate.creditsPerExchange };
    }
    const found = gameData.itemDetailMap[pick]?.guildCreditConversions?.find(
        (entry) => entry.creditItemHrid === creditHrid
    );
    return found?.itemCount > 0 && found.creditCount > 0 ? found : null;
}

/**
 * How much of a pick pays for some credits, in whole exchanges.
 * @returns {{itemHrid: string, units: number, gained: number}|null} Null when the pick does not convert into it
 */
export function payWith(gameData, creditHrid, pick, owed) {
    const exchange = exchangeFor(gameData, creditHrid, pick);
    const itemHrid = pick === TOKEN_PICK ? guildTokenHrid(gameData) : pick;
    if (!exchange || !itemHrid) return null;
    const exchanges = Math.ceil(owed / exchange.creditCount);
    return { itemHrid, units: exchanges * exchange.itemCount, gained: exchanges * exchange.creditCount };
}

/** The items that convert into a credit color (tokens are offered apart) */
export function convertingItems(gameData, creditHrid) {
    return Object.keys(gameData.itemDetailMap).filter(
        (itemHrid) => !isGuildTokenHrid(itemHrid) && exchangeFor(gameData, creditHrid, itemHrid)
    );
}

/**
 * What a shrine target asks of the bag.
 * @param {Object} target - `{buffHrid, targetLevel, pays}`
 * @param {Object} state - `gameData`, and `shrine()` as {@link readShrineState}
 * @param {Object} shared - What the targets above leave: `planned` (buff → level asked for), `spare` (credits left over
 *   from their exchanges) and `draw(creditHrid, units)`, which takes held credits and answers how many it got
 * @returns {Object} `{reason}`, or `{roots, done, shrine: {colors, built}}` where a color with no `item` is unpaid
 *   and `built` is the guild's level of the shrine when the target is above it, else null
 */
export function resolveShrine(target, state, { planned, spare, draw }) {
    const { gameData } = state;
    const buff = gameData.guildBuffDetailMap?.[target.buffHrid];
    if (!buff) return { reason: 'This shrine is not in the game data' };
    const shrine = state.shrine();
    if (shrine.guild === 'none') return { reason: 'You are not in a guild' };
    const current = shrine.guild === 'ok' ? shrine.level(target.buffHrid) : null;
    if (current === null) return { reason: 'Guild data not loaded. Open your guild in the game' };

    const from = Math.max(current, planned.get(target.buffHrid) || 0);
    const to = Math.min(target.targetLevel, shrineCap(gameData, buff));
    planned.set(target.buffHrid, Math.max(from, to));
    const costs = shrineCosts(buff, from, to);
    if (costs.missing) return { reason: `No costs for shrine level ${costs.missing}` };

    const roots = new Map();
    const ask = (itemHrid, units) => units > 0 && roots.set(itemHrid, (roots.get(itemHrid) || 0) + units);
    ask(guildTokenHrid(gameData), costs.tokens);
    const colors = [];
    for (const [creditHrid, needed] of costs.credits) {
        const leftover = Math.min(spare.get(creditHrid) || 0, needed);
        spare.set(creditHrid, (spare.get(creditHrid) || 0) - leftover);
        const owed = needed - leftover - draw(creditHrid, needed - leftover);
        if (owed <= 0) continue;
        const pick = target.pays?.[creditHrid];
        const paid = pick ? payWith(gameData, creditHrid, pick, owed) : null;
        if (paid) {
            ask(paid.itemHrid, paid.units);
            spare.set(creditHrid, (spare.get(creditHrid) || 0) + paid.gained - owed);
        }
        colors.push({ creditHrid, owed, pick: pick || null, item: paid?.itemHrid || null });
    }
    const done = current >= target.targetLevel;
    const level = shrine.built?.(buff.shrineHrid) ?? null;
    const built = !done && level !== null && level < target.targetLevel ? level : null;
    return { roots: [...roots], done, shrine: { colors, built } };
}
