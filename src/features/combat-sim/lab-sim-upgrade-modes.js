/**
 * Lab Sim upgrade selection
 *
 * The Upgrade tab used to be one `Mode` dropdown, which forced two unrelated
 * questions through a single control: *what kind of upgrade* am I weighing
 * (gear, ability levels, combat levels, shrines) and *which fights* am I
 * weighing it for. Options like "Combat Levels — All Fights" and "Everything —
 * All Fights" were the cross-product leaking into the menu, and the cross had
 * holes in it — there was no way to ask for equipment across all fights, or for
 * shrines across the three rooms that are actually giving you trouble.
 *
 * So the two questions are separated here. A selection is a set of *dimensions*
 * (multi-select, exactly like the combat sim panel's Upgrade tab) and a *target
 * scope* (the Configure tab's fight, every fight, or a chosen subset). This
 * module owns the vocabulary, the migration from the old mode strings, the
 * handful of places where a dimension genuinely cannot be asked of a scope, and
 * the translation from a selection into the arguments the existing analysis
 * functions take.
 *
 * Kept free of the DOM and of the analysis itself so the mapping can be tested
 * as the arithmetic it is.
 */

/**
 * Candidate sets the Upgrade tab can include, in the order they are drawn.
 *
 * Deliberately the same keys `generateCandidates` takes, so a selection is
 * passed through rather than translated.
 */
