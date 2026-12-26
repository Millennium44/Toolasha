/**
 * Uptime / cadence harness
 *
 * The stat check and blind sim pin the sim's *stats* and *effect production*.
 * They cannot see the last failure mode: **timing** — how often the monster
 * casts, and how long its buffs stay up. That is what a "monster deals more
 * damage than predicted" gap (the Salamander +13%) comes down to once the stats
 * and the buff magnitudes are confirmed right.
 *
 * This decomposes the monster's *incoming* damage the same way the replay
 * decomposes the player's outgoing damage — but per ability, and from two
 * sources put side by side:
 *
 *   - **Real**, from a tick capture: an incoming attack is the *player's*
 *     `dmgCounter` rising (immune to regen, and exact even when the health
 *     snapshot lags the swing); the monster's attack counter names which swing it
 *     pays off, labelled by the ability the monster was preparing before it, and
 *     the player's health drop that tick is the damage. A counter rise with no
 *     swing waiting is a damage-over-time tick. (See `damage-attribution.js` — the
 *     same counter-based attribution, pointed at the monster→player direction.)
 *   - **Sim**, from `SimResult.attacks[monster][player]`, which already records a
 *     per-ability damage histogram — no sim instrumentation needed.
 *
 * The comparison is deliberately **unit-free** — share of casts, share of
 * damage, and mean damage per cast — so it needs no alignment of real vs sim
 * total combat time (which the two don't share). The signal:
 *
 *   - a **cast-share** gap on an ability → cadence / cooldown / cast-condition;
 *   - a **damage-share** or **mean-damage** gap on an amplified ability → the
 *     buff that amplifies it is up a different fraction of the fight (uptime),
 *     or its magnitude is off (which the blind sim would have already caught).
 *
 * The 3 Hz tick feed occasionally merges two hits into one health delta, so
 * treat per-cast means as slightly coarsened; cast *counts* come from the
 * attack counter and stay exact.
 *
 * The same decomposition runs in the other direction too: the PLAYER's swings
 * (`pMap.atkCounter`, labelled by `abilityHrid`/`isAutoAtk` the same way) paid
 * off by the MONSTER's `dmgCounter` rises, verifying the sim's model of the
 * player's rotation and per-cast damage. The extraction is one
 * direction-parameterized core; {@link extractMonsterAttacks} and
 * {@link extractPlayerAttacks} pick the roles.
 */

/** The pseudo-ability both sides file damage-over-time under (see its note further down) */
const DOT_ABILITY = 'damageOverTime';
/** The sim's name for the player's counter-attack after parrying a swing */
const PARRY_ABILITY = 'parry';
const AUTO_ABILITY = 'autoAttack';
/**
 * Boss damage no swing, bleed or parry accounts for. The sim has no such row,
 * so it is shown but never compared and never counted in the share totals.
 */
export const UNATTRIBUTED_ABILITY = 'unattributed';
/**
 * Reflected damage the sim records (thorns, retaliation). The wire gives no way
 * to tell a reflect tick from other damage, so these rows are shown but never
 * graded and left out of the share totals — the same way `unattributed` is on
 * the real side — keeping both sides' denominators to damage that can be read.
 */
const REFLECT_ABILITIES = new Set(['physicalThorns', 'elementalThorns', 'retaliation']);
/** A bleed ticks three times, three seconds apart (the sim's DOT_TICK_INTERVAL) */
const BLEED_TICKS = 3;
const BLEED_INTERVAL_MS = 3000;
/** The capture stamps ticks when the client saw them, so allow for a late one */
const BLEED_TOLERANCE_MS = 400;
/** How long an unanswered monster swing stays evidence of a parry */
const PARRY_WINDOW_MS = 700;

/**
 * Extract one side's outgoing attacks (the other side's incoming damage) from a
 * tick-capture tick list.
 *
 * ## Attempts, not one long fight
 *
 * A capture spans retries. The authoritative boundary between them is the
 * `new_battle` message the capture keeps whole — battle ids are reused (a whole
 * session of retries all arrive as battle 1), so the id can never segment, and
 * the old counter-reset heuristic could not either: `new_battle` carries no
 * compact monster map, which used to wipe the very baselines the reset would
 * have been detected against. A whole capture of retries then read as ONE
 * fight, the leading partial included, and every share and sample count on it.
 *
 * Each `new_battle` now opens a fresh attempt AND seeds the baselines from its
 * full unit snapshots (attack and damage counters, health, what each side is
 * preparing) — so the first compact tick is measured against the fight's true
 * start rather than becoming an unmeasured baseline that silently swallowed
 * the opening hit. Ticks before the first `new_battle` are a fight already in
 * progress when recording began: kept as a partial attempt, excluded from the
 * aggregate, never passed off as a complete fight. Counter resets remain as
 * the boundary of last resort for old captures that carry no start messages.
 *
 * @param {Array<Object>} ticks - Capture ticks (`battle_updated` and
 *   `new_battle`), as recorded
 * @param {Object} opts - `{monsterIndex='0', playerIndex='0', nonDamaging,
 *   playerAttacks=false}`: `nonDamaging` is a Set of the ATTACKER's ability
 *   hrids that deal no damage (buffs, heals, debuffs) — counted as casts but
 *   never credited damage; `playerAttacks` picks the direction — false reads
 *   the monster's swings paid off by the player's dmgCounter, true the
 *   player's swings paid off by the monster's. Outgoing only: `dotAbilities`
 *   is a Map of the player's DoT-applying abilities to `{ratio, ticks}` (a Set
 *   of hrids reads as plain 3-tick bleeds),
 *   and `monsterNonDamaging` a Set of the monster's non-damaging ability hrids
 *   (they cannot be parried, so they are not evidence of a parry)
 * @returns {{durationMs: number, fights: number, partialFights: number,
 *   captureStartedMidFight: boolean, attempts: Array<Object>, byAbility: Object}}
 *   `byAbility[ability] = {casts, hits, misses, damage, samples: number[]}`,
 *   aggregated over complete attempts only; `attempts[n]` carries per-attempt
 *   `{complete, outcome, startAt, endAt, byAbility}`
 */
