/**
 * Queue Time Left overlay row
 *
 * How long before this character runs out of things to do.
 *
 * The queue monitor already answers this question, but only about the
 * characters you are *not* playing — its whole design is a snapshot taken as a
 * character is switched away from, because that is the only moment their skills
 * and equipment are still live. The character in front of you has no snapshot
 * and needs none: everything the estimate wants is loaded right now.
 *
 * So this is the same arithmetic against live data rather than against a stored
 * reading, and it is deliberately its own function rather than a call into
 * `queue-snapshot.js`. That module's copy runs once, inside a
 * `character_switching` handler, over a character who is halfway out of the
 * door; this one runs on the overlay's tick and has to be cheap and reentrant.
 * They agree on the formula — remaining count over the efficiency multiplier,
 * times the action's time — and `utils/efficiency.js` owns the multiplier so
 * the agreement is not two hand-written copies of it.
 *
 * ## Why there is nothing to open
 *
 * `onOpen` is a promise that a panel behind the tile answers the same question
 * in more detail, and the queue monitor's panel does not: it lists other
 * characters and has no view of this one. A tile that opened it would be a tile
 * that answers a double-click with somebody else's queue, which is worse than a
 * tile that does not respond at all.
 */

import dataManager from '../../core/data-manager.js';
import { registerRow } from '../../utils/overlay-rows.js';
import { row, blank, shortDuration, ROW_COLORS } from '../../utils/overlay-format.js';
import { calculateActionStats } from '../../utils/action-calculator.js';
import { alchemyLevelRequirement } from '../../utils/alchemy-level.js';
import { calculateEfficiencyMultiplier } from '../../utils/efficiency.js';
import { compareActionQueueOrder, runningAction } from '../../utils/combat-actions.js';
import { resolveLoadoutContext } from '../../utils/action-context.js';
import { actionTimeDisplay } from '../../utils/bundle-bridge.js';

/**
 * Whether a queued action is a fight, whose count is battles rather than timed actions.
 * @param {Object} action - The queued action
 * @param {Object} details - Its action details
 * @returns {boolean}
 */
function isFight(action, details) {
    return details?.type === '/action_types/combat' || String(action?.actionHrid || '').includes('/combat/');
}

/**
 * What is left of the current character's action queue.
 *
 * An infinite action is reported rather than counted: it never empties, so a
 * total that silently skipped it would say "12m" about a queue that will still
 * be running tomorrow. Everything queued *behind* an infinite action is still
 * included in the queue size, but contributes no duration: the figure is the
 * time to reach the first infinite action.
 *
 * Rows are timed by the action bar's own walk when the actions bundle is present (see `actionTimeDisplay`): a
 * counted row is cut at the materials held, an unlimited row is bounded by them rather than treated as endless,
 * and each row spends its materials (and credits its outputs) before the next is costed. Only an unlimited row
 * with nothing to bound it is infinite. Without the bundle the plain count arithmetic below applies.
 *
 * A counted action this cannot time is not charged as zero: a counted fight is a number of
 * battles, not of timed actions (the action bar prices one from the last simulation or calls it
 * unknown), and an action with no details or stats has no rate at all. Either sets `unknown`, so
 * the figure is a lower bound and a queue made only of them has no figure.
 *
 * @returns {{seconds: number, finite: number, queued: number, infinite: boolean, unknown: boolean}|null}
 *   Null when the game has not loaded enough to say anything
 */
