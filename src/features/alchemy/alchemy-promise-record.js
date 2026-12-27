/**
 * What an alchemy session was promised, against what it got: the pure half, with no market or game imports, so the
 * session store, the reload merge and the import can use it.
 *
 * ## Shape (one optional field on the existing session record)
 *
 * ```
 * session.promise = {
 *     at, mode, buyMode,          // when, and the pricing mode (setting) and buy side it was priced under
 *     rate,                       // success chance the forecast used
 *     inputPrice, inputUnits,     // per item, and items used up per attempt (net of expected self-returns)
 *     inputBook,                  // what this history itself would have charged per item at that moment
 *     catalystHrid, catalystPrice, catalystUnits,
 *     coinFee,                    // per attempt
 *     outputs: { [hrid]: { price, net, per, chance } },   // listing price, after tax, items and chance per attempt
 *     attemptsPerHour, panelPerHour, bonusPerHour, teaPerHour,   // the last three only when all of it was priced
 *     noTax, estimated,           // only when true
 *     averaged,                   // only on a row joined for reading, from parts with different start prices
 *     held: { [hrid]: count },    // outputs already owned at the start; absent when it could not be read
 *     drift: { mode, rate },      // set later, when the pricing mode or the success chance moved during the run
 * }
 * session.promise = { at, none: 'unpriced' | 'enhanced' | 'unavailable', items: [hrid], held }   // no figure, and why
 * ```
 *
 * No field at all means the session began on a build that saved none; nothing is ever filled in later from newer
 * prices. The figures are written once. Only the `drift` flags are added afterwards, and they only ever turn on.
 *
 * Teas and the essence and crate bonus drops are in the alchemy panel's hourly figure and in no session record, so
 * the forecast compared here leaves them out on both sides and keeps them beside it.
 */

const COIN_ITEM_HRID = '/items/coin';

/** An output at most this likely per success is listed by name on the luck line */
const RARE_CHANCE = 0.05;

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isAmount = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

const REQUIRED = ['rate', 'inputPrice', 'inputUnits', 'inputBook', 'catalystPrice', 'catalystUnits', 'coinFee'];

/**
 * The forecast on a session, when it holds a usable one.
 * @param {Object|null} session
 * @returns {Object|null} The promise with figures; null when there is none, only a reason, or it is malformed
 */
export function readPromise(session) {
    const promise = session?.promise;
    if (!isObject(promise) || promise.none || !isObject(promise.outputs)) return null;
    if (!REQUIRED.every((field) => isAmount(promise[field]))) return null;
    for (const output of Object.values(promise.outputs)) {
        if (!isObject(output) || !['price', 'net', 'per', 'chance'].every((field) => isAmount(output[field]))) {
            return null;
        }
    }
    return promise;
}

/**
 * Coins one attempt was expected to make.
 * @param {Object} promise - From {@link readPromise}
 * @returns {number}
 */
export function promisedPerAttempt(promise) {
    let revenue = 0;
    for (const output of Object.values(promise.outputs)) revenue += output.per * output.net;
    return (
        revenue -
        promise.inputUnits * promise.inputPrice -
        promise.catalystUnits * promise.catalystPrice -
        promise.coinFee
    );
}

/**
 * The catalyst was changed during the run: the trackers drop the predicted rate then, on older builds too.
 * A row joined from several parts loses its rate for other reasons, and says so in its own promise.
 * @param {Object} session
 * @returns {boolean}
 */
function catalystChanged(session) {
    if (session.mergedFrom) return false;
    return !(session.predictedRate > 0);
}

/**
 * The promise of the row two parts of one run make together (see `alchemy-session-merge.js`; never stored).
 *
 * Amounts per attempt are averaged by attempts and prices by the amounts they apply to, so the total promised stays
 * exactly the two parts' own. When either part has no figure the row has none, rather than one describing half of it.
 *
 * @param {Object} a - The row so far, before its counters are summed
 * @param {Object} b - The part joining it
 * @returns {Object|undefined} The promise to put on the row; undefined when neither part had one
 */