function extractAttacks(ticks, opts) {
    const mi = opts.monsterIndex ?? '0';
    const pi = opts.playerIndex ?? '0';
    // Which side swings and which side's damage counter pays the swings off.
    const playerAttacks = opts.playerAttacks === true;
    // Ability hrids that deal no damage — the attacker's self-buffs, heals and
    // debuffs (a monster's Toughness or guardian aura; the player's Rejuvenate
    // or an aura). They still take a turn, so they count as casts, but they land
    // no hit: queueing one would let the next real swing's damage pay off the
    // buff's slot, crediting damage to an ability that cannot deal any. Empty
    // set = label everything as it comes.
    const nonDamaging = opts.nonDamaging instanceof Set ? opts.nonDamaging : new Set();

    // The defender's compact entry (the side taking the damage), per tick.
    const defenderOf = (tick) => (playerAttacks ? tick?.payload?.mMap?.[mi] : tick?.payload?.pMap?.[pi]);

    // Prefer the defender's damage counter. A resolved attack is `dmgCounter`
    // **rising** — which, unlike a health drop, is immune to regen, survives
    // the health snapshot lagging the swing (the counter is exact even when the
    // HP number that tick is stale), and states a miss (`dmgCounter` up, health
    // flat) as plainly as a hit. The attacker's own `atkCounter` names the
    // swing but its damage lands a tick or two later for a cast ability, so the
    // swings queue up and each is paid off by the next resolution (FIFO). This is
    // the same signal the damage panel and calibration replay attribute from.
    // When the capture lacks the counter we fall back to health drops,
    // labelling by the ability prepared before.
    const hasDmgCounter = (ticks || []).some((t) => Number.isFinite(Number(defenderOf(t)?.dmgCounter)));

    // Only a capture that carries start messages can tell a fight-in-progress
    // from a fight it saw open. An old capture with none is read as before:
    // its leading segment counts as a whole fight, because calling every legacy
    // capture "all partial" would empty the aggregate it was recorded for.
    const hasStarts = (ticks || []).some((t) => t?.type === 'new_battle');

    let prevAtk;
    let prevLabel;
    let prevDefHP;
    let prevDefDmg;
    let firstAt;
    let lastAt;
    // Swings awaiting their resolution, oldest first — each holds the ability the
    // attacker was preparing when it swung, and when it swung.
    const pending = [];
    // The player's DoT-applying abilities, each with the share of the hit one bleed
    // tick takes (damageOverTimeRatio / ticks) and its tick count. A Set (no
    // game data) means a plain 3-tick, third-per-tick bleed. With none equipped,
    // no damage is ever read as a bleed.
    const dotCandidates = [];
    if (opts.dotAbilities instanceof Map) {
        for (const [name, d] of opts.dotAbilities) {
            const ticks = Math.max(1, Math.round(Number(d?.ticks) || BLEED_TICKS));
            const ratio = Number(d?.ratio) > 0 ? Number(d.ratio) : 1;
            dotCandidates.push({ name, frac: ratio / ticks, ticks });
        }
    } else if (opts.dotAbilities instanceof Set) {
        for (const name of opts.dotAbilities) dotCandidates.push({ name, frac: 1 / BLEED_TICKS, ticks: BLEED_TICKS });
    }
    const dotNames = new Set(dotCandidates.map((c) => c.name));
    const monsterNonDamaging = opts.monsterNonDamaging instanceof Set ? opts.monsterNonDamaging : new Set();

    // Outgoing direction only — the monster's damage taken from sources that
    // are not a queued swing of the player's. Resolved hits seen recently (a
    // bleed's possible source), bleed chains in flight, and the parried swings
    // the monster's counters and the player's dmgCounter imply.
    let hitLog = [];
    let chains = [];
    let prevMonAtk;
    // What the monster was preparing on the previous tick — the ability the swing
    // that completes now belongs to (the same timing `prevLabel` reads).
    let prevMonLabel;
    let prevPlayerDmg;
    let parryBalance = 0;
    let parryBalanceAt = 0;
    // Whether the swing behind the parry credit was an ordinary one (the sim files
    // its counter under autoAttack) or an ability (under parry)
    let parryWasAbility = false;

    const resetBaselines = () => {
        prevAtk = undefined;
        prevLabel = undefined;
        prevDefHP = undefined;
        prevDefDmg = undefined;
        pending.length = 0;
        hitLog = [];
        chains = [];
        prevMonAtk = undefined;
        prevMonLabel = undefined;
        prevPlayerDmg = undefined;
        parryBalance = 0;
    };

    // Whether the last start message named one monster, as every labyrinth room does
    let soloMonster = false;

    // The attempt being accumulated, and the ones already closed. The first
    // attempt is partial when ticks precede the first `new_battle` — a fight
    // already in progress when recording began.
    const attempts = [];
    let current = null;
    let byAbility = {};
    const rec = (ability) =>
        (byAbility[ability] = byAbility[ability] || { casts: 0, hits: 0, misses: 0, damage: 0, samples: [] });

    const closeAttempt = () => {
        if (!current) return;
        // The last health readings inside the attempt say how it ended; a
        // boundary reached with both sides standing stays unknown
        current.outcome = current.lastPHP === 0 ? 'loss' : current.lastMHP === 0 ? 'win' : 'unknown';
        current.byAbility = byAbility;
        attempts.push(current);
        current = null;
        byAbility = {};
    };

    const openAttempt = (complete, at) => {
        closeAttempt();
        current = { complete, startAt: at ?? null, endAt: at ?? null, lastPHP: null, lastMHP: null, sawAttack: false };
    };

    /** The unit at an index in a `new_battle` array-or-map payload. */
    const unitAt = (units, index) => {
        if (Array.isArray(units)) return units[Number(index)];
        return units ? units[index] : undefined;
    };

    /** Remove a row a relabel just emptied, so no all-zero row is reported. */
    const dropIfEmpty = (ability, r) => {
        if (!r.casts && !r.hits && !r.misses && byAbility[ability] === r) delete byAbility[ability];
    };

    /** One resolved tick on a tick-counted row: a hit with its damage, or a miss. */
    const fileTick = (r, per) => {
        if (per > 0) {
            r.hits += 1;
            r.damage += per;
            r.samples.push(per);
        } else {
            r.misses += 1;
        }
    };

    /**
     * Move a hit already filed under another label to the DoT-applying ability:
     * the game labels some maim casts as auto-attacks, and the bleed that follows
     * is what gives them away. Only done when one DoT ability alone fits the
     * bleed's size; abilities that cannot be told apart leave the hit where it was.
     */
    const relabelAsDotCast = (hit, name) => {
        if (!name || dotNames.has(hit.label)) return;
        const from = hit.rec;
        const to = rec(name);
        if (from.casts > 0) from.casts -= 1;
        from.hits = Math.max(0, from.hits - 1);
        from.damage -= hit.dmg;
        const at = from.samples.lastIndexOf(hit.dmg);
        if (at >= 0) from.samples.splice(at, 1);
        to.casts += 1;
        to.hits += 1;
        to.damage += hit.dmg;
        to.samples.push(hit.dmg);
        dropIfEmpty(hit.label, from);
        hit.label = name;
        hit.rec = to;
    };

    /**
     * File a damage tick on the monster that no queued player swing accounts
     * for. In order: a bleed tick (the chain of three 3 s apart, each a third
     * of the maim hit that started it), a parry counter-attack (the sim's own
     * `parry` row), else `unattributed` — kept apart so it is never compared.
     */
    const fileUnexplained = (per, at) => {
        if (dotCandidates.length && per > 0 && Number.isFinite(at)) {
            hitLog = hitLog.filter((h) => at - h.at <= BLEED_INTERVAL_MS + BLEED_TOLERANCE_MS);
            chains = chains.filter((c) => at - c.lastAt <= BLEED_INTERVAL_MS + BLEED_TOLERANCE_MS);
            const chain = chains.find(
                (c) =>
                    Math.abs(at - c.lastAt - BLEED_INTERVAL_MS) <= BLEED_TOLERANCE_MS &&
                    Math.abs(per - c.per) <= Math.max(2, 0.03 * c.per)
            );
            if (chain) {
                chain.lastAt = at;
                chain.n += 1;
                if (chain.n >= chain.ticks) chains.splice(chains.indexOf(chain), 1);
                fileTick(rec(DOT_ABILITY), per);
                return;
            }
            // A tick with parry evidence this tick is the counter, not the first tick
            // of a new bleed: only a chain already established by earlier ticks (above)
            // keeps precedence over it.
            const startsChain = parryBalance === 0;
            let source = null;
            let fits = [];
            for (const h of startsChain ? hitLog : []) {
                if (h.used || Math.abs(at - h.at - BLEED_INTERVAL_MS) > BLEED_TOLERANCE_MS) continue;
                // Only a hit the game could have mislabeled can be a bleed's source. One
                // filed under an explicitly named non-DoT ability (a Cleave) is never
                // rewritten, and a tick whose only timing match is such a hit stays
                // unattributed rather than being taken as a bleed on weak evidence.
                if (h.label !== AUTO_ABILITY && h.label !== UNATTRIBUTED_ABILITY && !dotNames.has(h.label)) continue;
                // A hit the game already named after a DoT ability is that ability's cast: only its own bleed
                // can follow it, whatever size the other equipped DoT abilities would make
                const matching = dotCandidates.filter(
                    (cand) =>
                        (!dotNames.has(h.label) || cand.name === h.label) &&
                        Math.abs(per - h.dmg * cand.frac) <= Math.max(3, 0.02 * h.dmg) * cand.frac
                );
                if (!matching.length) continue;
                const err = Math.abs(per - h.dmg * matching[0].frac);
                if (!source || err < source.err) {
                    source = { h, err };
                    fits = matching;
                }
            }
            if (source) {
                const hit = source.h;
                hit.used = true;
                // Relabel only when exactly one DoT ability's bleed fits this size
                const distinct = new Set(fits.map((f) => f.name));
                if (distinct.size === 1) relabelAsDotCast(hit, fits[0].name);
                chains.push({
                    per: per,
                    lastAt: at,
                    n: 1,
                    ticks: Math.max(...fits.map((f) => f.ticks)),
                });
                fileTick(rec(DOT_ABILITY), per);
                return;
            }
        }
        if (dotCandidates.length && parryBalance === 0 && per > 0 && Number.isFinite(at)) {
            // A bleed whose source hit was never seen (a gap in the capture, a
            // merged tick): its first tick is still unexplained, so the second
            // — the same damage exactly three seconds on — proves both.
            const first = hitLog.find(
                (h) =>
                    h.label === UNATTRIBUTED_ABILITY &&
                    !h.used &&
                    Math.abs(at - h.at - BLEED_INTERVAL_MS) <= BLEED_TOLERANCE_MS &&
                    Math.abs(per - h.dmg) <= Math.max(2, 0.03 * per)
            );
            if (first) {
                first.used = true;
                first.label = DOT_ABILITY;
                const from = first.rec;
                from.hits = Math.max(0, from.hits - 1);
                from.damage -= first.dmg;
                const idx = from.samples.lastIndexOf(first.dmg);
                if (idx >= 0) from.samples.splice(idx, 1);
                dropIfEmpty(UNATTRIBUTED_ABILITY, from);
                fileTick(rec(DOT_ABILITY), first.dmg);
                chains.push({
                    per: first.dmg,
                    lastAt: at,
                    n: 2,
                    ticks: Math.max(...dotCandidates.map((cand) => cand.ticks)),
                });
                fileTick(rec(DOT_ABILITY), per);
                return;
            }
        }
        if (parryBalance > 0) {
            parryBalance -= 1;
            // The sim files a parried ordinary swing's counter under autoAttack and
            // only a parried ability's under parry
            const r = rec(parryWasAbility ? PARRY_ABILITY : AUTO_ABILITY);
            r.casts += 1;
            fileTick(r, per);
            return;
        }
        // It may itself be a maim cast the game labeled as a buff, whose bleed
        // is about to prove it — so it stays a candidate source.
        const r = rec(UNATTRIBUTED_ABILITY);
        fileTick(r, per);
        if (dotCandidates.length && per > 0 && Number.isFinite(at)) {
            hitLog.push({ at, dmg: per, label: UNATTRIBUTED_ABILITY, rec: r });
        }
    };

    for (const tick of ticks || []) {
        // Loadout diagnostics share the capture but carry no combat delta. They
        // must not reset pending hits as though the monster disappeared, or
        // extend the measured battle timeline. Untyped legacy ticks still work.
        if (tick?.type && tick.type !== 'new_battle' && tick.type !== 'battle_updated') continue;
        const at = tick?.at;
        if (firstAt === undefined && Number.isFinite(at)) firstAt = at;
        if (Number.isFinite(at)) lastAt = at;

        if (tick?.type === 'new_battle') {
            // The authoritative attempt boundary. Open the fresh attempt and
            // seed every baseline from the full start snapshot, so the first
            // compact tick is measured against the true start instead of
            // becoming an unmeasured baseline (which cost the opening hit).
            openAttempt(true, at);
            resetBaselines();
            soloMonster = Object.keys(tick?.payload?.monsters || {}).length === 1;
            const startMonster = unitAt(tick?.payload?.monsters, mi);
            const startPlayer = unitAt(tick?.payload?.players, pi);
            const startAttacker = playerAttacks ? startPlayer : startMonster;
            const startDefender = playerAttacks ? startMonster : startPlayer;
            if (Number.isFinite(Number(startAttacker?.attackAttemptCounter))) {
                prevAtk = Number(startAttacker.attackAttemptCounter);
            }
            if (Number.isFinite(Number(startDefender?.damageSplatCounter))) {
                prevDefDmg = Number(startDefender.damageSplatCounter);
            }
            if (Number.isFinite(Number(startDefender?.currentHitpoints))) {
                prevDefHP = Number(startDefender.currentHitpoints);
            }
            if (Number.isFinite(Number(startPlayer?.currentHitpoints))) {
                current.lastPHP = Number(startPlayer.currentHitpoints);
            }
            if (Number.isFinite(Number(startMonster?.currentHitpoints))) {
                current.lastMHP = Number(startMonster.currentHitpoints);
            }
            if (playerAttacks) {
                if (startMonster?.preparingAbilityHrid) prevMonLabel = startMonster.preparingAbilityHrid;
                if (Number.isFinite(Number(startMonster?.attackAttemptCounter))) {
                    prevMonAtk = Number(startMonster.attackAttemptCounter);
                }
                if (Number.isFinite(Number(startPlayer?.damageSplatCounter))) {
                    prevPlayerDmg = Number(startPlayer.damageSplatCounter);
                }
            }
            if (startAttacker?.preparingAbilityHrid) prevLabel = startAttacker.preparingAbilityHrid;
            else if (startAttacker?.isPreparingAutoAttack) prevLabel = 'autoAttack';
            continue;
        }

        const monster = tick?.payload?.mMap?.[mi];
        const player = tick?.payload?.pMap?.[pi];
        // A tick names only the units that changed (`mMap: {}` while the player
        // alone acted), so a missing monster is unchanged and keeps every
        // baseline. It is gone once it has died, or in an old capture with no
        // start messages to say where the next fight begins: there the readings
        // around it are stale, so re-seed cleanly on the next spawn. A wave of
        // several is re-seeded too: the player's splats on such a tick belong to
        // the other monsters.
        if (!monster && (!soloMonster || current?.lastMHP === 0)) {
            resetBaselines();
            continue;
        }
        const attacker = playerAttacks ? player : monster;
        const defender = playerAttacks ? monster : player;

        // Compact ticks before any `new_battle` are a fight already in progress
        // when recording began — kept, flagged, and excluded from the aggregate.
        // (When the capture has no start messages at all, the legacy reading
        // holds and the leading segment is a whole fight.)
        if (!current) openAttempt(!hasStarts, at);
        if (Number.isFinite(at)) current.endAt = at;

        const atk = attacker ? Number(attacker.atkCounter) : NaN;
        const dhp = defender && Number.isFinite(Number(defender.cHP)) ? Number(defender.cHP) : null;
        const ddmg = defender && Number.isFinite(Number(defender.dmgCounter)) ? Number(defender.dmgCounter) : null;
        if (player && Number.isFinite(Number(player.cHP))) current.lastPHP = Number(player.cHP);
        if (Number.isFinite(Number(monster?.cHP))) current.lastMHP = Number(monster.cHP);

        // Respawn with no start message — the counter of last resort for old
        // captures. New attempt; drop the baselines so the reset is not read as
        // a burst of attacks.
        if (prevAtk !== undefined && Number.isFinite(atk) && atk < prevAtk) {
            openAttempt(true, at);
            resetBaselines();
        }

        if (hasDmgCounter) {
            // Incoming direction: a monster swing the player parries is never a
            // splat on the player, so nothing ever pays it off, and it would
            // sit at the head of the queue and take the label of the next hit
            // that lands. A monster has one swing in flight at a time, so when
            // it swings again every older swing has resolved or was parried.
            // A splat normally arrives on the tick of its own swing, so this
            // tick's splats belong to its new swings first; keep only as many
            // older ones as the splats left over still pay off, however late
            // they arrive. (The outgoing direction nets its parries in
            // `parryBalance` instead.)
            if (!playerAttacks && prevAtk !== undefined && Number.isFinite(atk) && atk > prevAtk) {
                const resolving =
                    prevDefDmg !== undefined && ddmg !== null && ddmg > prevDefDmg ? ddmg - prevDefDmg : 0;
                const fresh = nonDamaging.has(prevLabel || attacker.abilityHrid || 'autoAttack') ? 0 : atk - prevAtk;
                while (pending.length > Math.max(0, resolving - fresh)) pending.shift();
            }
            // The attacker's swings drive cast share, labelled by the ability it
            // was preparing before the swing (the hit was cast by what came
            // before it, not the next thing already being wound up).
            if (prevAtk !== undefined && Number.isFinite(atk) && atk > prevAtk) {
                const label = prevLabel || attacker.abilityHrid || 'autoAttack';
                const dealsDamage = !nonDamaging.has(label);
                for (let n = 0; n < atk - prevAtk; n++) {
                    rec(label).casts += 1;
                    // A buff/heal takes a turn but lands no hit, so it never
                    // joins the queue the next resolution pays off.
                    if (dealsDamage) pending.push({ label, at });
                }
                current.sawAttack = true;
            }
            // Parried swings of the monster's, for the outgoing direction: a
            // monster swing the player's dmgCounter never answers (a parry is
            // not a splat on the player) rings a counter-attack on the monster
            // in the same tick, with no player swing behind it. Net of the
            // player's splats so a splat landing a tick after its swing cancels
            // out, and aged out so a stray swing is never credited later.
            if (playerAttacks) {
                const monAtk = Number(monster?.atkCounter);
                const plDmg = player && Number.isFinite(Number(player.dmgCounter)) ? Number(player.dmgCounter) : NaN;
                if (Number.isFinite(at) && at - parryBalanceAt > PARRY_WINDOW_MS) parryBalance = 0;
                // A monster left out of the tick did not swing, but a splat of an earlier swing can still land
                const monSeen = !monster || Number.isFinite(monAtk);
                if (prevMonAtk !== undefined && monSeen && prevPlayerDmg !== undefined) {
                    let swings = monster ? Math.max(0, monAtk - prevMonAtk) : 0;
                    if (swings > 0 && prevMonLabel && monsterNonDamaging.has(prevMonLabel)) swings -= 1;
                    const splats = Number.isFinite(plDmg) ? Math.max(0, plDmg - prevPlayerDmg) : 0;
                    parryBalance = Math.max(0, parryBalance + swings - splats);
                    if (swings > 0 && Number.isFinite(at)) {
                        parryBalanceAt = at;
                        parryWasAbility = !!prevMonLabel && prevMonLabel !== AUTO_ABILITY;
                    }
                }
                if (Number.isFinite(monAtk)) prevMonAtk = monAtk;
                if (Number.isFinite(plDmg)) prevPlayerDmg = plDmg;
                if (monster?.abilityHrid) prevMonLabel = monster.abilityHrid;
                else if (monster?.isAutoAtk) prevMonLabel = 'autoAttack';
            }
            // The attacks that actually connected this tick, from the exact
            // counter. Each pays off the oldest pending swing. A resolution with
            // no swing waiting is, on the incoming side, a damage-over-time tick;
            // on the outgoing side it is told apart (see `fileUnexplained`).
            if (prevDefDmg !== undefined && ddmg !== null && ddmg > prevDefDmg) {
                const count = ddmg - prevDefDmg;
                const drop = prevDefHP != null && dhp != null ? Math.max(0, prevDefHP - dhp) : 0;
                const per = count > 0 ? drop / count : 0; // even split across a merged tick
                for (let n = 0; n < count; n++) {
                    if (pending.length) {
                        const { label } = pending.shift();
                        const r = rec(label);
                        if (per > 0) {
                            r.hits += 1;
                            r.damage += per;
                            r.samples.push(per);
                            if (playerAttacks && Number.isFinite(at)) hitLog.push({ at, dmg: per, label, rec: r });
                        } else {
                            r.misses += 1;
                        }
                    } else if (playerAttacks) {
                        fileUnexplained(per, at);
                    } else {
                        fileTick(rec(DOT_ABILITY), per);
                    }
                }
                current.sawAttack = true;
            }
        } else {
            // Health-drop fallback, for a capture with no damage counter.
            const drop = prevDefHP != null && dhp != null ? prevDefHP - dhp : 0;
            if (prevAtk !== undefined && Number.isFinite(atk) && atk > prevAtk) {
                const label = prevLabel || attacker.abilityHrid || 'autoAttack';
                const r = rec(label);
                r.casts += atk - prevAtk;
                if (nonDamaging.has(label)) {
                    // A buff/heal cast lands no hit; a health drop this tick is
                    // something else resolving (a damage-over-time), not this cast.
                    if (drop > 0) {
                        const dot = rec('damageOverTime');
                        dot.hits += 1;
                        dot.damage += drop;
                        dot.samples.push(drop);
                    }
                } else if (drop > 0) {
                    r.hits += 1;
                    r.damage += drop;
                    r.samples.push(drop);
                } else {
                    r.misses += atk - prevAtk;
                }
                current.sawAttack = true;
            } else if (prevAtk !== undefined && drop > 0) {
                const r = rec('damageOverTime');
                r.hits += 1;
                r.damage += drop;
                r.samples.push(drop);
            }
        }

        if (Number.isFinite(atk)) prevAtk = atk;
        // What the attacker is doing this tick, so the NEXT swing is labelled by
        // it. The payload names a special in abilityHrid only on its cast tick and
        // never persists it, marking ordinary swings with isAutoAtk instead — so
        // an auto-attack tick must reset the label to autoAttack. Without this the
        // last special sticks and every following auto inherits it, inflating
        // special cast-share past what the cooldowns physically allow (an auto
        // share the fight length cannot produce) and starving autoAttack.
        if (attacker?.abilityHrid) prevLabel = attacker.abilityHrid;
        else if (attacker?.isAutoAtk) prevLabel = 'autoAttack';
        if (dhp != null) prevDefHP = dhp;
        if (ddmg != null) prevDefDmg = ddmg;
    }

    closeAttempt();

    // The aggregate the comparison runs on: complete attempts only. The leading
    // partial is reported, never averaged in — its missing opening would read
    // as a shorter, gentler fight than anybody actually had.
    const complete = attempts.filter((attempt) => attempt.complete && attempt.sawAttack);
    const aggregate = {};
    for (const attempt of complete) {
        for (const [ability, r] of Object.entries(attempt.byAbility || {})) {
            const target = (aggregate[ability] = aggregate[ability] || {
                casts: 0,
                hits: 0,
                misses: 0,
                damage: 0,
                samples: [],
            });
            target.casts += r.casts;
            target.hits += r.hits;
            target.misses += r.misses;
            target.damage += r.damage;
            target.samples.push(...r.samples);
        }
    }

    return {
        durationMs: (lastAt ?? 0) - (firstAt ?? 0),
        fights: complete.length,
        partialFights: attempts.filter((attempt) => !attempt.complete && attempt.sawAttack).length,
        captureStartedMidFight: attempts.length > 0 && !attempts[0].complete,
        attempts,
        byAbility: aggregate,
    };
}

