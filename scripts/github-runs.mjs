#!/usr/bin/env node
// Reads what GitHub answers about the CI runs of one commit. scripts/github-suite.sh does the asking; the decisions
// are here so they can be tested on GitHub's own JSON.
//
//   node scripts/github-runs.mjs passed <sha>                         ids of its runs that ended in success
//   node scripts/github-runs.mjs known <sha> <mine|shared>            run ids that say nothing about the next push
//   node scripts/github-runs.mjs verdict <sha> <known ids, commas>    "<state> <id> <conclusion> <url>"
//   node scripts/github-runs.mjs full                                 "yes" when every job, tests included, passed
//   node scripts/github-runs.mjs failed                               "<job id> <job name>" for each job that did not
//
// The JSON comes on stdin; the first three read a list of runs, the last two a list of jobs. A pass is one thing only:
// a finished push run of ci.yml on exactly this commit that ended in success. Everything else is something else.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The temporary branch a commit is tested on. */
export const gateBranch = (sha) => `gate/${sha}`;

/**
 * The runs that tested exactly this commit, newest first. A pull request's run carries the head's sha but checks out
 * the head merged with main, so it does not count.
 */
function pushRuns(json, sha) {
    if (!Array.isArray(json?.workflow_runs)) throw new Error('not a list of runs');
    return json.workflow_runs
        .filter(
            (run) =>
                run.head_sha === sha &&
                run.event === 'push' &&
                String(run.path).split('@')[0] === '.github/workflows/ci.yml'
        )
        .sort((a, b) => b.id - a.id);
}

const succeeded = (run) => run.status === 'completed' && run.conclusion === 'success';

/** Ids of the runs of this commit, on any branch, that ended in success. */
export const passedRuns = (json, sha) =>
    pushRuns(json, sha)
        .filter(succeeded)
        .map((run) => run.id);

/**
 * Runs from before the push, whose result is not this run's. On a branch another gates run made, one still going is
 * the one to wait for.
 */
export const knownRuns = (json, sha, shared) =>
    pushRuns(json, sha)
        .filter((run) => !shared || run.status === 'completed')
        .map((run) => run.id);

/**
 * What the run of this commit on its temporary branch says so far.
 * @returns {{state: 'none'|'running'|'passed'|'failed'|'unusable', run?: Object}} `unusable`: it ended without testing
 *   everything (cancelled, skipped, out of time), so the suite still has to run somewhere
 */
export function verdict(json, sha, known = []) {
    const run = pushRuns(json, sha).find((r) => r.head_branch === gateBranch(sha) && !known.includes(r.id));
    if (!run) return { state: 'none' };
    if (run.status !== 'completed') return { state: 'running', run };
    if (succeeded(run)) return { state: 'passed', run };
    const unusable = ['cancelled', 'skipped', 'stale', 'timed_out'].includes(run.conclusion);
    return { state: unusable ? 'unusable' : 'failed', run };
}

const jobsOf = (json) => {
    if (!Array.isArray(json?.jobs)) throw new Error('not a list of jobs');
    return json.jobs;
};

/** Whether every job passed and the test suite was among them. */
export function isFullRun(json) {
    const jobs = jobsOf(json);
    return (
        jobs.length === json.total_count &&
        jobs.some((job) => /^test\b/.test(job.name)) &&
        jobs.every((job) => job.status === 'completed' && job.conclusion === 'success')
    );
}

/** The jobs that did not pass. The closing job, which only repeats that another failed, is left out. */
export function failedJobs(json) {
    const failed = jobsOf(json).filter((job) => !['success', 'skipped'].includes(job.conclusion));
    const own = failed.filter((job) => job.name !== 'lint-and-build');
    return own.length > 0 ? own : failed;
}

function main([mode, sha, arg]) {
    const json = JSON.parse(readFileSync(0, 'utf8'));
    if (mode === 'passed') return passedRuns(json, sha).join('\n');
    if (mode === 'known') return knownRuns(json, sha, arg === 'shared').join(',');
    if (mode === 'verdict') {
        const { state, run } = verdict(json, sha, (arg || '').split(',').filter(Boolean).map(Number));
        return [state, run?.id ?? '-', run?.conclusion ?? '-', run?.html_url ?? '-'].join(' ');
    }
    if (mode === 'full') return isFullRun(json) ? 'yes' : 'no';
    if (mode === 'failed') {
        return failedJobs(json)
            .map((job) => `${job.id} ${job.name}`)
            .join('\n');
    }
    throw new Error(`unknown mode ${mode}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try {
        const text = main(process.argv.slice(2));
        if (text) console.log(text);
    } catch (error) {
        console.error(`[github-runs] ${error.message}`);
        process.exitCode = 2;
    }
}
