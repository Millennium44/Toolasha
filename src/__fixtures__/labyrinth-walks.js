/**
 * Labyrinth floors walked with the Next button, recorded on the TEST server with the tool's own step log. The run names are
 * made up, and character, run and page ids, times, loadouts and loot are left out.
 *
 * A row holds what changed since the row before it:
 * - `set`: the settings in force, as the walkers take them. They were recorded before `pathTieBreak` was a choice, when
 *   Path took the route that uncovers more, so the replay sets that
 * - `held`: torches, shrouds and beacons; `queue`: the game's path
 * - `cells`: rooms as `<letter><level>:<subject>` (c fight, s skilling, t chest, d exit, x cleared, empty hidden); a
 *   trailing `*` marks a room entered before
 * - `odds`: clear chance in percent and expected seconds of a room, as the tool had them. A room it logged no chance for
 *   has that of the nearest level of its kind logged in the same run
 * - `press`: what the Next button said when it was pressed on this row. Rooms are `column,row` from 1
 */

const KINDS = { c: 'combat', s: 'skilling', t: 'treasure', d: 'exit', x: null };

/** @returns {Object} One room as the walkers take it */
function cellOf(word, odds) {
    const [, letter, level, subject = null, entered] = /^([a-z]?)(\d*)(?::([^*]+))?(\*?)$/.exec(word);
    const [percent = null, seconds = null] = odds[word.replace('*', '')] ?? [];
    return {
        kind: KINDS[letter] ?? null,
        subject,
        level: level ? Number(level) : null,
        revealed: letter !== '',
        cleared: letter === 'x',
        entered: entered === '*',
        chance: percent === null ? null : percent / 100,
        seconds,
    };
}

/** What a press label asks for: an action and, where the label names one, its room */
function askedFor(label, cols) {
    const [, verb, x, y, picked] = /^([a-z ]+?)(?: (\d+),(\d+))?(?: (beacon|shroud))?$/.exec(label);
    const idx = x === undefined ? undefined : (Number(y) - 1) * cols + Number(x) - 1;
    const action =
        { queue: 'enter', 'next floor': 'descend', beacons: 'beacon', pick: picked, 'wait for': 'wait' }[verb] ?? verb;
    return { action, idx, arms: ['beacon', 'shroud', 'beacons'].includes(verb) };
}

/**
 * Walk a recorded floor row by row and ask `nextStep` at every press. The walker draws its own route and carries it over
 * the rows, as the button does; beacons it would place count only where the button was pressed for one.
 * @returns {Array<{walk: string, floor: number, label: string, same: boolean, said: Object}>}
 */
export function replayWalk(walk, nextStep) {
    const words = new Array(walk.cols * walk.cols).fill('');
    const now = { odds: {}, held: [null, null, null], queue: [], set: {} };
    const ask = (state) => nextStep(state, { pathTieBreak: 'reveals', ...now.set });
    const out = [];
    let notes = null;
    for (const row of walk.rows) {
        for (const [idx, word] of Object.entries(row.cells ?? {})) words[idx] = word;
        Object.assign(now, row, { odds: { ...now.odds, ...row.odds } });
        const [torch, shroud, beacon] = now.held;
        const state = {
            floor: walk.floor,
            cols: walk.cols,
            cells: words.map((word) => cellOf(word, now.odds)),
            held: { torch, shroud, beacon },
            // Not recorded; only expert ones hold on these floors
            shroudTier: 'expert',
            queue: now.queue,
        };
        // Between presses only the route is kept up to date
        const idle = ask({ ...state, notes });
        const kept = notes;
        notes = idle.notes;
        if (idle.action === 'beacon') {
            const { beacons = null, beaconsTried = false, reveal = null } = kept ?? {};
            const placed = beacons?.placed ?? [];
            notes = { ...notes, beaconsTried, reveal, beacons: beacons && { ...notes.beacons, placed } };
        }
        for (const label of row.press ?? []) {
            const asked = askedFor(label, walk.cols);
            const said = ask({ ...state, notes });
            const waits = said.action === 'stop' || said.why === 'queued';
            const same =
                asked.action === 'wait'
                    ? waits
                    : !waits && said.action === asked.action && (asked.idx === undefined || said.idx === asked.idx);
            const { notes: after, ...step } = said;
            out.push({ walk: walk.name, floor: walk.floor, label, same, said: step });
            // Arming a supply and picking its room are two presses of one step: the second one carries it out
            if (!asked.arms && same) notes = after;
        }
    }
    return out;
}