export const LAB_UPGRADE_DIMENSIONS = [
    {
        key: 'equipment',
        label: 'Equipment',
        defaultOn: true,
        title: 'Enhancement breakpoints and tier swaps for every combat slot, plus the labyrinth armor sets',
    },
    {
        key: 'ability_level',
        label: 'Ability Lv',
        defaultOn: false,
        title: 'Leveling the abilities this loadout already has slotted',
    },
    {
        key: 'ability_swap',
        label: 'Ability Swaps',
        defaultOn: false,
        title:
            'Replacing a slotted ability with a different one.\n\n' +
            "Offers come from the community build guide. Each loadout's weapon says which build it is playing — " +
            'spear, sword, mace, wark, bow, crossbow, or fire/water/nature magic — and the swaps offered are that ' +
            "build's own ability set, both sides of every OR, minus what the loadout already runs. Abilities the " +
            'guide asks for are left where they are; the ones it does not are what the newcomers replace. A weapon ' +
            'the guide cannot place falls back to offering every style-compatible ability for every slot, which is ' +
            'far slower.\n\n' +
            'A swapped-in ability is simmed at the level of the one it replaces with default triggers, so treat it ' +
            'as a hint about what to try by hand rather than a verdict.\n\n' +
            'Across several fights a swap is only weighed in the loadouts that actually cast the ability it ' +
            'replaces, each loadout read for its own archetype, and a big run shortens each simulation rather than ' +
            'leaving fights out — the status line says how many simulations it comes to before it starts.',
    },
    {
        key: 'ability_order',
        label: 'Ability order',
        defaultOn: false,
        title:
            'Every order of each loadout’s ordinary abilities (the special slot fixed, always-ready abilities ' +
            'last), simulated against the fights the target scope names and ranked in a section of its own by ' +
            'expected attempts saved, with the current order as the baseline.\n\n' +
            'Orders cost nothing, so they never join the priced table: a free gain would float above every paid ' +
            'upgrade however small it was. Set the order in the game by hand.\n\n' +
            'Each loadout is read on its own fights; one with fewer than two ordinary abilities has nothing to ' +
            'reorder.',
    },
    {
        key: 'house',
        label: 'House Rooms',
        defaultOn: false,
        title:
            'House rooms whose buffs can change whether a fight is won — damage, armor, accuracy, evasion, ' +
            'resistances, amplify, crit, attack and cast speed, thorns, regen, life steal, tenacity, ' +
            'retaliation, threat — plus any room carrying a buff type the game itself tags as usable in ' +
            'combat.\n\n' +
            'Narrower than the combat sim panel, on purpose. Every house room in the game grants a global ' +
            'experience and rare-find buff just for existing, and this table ranks one number: the share of ' +
            'attempts that end in a clear. A skilling room admitted on those global buffs can only ever ' +
            'report the simulation’s own noise, so the skilling rooms are left out here. The combat sim ' +
            'panel keeps them, because its table has profit and XP columns they genuinely move.\n\n' +
            'Available for every target scope. A room level is one thing the character owns rather than ' +
            'something a loadout carries, so across several fights the same level is installed into each ' +
            'fight and measured against that fight — one purchase, its effect on each room it reaches.\n\n' +
            'The Lv box buys several levels at once — Lv2 → Lv5 is one row costed at levels 3, 4 and 5 ' +
            'together — and Targets sets a level per room. Cost is the build cost: coins at face value plus ' +
            'materials at their buy price. Ranked on the same win rate and Gold/1% as every other row.',
    },
    {
        key: 'labyrinth_buff',
        label: 'Token Buffs',
        defaultOn: true,
        title:
            'One more level on each labyrinth combat token upgrade — Combat Damage, Attack Speed, Cast ' +
            'Speed, Critical Rate.\n\n' +
            'The Configure fight has always ranked these and still does whether or not this is ticked; the ' +
            'box is what adds them to a whole-run analysis.\n\n' +
            'Available for every target scope. A token level is bought once and paid for in every room, ' +
            'which makes the whole-run question the interesting one: the level is simulated against every ' +
            'fight and aggregated exactly like a combat level.\n\n' +
            'Paid for in labyrinth tokens rather than coins, so these rows are ranked in their own section, ' +
            'in their own currency. The skilling and Experience tokens are not here — they move numbers ' +
            'this table has no column for; the Skilling tab ranks those.',
    },
    {
        key: 'community_buff',
        label: 'Community',
        defaultOn: false,
        title:
            'The server-wide community buffs, for the Configure fight.\n\n' +
            'Neither of the two a combat fight reads can change whether it is won: the Experience buff ' +
            'changes what a win is worth, and the Combat Drop buff changes what it pays out. So they are ' +
            'ranked on XP per attempt in a section of their own, with the win-rate columns left blank ' +
            'rather than filled in with sampling noise — and a buff whose only effect is on loot is left ' +
            'out entirely, because this table does not price drops.\n\n' +
            'Not offered for the whole-run scopes: that table ranks expected attempts to clear the run, ' +
            'and no community buff moves it.\n\n' +
            'There is no price for a level — a community buff’s level is what the whole server’s donated ' +
            'minutes add up to — so the rows carry the cowbells per minute the game charges to keep the ' +
            'buff running, and are read on their delta. Capped at Lv20, which is what the game calls max.',
    },
    {
        key: 'combat_level',
        label: 'Combat Lv',
        defaultOn: false,
        title: 'Raising combat skill levels. Levels cost grind time rather than gold, so read these rows on their delta rather than on cost.',
    },
    {
        key: 'guild_shrine',
        label: 'Guild Shrine',
        defaultOn: false,
        title:
            'One level on each combat guild shrine buff, or several at once — the Lv box buys up to that ' +
            'level, so Lv0 → Lv3 is one row costed at all three levels together, capped at each buff’s own ' +
            'maximum.\n\n' +
            'Cost covers the guild credits plus the tokens, the tokens priced through the guild shop ' +
            'token→credit exchange when a rate is known; without one, credits only.',
    },
    {
        key: 'talisman',
        label: 'Talismans',
        defaultOn: false,
        // Shown only once the game data has talismans; see `_syncTalismanChip`
        hidden: true,
        title:
            'Your own spare combat talismans tried on the belt (free, since you own them), and the best next rerolls ' +
            'of the ones each loadout wears. A fight with no belt tries one, with your talismans in it, and the belt ' +
            'is the cost.\n\n' +
            'The rerolls come from ranking every talisman line on each loadout’s own fights by attempts saved, which ' +
            'runs first: about 40 simulations per fight, so this starts off. A reroll row simulates the target lines ' +
            'only, so its gain is a floor.\n\n' +
            'A row reaches every loadout that holds the talisman it changes. Your own character only.',
    },
];

/** Every dimension key, for validating what came back from storage. */
export const LAB_UPGRADE_DIMENSION_KEYS = LAB_UPGRADE_DIMENSIONS.map((d) => d.key);