/**
 * Extract the monster's outgoing attacks (the player's incoming damage): the
 * monster's `atkCounter` swings paid off FIFO by the player's `dmgCounter`
 * rises, damage read off the player's health drops.
 *
 * @param {Array<Object>} ticks - Capture ticks, as recorded
 * @param {Object} [opts] - `{monsterIndex='0', playerIndex='0', nonDamaging}`,
 *   where `nonDamaging` is a Set of the MONSTER's ability hrids that deal no
 *   damage (buffs, debuffs) — counted as casts but never credited damage
 * @returns {Object} See {@link extractAttacks}
 */
export function extractMonsterAttacks(ticks, opts = {}) {
    return extractAttacks(ticks, { ...opts, playerAttacks: false });
}

/**
 * Extract the player's outgoing attacks (the monster's incoming damage) — the
 * same ladder pointed the other way: the player's `atkCounter` swings,
 * labelled by `abilityHrid`/`isAutoAtk` exactly as the monster's are, paid off
 * FIFO by the MONSTER's `dmgCounter` rises with the monster's health drop as
 * the damage. A player heal or self-buff (Rejuvenate, an aura) rings no
 * monster counter — it is a cast with no queued hit, which is what
 * `nonDamaging` marks. A bleed the player deals lands as a counter rise with
 * no swing pending: the same `damageOverTime` row the incoming side keeps.
 *
 * @param {Array<Object>} ticks - Capture ticks, as recorded
 * @param {Object} [opts] - `{monsterIndex='0', playerIndex='0', nonDamaging}`,
 *   where `nonDamaging` is a Set of the PLAYER's ability hrids that deal no
 *   damage (heals, self-buffs, auras)
 * @returns {Object} See {@link extractAttacks}
 */
