/**
 * The ability plan: what the syntax accepts, what it refuses to guess at, and
 * what the comparison is allowed to call non-compliance.
 *
 * The load-bearing claims are the negative ones — an ability nobody could name
 * is reported rather than dropped, an ambiguous prefix names its candidates
 * rather than picking one, and a player nobody captured is never called
 * off-plan.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

/** The plan module's persistence reaches storage; nothing here is about that */
const disk = vi.hoisted(() => ({ keys: {} }));

vi.mock('../../core/storage.js', () => ({
    default: {
        get: async (key) => disk.keys[key] ?? null,
        set: async (key, value) => {
            disk.keys[key] = value;
        },
        tryGet: async (key) => ({ found: key in disk.keys, value: disk.keys[key] ?? null }),
        update: async (key, mutate) => {
            const next = mutate(disk.keys[key], key in disk.keys);
            if (next !== undefined) disk.keys[key] = next;
            return { written: next !== undefined, value: disk.keys[key] };
        },
    },
}));

vi.mock('../../core/data-manager.js', () => ({
    default: { getCurrentCharacterId: () => 'me', getInitClientData: () => ({ abilityDetailMap: {} }) },
}));

const {
    GuildTrialPlan,
    planStorageKey,
    mergePlanRecords,
    normalizeToken,
    buildAbilityIndex,
    resolveAbility,
    splitMinLevel,
    parsePlan,
    matchPlanName,
    verdictFor,
    comparePlan,
    planStatusLine,
    planDiff,
    planDiffSummary,
    describePlanChange,
    trialKeyFromName,
    linesForTrial,
} = await import('./guild-trial-plan.js');

/** A game ability map with two auras sharing no prefix and one that does */
const ABILITIES = {
    '/abilities/fierce_aura': { name: 'Fierce Aura' },
    '/abilities/aqua_aura': { name: 'Aqua Aura' },
    '/abilities/vampirism': { name: 'Vampirism' },
    '/abilities/sweep': { name: 'Sweep' },
    '/abilities/smack': { name: 'Smack' },
};

/** A captured participant row as `state().participants` produces one */
function row(name, abilities, captured = true) {
    return { name, captured, capture: { name, abilities } };
}

const parse = (text) => parsePlan(text, ABILITIES, 1000);