export function combinePromises(a, b) {
    if (!a?.promise && !b?.promise) return undefined;
    const at = a.promise?.at ?? b.promise?.at;
    const first = readPromise(a);
    const second = readPromise(b);
    // Stock counted at a start is a fact of its own, and stays when the figures do not
    const held = a.promise?.held ?? b.promise?.held;
    const without = (none) => ({ at, none, items: [], ...(held ? { held } : {}) });
    if (!first || !second) return without('part');
    if (
        catalystChanged(a) ||
        catalystChanged(b) ||
        (first.catalystHrid ?? null) !== (second.catalystHrid ?? null) ||
        Boolean(first.noTax) !== Boolean(second.noTax)
    ) {
        return without('mixed');
    }

    const attemptsA = num(a.totalAttempts);
    const attemptsB = num(b.totalAttempts);
    const share = attemptsA + attemptsB > 0 ? attemptsA / (attemptsA + attemptsB) : 1;
    const mean = (x, y) => x * share + y * (1 - share);
    // A price averaged by the amount it was charged on, so amount times price stays the sum of the parts
    const priceMean = (x, xUnits, y, yUnits) => {
        const units = mean(xUnits, yUnits);
        return units > 0 ? mean(x * xUnits, y * yUnits) / units : x;
    };

    const outputs = {};
    for (const hrid of new Set([...Object.keys(first.outputs), ...Object.keys(second.outputs)])) {
        const x = first.outputs[hrid] ?? { ...second.outputs[hrid], per: 0, chance: 0 };
        const y = second.outputs[hrid] ?? { ...first.outputs[hrid], per: 0, chance: 0 };
        outputs[hrid] = {
            price: priceMean(x.price, x.per, y.price, y.per),
            net: priceMean(x.net, x.per, y.net, y.per),
            per: mean(x.per, y.per),
            chance: mean(x.chance, y.chance),
        };
    }

    const combined = {
        ...first,
        rate: mean(first.rate, second.rate),
        inputUnits: mean(first.inputUnits, second.inputUnits),
        inputPrice: priceMean(first.inputPrice, first.inputUnits, second.inputPrice, second.inputUnits),
        inputBook: priceMean(first.inputBook, first.inputUnits, second.inputBook, second.inputUnits),
        catalystUnits: mean(first.catalystUnits, second.catalystUnits),
        catalystPrice: priceMean(first.catalystPrice, first.catalystUnits, second.catalystPrice, second.catalystUnits),
        coinFee: mean(first.coinFee, second.coinFee),
        outputs,
    };
    // Hourly figures are weighted by the hours each part was to take, not by its attempts: 100 attempts at 100 an
    // hour and 100 at 200 an hour are 1.5 hours, so 133 an hour together
    const hoursA = first.attemptsPerHour > 0 ? attemptsA / first.attemptsPerHour : NaN;
    const hoursB = second.attemptsPerHour > 0 ? attemptsB / second.attemptsPerHour : NaN;
    const hours = hoursA + hoursB;
    for (const field of ['attemptsPerHour', 'panelPerHour', 'bonusPerHour', 'teaPerHour']) {
        if (hours > 0 && Number.isFinite(first[field]) && Number.isFinite(second[field])) {
            combined[field] = (first[field] * hoursA + second[field] * hoursB) / hours;
        } else delete combined[field];
    }
    if (held) combined.held = held;
    if (second.estimated) combined.estimated = true;
    const samePrices =
        ['inputPrice', 'inputBook', 'catalystPrice'].every((field) => first[field] === second[field]) &&
        Object.entries(outputs).every(
            ([hrid]) =>
                (first.outputs[hrid] ?? second.outputs[hrid]).price ===
                (second.outputs[hrid] ?? first.outputs[hrid]).price
        );
    if (second.averaged || !samePrices) combined.averaged = true;
    const drift = { ...first.drift, ...second.drift };
    if (first.mode !== second.mode || first.buyMode !== second.buyMode) drift.mode = true;
    if (Object.keys(drift).length > 0) combined.drift = drift;
    return combined;
}

