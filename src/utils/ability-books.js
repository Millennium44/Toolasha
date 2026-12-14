/**
 * Ability books
 *
 * How many books an ability level costs, and which level is the cheapest to buy.
 *
 * ## The book that teaches the ability
 *
 * An ability you have never learned is level 0, and the first book does not
 * grant experience towards level 1 — it teaches the ability. So a plan from
 * level 0 is one book more than the experience arithmetic says, and a
 * calculation that misses it is short by exactly one book every time, which is
 * the kind of error that only shows up when you are one book short.
 *
 * ## Cheapest is not fewest
 *
 * The ability closest to its next level is rarely the cheapest one to level:
 * books differ in experience granted and by orders of magnitude in price. So the
 * question worth answering is not "which is nearest" but "which costs least",
 * and that needs the market.
 *
 * The maths was already in `features/abilities/ability-book-calculator.js`, tied
 * to whichever book the Item Dictionary happened to be showing. It is here so
 * the panel and the dictionary cannot disagree about the same number.
 *
 * The model is BRead's, from MWI Combat Suite by Frotty (MIT) — see
 * `third-party/mwi-combat-suite/` and `docs/THIRD-PARTY-LICENSES.md`. The code is
 * Toolasha's own.
 */

/** Where an ability's book lives — the game keeps the two under matching names */
export function bookItemFor(abilityHrid) {
    return String(abilityHrid || '').replace('/abilities/', '/items/');
}

/**
 * Books needed to take an ability to a target level.
 *
 * @param {Object} input - What it needs
 * @param {number} input.level - Current ability level; 0 means never learned
 * @param {number} input.experience - Current ability experience
 * @param {number} input.targetLevel - Level being aimed at
 * @param {number} input.perBookExperience - Experience one book grants
 * @param {number[]} input.table - The game's cumulative `levelExperienceTable`
 * @param {number} [input.heldBooks] - Books of this ability already in the bag: each one is a book not to buy
 * @returns {number|null} Books still to buy, or null when it cannot be worked out
 */
export function booksToLevel({ level, experience, targetLevel, perBookExperience, table, heldBooks = 0 }) {
    const goal = table?.[targetLevel];
    if (goal === undefined || !(perBookExperience > 0)) return null;

    const owed = goal - (Number(experience) || 0);
    // Books in the bag are read, not bought: they come off what is still to buy
    const held = Math.max(0, Math.floor(Number(heldBooks) || 0));
    // Already past it is nothing to buy, not a negative order
    if (owed <= 0) return Math.max(0, (level === 0 ? 1 : 0) - held);

    // The first book teaches the ability rather than levelling it
    return Math.max(0, Math.ceil(owed / perBookExperience) + (level === 0 ? 1 : 0) - held);
}

/**
 * Experience still owed to a level.
 *
 * @param {number[]} table - The game's cumulative `levelExperienceTable`
 * @param {number} targetLevel - Level being aimed at
 * @param {number} experience - Current ability experience
 * @returns {number|null} Nothing when the table does not go that far
 */
export function experienceOwed(table, targetLevel, experience) {
    const goal = table?.[targetLevel];
    if (goal === undefined) return null;
    // Past it is nothing left to earn, not a negative amount of experience
    return Math.max(0, goal - (Number(experience) || 0));
}

/**
 * One ability's plan: what the next level costs, and a chosen target.
 *
 * @param {Object} input - What it needs
 * @param {Object} input.ability - `{abilityHrid, level, experience}`
 * @param {number} input.perBookExperience - Experience one book grants
 * @param {number} input.bookPrice - What one book costs
 * @param {number[]} input.table - The game's cumulative experience table
 * @param {number} [input.targetLevel] - A level beyond the next one
 * @param {number} [input.heldBooks] - Books of this ability in the bag, already counted off the books to buy
 * @returns {Object|null} The plan, or null without a book to buy
 */