/**
 * How many fights an analysis is about.
 *
 * `current` is the fight the Configure tab is set up for, edited loadout and
 * all — the only scope that can use the single-fight analysis, which prices each
 * candidate and is where the community buffs are ranked, since their metric is
 * XP per attempt rather than attempts to clear a run. The other two walk the
 * labyrinth's own fight list, each room with its assigned loadout at its
 * skip-derived level, and feed the budget planner.
 *
 * Labyrinth token buffs used to be named here as a Configure-only dimension.
 * They are not, and the reason they were never really about scope: a token buff
 * is an argument to the simulation rather than a change to the character, so the
 * shared candidate applier had nothing to write for one. The whole-run analysis
 * installs them through the buff array now and every scope ranks them.
 */
export const LAB_SCOPES = [
    {
        key: 'current',
        label: 'Configure fight',
        title: 'The monster, room level and edited loadout set up on the Configure tab. The only scope that ranks community buffs, which are read on XP rather than on clear chance.',
    },
    {
        key: 'all',
        label: 'All targets',
        title: 'Every labyrinth combat room with a resolvable level, each wearing its assigned loadout',
    },
    {
        key: 'selected',
        label: 'Chosen targets…',
        title: 'Pick the rooms to weigh — leave out the ones you already clear comfortably',
    },
];

/** Scope keys, for validating what came back from storage. */
export const LAB_SCOPE_KEYS = LAB_SCOPES.map((s) => s.key);

/**
 * What the Configure tab's Level input opens on.
 *
 * The number matters because it is the one value that carries no intent: a
 * player who has never touched the box is not asking for level 100, they are
 * looking at the default. A box holding anything else was typed into.
 */
export const DEFAULT_CONFIGURE_LEVEL = 100;

/**
 * Where the Configure-fight scope gets the room level it analyses at.
 *
 * The Configure tab's Level input used to be the only answer, which made the
 * most common analysis in the panel run against a level nobody chose — the box
 * opens on 100 and stays there. These are the three levels that actually mean
 * something for a fight, and the panel resolves whichever is picked into a
 * number it then shows.
 *
 * `all` and `selected` never consult this: those scopes take each fight's own
 * room level from the labyrinth's automation table.
 */
export const LAB_LEVEL_SOURCES = [
    {
        key: 'sim_max',
        label: 'Sim max',
        title: 'The highest level Find Max clears at the target win rate, for this monster with this loadout. Simulated on demand the first time it is needed, then reused until the panel is closed.',
    },
    {
        key: 'skip',
        label: 'Skip level',
        title: 'The level this fight’s skip threshold sends you to. The labyrinth panel’s Recommend result when there is one — the highest threshold whose rooms still clear at the Target Win % — otherwise the threshold currently set in the automation table.',
    },
    {
        key: 'configure',
        label: 'Configure value',
        title: 'Whatever the Configure tab’s Level box holds.',
    },
];

/** Level-source keys, for validating what came back from storage. */
export const LAB_LEVEL_SOURCE_KEYS = LAB_LEVEL_SOURCES.map((s) => s.key);

/**
 * Which level source to start on.
 *
 * Sim max, because "how good is my kit for the hardest room it can take" is the
 * question the Upgrade tab is nearly always being asked — unless the Level box
 * holds something other than its default, in which case it was typed and the
 * typed number wins. A box left on 100 is not a request for level 100.
 *
 * @param {number} configureLevel - What the Configure tab's Level input holds
 * @returns {string} A key from `LAB_LEVEL_SOURCES`
 */
export function defaultLabLevelSource(configureLevel) {
    const level = Math.floor(Number(configureLevel) || 0);
    return level > 0 && level !== DEFAULT_CONFIGURE_LEVEL ? 'configure' : 'sim_max';
}

/**
 * Whatever came back from storage, made into a level source.
 * @param {*} raw - Stored value
 * @param {number} configureLevel - What the Configure tab's Level input holds
 * @returns {string} A key from `LAB_LEVEL_SOURCES`
 */
export function sanitizeLabLevelSource(raw, configureLevel) {
    return typeof raw === 'string' && LAB_LEVEL_SOURCE_KEYS.includes(raw) ? raw : defaultLabLevelSource(configureLevel);
}