describe('parsing a plan', () => {
    test('takes colon, hyphen and en-dash separators alike', () => {
        const plan = parse('Alice: Fierce Aura\nBob - Aqua Aura\nCara – Vampirism');
        expect(plan.lines.map((line) => line.player)).toEqual(['Alice', 'Bob', 'Cara']);
        expect(plan.lines[1].abilities[0]).toMatchObject({ hrid: '/abilities/aqua_aura', name: 'Aqua Aura' });
        expect(plan.parsedAt).toBe(1000);
    });

    test('ignores blank lines and # comments', () => {
        const plan = parse('# the tanks\n\nAlice: Sweep\n   \n#Bob: Sweep');
        expect(plan.lines).toHaveLength(1);
        expect(plan.lines[0].player).toBe('Alice');
    });

    test('matches abilities past case, spacing and punctuation', () => {
        const plan = parse('Alice: fierceaura, AQUA-AURA, /abilities/vampirism, sweep');
        expect(plan.lines[0].abilities.map((ability) => ability.hrid)).toEqual([
            '/abilities/fierce_aura',
            '/abilities/aqua_aura',
            '/abilities/vampirism',
            '/abilities/sweep',
        ]);
        expect(plan.unknownTokens).toEqual([]);
    });

    test('takes the hrid tail, and a prefix only one ability carries', () => {
        const plan = parse('Alice: fierce_aura, vamp');
        expect(plan.lines[0].abilities.map((ability) => ability.name)).toEqual(['Fierce Aura', 'Vampirism']);
    });

    test('an ambiguous prefix is reported with its candidates, never guessed at', () => {
        const plan = parse('Alice: s');
        expect(plan.lines[0].abilities).toEqual([]);
        expect(plan.lines[0].ambiguous).toEqual([{ token: 's', matches: ['Smack', 'Sweep'] }]);
        expect(plan.ambiguousTokens).toHaveLength(1);
    });

    test('an ability nothing matches is reported, not dropped', () => {
        const plan = parse('Alice: Flurry, Sweep');
        expect(plan.lines[0].unknown).toEqual(['Flurry']);
        expect(plan.lines[0].abilities).toHaveLength(1);
        expect(plan.unknownTokens).toEqual(['Flurry']);
    });

    test('two players typoing the same unknown ability in different case count once, not twice', () => {
        const plan = parse('Alice: Flurry\nBob: FLURRY\nCara: flurry');
        // Each line still names its own typo verbatim...
        expect(plan.lines.map((line) => line.unknown[0])).toEqual(['Flurry', 'FLURRY', 'flurry']);
        // ...but the summary is one unrecognised ability, not three
        expect(plan.unknownTokens).toEqual(['Flurry']);
    });

    test('abilities typed in Chinese are each reported, in the parse, the comparison and the save diff', () => {
        const plan = parse('Alice: 狂怒, 精准 200, 横扫 200');
        expect(plan.unknownTokens).toEqual(['狂怒', '精准 200', '横扫 200']);
        const compare = comparePlan(plan, [row('Alice', [])], ABILITIES, 'badger');
        expect(compare.summary.unknownTokens).toEqual(['狂怒', '精准 200', '横扫 200']);
        const diff = planDiff(parse('Alice: 狂怒'), parse('Alice: 精准'));
        expect(diff.changed).toEqual([{ player: 'Alice', added: ['精准'], removed: ['狂怒'], levels: [] }]);
    });

    test('takes the full-width colon and commas a Chinese keyboard types', () => {
        const plan = parse('Alice：Fierce Aura 200，Sweep、vampirism');
        expect(plan.lines).toHaveLength(1);
        expect(plan.lines[0].player).toBe('Alice');
        expect(plan.lines[0].abilities.map((ability) => [ability.name, ability.minLevel])).toEqual([
            ['Fierce Aura', 200],
            ['Sweep', null],
            ['Vampirism', null],
        ]);
    });

    test('two players naming the same ambiguous prefix in different case count once, not twice', () => {
        const plan = parse('Alice: s\nBob: S');
        expect(plan.ambiguousTokens).toEqual([{ token: 's', matches: ['Smack', 'Sweep'] }]);
    });

    test('a trailing number, with or without @, is a minimum level', () => {
        const plan = parse('Alice: Fierce Aura 200, Vampirism@150, Sweep');
        expect(plan.lines[0].abilities).toEqual([
            { hrid: '/abilities/fierce_aura', name: 'Fierce Aura', minLevel: 200 },
            { hrid: '/abilities/vampirism', name: 'Vampirism', minLevel: 150 },
            { hrid: '/abilities/sweep', name: 'Sweep', minLevel: null },
        ]);
    });

    test('a hyphen inside the player name is not mistaken for the separator', () => {
        const plan = parse('Az-0r: Fierce Aura');
        expect(plan.lines[0].player).toBe('Az-0r');
        expect(plan.lines[0].abilities).toEqual([
            { hrid: '/abilities/fierce_aura', name: 'Fierce Aura', minLevel: null },
        ]);
    });

    test('a hyphen-separator still splits a hyphenated name when it is surrounded by spaces', () => {
        const plan = parse('Bun-Bun - Fierce Aura');
        expect(plan.lines[0].player).toBe('Bun-Bun');
        expect(plan.lines[0].abilities[0]).toMatchObject({ hrid: '/abilities/fierce_aura' });
    });

    test('an ability that resolves whole keeps its digits', () => {
        const index = buildAbilityIndex({ '/abilities/rank_2': { name: 'Rank 2' } });
        expect(splitMinLevel('Rank 2', index)).toEqual({ text: 'Rank 2', minLevel: null });
        expect(normalizeToken(' Fierce-Aura ')).toBe('fierceaura');
        expect(resolveAbility('nothing', buildAbilityIndex(ABILITIES))).toMatchObject({ error: 'unknown' });
    });
});

describe('matching plan names to the roster', () => {
    test('is case-insensitive, and tolerant of a truncated roster name', () => {
        const rows = [row('Alice', []), row('SarinTe…', [])];
        expect(matchPlanName('alice', rows).name).toBe('Alice');
        expect(matchPlanName('SarinTeagan', rows).name).toBe('SarinTe…');
        expect(matchPlanName('Nobody', rows)).toBeNull();
    });
});