export function extractPlayerAttacks(ticks, opts = {}) {
    return extractAttacks(ticks, { ...opts, playerAttacks: true });
}

/**
 * Summarise the sim side from `SimResult.attacks[monsterHrid][playerHrid]`.
 * @param {Object} attacksForPair - `{ability: {<damage>|'miss': count}}`
 * @returns {{byAbility: Object}}
 */
export function summarizeSimAttacks(attacksForPair) {
    const byAbility = {};
    for (const [ability, hist] of Object.entries(attacksForPair || {})) {
        let hits = 0;
        let misses = 0;
        let damage = 0;
        for (const [key, count] of Object.entries(hist || {})) {
            if (key === 'miss') {
                misses += count;
            } else {
                hits += count;
                damage += Number(key) * count;
            }
        }
        byAbility[ability] = { casts: hits + misses, hits, misses, damage };
    }
    return { byAbility };
}

/**
 * Real casts a row needs before its gaps count as findings. Shares and means
 * are ratios of small counts below this — a 2-cast ability is one merged tick
 * away from any verdict — so such rows grade as `inconclusive` instead.
 */
export const MIN_REAL_CASTS = 5;

/**
 * Real-vs-sim mean damage-per-cast gap beyond which a row cannot be `ok`, even
 * when both shares pass — shares can agree while every cast lands for the
 * wrong amount (both sides concentrated in one ability does exactly that).
 */