/**
 * The level a source comes to, and what to call it on screen.
 *
 * Falls through rather than failing: a sim max that has not been computed yet,
 * or a fight with no skip threshold set, leaves the source with no number, and a
 * scope that cannot produce a level is not an analysis. The order it falls
 * through in is the order of decreasing specificity — the asked-for source, then
 * the skip level, then the Configure box, which always holds something.
 *
 * `usedSource` is what actually supplied the number, which is not always what
 * was asked for; the panel shows it so a fallback is visible rather than silent.
 *
 * @param {Object} params
 * @param {string} params.source - Requested key from `LAB_LEVEL_SOURCES`
 * @param {number} [params.simMaxLevel] - From Find Max, 0 when not computed
 * @param {number} [params.skipLevel] - From the skip threshold or a Recommend run
 * @param {number} [params.configureLevel] - The Configure tab's Level input
 * @returns {{level: number, usedSource: string, label: string, fellBack: boolean}}
 */
export function resolveLabTargetLevel({ source, simMaxLevel = 0, skipLevel = 0, configureLevel = 0 } = {}) {
    const clean = (value) => {
        const level = Math.floor(Number(value) || 0);
        return level > 0 ? level : 0;
    };
    const levels = {
        sim_max: clean(simMaxLevel),
        skip: clean(skipLevel),
        configure: clean(configureLevel),
    };
    const requested = LAB_LEVEL_SOURCE_KEYS.includes(source) ? source : 'configure';
    const order = [requested, 'skip', 'configure'];

    for (const key of order) {
        if (!levels[key]) continue;
        const label = LAB_LEVEL_SOURCES.find((s) => s.key === key)?.label || key;
        return {
            level: levels[key],
            usedSource: key,
            label: `${label} (L${levels[key]})`,
            fellBack: key !== requested,
        };
    }

    const label = LAB_LEVEL_SOURCES.find((s) => s.key === requested)?.label || requested;
    return { level: 0, usedSource: requested, label: `${label} (not resolved)`, fellBack: false };
}

/**
 * The old `Mode` dropdown values, as a dimension set plus a scope.
 *
 * Users who had a mode selected should land on the equivalent selection rather
 * than on an empty one. `everything_all` was never anything but
 * all-dimensions-that-existed × all-targets, which is what it becomes.
 */
const LEGACY_MODE_MAP = {
    equipment: { dimensions: ['equipment'], scopeMode: 'current' },
    ability_level: { dimensions: ['ability_level'], scopeMode: 'current' },
    ability_swap: { dimensions: ['ability_swap'], scopeMode: 'current' },
    combined: { dimensions: ['equipment', 'ability_level'], scopeMode: 'current' },
    guild_shrine: { dimensions: ['guild_shrine'], scopeMode: 'current' },
    combat_level: { dimensions: ['combat_level'], scopeMode: 'current' },
    combat_level_all: { dimensions: ['combat_level'], scopeMode: 'all' },
    everything_all: { dimensions: ['equipment', 'ability_level', 'combat_level'], scopeMode: 'all' },
};

/**
 * The selection an old mode string stands for.
 * @param {string} mode - A value from the retired `Mode` dropdown
 * @returns {{dimensions: string[], scopeMode: string}|null} Null when unrecognised
 */
export function migrateLegacyLabUpgradeMode(mode) {
    const mapped = LEGACY_MODE_MAP[mode];
    return mapped ? { dimensions: [...mapped.dimensions], scopeMode: mapped.scopeMode } : null;
}

/**
 * The selection to start from when nothing has been saved: what the old
 * dropdown opened on.
 * @returns {{dimensions: string[], scopeMode: string}}
 */
export function defaultLabUpgradeSelection() {
    return {
        dimensions: LAB_UPGRADE_DIMENSIONS.filter((d) => d.defaultOn).map((d) => d.key),
        scopeMode: 'current',
    };
}

/**
 * Whatever came back from storage, made into a selection.
 * @param {*} rawDimensions - Stored dimension array, or a legacy mode string
 * @param {*} rawScope - Stored `{ mode, monsters }`
 * @returns {{dimensions: string[], scopeMode: string, monsters: string[]}}
 */