describe('comparing a plan against the captures', () => {
    const at = (name, level) => ({ hrid: `/abilities/${name}`, level });

    test('calls a matching kit ok and names the extras without failing them', () => {
        const plan = parse('Alice: Fierce Aura');
        const compare = comparePlan(plan, [row('Alice', [at('fierce_aura', 90), at('sweep', 30)])], ABILITIES);
        expect(compare.verdicts[0]).toMatchObject({ status: 'ok', missing: [], extra: ['Sweep'] });
        expect(compare.summary.onPlan).toBe(1);
    });

    test('names what is planned and not equipped', () => {
        const plan = parse('Alice: Fierce Aura, Vampirism');
        const compare = comparePlan(plan, [row('Alice', [at('fierce_aura', 90)])], ABILITIES);
        expect(compare.verdicts[0]).toMatchObject({ status: 'missing', missing: ['Vampirism'] });
        expect(compare.summary.onPlan).toBe(0);
    });

    test('an equipped ability below its planned level is under-level, not missing', () => {
        const plan = parse('Alice: Vampirism 200');
        const compare = comparePlan(plan, [row('Alice', [at('vampirism', 150)])], ABILITIES);
        expect(compare.verdicts[0]).toMatchObject({
            status: 'underLevel',
            underLevel: [{ name: 'Vampirism', level: 150, required: 200 }],
        });
    });

    test('a missing ability with a level requirement still reads as missing', () => {
        const plan = parse('Alice: Vampirism 200');
        const compare = comparePlan(plan, [row('Alice', [])], ABILITIES);
        expect(compare.verdicts[0]).toMatchObject({ status: 'missing', missing: ['Vampirism 200'] });
    });

    test('a planned player nobody captured is never called off-plan', () => {
        const plan = parse('Alice: Fierce Aura');
        const compare = comparePlan(plan, [{ name: 'Alice', captured: false, capture: null }], ABILITIES);
        expect(compare.verdicts[0].status).toBe('uncaptured');
        expect(compare.summary.onPlan).toBe(0);
        expect(compare.summary.comparedPlayers).toBe(0);
    });

    test('a roster player with no line, and a line for nobody in the trial', () => {
        const plan = parse('Alice: Fierce Aura\nZed: Sweep');
        const compare = comparePlan(plan, [row('Alice', [at('fierce_aura', 90)]), row('Bob', [])], ABILITIES);
        expect(compare.noPlan).toEqual(['Bob']);
        expect(compare.notInTrial).toEqual(['Zed']);
        expect(compare.summary).toMatchObject({ plannedPlayers: 1, noPlanCount: 1, notInTrialCount: 1 });
    });

    test('the status line says the count and the unrecognised tokens', () => {
        const plan = parse('Alice: Fierce Aura, Flurry\nBob: Vampirism\nZed: Sweep');
        const compare = comparePlan(
            plan,
            [row('Alice', [at('fierce_aura', 90)]), row('Bob', []), row('Cara', [])],
            ABILITIES
        );
        const line = planStatusLine(compare);
        expect(line).toContain('1/2 on plan');
        expect(line).toContain('1 with no plan');
        expect(line).toContain('1 not in trial');
        expect(line).toContain('1 unrecognised ability: Flurry');
        expect(planStatusLine(comparePlan(parse(''), []))).toBe('No plan saved.');
    });

    test('a corrected duplicate line for the same player replaces the earlier one, not both', () => {
        const plan = parse('Alice: Fierce Aura\nAlice: Aqua Aura');
        const compare = comparePlan(plan, [row('Alice', [at('aqua_aura', 10)])], ABILITIES);
        expect(compare.verdicts).toHaveLength(1);
        expect(compare.verdicts[0]).toMatchObject({ status: 'ok', missing: [], extra: [] });
    });

    test('verdictFor reads the highest copy of a duplicated ability', () => {
        const plan = parse('Alice: Vampirism 200');
        const verdict = verdictFor(plan.lines[0], [at('vampirism', 150), at('vampirism', 220)], ABILITIES);
        expect(verdict.status).toBe('ok');
    });
});