export function abilityPlan({ ability, perBookExperience, bookPrice, table, targetLevel, heldBooks = 0 }) {
    if (!ability?.abilityHrid || !(perBookExperience > 0)) return null;

    const level = Number(ability.level) || 0;
    const experience = Number(ability.experience) || 0;
    const price = Number(bookPrice) || 0;

    const held = Math.max(0, Math.floor(Number(heldBooks) || 0));
    const next = booksToLevel({ level, experience, targetLevel: level + 1, perBookExperience, table, heldBooks: held });
    const target = targetLevel && targetLevel > level ? targetLevel : null;
    const toTarget = target
        ? booksToLevel({ level, experience, targetLevel: target, perBookExperience, table, heldBooks: held })
        : null;

    return {
        abilityHrid: ability.abilityHrid,
        itemHrid: bookItemFor(ability.abilityHrid),
        level,
        experience,
        perBookExperience,
        bookPrice: price,
        // In the bag, and already off the book counts below
        heldBooks: held,
        // Experience rather than books, because a rate is measured in experience
        // and a time to a level cannot be got from a book count
        experienceToNext: experienceOwed(table, level + 1, experience),
        experienceToTarget: target === null ? null : experienceOwed(table, target, experience),
        booksToNext: next,
        // Nothing rather than zero when the book has no price: an ability whose
        // book is unpriced is not free to level, it is unknown
        // Zero books is free whether or not the book has a price
        costToNext: next === null ? null : next === 0 ? 0 : !price ? null : next * price,
        targetLevel: target,
        // The level asked for, kept when the ability is already at or past it (targetLevel is null
        // then), so a total aimed at one level can tell "already there" from "no target set"
        aimedLevel: targetLevel > 0 ? targetLevel : null,
        booksToTarget: toTarget,
        costToTarget: toTarget === null ? null : toTarget === 0 ? 0 : !price ? null : toTarget * price,
    };
}

/**
 * The ability whose next level costs least.
 *
 * Plans with no price are not candidates — an unpriced book is unknown rather
 * than free, and treating it as zero would make it win every time. A plan whose
 * books are all in the bag really is free (`costToNext` 0), and wins.
 *
 * @param {Array<Object>} plans - From `abilityPlan`
 * @returns {Object|null}
 */
export function cheapestNextLevel(plans) {
    let best = null;
    for (const plan of plans || []) {
        if (!plan || !Number.isFinite(plan.costToNext) || plan.costToNext < 0) continue;
        if (!best || plan.costToNext < best.costToNext) best = plan;
    }
    return best;
}

/**
 * What a whole set of plans would cost, each aimed where it is aimed.
 *
 * A total over a set where some abilities have a target and some do not cannot
 * come from one field: `costToTarget` is null on the ones with no target, and
 * `costToNext` ignores the targets that were set. It has to be per plan.
 *
 * @param {Array<Object>} plans - From `abilityPlan`
 * @returns {{books: number, cost: number, unpriced: number}}
 */
export function aimedTotals(plans) {
    return planTotals(
        (plans || []).map((plan) =>
            !plan
                ? plan
                : plan.targetLevel !== null
                  ? { ...plan, booksToNext: plan.booksToTarget, costToNext: plan.costToTarget }
                  : // Aimed at a level it has already reached: nothing to buy, not its next level
                    plan.aimedLevel > 0 && plan.level >= plan.aimedLevel
                    ? { ...plan, booksToNext: 0, costToNext: 0 }
                    : plan
        )
    );
}

/**
 * What a whole set of plans would cost.
 *
 * @param {Array<Object>} plans - From `abilityPlan`
 * @param {string} [field] - `costToNext` or `costToTarget`
 * @returns {{books: number, cost: number, unpriced: number}} `unpriced` is how
 *   many abilities the total could not include, which is the difference between
 *   a total and a lower bound presented as one. An ability with nothing to buy
 *   (at the level cap, or aimed past it) is neither priced nor unpriced
 */
export function planTotals(plans, field = 'costToNext') {
    const booksField = field === 'costToTarget' ? 'booksToTarget' : 'booksToNext';
    let books = 0;
    let cost = 0;
    let unpriced = 0;

    for (const plan of plans || []) {
        if (!plan) continue;
        books += plan[booksField] || 0;
        // No book count means nothing to buy: an ability at the cap, or aimed past it. That is not a missing
        // price, and counting it as one reports a total as a lower bound when it is complete
        if (plan[booksField] === null) continue;
        if (plan[field] === null) unpriced++;
        else cost += plan[field];
    }
    return { books, cost, unpriced };
}