export function sanitizeLabUpgradeSelection(rawDimensions, rawScope) {
    const fallback = defaultLabUpgradeSelection();

    let dimensions = null;
    let scopeMode = null;

    if (typeof rawDimensions === 'string') {
        const migrated = migrateLegacyLabUpgradeMode(rawDimensions);
        if (migrated) {
            dimensions = migrated.dimensions;
            scopeMode = migrated.scopeMode;
        }
    } else if (Array.isArray(rawDimensions)) {
        const kept = rawDimensions.filter((key) => LAB_UPGRADE_DIMENSION_KEYS.includes(key));
        if (kept.length) dimensions = [...new Set(kept)];
    }

    const rawMode = rawScope && typeof rawScope === 'object' ? rawScope.mode : rawScope;
    if (typeof rawMode === 'string' && LAB_SCOPE_KEYS.includes(rawMode)) scopeMode = rawMode;

    const monsters =
        rawScope && Array.isArray(rawScope.monsters) ? rawScope.monsters.filter((h) => typeof h === 'string') : [];

    return {
        dimensions: dimensions || fallback.dimensions,
        scopeMode: scopeMode || fallback.scopeMode,
        monsters,
    };
}

/**
 * How many fights a scope resolves to, for the availability rules below.
 * @param {string} scopeMode
 * @param {number} allCount - How many labyrinth fights exist
 * @param {number} chosenCount - How many are ticked in the subset list
 * @returns {number}
 */
export function labScopeTargetCount(scopeMode, allCount, chosenCount) {
    if (scopeMode === 'all') return Math.max(0, allCount);
    if (scopeMode === 'selected') return Math.max(0, chosenCount);
    return 1;
}

/**
 * Which dimensions can be asked of a given scope, and why not when they cannot.
 *
 * Nothing is off the table. Ability Swaps used to be refused for a multi-fight
 * scope on the grounds that a hundred-odd candidates times a full labyrinth is
 * thousands of simulations — which was true, and still the wrong answer: the
 * question "which ability should I change" is a question about the whole run,
 * and refusing it for the whole run left the one scope where it mattered least.
 * The size is handled where size belongs instead — swaps are only weighed in the
 * loadouts that cast the ability they replace, the trial budget per fight
 * shrinks on a big run, and `estimateLabUpgradeSims` puts the count in front of
 * the player before anything starts. Fights are never sampled.
 *
 * House rooms were the last entry with a rule, and it was never really about the
 * scope: the whole-run analysis could not install a room level because the
 * shared candidate applier had no branch for one. It has one now, and a room
 * level being character-wide rather than loadout-held is what makes the
 * multi-fight question the *interesting* one — the same purchase, measured
 * against each fight it changes.
 *
 * Labyrinth token buffs were the other entry, and were not about scope either:
 * the applier had nothing to write for a buff that lives in the simulation's
 * arguments rather than on the character. The whole-run analysis passes them
 * through the buff array now, so every scope ranks them.
 *
 * One rule is left, and it is a rule about the *metric* rather than about the
 * scope. Neither community buff a combat fight reads can change whether it is
 * won — one moves experience, the other moves loot — so the single-fight table
 * ranks them on XP per attempt, in a section with the clear-chance columns left
 * blank. The whole-run table has one number in it, expected attempts to clear
 * the run, and no community buff moves that. Offering them there would be
 * offering rows that can only ever report the simulations' own noise.
 *
 * Kept as a function rather than collapsed into a constant because the rules
 * that lived here are the kind that come back, and a caller that has to ask is
 * a caller that will show the next reason without being rewritten.
 *
 * @param {string} scopeMode - `current` | `all` | `selected`
 * @param {number} _targetCount - From `labScopeTargetCount`
 * @returns {Object<string, {enabled: boolean, reason: string}>} Keyed by dimension
 */
export function labDimensionAvailability(scopeMode, _targetCount) {
    const availability = {};
    for (const dimension of LAB_UPGRADE_DIMENSIONS) {
        availability[dimension.key] = { enabled: true, reason: '' };
    }

    if (scopeMode === 'all' || scopeMode === 'selected') {
        availability.community_buff = {
            enabled: false,
            reason:
                'A whole run is ranked on expected attempts to clear it, and no community buff moves that — ' +
                'they move experience and loot. Ask for them on the Configure fight, where they are ranked ' +
                'on XP per attempt.',
        };
    }

    return availability;
}