export function queueTimeLeft() {
    const actions = dataManager.getCurrentActions?.();
    const skills = dataManager.getSkills?.();
    const itemDetailMap = dataManager.getInitClientData?.()?.itemDetailMap;
    if (!actions || !skills || !itemDetailMap) return null;

    const equipment = dataManager.getEquipment?.();
    let seconds = 0;
    let finite = 0;
    let queued = 0;
    let infinite = false;
    let unknown = false;

    // The queue array is insertion order, not execution order — a repeating action
    // requeued to the front after completing a cycle keeps a *higher* ordinal, so the
    // action actually running is the lowest-ordinal unfinished one, not actions[0] or the
    // first non-done entry a `for…of` happens to reach. Needed here only to know which
    // single finite action, if any, has already burned part of its current unit.
    const current = runningAction(actions);

    // The action bar's own walk (a running ledger of what the bag holds, spent row by row), so a row stops at
    // the materials held, an unlimited row is bounded by them, and two rows sharing a material or one fed by an
    // earlier row's output are costed against what is left. Null when the actions bundle is absent: the plain
    // count arithmetic below is the fallback.
    const engine = actionTimeDisplay();
    const ledger = engine ? engine.buildInventoryLookup(dataManager.getInventory?.()) : null;

    for (const action of [...actions].sort(compareActionQueueOrder)) {
        if (action?.isDone) continue;
        queued += 1;

        // Later rows cannot start while the first unbounded action is running.
        // Keep their queue count, but do not charge their time before that boundary.
        if (infinite) continue;

        const details = dataManager.getActionDetails?.(action.actionHrid);

        if (ledger) {
            if (!action.hasMaxCount && (!details || isFight(action, details))) {
                infinite = true;
                continue;
            }
            if (!details || isFight(action, details)) {
                unknown = true;
                continue;
            }
            const timing = engine.calculateSingleQueueActionTime(action, details, ledger, {
                limitCountedByMaterials: true,
            });
            // Spent before the next row is costed, as the bar does, whether or not this row ends the walk
            engine.deductQueueActionMaterials(ledger, details, action, timing);
            if (timing.isTrulyInfinite) {
                infinite = true;
                continue;
            }
            const asked = Math.max(0, (action.maxCount || 0) - (action.currentCount || 0));
            // A counted row the engine could not time answers an empty zero with no limit named
            if (action.hasMaxCount && asked > 0 && !timing.count && !timing.limitType && !timing.totalTime) {
                unknown = true;
                continue;
            }
            seconds += timing.actionTimeSeconds;
            finite += 1;
            continue;
        }

        if (!action.hasMaxCount) {
            infinite = true;
            continue;
        }

        if (!details || isFight(action, details)) {
            unknown = true;
            continue;
        }

        // The row runs on the gear and drinks of the loadout it was queued under, as the action bar's
        // own queue total times it; a row with no loadout id keeps worn gear and the per-skill drinks
        const rowContext =
            typeof action.characterLoadoutID === 'number'
                ? resolveLoadoutContext(details.type, action.characterLoadoutID, { running: action === current })
                : null;
        const stats = calculateActionStats(details, {
            skills,
            equipment: rowContext?.equipment ?? equipment,
            itemDetailMap,
            actionHrid: action.actionHrid,
            includeCommunityBuff: true,
            actionContext: rowContext,
            levelRequirementOverride: alchemyLevelRequirement(details, action, itemDetailMap),
        });
        if (!stats) {
            unknown = true;
            continue;
        }

        const remaining = Math.max(0, (action.maxCount || 0) - (action.currentCount || 0));
        // Whole actions only — a character cannot run 6.4 actions to finish the
        // last few items, they run 7 and the queue takes the full 7th action's
        // time. `queue-snapshot.js` rounds up for exactly this reason; skipping
        // it here quietly undercounts every action whose efficiency does not
        // divide the remaining count evenly.
        const effectiveRate = calculateEfficiencyMultiplier(stats.totalEfficiency);
        let actionSeconds = Math.ceil(remaining / effectiveRate) * stats.actionTime;

        // The running action's current unit is already partway done; charging it in full
        // overestimates the tile by up to one whole action's duration for as long as that
        // unit is in progress. Scoped to (id, currentCount) so a queued action — which has
        // no boundary recorded for it — is never affected.
        if (action === current) {
            const elapsed = dataManager.getElapsedSecondsInCurrentUnit(
                action.id,
                action.currentCount,
                stats.actionTime
            );
            actionSeconds = Math.max(0, actionSeconds - elapsed);
        }

        seconds += actionSeconds;
        finite += 1;
    }

    return { seconds, finite, queued, infinite, unknown };
}

registerRow({
    key: 'queueTimeLeft',
    name: 'Queue Time Left',
    empty: 'Nothing queued',
    // Off by default: it is only news for a player who queues finite batches,
    // and for everyone else it is a permanent ∞
    defaultVisible: false,
    defaultSize: { width: 180, height: 30 },
    render: (container) => {
        const left = queueTimeLeft();
        if (!left || !left.queued) return blank(container);

        // An infinite action with nothing costed in front of it has no duration
        // to give, and a zero would read as "about to stop"; the same goes for
        // counted work that could not be timed at all
        const untimed = left.unknown && left.finite === 0;
        const unbounded = left.infinite && left.finite === 0 && !left.unknown;

        row(container, [
            // Named rather than given a glyph: the overlay has no symbol that
            // means "queue", and a borrowed one would collide with a tile that
            // owns it
            { text: 'Queue', color: ROW_COLORS.dim, ellipsis: true },
            {
                text: untimed ? '?' : unbounded ? '∞' : `${left.unknown ? '≥ ' : ''}${shortDuration(left.seconds)}`,
                color: untimed || unbounded ? ROW_COLORS.dim : ROW_COLORS.accent,
                bold: true,
                push: true,
            },
        ]);

        container.title =
            (untimed
                ? 'The queued work has no time estimate (a counted fight, or an action that could not be costed).'
                : unbounded
                  ? 'The action running now has no count, so the queue never empties.'
                  : `About ${shortDuration(left.seconds)} until ${left.infinite ? 'the action with no count starts' : 'the queue empties'}, ` +
                    `across ${left.finite} counted action${left.finite === 1 ? '' : 's'}.`) +
            (left.unknown && !untimed ? '\nSome queued work has no time estimate, so this is a lower bound.' : '') +
            (left.infinite && left.finite > 0
                ? '\nAn action with no count is queued, so this is time until that.'
                : '') +
            '\nOther characters are in the queue monitor panel.';
    },
});
