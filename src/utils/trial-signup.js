/**
 * This character's trial sign-up, read off its `guildCharacterMap` row (the guild XP tracker's member meta).
 */

/**
 * What a member is signed up for in the cycle the guild is in.
 *
 * A row keeps the last cycle's trials until it is signed up again, so a row stamped for an earlier cycle is a
 * sign-up for nothing. "Cannot tell" is null and is not the same thing: no row, no cycle, a row with no stamp
 * (the tracker keeps a member whose row a message did not carry that way; a never-signed row is stamped 1970),
 * or a row stamped later than the cycle held (the guild's own record has not caught up).
 *
 * @param {Object|null|undefined} meta - The tracker's member meta
 * @param {string|null|undefined} weekStartAt - The guild's `currentWeekStartAt`
 * @returns {{combat: boolean, skilling: boolean, combatLoadoutId: number, skillingLoadoutId: number}|null}
 */
export function trialSignup(meta, weekStartAt) {
    const week = Date.parse(weekStartAt ?? '');
    if (!meta || !Number.isFinite(week)) return null;
    const stamped = Date.parse(meta.signupWeekStartAt ?? '');
    if (!Number.isFinite(stamped) || stamped > week) return null;
    const current = stamped === week;
    const combat = current && Boolean(meta.signedUpCombatTrialHrid);
    const skilling = current && Boolean(meta.signedUpSkillingTrialHrid);
    return {
        combat,
        skilling,
        combatLoadoutId: combat ? meta.signedUpCombatLoadoutID || 0 : 0,
        skillingLoadoutId: skilling ? meta.signedUpSkillingLoadoutID || 0 : 0,
    };
}