export const MEAN_PER_CAST_TOLERANCE_PCT = 25;

/**
 * The pseudo-ability both sides file damage-over-time under. Units align by
 * construction: the real side counts a damage-counter rise with no swing
 * pending as one DoT tick, and the sim records each 3-second
 * DamageOverTimeEvent tick as one `'damageOverTime'` attack (see
 * combat-simulator.js processDamageOverTimeTickEvent) — tick-level, 3 s
 * cadence, same label on both sides, so damage share and per-tick mean compare
 * directly. What does NOT compare is casts: the monster's attack counter never
 * sees a DoT, so the real row carries no casts while `summarizeSimAttacks`
 * counts every sim tick as one. The DoT row therefore takes its tick count as
 * its cast count on both sides and is excluded from the cast-share
 * denominators entirely (its cast share is null, not a number).
 */

/** Totals across a `byAbility` map, for the share denominators. */
function totalsOf(byAbility) {
    let casts = 0;
    let damage = 0;
    for (const [ability, r] of Object.entries(byAbility || {})) {
        // DoT ticks are not casts (see DOT_ABILITY) — counting the sim's tick
        // entries as casts would deflate every real ability's sim cast share
        if (ability === UNATTRIBUTED_ABILITY || REFLECT_ABILITIES.has(ability)) continue;
        if (ability !== DOT_ABILITY) casts += r.casts || 0;
        damage += r.damage || 0;
    }
    return { casts, damage };
}

