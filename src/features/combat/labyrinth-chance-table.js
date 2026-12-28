/**
 * A clear chance and attempt time for every monster and skill at every room level, for one setup.
 *
 * A fight chance takes a simulation, so only a few levels of each monster are asked for and the rest are joined on the
 * probit scale, where the recorded curves are close to straight. A 0% or 100% sample is taken as
 * {@link CHANCE_CLAMP} from the end, so far from the crossing a joined chance can read a few points inside it. A skilling chance is closed form and is asked for at
 * every level. The probes are injected: nothing here knows how a chance is worked out.
 */

/** Chances at or under this are 0 and at or over one minus this are 1; it is also where probit stops */
export const CHANCE_CLAMP = 0.0005;

/** Widest gap between fight samples where the chance is between the two edges below */
const COARSE_STEP = 10;
const EDGE_HIGH = 0.95;
const EDGE_LOW = 0.05;

/** Widest gap left where a fight's chance crosses `focusChance` */
const FOCUS_STEP = 2;

/** Neighboring fight samples further apart than this in chance are narrowed, down to adjacent levels */
const STEEP_DROP = 0.5;

/** Levels of one subject that may fail before the subject is given up */
const MAX_FAILURES = 3;

/** Standard normal cumulative distribution (Abramowitz and Stegun 26.2.17) */
function normalCdf(z) {
    const t = 1 / (1 + 0.2316419 * Math.abs(z));
    const density = 0.3989422804014327 * Math.exp((-z * z) / 2);
    const tail =
        density * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return z > 0 ? 1 - tail : tail;
}

/** Inverse of {@link normalCdf} for a chance already inside the clamp */
function probit(p) {
    let low = -8;
    let high = 8;
    for (let k = 0; k < 60; k++) {
        const mid = (low + high) / 2;
        if (normalCdf(mid) < p) low = mid;
        else high = mid;
    }
    return (low + high) / 2;
}

const Z_CLAMP = probit(1 - CHANCE_CLAMP);

const toZ = (chance) => {
    if (chance <= CHANCE_CLAMP) return -Z_CLAMP;
    if (chance >= 1 - CHANCE_CLAMP) return Z_CLAMP;
    return probit(chance);
};

const toChance = (z) => {
    if (z >= Z_CLAMP - 1e-9) return 1;
    if (z <= -Z_CLAMP + 1e-9) return 0;
    return normalCdf(z);
};

/**
 * The samples by level with chance never rising: runs that rise (simulation noise) are pooled to their mean on the
 * probit scale.
 * @param {Map<number, {chance: number, seconds: number}>} samples
 * @returns {Array<{level: number, z: number, p: number, seconds: number}>}
 */
function smooth(samples) {
    const points = [...samples]
        .sort((a, b) => a[0] - b[0])
        .map(([level, s]) => ({ level, z: toZ(s.chance), seconds: s.seconds }));
    const blocks = [];
    for (const point of points) {
        blocks.push({ sum: point.z, count: 1 });
        while (blocks.length > 1) {
            const last = blocks[blocks.length - 1];
            const before = blocks[blocks.length - 2];
            if (before.sum / before.count >= last.sum / last.count) break;
            before.sum += last.sum;
            before.count += last.count;
            blocks.pop();
        }
    }
    let i = 0;
    for (const block of blocks) {
        for (let k = 0; k < block.count; k++) {
            points[i].z = block.sum / block.count;
            points[i].p = toChance(points[i].z);
            i++;
        }
    }
    return points;
}

/** Whether a probe answered with a usable chance and time; a failed sim answers 0% and endless seconds */
const usable = (result) =>
    Boolean(result) &&
    !result.failed &&
    Number.isFinite(result.chance) &&
    result.chance >= 0 &&
    result.chance <= 1 &&
    Number.isFinite(result.seconds) &&
    result.seconds >= 0;

/** The unsampled, unfailed level strictly between two others that is nearest their middle */
function levelBetween(low, high, record) {
    const mid = Math.floor((low + high) / 2);
    for (let step = 0; step < high - low; step++) {
        for (const level of [mid + step, mid - step]) {
            if (level > low && level < high && !record.samples.has(level) && !record.failures.has(level)) return level;
        }
    }
    return null;
}