describe('the plan record', () => {
    test('is keyed per guild and survives a reload', async () => {
        expect(planStorageKey('Cats')).toBe('guildTrialAbilityPlan_Cats');
        expect(planStorageKey(null)).toBe('guildTrialAbilityPlan_default');

        const plan = new GuildTrialPlan();
        await plan.initialize('Cats');
        await plan.setText('Alice: Fierce Aura');
        expect(disk.keys['guildTrialAbilityPlan_Cats'].text).toBe('Alice: Fierce Aura');

        const reloaded = new GuildTrialPlan();
        await reloaded.initialize('Cats');
        expect(reloaded.text()).toBe('Alice: Fierce Aura');
        expect(reloaded.parsed(ABILITIES).lines[0].player).toBe('Alice');

        // Another guild's plan is not this one's
        await reloaded.setGuildName('Dogs');
        expect(reloaded.text()).toBe('');
    });

    test('clearing the box clears the plan rather than resurrecting it', async () => {
        const plan = new GuildTrialPlan();
        await plan.initialize('Wolves');
        await plan.setText('Alice: Sweep');
        await plan.setText('');
        const reloaded = new GuildTrialPlan();
        await reloaded.initialize('Wolves');
        expect(reloaded.text()).toBe('');
    });
});

describe('merging two devices trial plans', () => {
    test('an edit made after pulling a fast-clock plan is not undone by the next pull', async () => {
        const ahead = { text: 'Alice: Sweep', savedAt: Date.now() + 60 * 60 * 1000 };
        disk.keys['guildTrialAbilityPlan_Owls'] = ahead;
        const plan = new GuildTrialPlan();
        await plan.initialize('Owls');
        await plan.setText('Alice: Fierce Aura');

        expect(mergePlanRecords(disk.keys['guildTrialAbilityPlan_Owls'], ahead).text).toBe('Alice: Fierce Aura');
    });

    test('the plan saved later wins, in either direction', () => {
        const mine = { text: 'Alice: Fierce Aura', savedAt: 5000 };
        const theirs = { text: 'Bob: Aqua Aura', savedAt: 1000 };

        expect(mergePlanRecords(mine, theirs)).toBe(mine);
        expect(mergePlanRecords(theirs, mine)).toBe(mine);
    });

    test('a stamped plan beats a stamp-less one, whichever side carries it', () => {
        const stamped = { text: 'Alice: Fierce Aura', savedAt: 5000 };
        const legacy = { text: 'written before savedAt existed' };

        expect(mergePlanRecords(stamped, legacy)).toBe(stamped);
        expect(mergePlanRecords(legacy, stamped)).toBe(stamped);
    });

    test('two stamp-less plans fall back to last-write-wins', () => {
        const local = { text: 'mine' };
        const incoming = { text: 'theirs' };

        expect(mergePlanRecords(local, incoming)).toBe(incoming);
    });

    test('an absent side merges to the side that exists', () => {
        const plan = { text: 'Alice: Fierce Aura', savedAt: 1 };

        expect(mergePlanRecords(null, plan)).toBe(plan);
        expect(mergePlanRecords(plan, null)).toBe(plan);
        expect(mergePlanRecords(null, null)).toBeNull();
    });
});

