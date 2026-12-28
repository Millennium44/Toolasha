/**
 * The replay lab's proof (plan section 6): each of ten past bugs put back alone, drawn against the healthy build, and a
 * table of which the checks caught. Then the healthy build against its own earlier run: same flags twice, or not.
 *
 *     node scripts/replay-lab/proof/prove.mjs [--healthy <ref>] [--only 1,4,healthy] [--table]
 *
 * About three hours in full. `--only` runs a part again; the table is always made of everything run so far on that
 * healthy commit, and `--table` prints it without running anything. Results and pictures: `.cache/replay-lab/proof/<commit>/`.
 *
 * The healthy side is drawn once and kept (`run.mjs`), so the last part, the healthy build drawn again and held against
 * what was kept, also shows whether keeping it is sound.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { constants, setPriority } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { build } from '../run.mjs';
import { barePath } from '../sheet.js';
import { applyEdits, BUGS, judge, LINE, verdict } from './mutations.js';

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

/** The healthy build drawn again: every folder and view a bug is judged in, those with the same views together */
export function healthyRuns(bugs) {
    const views = new Map();
    for (const bug of bugs) {
        for (const folder of bug.folders) {
            if (!views.has(folder)) views.set(folder, new Set());
            for (const view of bug.views) views.get(folder).add(view);
        }
    }
    const runs = new Map();
    for (const [folder, set] of views) {
        const key = [...set].sort().join(',');
        runs.set(key, [...(runs.get(key) ?? []), folder]);
    }
    return [...runs].map(([key, folders]) => ({ folders, views: key.split(',') }));
}

/** One run of the lab, its folder moved to `to`. Says whether it ran to its end: a busy machine can fail a browser's start */
function draw({ current, healthy, folders, views, to }) {
    const args = [`--current=${current}`, `--against=${healthy}`, `--folder=${folders}`, `--views=${views}`];
    const child = spawnSync(process.execPath, [join(ROOT, 'scripts/replay-lab/run.mjs'), '--browser=both', ...args], {
        encoding: 'utf8',
        maxBuffer: 1 << 28,
    });
    console.log(child.stdout.split('\n').slice(-8).join('\n'), child.stderr.slice(-2000));
    const sheet = child.stdout.match(/^sheet: (.+)$/m)?.[1].trim();
    if (child.status !== 0 || !sheet) return false;
    rmSync(to, { recursive: true, force: true });
    renameSync(dirname(sheet), to);
    return true;
}

/** Once more when it broke, and then on to the next: the table says `NOT RUN` of what is missing */
const drawOrSay = (run) => draw(run) || draw(run) || console.log(`BROKE TWICE: ${run.to}`);