/**
 * Sample one monster: both ends, then the transition every {@link COARSE_STEP} levels, then the crossing of
 * `focusChance` to {@link FOCUS_STEP}. Neighbors more than {@link STEEP_DROP} apart are narrowed too, so a curve is
 * accepted as a step only when no level between its 100% and its 0% exists.
 *
 * @returns {Promise<void>}
 */
async function sampleFight(record, probe, minLevel, maxLevel, focus) {
    for (const end of [minLevel, maxLevel]) await probe(end);

    /** Bisect the first pair of neighboring samples that asks for it, until none does */
    const refine = async (wants) => {
        for (;;) {
            if (record.abandoned()) return;
            const points = smooth(record.samples);
            let level = null;
            for (let i = 1; i < points.length && level === null; i++) {
                const [a, b] = [points[i - 1], points[i]];
                if (wants(a, b)) level = levelBetween(a.level, b.level, record);
            }
            if (level === null) return;
            if (!(await probe(level))) return;
        }
    };

    await refine((a, b) => b.level - a.level > COARSE_STEP && a.p > EDGE_LOW && b.p < EDGE_HIGH);
    if (focus !== null) {
        const crosses = (a, b) => a.p >= focus && b.p < focus;
        await refine((a, b) => b.level - a.level > FOCUS_STEP && crosses(a, b));
        // A further sample either side of the crossing, where the curve's shape decides depth
        const points = smooth(record.samples);
        const at = points.findIndex((point, i) => i > 0 && crosses(points[i - 1], point));
        if (at > 0) {
            for (const level of [points[at - 1].level - FOCUS_STEP, points[at].level + FOCUS_STEP]) {
                const wanted = level > minLevel && level < maxLevel;
                if (wanted && !record.samples.has(level) && !record.failures.has(level)) await probe(level);
            }
        }
    }
    await refine((a, b) => b.level - a.level > 1 && a.p - b.p > STEEP_DROP);
}

/** Whether any sample showed a chance that is neither 0% nor 100% */
const sawBetween = (samples) => [...samples.values()].some((s) => Math.abs(toZ(s.chance)) < Z_CLAMP);

/** Where a subject's chance falls under `focus` inside the sampled levels */
function crossingOf(points, focus) {
    if (focus === null || !points.length) return null;
    if (points[0].p < focus) return { side: 'below-range' };
    const at = points.findIndex((point) => point.p < focus);
    if (at < 0) return { side: 'above-range' };
    return { side: 'inside', from: points[at - 1].level, to: points[at].level };
}

/** The value at a level from a finished subject's samples */
function read(subject, level) {
    const { points, failed, estimated } = subject;
    if (!points.length || !(level >= points[0].level && level <= points[points.length - 1].level)) return null;
    let i = 0;
    while (points[i].level < level) i++;
    if (points[i].level === level) return { chance: points[i].p, seconds: points[i].seconds, estimated };
    const [a, b] = [points[i - 1], points[i]];
    if (failed.some((f) => f > a.level && f < b.level)) return null;
    const share = (level - a.level) / (b.level - a.level);
    return {
        chance: toChance(a.z + (b.z - a.z) * share),
        seconds: a.seconds + (b.seconds - a.seconds) * share,
        estimated,
    };
}

/**
 * Ask the probes for a setup's chances and build the table.
 *
 * A probe returns (or resolves to) `{ chance, seconds }`: the chance of clearing the room, 0 to 1, and the seconds of
 * one attempt, won or lost (not the expected seconds to a clear, which is endless at 0%). A throw, null,
 * `failed: true` or a non-finite figure is a failed probe, never a 0% room. A failed level is not asked again; its
 * neighbors are, so that only it is left unknown. Three failed levels give the whole subject up.
 *
 * @param {Object} options
 * @param {(monsterHrid: string, level: number) => Object} options.probeFight
 * @param {(skillHrid: string, level: number) => Object} options.probeSkill
 * @param {string[]} [options.monsters]
 * @param {string[]} [options.skills]
 * @param {number} options.maxLevel - Highest room level to sample
 * @param {number} [options.minLevel] - Lowest room level to sample; floor 1 starts at 20
 * @param {number} [options.focusChance] - The chance under which the player gives a room up, between 0 and 1: fights
 *   are sampled most densely where they cross it
 * @param {(progress: {done: number, total: number, probes: number}) => void} [options.onProgress] - Per subject
 * @param {() => boolean} [options.shouldStop] - Asked before every probe; a subject not finished by then is unknown
 * @returns {Promise<{
 *   at: (kind: 'combat'|'skilling', subject: string, level: number) =>
 *     ({chance: number, seconds: number, estimated: boolean}|null),
 *   info: (kind: 'combat'|'skilling', subject: string) => (Object|null),
 *   probes: {total: number, fight: number, skill: number, failed: number},
 *   stopped: boolean
 * }>} `at` is null outside the sampled levels, across a failed level, and for a subject that was not finished or was
 *   given up. `estimated` marks a subject that was never seen between 0% and 100%. `info` gives a finished or given-up
 *   subject's `probes`, `failed` levels, `givenUp`, `estimated` and `crossing` of `focusChance`
 *   (`{side: 'inside', from, to}`, `'below-range'` or `'above-range'`; null without a focus)
 */