describe('what a save changed', () => {
    test('unknown abilities written in another script stay apart', () => {
        const was = parsePlan('Ana: 火球\nBob: 治疗', ABILITIES);
        const now = parsePlan('Ana: 冰箭\nBob: 治疗', ABILITIES);

        expect(was.unknownTokens).toEqual(['火球', '治疗']);
        expect(comparePlan(was, [], ABILITIES, 'badger').summary.unknownTokens).toEqual(['火球', '治疗']);
        expect(planDiff(was, now).changed).toEqual([{ player: 'Ana', added: ['冰箭'], removed: ['火球'], levels: [] }]);
    });

    test('the first save ever reports nothing', () => {
        const diff = planDiff(null, parse('Alice: Fierce Aura'));
        expect(diff.hasPrevious).toBe(false);
        expect(diff).toMatchObject({ added: [], removed: [], changed: [] });
        expect(planDiffSummary(diff)).toBeNull();
    });

    test('a save that changed nothing reports nothing', () => {
        const diff = planDiff(parse('Alice: Fierce Aura, Sweep'), parse('Alice: Fierce Aura, Sweep'));
        expect(diff.hasPrevious).toBe(true);
        expect(planDiffSummary(diff)).toBeNull();
    });

    test('names players added and removed', () => {
        const diff = planDiff(parse('Alice: Sweep\nBob: Sweep'), parse('Alice: Sweep\nCara: Sweep'));
        expect(diff.added).toEqual(['Cara']);
        expect(diff.removed).toEqual(['Bob']);
        expect(diff.changed).toEqual([]);
        expect(planDiffSummary(diff)).toBe('1 added, 1 removed');
    });

    test('names the abilities that differ', () => {
        const diff = planDiff(parse('Ana: Fierce Aura, Vampirism'), parse('Ana: Fierce Aura, Sweep'));
        expect(diff.changed).toHaveLength(1);
        expect(diff.changed[0]).toMatchObject({ player: 'Ana', added: ['Sweep'], removed: ['Vampirism'] });
        expect(planDiffSummary(diff)).toBe('1 changed (Ana: +Sweep −Vampirism)');
    });

    test('reads a level-only change as a change', () => {
        const diff = planDiff(parse('Ana: Fierce Aura 150'), parse('Ana: Fierce Aura 200'));
        expect(diff.changed[0]).toMatchObject({
            added: [],
            removed: [],
            levels: [{ name: 'Fierce Aura', from: 150, to: 200 }],
        });
        expect(describePlanChange(diff.changed[0])).toBe('Ana: Fierce Aura 150→200');
    });

    test('reads a level newly required, and one dropped', () => {
        expect(planDiff(parse('Ana: Fierce Aura'), parse('Ana: Fierce Aura 200')).changed[0].levels).toEqual([
            { name: 'Fierce Aura', from: null, to: 200 },
        ]);
        expect(describePlanChange(planDiff(parse('Ana: Fierce Aura 200'), parse('Ana: Fierce Aura')).changed[0])).toBe(
            'Ana: Fierce Aura 200→any'
        );
    });

    test('is order-insensitive on abilities and case-insensitive on names', () => {
        const diff = planDiff(parse('Ana: Fierce Aura, Sweep, Vampirism'), parse('ANA: vampirism, sweep, fierce aura'));
        expect(diff).toMatchObject({ added: [], removed: [], changed: [] });
    });

    test('an ability the parse could not resolve still counts as a change', () => {
        const diff = planDiff(parse('Ana: Sweep'), parse('Ana: Sweep, Flurry'));
        expect(diff.changed[0].added).toEqual(['Flurry']);
    });

    test('a rewritten line replaces the earlier one, as the comparison reads it', () => {
        const diff = planDiff(parse('Ana: Sweep'), parse('Ana: Sweep\nAna: Vampirism'));
        expect(diff.changed[0]).toMatchObject({ added: ['Vampirism'], removed: ['Sweep'] });
    });

    test('the summary names the first changed players and elides the rest', () => {
        const before = parse('A: Sweep\nB: Sweep\nC: Sweep\nD: Sweep');
        const after = parse('A: Vampirism\nB: Vampirism\nC: Vampirism\nD: Sweep\nE: Sweep');
        const summary = planDiffSummary(planDiff(before, after));
        expect(summary).toBe('3 changed (A: +Vampirism −Sweep; B: +Vampirism −Sweep; …), 1 added');
    });

    test('a save records its diff, and the first save records none', async () => {
        disk.keys = {};
        const plan = new GuildTrialPlan();
        await plan.initialize('Guild');

        await plan.setText('Ana: Fierce Aura', ABILITIES);
        expect(plan.lastDiff()).toBeNull();

        await plan.setText('Ana: Fierce Aura, Sweep\nBob: Sweep', ABILITIES);
        const diff = plan.lastDiff();
        expect(diff.added).toEqual(['Bob']);
        expect(diff.changed[0]).toMatchObject({ player: 'Ana', added: ['Sweep'] });
    });
});