const read = (folder) => {
    const file = join(folder, 'results.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
};

const flagWords = ({ check, side, path, text, by, scene, places }) =>
    `${check}${side ? ` ${side}` : ''} by ${by} px on ${path} "${text.slice(0, 40)}" in ${scene} [${places.join(', ')}]`;

/** Prints the table and what is left to a person, from whatever has been run */
function report(out) {
    let caught = 0;
    let judged = 0;
    let company = 0;
    for (const bug of BUGS) {
        const result = read(join(out, `bug-${bug.n}`));
        if (!result) {
            console.log(`\n${bug.n}. ${bug.commit} NOT RUN`);
            continue;
        }
        const seen = judge(bug, result);
        judged++;
        caught += seen.caught;
        company += seen.company.length;
        console.log(`\n${bug.n}. ${bug.commit} ${seen.caught ? 'CAUGHT' : 'NOT CAUGHT'}: ${bug.what}`);
        console.log(
            `   counts on: ${bug.why}; expected ${bug.expect}; pictures changed in: ${seen.drew.join(', ') || 'none'}`
        );
        if (bug.unlike) console.log(`   ${bug.unlike}`);
        for (const flag of seen.by) console.log(`   by   ${flagWords(flag)}`);
        for (const flag of seen.company) console.log(`   with ${flagWords(flag)}`);
        for (const failure of seen.failed)
            console.log(`   failed: ${failure.scene} ${failure.where}: ${failure.reason}`);
    }
    const healthy = healthyRuns(BUGS).map((_, i) => read(join(out, `healthy-${i + 1}`)));
    const have = healthy.filter(Boolean);
    const sum = (count) => have.reduce((all, result) => all + count(result), 0);
    const sceneViews = sum((result) => result.compared.length);
    const fresh = sum((result) => result.flags.fresh.length);
    const gone = sum((result) => result.flags.gone.length);
    const elements = new Map();
    for (const { row, places } of have.flatMap((result) => [...result.flags.same, ...result.flags.fresh])) {
        const key = `${row.check} ${row.side ?? ''} ${barePath(row.path)}`;
        if (!elements.has(key)) elements.set(key, { row, places: new Set(), scenes: new Set() });
        for (const place of places) elements.get(key).places.add(place);
        elements.get(key).scenes.add(row.scene);
    }
    console.log(
        `\nThe healthy build again: ${sceneViews} scene views, ${fresh} new flags, ${gone} gone, ${sum((r) => r.failures.length)} failures`
    );
    for (const { scene, place, phase, pixels } of have.flatMap((result) => result.changed)) {
        console.log(`   other picture: ${scene} ${place} ${phase}, ${pixels} pixels`);
    }
    console.log(`Flags it always has, by element (${elements.size}), each to be given a reason by eye:`);
    for (const [key, { row, places, scenes }] of elements) {
        console.log(
            `   ${scenes.size} scenes: ${key} by ${row.by} px "${row.text.slice(0, 40)}" [${[...places].join(', ')}] ${row.scene}`
        );
    }
    const complete = judged === BUGS.length && have.length === healthy.length;
    const said = verdict({ caught, sceneViews, unexplained: fresh + company, sameTwice: complete && !fresh && !gone });
    console.log(
        `\n${caught} of ${judged} caught, ${LINE.catches} of ${BUGS.length} needed: ${said.enough ? 'met' : 'NOT MET'}`
    );
    console.log(
        `new flags beside the bugs, before a person gave reasons: ${fresh + company} (${LINE.viewsPerFlag} scene views allow one)`
    );
    console.log(`same flags twice: ${said.sameTwice ? 'yes' : complete ? 'NO' : 'not run in full'}`);
    if (caught < LINE.catches && complete) console.log('Below the line: a picture tool. Its flags are no verdict.');
}

function main() {
    setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
    const { values: args } = parseArgs({
        options: { healthy: { type: 'string' }, only: { type: 'string' }, table: { type: 'boolean', default: false } },
    });
    const healthy = git('rev-parse', '--verify', args.healthy ?? git('merge-base', 'HEAD', 'main'));
    const out = join(ROOT, '.cache', 'replay-lab', 'proof', healthy.slice(0, 9));
    if (args.table) return report(out);
    const only = args.only?.split(',');
    const chosen = BUGS.filter(({ n }) => !only || only.includes(String(n)));

    // Every edit is tried before anything is built: one that no longer fits ends it here
    const broken = new Map();
    for (const bug of chosen) {
        const source = git('show', `${healthy}:${bug.file}`);
        try {
            broken.set(bug, applyEdits(source, bug.edits));
        } catch (error) {
            throw new Error(`bug ${bug.n} (${bug.commit}) cannot be put back in ${bug.file}: ${error.message}`);
        }
    }

    const tree = join(out, 'tree');
    const builds = join(out, 'builds');
    mkdirSync(out, { recursive: true });
    git('worktree', 'add', '--detach', tree, healthy);
    try {
        for (const [bug, text] of broken) {
            const file = join(tree, bug.file);
            const was = readFileSync(file, 'utf8');
            writeFileSync(file, text);
            build(tree, join(builds, `bug-${bug.n}`));
            writeFileSync(file, was);
        }
        if (!only || only.includes('healthy')) build(tree, join(builds, 'healthy'));
    } finally {
        git('worktree', 'remove', '--force', tree);
    }

    for (const bug of chosen) {
        console.log(`\n== bug ${bug.n}`);
        const { folders, views, n } = bug;
        drawOrSay({ current: join(builds, `bug-${n}`), healthy, folders, views, to: join(out, `bug-${n}`) });
    }
    if (!only || only.includes('healthy')) {
        for (const [i, { folders, views }] of healthyRuns(BUGS).entries()) {
            console.log(`\n== healthy, ${folders.join(', ')}`);
            drawOrSay({ current: join(builds, 'healthy'), healthy, folders, views, to: join(out, `healthy-${i + 1}`) });
        }
    }
    report(out);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