export async function buildChanceTable({
    probeFight,
    probeSkill,
    monsters = [],
    skills = [],
    maxLevel,
    minLevel = 20,
    focusChance,
    onProgress,
    shouldStop,
}) {
    const focus = focusChance > 0 && focusChance < 1 ? focusChance : null;
    const probes = { total: 0, fight: 0, skill: 0, failed: 0 };
    const subjects = new Map();
    const validRange = Number.isInteger(minLevel) && Number.isInteger(maxLevel) && maxLevel >= minLevel;
    const work = validRange
        ? [
              ...[...new Set(monsters)].map((subject) => ({
                  kind: 'combat',
                  subject,
                  ask: probeFight,
                  count: 'fight',
              })),
              ...[...new Set(skills)].map((subject) => ({
                  kind: 'skilling',
                  subject,
                  ask: probeSkill,
                  count: 'skill',
              })),
          ]
        : [];
    const run = { stopped: false };
    let done = 0;

    for (const { kind, subject, ask, count } of work) {
        let spent = 0;
        const record = {
            samples: new Map(),
            failures: new Set(),
            abandoned: () => run.stopped || record.failures.size >= MAX_FAILURES,
        };
        /** Ask for one level; false when nothing more should be asked of this subject */
        const probe = async (level) => {
            if (record.abandoned() || record.samples.has(level) || record.failures.has(level)) {
                return !record.abandoned();
            }
            if (shouldStop?.()) {
                run.stopped = true;
                return false;
            }
            probes.total++;
            probes[count]++;
            spent++;
            let result = null;
            try {
                result = await ask(subject, level);
            } catch (error) {
                console.error('[LabyrinthChanceTable] Probe failed:', subject, level, error);
            }
            if (usable(result)) {
                record.samples.set(level, { chance: result.chance, seconds: result.seconds });
                return true;
            }
            probes.failed++;
            record.failures.add(level);
            // Ask either side, so the unknown stretch is this level and not the gap between two coarse samples
            for (const near of [level - 1, level + 1]) {
                if (near >= minLevel && near <= maxLevel) await probe(near);
            }
            return !record.abandoned();
        };

        if (kind === 'combat') {
            await sampleFight(record, probe, minLevel, maxLevel, focus);
        } else {
            for (let level = minLevel; level <= maxLevel && !record.abandoned(); level++) await probe(level);
        }
        if (run.stopped) break;

        const givenUp = record.failures.size >= MAX_FAILURES;
        const points = givenUp ? [] : smooth(record.samples);
        const estimated = !sawBetween(record.samples);
        subjects.set(`${kind}:${subject}`, {
            points,
            failed: [...record.failures].sort((a, b) => a - b),
            estimated,
            givenUp,
            probes: spent,
            crossing: crossingOf(points, focus),
        });
        onProgress?.({ done: ++done, total: work.length, probes: probes.total });
    }

    return {
        at(kind, subject, level) {
            const found = subjects.get(`${kind}:${subject}`);
            return found ? read(found, level) : null;
        },
        info(kind, subject) {
            const found = subjects.get(`${kind}:${subject}`);
            if (!found) return null;
            const { probes: spent, failed, givenUp, estimated, crossing } = found;
            return { probes: spent, failed: [...failed], givenUp, estimated, crossing };
        },
        probes,
        stopped: run.stopped,
    };
}