describe('per-trial plan sections', () => {
    const at = (name, level) => ({ hrid: `/abilities/${name}`, level });
    const SECTIONED = [
        'Alice: Fierce Aura',
        '== Trial Badger ==',
        'Bob: Sweep',
        '== /guild_combat/swarm ==',
        'Bob: Vampirism',
    ].join('\n');

    test('a heading names its trial by boss, hrid or full title, case-insensitively', () => {
        expect(trialKeyFromName('Trial Badger')).toBe('badger');
        expect(trialKeyFromName('/guild_combat/Swarm')).toBe('swarm');
        expect(trialKeyFromName('badger')).toBe('badger');
        expect(trialKeyFromName('')).toBeNull();
    });

    test('lines carry the section they sit under, and the plan lists its trials', () => {
        const plan = parse(SECTIONED);
        expect(plan.lines.map((line) => [line.player, line.trial])).toEqual([
            ['Alice', null],
            ['Bob', 'badger'],
            ['Bob', 'swarm'],
        ]);
        expect(plan.trials).toEqual(['badger', 'swarm']);
    });

    test('a trial is compared against its own section plus the lines above any heading', () => {
        const plan = parse(SECTIONED);
        const rows = [row('Alice', [at('fierce_aura', 1)]), row('Bob', [at('sweep', 1)])];
        expect(linesForTrial(plan, 'swarm').map((line) => line.raw)).toEqual(['Alice: Fierce Aura', 'Bob: Vampirism']);

        const badger = comparePlan(plan, rows, ABILITIES, 'badger');
        expect(badger.byName.bob.status).toBe('ok');
        const swarm = comparePlan(plan, rows, ABILITIES, 'swarm');
        expect(swarm.byName.bob).toMatchObject({ status: 'missing', missing: ['Vampirism'] });
        expect(swarm.summary.planLines).toBe(2);
    });

    test('a heading that names no trial is reported, since its lines are compared with none', () => {
        const plan = parse(['== Tanks ==', 'Alice: Sweep', '== Trial Bagder ==', 'Bob: Sweep'].join('\n'));
        const rows = [row('Alice', [at('sweep', 1)]), row('Bob', [at('sweep', 1)])];
        expect(planStatusLine(comparePlan(plan, rows, ABILITIES, 'badger'))).toBe(
            'No plan lines for this trial · 2 headings not a trial: Tanks, Trial Bagder'
        );
        const mixed = parse(['Alice: Sweep', '== Tanks ==', 'Bob: Sweep'].join('\n'));
        expect(planStatusLine(comparePlan(mixed, rows, ABILITIES, 'badger'))).toBe(
            '1/1 on plan · 1 heading not a trial: Tanks · 1 with no plan'
        );
        // Every line is compared when no trial is named, so nothing is hidden
        expect(planStatusLine(comparePlan(mixed, rows, ABILITIES))).toBe('2/2 on plan');
    });

    test('a plan written only for another trial does not read as no plan at all', () => {
        const plan = parse(['== Swarm ==', 'Alice: Sweep'].join('\n'));
        expect(planStatusLine(comparePlan(plan, [], ABILITIES, 'badger'))).toBe('No plan lines for this trial');
    });

    test('a heading in Chinese does not apply its lines to every trial', () => {
        const plan = parse(['== 獾 ==', 'Alice: Sweep', '== 虫群 ==', 'Alice: Vampirism'].join('\n'));
        const compare = comparePlan(plan, [row('Alice', [at('sweep', 1)])], ABILITIES, 'badger');
        expect(compare.verdicts).toEqual([]);
        expect(planStatusLine(compare)).toBe('No plan lines for this trial · 2 headings not a trial: 獾, 虫群');
    });

    test('a boss the script does not know yet still answers to its own heading', () => {
        const plan = parse(['== Trial Kraken ==', 'Alice: Sweep'].join('\n'));
        const compare = comparePlan(plan, [row('Alice', [at('sweep', 1)])], ABILITIES, 'kraken');
        expect(planStatusLine(compare)).toBe('1/1 on plan');
    });

    test('a plan with no headings applies to whichever trial is checked', () => {
        const plan = parse('Alice: Fierce Aura');
        const rows = [row('Alice', [at('fierce_aura', 1)])];
        for (const key of ['badger', 'swarm', null]) {
            expect(comparePlan(plan, rows, ABILITIES, key).summary.onPlan).toBe(1);
        }
    });

    test('no trial key compares every line, as before', () => {
        const compare = comparePlan(parse(SECTIONED), [row('Bob', [at('sweep', 1)])], ABILITIES);
        expect(compare.summary.planLines).toBe(3);
    });

    test('the same player under two headings is two assignments in a save diff', () => {
        const diff = planDiff(parse(SECTIONED), parse(SECTIONED.replace('Bob: Vampirism', 'Bob: Sweep')));
        expect(diff.changed.map((entry) => entry.player)).toEqual(['Bob']);
        expect(diff.added).toEqual([]);
        expect(diff.removed).toEqual([]);
    });

    test('a typo under another trial heading is not reported for this trial', () => {
        const plan = parse(['== Badger ==', 'Alice: Fierce Aura', '== Swarm ==', 'Bob: Zzzzz'].join('\n'));
        expect(comparePlan(plan, [], ABILITIES, 'badger').summary.unknownTokens).toEqual([]);
        expect(comparePlan(plan, [], ABILITIES, 'swarm').summary.unknownTokens).toEqual(['Zzzzz']);
        expect(comparePlan(plan, [], ABILITIES).summary.unknownTokens).toEqual(['Zzzzz']);
    });

    test('an overridden typo under another accepted spelling of the same member is not reported', () => {
        const plan = parse(['SarinTe…: Zzzzz', '== Badger ==', 'SarinTesla: Sweep'].join('\n'));
        const compare = comparePlan(plan, [row('SarinTesla', [])], ABILITIES, 'badger');
        expect(compare.summary.unknownTokens).toEqual([]);
    });

    test('a typo on a global line the trial section overrides is not reported', () => {
        const plan = parse(['Alice: Zzzzz', '== Badger ==', 'Alice: Sweep'].join('\n'));
        expect(comparePlan(plan, [], ABILITIES, 'badger').summary.unknownTokens).toEqual([]);
    });
});