/**
 * Split the gap between what a session was promised and what it got.
 *
 * Each part is worked out on its own, never as "the rest":
 * - luck: the items, catalysts and inputs that really moved, less the expected ones, at the START prices
 * - prices: what really moved, at the price it was recorded at, less the START price
 * - other: differences in how the two sides count (tax, an input costed by another rule), each with its reason
 *
 * @param {Object} session
 * @param {Object} detail - The viewer's `computeSessionProfit` result; its `profit` is what was got
 * @param {Object} rules - How the history values an output, so the parts meet its total
 * @param {(price: number) => number} rules.unitAfterTax - One listed unit after tax, floored as the game does
 * @param {(value: number) => number} rules.valueAfterTax - A total or a synthetic value after tax
 * @param {(total: number, count: number) => number} rules.totalAfterTax - A recorded total after tax
 * @param {(hrid: string) => {valuePerUnit: number}|null} rules.shopValue - A shop conversion's value
 * @returns {Object|null} Null when the session holds no promise at all or nothing has run yet. Else `state`:
 *   `none` (`reason`, `items`: no figure was made), `incomplete` (`promised`, `missing`: part of what it got has no
 *   price), `unsplit` (`promised`, `got`, `other`, `reasons`) or `split` (all of it)
 */
export function splitSession(session, detail, rules) {
    if (!isObject(session?.promise) || !detail) return null;
    const attempts = num(session.totalAttempts);
    if (!(attempts > 0)) return null;
    const promise = readPromise(session);
    if (!promise) {
        const { none, items } = session.promise;
        return { state: 'none', reason: none || 'unavailable', items: Array.isArray(items) ? items : [] };
    }

    const perAttempt = promisedPerAttempt(promise);
    const promised = attempts * perAttempt;
    const base = { attempts, perAttempt, promised, promise };

    const missing = [];
    if (detail.revenueUnpriced) missing.push('output');
    if (detail.inputUnpriced) missing.push('input');
    if (detail.catalystUnpriced || detail.catalystUnrecorded || detail.catalystEstimated) missing.push('catalyst');
    if (session.unreliable || session.repair) missing.push('counts');
    if (missing.length > 0 || !Number.isFinite(detail.profit)) return { ...base, state: 'incomplete', missing };

    const got = detail.profit;
    const used = Object.entries(session.catalystsUsed || {}).filter(([, count]) => num(count) > 0);
    if (catalystChanged(session) || used.some(([hrid]) => hrid !== promise.catalystHrid)) {
        return { ...base, state: 'unsplit', got, other: got - promised, reasons: ['catalyst'] };
    }

    let luck = 0;
    let prices = 0;
    const others = { tax: 0, inputRule: 0, coinFee: 0, unlisted: 0, rounding: 0 };

    // What came out, output by output; a coinify session keeps its coins in a counter of its own
    const results = Object.entries(session.results || {})
        .filter(([, result]) => !result?.isSelfReturn)
        .map(([hrid, result]) => ({ hrid, count: num(result?.count), total: num(result?.totalValue), result }));
    if (session.totalCoinsEarned !== undefined) {
        results.push({ hrid: COIN_ITEM_HRID, count: num(session.totalCoinsEarned) });
    }
    const seen = new Set();
    let shopValued = false;
    for (const { hrid, count, total, result } of results) {
        seen.add(hrid);
        let value;
        let gross;
        let unit;
        const forecast = promise.outputs[hrid];
        const start = forecast?.price ?? 0;
        if (hrid === COIN_ITEM_HRID) {
            value = gross = count;
            unit = start;
        } else {
            const shop = result.unpriced || !(total > 0) ? rules.shopValue(hrid) : null;
            if (shop) shopValued = true;
            gross = rules.valueAfterTax(shop ? shop.valuePerUnit * count : total);
            value = shop ? gross : rules.totalAfterTax(total, count);
            // A start price averaged over joined parts is no listing price to floor
            unit = shop || !Number.isInteger(start) ? rules.valueAfterTax(start) : rules.unitAfterTax(start);
        }
        if (!forecast) {
            others.unlisted += value;
            continue;
        }
        const startGross = hrid === COIN_ITEM_HRID ? start : rules.valueAfterTax(start);
        luck += (count - attempts * forecast.per) * forecast.net;
        prices += gross - count * startGross;
        // Only a forecast made without the tax can differ by it; a joined row's averaged prices differ by rounding
        others[promise.noTax ? 'tax' : 'rounding'] += count * (unit - forecast.net);
        others.rounding += value - gross - count * (unit - startGross);
    }
    for (const [hrid, forecast] of Object.entries(promise.outputs)) {
        if (!seen.has(hrid)) luck -= attempts * forecast.per * forecast.net;
    }

    const consumed = num(detail.netConsumed);
    luck -= (consumed - attempts * promise.inputUnits) * promise.inputPrice;
    prices -= num(detail.inputCost) - consumed * promise.inputBook;
    others.inputRule -= consumed * (promise.inputBook - promise.inputPrice);

    const catalysts = used.reduce((sum, [, count]) => sum + num(count), 0);
    luck -= (catalysts - attempts * promise.catalystUnits) * promise.catalystPrice;
    prices -= num(detail.catalystCost) - catalysts * promise.catalystPrice;

    others.coinFee -= num(detail.coinCost) - attempts * promise.coinFee;

    let other = Object.values(others).reduce((sum, part) => sum + part, 0);
    // Rounding noise of the arithmetic itself, or a rule here that no longer matches the viewer's: never hidden
    const unmatched = got - promised - luck - prices - other;
    other += unmatched;
    const visible = Math.max(1, Math.abs(promised) * 1e-4);
    const reasons = Object.entries({ ...others, unmatched })
        .filter(([, part]) => Math.abs(part) >= visible)
        .map(([reason]) => reason);

    const drift = isObject(promise.drift) ? promise.drift : {};
    const modeMoved = Boolean(
        drift.mode || (detail.inputSavedMode && promise.buyMode && detail.inputSavedMode !== promise.buyMode)
    );
    const rare = Object.entries(promise.outputs)
        .filter(([, output]) => promise.rate > 0 && output.chance / promise.rate <= RARE_CHANCE)
        .map(([hrid, output]) => ({
            hrid,
            expected: attempts * output.chance,
            count: output.per > 0 ? (num(session.results?.[hrid]?.count) * output.chance) / output.per : 0,
        }));

    return {
        ...base,
        state: 'split',
        got,
        luck,
        prices,
        other,
        reasons,
        unmatched,
        successes: num(session.totalSuccesses),
        expectedSuccesses: attempts * promise.rate,
        rare,
        rateMoved: Boolean(drift.rate),
        modeMoved,
        atTodaysPrice: Boolean(detail.inputAtTodaysPrice || detail.catalystAtTodaysPrice || shopValued),
        estimated: Boolean(promise.estimated),
        averaged: Boolean(promise.averaged),
    };
}

