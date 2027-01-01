/** Read-only shared-route experiment. It cannot change the advisor's ranking. */
import {
    chooseCraftAcquisition,
    countedCost,
    priceAcquisitionRoute,
    selectAcquisitionRoute,
} from '../../utils/acquisition-route.js';
import { craftAcquisitionRoutes, lowerCopyRoutes } from '../../utils/acquisition-craft.js';

/** Routes a row may be priced by, in the order a tie is settled */
export const ADVISOR_ROUTES = ['buy', 'craft', 'mirror', 'enhance'];

/**
 * One alternative of a route: the cheapest its shopping can be counted for, else the cheapest.
 * @param {Array<Object>} options - Priced alternatives, some marked `ambiguous` or `unshoppable`
 * @returns {{pick: Object|null, over: Array<Object>}} `over` holds the marked ones that would have been cheaper
 */
export function pickAlternative(options) {
    const marked = (option) => Boolean(option.ambiguous || option.unshoppable);
    const clear = chooseCraftAcquisition(options.filter((option) => !marked(option)));
    // An unshoppable one is the pick only when there is no other, even one whose real cost is not known
    const shoppable = options.filter((option) => !option.unshoppable);
    const pick = Number.isFinite(clear?.real) ? clear : chooseCraftAcquisition(shoppable.length ? shoppable : options);
    const over = options.filter(
        (option) =>
            option !== pick &&
            marked(option) &&
            Number.isFinite(option.real) &&
            // Half a coin: a tie kept by the held copy's hair is not "cheaper"
            countedCost(option) < (pick ? (countedCost(pick) ?? Infinity) : Infinity) - 0.5
    );
    return { pick, over };
}

/**
 * Compare the existing quote with shared Buy/Craft/Mirror accounting, and with a lower
 * copy of the item enhanced the rest of the way (`enhance`). Unsupported
 * contexts return a reason, never a plausible quote borrowed from local stock.
 * The caller supplies a candidate-scoped inventory snapshot and all services.
 * @param {Object} context - target, copies, sellIds, preference and unsupported reason
 * @param {Object} services - Explicit buy/craft/enhance/Mirror services
 * @returns {Object} Diagnostic comparison; no live state or stored result is changed
 */
export function compareAdvisorAcquisition(context, services) {
    if (context.unsupported) return { status: 'unsupported', reason: context.unsupported };
    const { target, preference = 'auto' } = context;
    const rows = [priceAcquisitionRoute({ id: 'buy', gross: services.buy(target.itemHrid, target.level) }, context)];
    const { pick: craft, over: craftOver } = pickAlternative(craftAcquisitionRoutes(context, services));
    if (craft) rows.push(craft);
    const mirror = services.mirror?.(context);
    if (mirror) rows.push(priceAcquisitionRoute({ ...mirror, id: 'mirror' }, context));
    const { pick: lower, over: lowerOver } = pickAlternative(lowerCopyRoutes(context, services));
    if (lower) rows.push(lower);
    const { chosen } = selectAcquisitionRoute(rows, { preference, eligible: ADVISOR_ROUTES });
    return {
        status: chosen ? 'priced' : 'unknown',
        route: chosen?.id || null,
        cash: chosen?.cash ?? null,
        real: chosen?.real ?? null,
        preference,
        routes: rows,
        // Cheaper alternatives whose shopping is ambiguous or not supported: named to the player, never chosen
        passedOver: [...craftOver, ...lowerOver],
        notes: [
            ...(context.notes || []),
            ...(chosen?.warnings || []),
            ...(chosen?.eligibility?.status === 'unknown' ? ['Craft availability is unknown.'] : []),
        ],
    };
}