/**
 * Roughly how many simulations one fight contributes, per dimension.
 *
 * Deliberately an order-of-magnitude figure rather than a computed one: the
 * exact number needs every fight's loadout, the whole item map and the ability
 * map, and the point of this estimate is to be available *before* any of that
 * is loaded, while the player still has a hand on the Analyze button. The
 * analysis reports its own exact count the moment it has pooled its candidates,
 * and the status line is overwritten with it.
 *
 * Per *fight* rather than per candidate, because that is the shape the analysis
 * has: each candidate is simmed only against the fights it is about, so a
 * loadout-specific dimension contributes roughly its own candidate count to its
 * own fight, and a character-wide one contributes its candidate count to every
 * fight.
 */
export const LAB_DIMENSION_SIMS_PER_FIGHT = {
    // Two-ish per combat slot, plus the forced labyrinth armor sets, plus what
    // other loadouts contribute that this one can also wear
    equipment: 60,
    ability_level: 6,
    // The build guide's own set for the loadout's archetype — five or six
    // abilities against the slots holding something the guide did not ask for,
    // plus the free slots — weighed in the loadouts that cast what it replaces.
    // Was 100 back when every style-compatible ability was offered for every
    // slot; the guide is what took an order of magnitude off it.
    ability_swap: 12,
    // Every other order of a loadout's ordinary abilities (three or four of them) in that loadout's fights
    ability_order: 8,
    // One per combat skill, and a combat level is every fight
    combat_level: 6,
    guild_shrine: 6,
    // One per room that can move a win rate, and a room level is every fight.
    // Was 12 back when every house room qualified; the skilling rooms coming out
    // is what halved it.
    house: 7,
    // Four combat token upgrades, each of them every fight
    labyrinth_buff: 4,
    // Configure-fight only, so it never contributes to a whole-run estimate
    community_buff: 0,
    // Ranking the talisman lines on the loadout's own fights (about 40), then the rows themselves
    talisman: 50,
};

/** Sims above which a run is worth warning about before it starts */
export const LAB_HEAVY_RUN_SIMS = 400;

/**
 * About how much work the checked selection comes to.
 *
 * @param {string[]} dimensions - Checked dimension keys
 * @param {number} targetCount - From `labScopeTargetCount`
 * @param {Object<string, number>} [steps] - The Steps boxes' values by dimension key (1 or missing: one candidate
 *   per piece, as before). Each step is another candidate: an equipment step is only about half of that set's
 *   count, since the tier upgrades and forced armor sets do not repeat, so it grows by half a set per step
 * @returns {{sims: number, heavy: boolean, text: string}} `text` is the phrase
 *   for the status line, already rounded to something honest about its precision
 */
export function estimateLabUpgradeSims(dimensions, targetCount, steps = {}) {
    const fights = Math.max(0, Math.floor(targetCount) || 0);
    const perFight = (dimensions || [])
        .filter((key) => LAB_UPGRADE_DIMENSION_KEYS.includes(key))
        .reduce((sum, key) => {
            const base = LAB_DIMENSION_SIMS_PER_FIGHT[key] || 0;
            const count = Math.max(1, Math.floor(Number(steps?.[key])) || 1);
            return sum + (key === 'equipment' ? (base / 2) * (1 + count) : base * count);
        }, 0);
    // The baseline pass is one sim per fight on top of the candidate passes
    const sims = fights * (perFight + 1);
    // Two significant figures: a number like 1,043 would claim a precision this
    // estimate has not got
    const rounded = sims >= 100 ? Math.round(sims / 100) * 100 : Math.round(sims / 10) * 10;
    return {
        sims,
        heavy: sims > LAB_HEAVY_RUN_SIMS,
        text: `about ${rounded.toLocaleString()} simulations (${fights} fight${fights === 1 ? '' : 's'})`,
    };
}

/**
 * Split a dimension set into the single-fight analysis's arguments.
 *
 * `runLabyrinthUpgradeAnalysis` takes one mode, plus `combined` as the special
 * case for equipment-and-abilities, plus a list of extra candidates it ranks
 * beside whatever the mode generated. So a multi-dimension selection is one
 * mode — chosen so the equipment path keeps its forced labyrinth armor
 * candidates — and the rest generated by the caller and handed over as extras.
 *
 * @param {string[]} dimensions - Checked dimension keys
 * @returns {{upgradeMode: string, extraModes: string[]}}
 */