/**
 * One line for the uptime section header: how many complete fights back the
 * aggregate, whether partials were excluded, and whether the capture opened on
 * a fight already in progress.
 * @param {Object} real - From {@link extractMonsterAttacks}
 * @returns {string}
 */
export function describeFights(real) {
    if (!real) return '';
    const fights = real.fights || 0;
    const partials = real.partialFights || 0;
    let label = `${fights} fight${fights === 1 ? '' : 's'}`;
    if (partials) label += ` (+${partials} partial${partials === 1 ? '' : 's'} excluded)`;
    if (real.captureStartedMidFight) label += ' — capture started mid-fight';
    return label;
}

/**
 * Per-ability real-vs-sim comparison of one side's attacks — cast share,
 * damage share, and mean damage per cast and per hit, all unit-free so no time
 * alignment is needed. Direction-agnostic given `byAbility` maps: the incoming
 * direction feeds it {@link extractMonsterAttacks}, the outgoing direction
 * {@link extractPlayerAttacks}, against the matching sim attack pair. Rows are ordered by real damage share (what hurts most,
 * first). Each row carries `samples` (the real casts behind it — ticks for the
 * DoT row); a row under {@link MIN_REAL_CASTS} grades `inconclusive` rather
 * than passing a share gap off as a finding.
 *
 * @param {Object} real - From {@link extractMonsterAttacks}
 * @param {Object} sim - From {@link summarizeSimAttacks}
 * @param {number} [tolerancePct=15] - Share gap beyond which a row is flagged
 * @returns {{rows: Array<Object>, realTotals, simTotals}}
 */