describe('one absent player is reported once', () => {
    test('a trial line replacing a global line for a player not in the roster does not double the count', () => {
        const plan = parse(['Zed: Fierce Aura', '== Badger ==', 'Zed: Sweep'].join('\n'));
        const compare = comparePlan(plan, [row('Alice', [])], ABILITIES, 'badger');
        expect(compare.notInTrial).toEqual(['Zed']);
        expect(compare.summary.notInTrialCount).toBe(1);
    });
    test('a truncated and a full spelling of one absent member are one person', () => {
        const plan = parse(['SarinTe…: Zzzzz', '== Badger ==', 'SarinTesla: Sweep'].join(String.fromCharCode(10)));
        const compare = comparePlan(plan, [row('Alice', [])], ABILITIES, 'badger');
        expect(compare.notInTrial).toEqual(['SarinTesla']);
        expect(compare.summary.unknownTokens).toEqual([]);
    });
});

describe('a plan saved elsewhere under an open tab', () => {
    const key = 'guildTrialAbilityPlan_Hawks';
    beforeEach(() => {
        delete disk.keys[key];
    });

    test('is not written over, and saving again replaces it with a later stamp', async () => {
        disk.keys[key] = { text: 'Alice: Smack', savedAt: 1000 };
        const tab = new GuildTrialPlan();
        await tab.initialize('Hawks');
        const fast = { text: 'Alice: Sweep', savedAt: Date.now() + 60 * 60 * 1000 };
        disk.keys[key] = fast;

        expect(await tab.setText('Alice: Fierce Aura', ABILITIES)).toBe(false);
        expect(disk.keys[key]).toBe(fast);
        expect(tab.conflict).toBe(fast);
        expect(tab.text()).toBe('Alice: Sweep');

        expect(await tab.setText('Alice: Fierce Aura', ABILITIES)).toBe(true);
        expect(tab.conflict).toBeNull();
        expect(disk.keys[key].savedAt).toBeGreaterThan(fast.savedAt);
        expect(mergePlanRecords(disk.keys[key], fast).text).toBe('Alice: Fierce Aura');
    });

    test('is noticed even when this tab saved after it by the clock', async () => {
        const first = new GuildTrialPlan();
        const second = new GuildTrialPlan();
        await first.initialize('Hawks');
        await second.initialize('Hawks');
        await first.setText('Alice: Sweep');

        expect(await second.setText('Alice: Smack')).toBe(false);
        expect(disk.keys[key].text).toBe('Alice: Sweep');
    });
});