export function planLabSingleTargetModes(dimensions) {
    // `ability_order` never becomes a mode either: it is a separate pass over the same fights (see `planLabUpgradeRun`).
    // `labyrinth_buff` never becomes a mode: the single-fight analysis generates
    // the combat token buffs itself, unconditionally, and has done since before
    // there was a box for them. Handing it the key as a mode would ask the
    // generator for a set it has no branch for and get an empty list back.
    const dims = [
        ...new Set(
            (dimensions || []).filter(
                (key) => LAB_UPGRADE_DIMENSION_KEYS.includes(key) && key !== 'labyrinth_buff' && key !== 'ability_order'
            )
        ),
    ];
    // Nothing for the analysis to generate. `none` matches no branch in the
    // generator, so it produces an empty candidate list rather than quietly
    // falling back to equipment and ranking gear nobody asked about.
    if (!dims.length) return { upgradeMode: 'none', extraModes: [] };

    if (dims.includes('equipment') && dims.includes('ability_level')) {
        return {
            upgradeMode: 'combined',
            extraModes: dims.filter((key) => key !== 'equipment' && key !== 'ability_level'),
        };
    }

    // Equipment first when it is in, so the forced labyrinth armor candidates —
    // which only the `equipment` branch adds — are still generated
    const primary = dims.includes('equipment') ? 'equipment' : dims[0];
    return { upgradeMode: primary, extraModes: dims.filter((key) => key !== primary) };
}

/**
 * Turn a selection into the analysis to run.
 *
 * @param {Object} params
 * @param {string[]} params.dimensions - Checked dimensions
 * @param {string} params.scopeMode - `current` | `all` | `selected`
 * @param {string[]} [params.chosenMonsters] - Ticked monsters, for `selected`
 * @param {string[]} [params.allMonsters] - Every labyrinth fight's monster hrid
 * @param {string} [params.configureMonsterHrid] - The Configure tab's monster
 * @returns {Object} `{ kind, error, monsterHrids, dropped, upgradeMode, extraModes, modes, includeAbilityOrder,
 *   orderOnly }` where `kind` is `single`, `allFights` or `none`
 */
export function planLabUpgradeRun({
    dimensions = [],
    scopeMode = 'current',
    chosenMonsters = [],
    allMonsters = [],
    configureMonsterHrid = '',
} = {}) {
    const targetCount = labScopeTargetCount(scopeMode, allMonsters.length, chosenMonsters.length);
    const availability = labDimensionAvailability(scopeMode, targetCount);

    const requested = [...new Set((dimensions || []).filter((key) => LAB_UPGRADE_DIMENSION_KEYS.includes(key)))];
    const kept = requested.filter((key) => availability[key]?.enabled);
    const dropped = requested.filter((key) => !availability[key]?.enabled);

    if (!kept.length) {
        return {
            kind: 'none',
            dropped,
            error: requested.length
                ? 'Every checked upgrade type is unavailable for this target scope.'
                : 'Check at least one upgrade type to include.',
        };
    }

    // Ability order is a pass of its own over the same fights, not a candidate set the analysis generates, so it
    // is carried beside the plan. `orderOnly` is a run with nothing else checked: no table, just the section.
    const includeAbilityOrder = kept.includes('ability_order');
    const analysisKept = kept.filter((key) => key !== 'ability_order');
    const orderOnly = includeAbilityOrder && !analysisKept.length;

    if (scopeMode === 'current') {
        if (!configureMonsterHrid) {
            return { kind: 'none', dropped, error: 'Select a monster in the Configure tab first.' };
        }
        return {
            kind: 'single',
            dropped,
            monsterHrids: [configureMonsterHrid],
            includeAbilityOrder,
            orderOnly,
            ...planLabSingleTargetModes(analysisKept),
        };
    }

    // Subset order follows the labyrinth's own fight order rather than click
    // order, so two selections of the same rooms produce the same run
    const monsterHrids =
        scopeMode === 'all' ? [...allMonsters] : allMonsters.filter((hrid) => chosenMonsters.includes(hrid));

    if (!monsterHrids.length) {
        return {
            kind: 'none',
            dropped,
            error:
                scopeMode === 'selected'
                    ? 'Tick at least one target to analyze.'
                    : 'No labyrinth fights found — set combat skip levels in the game (or enter the labyrinth) so fights have room levels.',
        };
    }

    return { kind: 'allFights', dropped, monsterHrids, modes: analysisKept, includeAbilityOrder, orderOnly };
}