export function compareIncoming(real, sim, tolerancePct = 15) {
    const realT = totalsOf(real?.byAbility);
    const simT = totalsOf(sim?.byAbility);
    const abilities = [...new Set([...Object.keys(real?.byAbility || {}), ...Object.keys(sim?.byAbility || {})])];

    const side = (r, tot, isDot, isUnattributed) => {
        if (!r) return null;
        // A DoT row's "casts" are its ticks — the only per-event count either
        // side has for it (see DOT_ABILITY)
        const casts = isDot ? r.hits + r.misses : r.casts;
        return {
            casts,
            hits: r.hits,
            damage: Math.round(r.damage),
            castSharePct: isDot || isUnattributed ? null : tot.casts ? (100 * r.casts) / tot.casts : 0,
            dmgSharePct: isUnattributed ? null : tot.damage ? (100 * r.damage) / tot.damage : 0,
            meanDmgPerCast: casts ? r.damage / casts : r.hits ? r.damage / r.hits : 0,
            meanDmgPerHit: r.hits ? r.damage / r.hits : 0,
        };
    };

    const rows = abilities.map((ability) => {
        const isReflect = REFLECT_ABILITIES.has(ability);
        const isUnattributed = ability === UNATTRIBUTED_ABILITY;
        const ungraded = isUnattributed || isReflect;
        // Unattributed ticks are counted like a DoT's: per tick, not per cast
        const isDot = ability === DOT_ABILITY || isUnattributed;
        const rawReal = real?.byAbility?.[ability];
        const r = side(rawReal, realT, isDot, ungraded);
        const s = side(sim?.byAbility?.[ability], simT, isDot, ungraded);
        // How many real casts (DoT: ticks) stand behind this row's numbers.
        const samples = rawReal ? (isDot ? rawReal.hits + rawReal.misses : rawReal.casts) : 0;
        // The headline gap: how the ability's share of incoming damage differs.
        const dmgShareGap = ungraded ? 0 : (s?.dmgSharePct ?? 0) - (r?.dmgSharePct ?? 0);
        // Cadence, read straight off the attack counter — the reliable half. A
        // damage-share gap on an ability whose cast share matches is a magnitude
        // question (per-cast damage), not a rotation one. Null for the DoT row,
        // which has no cast share on either side.
        const castShareGap =
            r?.castSharePct != null || s?.castSharePct != null ? (s?.castSharePct ?? 0) - (r?.castSharePct ?? 0) : null;
        // Magnitude gap relative to the real mean; needs both means, and a real
        // mean of zero (an all-miss row) has no scale to compare against.
        const meanPerCastGapPct =
            !ungraded && r && s && r.meanDmgPerCast > 0
                ? (100 * (s.meanDmgPerCast - r.meanDmgPerCast)) / r.meanDmgPerCast
                : null;
        let verdict = 'ok';
        if (isReflect) {
            // Reflected damage the wire cannot identify: reported, never graded
            verdict = 'reflect';
        } else if (isUnattributed) {
            // Real damage nothing explains: reported, never graded against a sim
            // row the sim has no way to produce
            verdict = 'unattributed';
        } else if (!s) {
            // A self-buff (precision, a fierce/guardian aura) casts but deals no
            // damage, so it never enters the sim's attack tally — that is the
            // tally correctly omitting a non-damaging ability, not the sim
            // failing to produce a damage source. Flag those apart from a
            // genuinely absent damaging ability, which the blind-buff probe is
            // the right tool to verify; otherwise every buff cast reads as a bug.
            verdict = r && r.damage === 0 && r.hits === 0 ? 'buff' : 'sim-missing';
        } else if (!r) {
            verdict = 'sim-extra';
        } else if (samples < MIN_REAL_CASTS) {
            // The share/mean verdicts below are ratio claims and need samples;
            // the existence claims above (buff, sim-missing, sim-extra) do not —
            // one real cast of an ability the sim NEVER produces is still real.
            verdict = 'inconclusive';
        } else if (Math.abs(dmgShareGap) >= tolerancePct) {
            verdict = dmgShareGap < 0 ? 'sim-under' : 'sim-over';
        } else if (meanPerCastGapPct != null && Math.abs(meanPerCastGapPct) >= MEAN_PER_CAST_TOLERANCE_PCT) {
            verdict = meanPerCastGapPct < 0 ? 'sim-under' : 'sim-over';
        }
        return {
            ability: String(ability).split('/').pop(),
            real: r,
            sim: s,
            dmgShareGap,
            castShareGap,
            meanPerCastGapPct,
            samples,
            verdict,
        };
    });

    rows.sort((a, b) => (b.real?.dmgSharePct ?? 0) - (a.real?.dmgSharePct ?? 0));
    return { rows, realTotals: realT, simTotals: simT };
}