/**
 * The split over many sessions, for the line under a history's totals.
 * @param {Array<Object>} sessions
 * @param {(session: Object) => Object|null} splitOf - {@link splitSession} for one session
 * @returns {{sessions: number, promised: number, got: number, luck: number, prices: number, other: number,
 *   unsplit: number, about: number, rateMoved: number, modeMoved: number, averaged: number, before: number, withheld: number}} `before`: no promise was saved with them;
 *   `withheld`: one was, but it or what they got has a missing price
 */
export function sumSplits(sessions, splitOf) {
    const total = {
        sessions: 0,
        promised: 0,
        got: 0,
        luck: 0,
        prices: 0,
        other: 0,
        unsplit: 0,
        about: 0,
        rateMoved: 0,
        modeMoved: 0,
        averaged: 0,
        before: 0,
        withheld: 0,
    };
    for (const session of sessions) {
        const split = splitOf(session);
        if (!split) {
            if (session.promise) total.withheld += 1;
            else total.before += 1;
        } else if (split.state === 'none' || split.state === 'incomplete') {
            total.withheld += 1;
        } else {
            total.sessions += 1;
            total.promised += split.promised;
            total.got += split.got;
            total.luck += split.luck ?? 0;
            total.prices += split.prices ?? 0;
            total.other += split.other;
            if (split.state === 'unsplit') total.unsplit += 1;
            if (split.rateMoved) total.rateMoved += 1;
            if (split.modeMoved) total.modeMoved += 1;
            if (split.averaged) total.averaged += 1;
            if (split.atTodaysPrice) total.about += 1;
        }
    }
    return total;
}

export default { readPromise, promisedPerAttempt, combinePromises, splitSession, sumSplits };