/* prettier-ignore */
export const WALKS = [
    {
        name: "run a",
        floor: 11,
        cols: 8,
        rows: [
            {"set":{"pathPct":9,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":5,"beaconPathFirst":true,"beaconOptions":{"priority":"holes","routes":2,"nearExit":false},"skipBeacons":{"max":2,"runs":null}},"held":[6,12,12],"cells":{"0":"x","1":"s238:foraging","8":"x","9":"x","10":"s229:brewing","16":"s240:cooking","17":"s238:enhancing"},"odds":{"s238:foraging":[100],"s229:brewing":[100],"s240:cooking":[100,48],"s238:enhancing":[100]}},
            {"held":[6,11,12],"cells":{"16":"x","24":"s220:enhancing"},"odds":{"s220:enhancing":[100,18]}},
            {"held":[6,11,11],"cells":{"11":"t229","18":"s236:alchemy","19":"s232:cheesesmithing","20":"t228","25":"c233:giant_mantis","26":"c224:pyre_hunter","27":"t240","28":"c237:pyre_hunter","29":"c220:pyre_hunter","34":"s237:cooking","35":"s221:crafting","36":"c228:mimic","43":"c224:giant_mantis"},"odds":{"s236:alchemy":[100],"s232:cheesesmithing":[100],"c233:giant_mantis":[100],"c224:pyre_hunter":[100],"c237:pyre_hunter":[100],"c220:pyre_hunter":[100],"s237:cooking":[100],"s221:crafting":[100],"c228:mimic":[100],"c224:giant_mantis":[100]}},
            {"held":[6,11,10],"cells":{"30":"c226:frost_sniper","37":"c230:giant_mantis","38":"c227:mimic","39":"s224:tailoring","44":"c238:salamander","45":"t236","46":"c223:siren","47":"s236:woodcutting","53":"c238:giant_scorpion","54":"s222:cooking","55":"c222:mimic","62":"c220:giant_scorpion"},"odds":{"c226:frost_sniper":[100],"c230:giant_mantis":[100],"c227:mimic":[100],"s224:tailoring":[100],"c238:salamander":[100],"c223:siren":[100],"s236:woodcutting":[100],"c238:giant_scorpion":[100],"s222:cooking":[100],"c222:mimic":[100],"c220:giant_scorpion":[100]},"press":["queue 1,4"]},
            {"set":{"pathPct":9,"unknownMode":"shroud","beaconCount":5,"beaconPlanFor":5,"beaconPathFirst":true,"beaconOptions":{"priority":"holes","routes":2,"nearExit":false},"skipBeacons":{"max":2,"runs":null}},"queue":[24],"press":["beacon 1,6","pick 1,6 beacon"]},
            {"held":[6,11,9],"cells":{"32":"s230:cheesesmithing","33":"s232:cooking","40":"s222:woodcutting","41":"s231:woodcutting","42":"t233","48":"s225:milking","49":"c228:salamander","56":"s221:foraging"},"odds":{"s230:cheesesmithing":[100],"s232:cooking":[100],"s222:woodcutting":[100],"s231:woodcutting":[100],"s225:milking":[100],"c228:salamander":[100],"s221:foraging":[100]}},
            {},
            {},
            {"press":["beacon 7,2","pick 7,2 beacon"]},
        ],
    },
    {
        name: "run b",
        floor: 3,
        cols: 6,
        rows: [
            {"set":{"pathPct":30,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[71,0,0],"cells":{"0":"x","1":"x","2":"x","3":"x","4":"x","5":"x","6":"x","7":"s70:crafting","8":"s60:brewing","9":"s80:cooking","10":"c70:giant_mantis","11":"x","12":"x","13":"c67:siren","17":"s80:cooking","18":"s71:alchemy"},"odds":{"s70:crafting":[100],"s60:brewing":[100],"s80:cooking":[100,26],"s71:alchemy":[100]},"press":["queue 6,3"]},
        ],
    },
    {
        name: "run c",
        floor: 1,
        cols: 4,
        rows: [
            {"set":{"pathPct":30,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[100,0,5],"cells":{"0":"x","1":"t40","4":"s22:woodcutting"},"odds":{"s22:woodcutting":[100]}},
            {"held":[100,0,4],"cells":{"6":"s39:milking","9":"s33:milking","10":"c30:giant_scorpion","11":"c25:siren","14":"c21:siren"},"odds":{"s39:milking":[100],"s33:milking":[100,9],"c30:giant_scorpion":[100,4],"c25:siren":[100,6],"c21:siren":[100]},"press":["pick 2,2 beacon"]},
            {"held":[100,0,3],"cells":{"5":"c20:salamander"},"odds":{"c20:salamander":[100,7]},"press":["queue 2,1"]},
            {"queue":[1],"press":["queue 2,2"]},
            {"queue":[1,5],"press":["queue 2,3"]},
            {"queue":[1,5,9],"press":["queue 3,3"]},
            {"queue":[1,5,9,10],"press":["queue 4,3"]},
            {"queue":[1,5,9,10,11],"press":["queue 4,4"]},
        ],
    },
    {
        name: "run c",
        floor: 2,
        cols: 5,
        rows: [
            {"set":{"pathPct":30,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[94,0,3],"cells":{"0":"x","1":"c56:shadow_archer","5":"s51:enhancing"},"odds":{"c56:shadow_archer":[100,12],"s51:enhancing":[100,20]}},
            {"held":[94,0,2],"cells":{"7":"c53:dryad","11":"c40:giant_mantis","12":"s59:milking","13":"t59","17":"s48:tailoring"},"odds":{"c53:dryad":[100],"c40:giant_mantis":[100,6],"s59:milking":[100],"s48:tailoring":[100,16]}},
            {"queue":[5]},
            {"held":[93,0,2],"cells":{"5":"s51:enhancing*"}},
            {"queue":[],"cells":{"5":"x","6":"s48:milking","10":"s47:woodcutting"},"odds":{"s48:milking":[100],"s47:woodcutting":[100,15]}},
            {"held":[93,0,1],"cells":{"3":"t60","8":"c43:frost_sniper","9":"s56:brewing"},"odds":{"c43:frost_sniper":[100],"s56:brewing":[100]},"press":["beacons","pick 3,4 beacon"]},
            {"held":[93,0,0],"cells":{"16":"s41:cooking","18":"s50:woodcutting","22":"c44:cyclops"},"odds":{"s41:cooking":[100,12],"s50:woodcutting":[100,15],"c44:cyclops":[100]},"press":["queue 1,3"]},
            {"queue":[10],"press":["queue 2,3"]},
            {"queue":[10,11],"press":["queue 2,4"]},
            {"queue":[10,11,16],"press":["queue 3,4"]},
            {"queue":[10,11,16,17],"press":["queue 4,4"]},
            {"queue":[10,11,16,17,18],"press":["wait for 5,4","wait for 5,4"]},
            {"held":[92,0,0],"cells":{"10":"s47:woodcutting*"}},
            {"queue":[11,16,17,18],"cells":{"10":"x","15":"s54:milking"},"odds":{"s54:milking":[100,20]}},
            {"held":[91,0,0],"cells":{"11":"c40:giant_mantis*"}},
            {"queue":[16,17,18],"cells":{"11":"x"}},
            {"held":[90,0,0],"cells":{"16":"s41:cooking*"}},
            {"queue":[17,18],"cells":{"16":"x","21":"c51:mimic"},"odds":{"c51:mimic":[100]}},
            {"held":[89,0,0],"cells":{"17":"s48:tailoring*"}},
            {"queue":[18],"cells":{"17":"x"}},
            {"held":[88,0,0],"cells":{"18":"s50:woodcutting*"}},
            {"queue":[],"cells":{"18":"x","19":"s42:enhancing","23":"s45:alchemy"},"odds":{"s42:enhancing":[100,19],"s45:alchemy":[100,15]},"press":["queue 5,4"]},
            {"queue":[19],"press":["queue 5,5"]},
        ],
    },
    {
        name: "run d",
        floor: 1,
        cols: 4,
        rows: [
            {"set":{"pathPct":30,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[100,0,5],"cells":{"0":"x","1":"s27:cheesesmithing","4":"t22"},"odds":{"s27:cheesesmithing":[100]}},
            {"held":[100,0,4],"cells":{"6":"s39:brewing","9":"c36:salamander","10":"c25:siren","11":"s20:foraging","14":"s36:foraging"},"odds":{"s39:brewing":[100,12],"c36:salamander":[100],"c25:siren":[100,6],"s20:foraging":[100],"s36:foraging":[100,6]},"press":["beacons","pick 2,2 beacon"]},
            {"held":[100,0,3],"cells":{"5":"c26:salamander"},"odds":{"c26:salamander":[100,12]},"press":["queue 1,2"]},
            {"queue":[4],"press":["queue 2,2"]},
            {"queue":[4,5],"press":["queue 3,2"]},
            {"queue":[4,5,6],"press":["queue 3,3"]},
            {"queue":[4,5,6,10],"press":["queue 3,4"]},
            {"queue":[4,5,6,10,14],"press":["queue 4,4"]},
        ],
    },
    {
        name: "run e",
        floor: 1,
        cols: 4,
        rows: [
            {"set":{"pathPct":30,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[100,0,3],"cells":{"0":"x","1":"c39:shadow_archer","4":"c26:pyre_hunter"},"odds":{"c39:shadow_archer":[100,45],"c26:pyre_hunter":[100]}},
            {"queue":[1]},
            {"held":[99,0,3],"cells":{"1":"c39:shadow_archer*"}},
            {"held":[99,0,2],"cells":{"6":"s37:foraging","9":"s31:woodcutting","10":"c22:mimic","11":"s25:crafting","14":"s35:enhancing"},"odds":{"s37:foraging":[100,19],"s31:woodcutting":[100,9],"c22:mimic":[100,11],"s25:crafting":[100,8],"s35:enhancing":[100,9]}},
            {"queue":[],"cells":{"1":"x","2":"s39:alchemy","5":"t20"},"odds":{"s39:alchemy":[100,19]},"press":["queue 2,2"]},
            {"queue":[5],"press":["queue 2,3"]},
            {"queue":[5,9],"press":["queue 3,3"]},
            {"queue":[5,9,10],"press":["queue 4,3"]},
            {"queue":[5,9,10,11],"press":["queue 4,4"]},
            {"queue":[5,9,10,11,15]},
            {"held":[98,0,2],"queue":[9,10,11,15],"cells":{"5":"x"}},
            {"held":[97,0,2],"cells":{"9":"s31:woodcutting*"}},
            {"queue":[10,11,15],"cells":{"8":"s26:milking","9":"x","13":"s37:enhancing"},"odds":{"s26:milking":[100],"s37:enhancing":[100,19]}},
            {"held":[96,0,2],"cells":{"10":"c22:mimic*"}},
            {"queue":[11,15],"cells":{"10":"x"}},
            {"held":[95,0,2],"cells":{"11":"s25:crafting*"}},
            {"queue":[15],"cells":{"7":"s30:enhancing","11":"x","15":"d31"},"odds":{"s30:enhancing":[100,9]}},
            {"held":[94,0,2],"queue":[],"cells":{"15":"x"},"press":["next floor"]},
        ],
    },
    {
        name: "run f",
        floor: 2,
        cols: 5,
        rows: [
            {"set":{"pathPct":9,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[89,3,4],"cells":{"0":"x","1":"c44:cyclops","5":"s43:woodcutting"},"odds":{"c44:cyclops":[0.6,21563],"s43:woodcutting":[100,45]}},
            {"held":[89,3,3],"cells":{"12":"s40:woodcutting","13":"c45:pyre_hunter","14":"s57:cooking","17":"c46:siren","18":"c51:dryad","19":"s52:milking","22":"s48:crafting","23":"s58:crafting","24":"d60"},"odds":{"s40:woodcutting":[100,36],"c45:pyre_hunter":[0.6,21563],"s57:cooking":[100,59],"c46:siren":[0.6,21563],"c51:dryad":[0],"s52:milking":[100,41],"s48:crafting":[100],"s58:crafting":[100,59]}},
            {"held":[89,3,2],"cells":{"6":"c51:frost_sniper","10":"c52:shadow_archer","11":"s41:enhancing"},"odds":{"c51:frost_sniper":[0],"c52:shadow_archer":[0,118],"s41:enhancing":[100,26]}},
            {"held":[89,2,2],"cells":{"10":"x","15":"s55:tailoring"},"odds":{"s55:tailoring":[100,59]},"press":["queue 1,2"]},
            {"queue":[5],"press":["queue 2,3"]},
            {"queue":[5,11],"press":["queue 3,3"]},
            {"queue":[5,11,12],"press":["shroud 4,3","pick 4,3 shroud"]},
            {"held":[89,1,2],"cells":{"8":"c42:giant_scorpion","13":"x"},"odds":{"c42:giant_scorpion":[0.6,21563]}},
            {"held":[88,1,2],"cells":{"5":"s43:woodcutting*"}},
            {"queue":[11,12],"cells":{"5":"x"}},
            {"held":[87,1,2],"cells":{"11":"s41:enhancing*"}},
            {"queue":[12],"cells":{"11":"x","16":"c53:cyclops"},"odds":{"c53:cyclops":[0]}},
            {"held":[86,1,2],"cells":{"12":"s40:woodcutting*"}},
            {"queue":[],"cells":{"7":"t55","12":"x"},"press":["queue 5,3"]},
            {"queue":[14],"press":["queue 5,4","queue 5,4","queue 5,4"]},
            {"queue":[14,19]},
            {"held":[85,1,2],"cells":{"14":"s57:cooking*"}},
            {"queue":[19],"cells":{"9":"s49:crafting","14":"x"},"odds":{"s49:crafting":[100]}},
            {"held":[84,1,2],"cells":{"19":"s52:milking*"}},
            {"queue":[],"cells":{"19":"x"},"press":["queue 5,5"]},
        ],
    },
    {
        name: "run g",
        floor: 1,
        cols: 4,
        rows: [
            {"set":{"pathPct":9,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[83,4,5],"cells":{"0":"x","1":"c26:dryad","4":"s29:alchemy"},"odds":{"c26:dryad":[0],"s29:alchemy":[100,15]}},
            {"held":[83,4,4],"cells":{"5":"s40:foraging","6":"s39:foraging","7":"c25:giant_scorpion","9":"s29:brewing","10":"c21:giant_mantis","11":"s39:brewing","13":"s29:foraging","14":"s29:cheesesmithing","15":"d38"},"odds":{"s40:foraging":[100,35],"s39:foraging":[100,35],"c25:giant_scorpion":[0],"s29:brewing":[100,32],"c21:giant_mantis":[0],"s39:brewing":[100,35],"s29:foraging":[100,26],"s29:cheesesmithing":[100,32]},"press":["queue 1,2"]},
            {"queue":[4]},
            {"held":[82,4,4],"cells":{"4":"s29:alchemy*"}},
            {"queue":[],"cells":{"4":"x","8":"c36:dryad"},"odds":{"c36:dryad":[0]}},
            {"press":["queue 2,2"]},
            {"queue":[5],"press":["queue 2,3"]},
            {"queue":[5,9],"press":["queue 2,4"]},
            {"queue":[5,9,13],"press":["queue 3,4"]},
            {"queue":[5,9,13,14],"press":["queue 4,4"]},
        ],
    },
    {
        name: "run g",
        floor: 2,
        cols: 5,
        rows: [
            {"set":{"pathPct":9,"unknownMode":"shroud","beaconCount":0,"beaconPlanFor":0,"beaconPathFirst":true,"beaconOptions":{"priority":"rooms","routes":2,"nearExit":false}},"held":[77,4,4],"cells":{"0":"x","1":"s55:woodcutting","5":"c59:frost_sniper"},"odds":{"s55:woodcutting":[100,56],"c59:frost_sniper":[0,109]}},
            {"held":[77,4,3],"cells":{"12":"s43:brewing","13":"c42:salamander","14":"t42","17":"s52:brewing","18":"c46:siren","19":"c48:frost_sniper","22":"c46:salamander","23":"c48:pyre_hunter","24":"d49"},"odds":{"s43:brewing":[100,44],"c42:salamander":[0],"s52:brewing":[100],"c46:siren":[0],"c48:frost_sniper":[0,122],"c46:salamander":[0],"c48:pyre_hunter":[0]},"press":["beacons","pick 2,2 beacon"]},
            {"held":[77,4,2],"cells":{"2":"c59:frost_sniper","6":"c56:mimic","7":"s50:alchemy","10":"c49:mimic","11":"c56:salamander"},"odds":{"c56:mimic":[0],"s50:alchemy":[100,26],"c49:mimic":[0,122],"c56:salamander":[0]},"press":["queue 2,1"]},
            {"queue":[1]},
            {"held":[76,4,2],"cells":{"1":"s55:woodcutting*"}},
            {"queue":[],"cells":{"1":"x"},"press":["shroud 3,1","pick 3,1 shroud"]},
            {"held":[76,3,2],"cells":{"2":"x","3":"s43:cheesesmithing"},"odds":{"s43:cheesesmithing":[100,44]},"press":["queue 3,2"]},
            {"queue":[7],"press":["queue 3,3"]},
            {"queue":[7,12]},
            {"held":[75,3,2],"cells":{"7":"s50:alchemy*"}},
            {"queue":[12],"cells":{"7":"x","8":"s60:alchemy"},"odds":{"s60:alchemy":[100,27]}},
            {"held":[74,3,2],"cells":{"12":"s43:brewing*"}},
            {"queue":[],"cells":{"12":"x"},"press":["queue 4,2"]},
            {"queue":[8]},
            {"held":[73,3,2],"cells":{"8":"s60:alchemy*"},"press":["beacon 5,2","pick 5,2 beacon"]},
            {"held":[73,3,1],"cells":{"4":"c43:shadow_archer","9":"s52:cooking"},"odds":{"c43:shadow_archer":[0],"s52:cooking":[100,58]}},
            {"queue":[],"cells":{"8":"x"},"press":["queue 5,2"]},
            {"queue":[9]},
            {"held":[72,3,1],"cells":{"9":"s52:cooking*"},"press":["queue 5,3"]},
            {"queue":[9,14],"press":["shroud 5,4","pick 5,4 shroud"]},
            {"held":[72,2,1],"cells":{"19":"x"}},
            {"queue":[14],"cells":{"9":"x"}},
            {"held":[71,2,1],"queue":[],"cells":{"14":"x"},"press":["queue 5,5"]},
        ],
    },
];
