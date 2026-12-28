#!/usr/bin/env node
/**
 * Rebuild CHANGELOG.md as a base's file plus the entries a PR added.
 *
 *   node scripts/changelog-pr-entries.mjs --pr <ref> [--base origin/main] [--write | --into-worktree]
 *
 * Why: CHANGELOG.md is merged with the `union` driver, which keeps both sides of a conflict but drops the
 * blank line between entries, and twice attached one entry's body to another's heading. Every Auto-fix
 * "merge conflict" on a PR was this file alone. Instead of repairing a merged file, take the base's file as it
 * is and add the PR's own entries to it.
 *
 * The PR's entries are the `### Title` + body blocks in the Unreleased section of `<ref>` that its merge-base
 * with `--base` does not have. A PR that merged main therefore does not claim the entries main added. They go at
 * the top of the base's `## Unreleased` section, in the PR's order, one blank line apart. A title the base
 * already has is not added twice, and a heading with no body (a stale one a union merge left behind) is never
 * copied.
 *
 * Without `--write` it only prints what it would add. `--write` (alias `--into-worktree`) writes CHANGELOG.md in
 * the current directory. Each added entry is printed as `added: <title>`, which land-stack.sh counts.
 *
 * `--with-edits` (open-pr.sh, land-stack.sh) also carries over what the PR changed in an entry main already has (a fix
 * folded into an existing entry) or removed. Only a change one of the PR's own commits made counts: one that appeared in
 * a merge commit is what the union driver mangled, so main's text stands. Main having changed the same entry too is an
 * error: both texts need a person.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const MARKER_RE = /^<!--\s*shipped in\s+(\d+(?:\.\d+)*)\s*-->\s*$/;

/** @param {string} title @returns {string} Key titles are compared by (the format test ignores case too) */
function titleKey(title) {
    return title.trim().toLowerCase();
}

/**
 * Find the Unreleased section.
 * @param {Array<string>} lines - File lines
 * @returns {{start: number, end: number}|null} Heading line index and the index of the next `## ` heading
 */
function unreleasedRange(lines) {
    const start = lines.findIndex((line) => /^## Unreleased/.test(line));
    if (start === -1) return null;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^## (?!#)/.test(lines[i])) {
            end = i;
            break;
        }
    }
    return { start, end };
}

/**
 * The `### ` entries of the Unreleased section, in file order. Release markers end an entry and are not part of one.
 * @param {string} text - A whole CHANGELOG.md
 * @returns {Array<{title: string, key: string, block: string, hasBody: boolean}>} Entries; block is the title line plus body
 */
export function parseUnreleasedEntries(text) {
    const lines = String(text ?? '').split('\n');
    const range = unreleasedRange(lines);
    if (!range) return [];
    const entries = [];
    let current = null;
    const close = () => {
        if (!current) return;
        while (current.lines.length && current.lines[current.lines.length - 1].trim() === '') current.lines.pop();
        const body = current.lines.slice(1).join('\n');
        entries.push({
            title: current.title,
            key: titleKey(current.title),
            block: current.lines.join('\n'),
            hasBody: body.trim() !== '',
        });
        current = null;
    };
    for (let i = range.start + 1; i < range.end; i++) {
        const line = lines[i];
        const heading = /^### (.*)$/.exec(line);
        if (heading) {
            close();
            current = { title: heading[1], lines: [line] };
        } else if (MARKER_RE.test(line)) {
            // Only the current release: below the first `<!-- shipped in -->` marker are earlier releases,
            // whose titles may be reused (changelog-format.js clears its title set at each marker), so a new
            // entry must never be dropped for matching one of them
            close();
            break;
        } else if (current) {
            current.lines.push(line);
        }
    }
    close();
    return entries;
}

/**
 * The entries a PR adds: in its head, with a body, and in neither the merge-base nor the base.
 * @param {string} headText - CHANGELOG.md at the PR head
 * @param {string} mergeBaseText - CHANGELOG.md at the merge-base of the PR and the base
 * @param {string} baseText - CHANGELOG.md at the base
 * @returns {Array<{title: string, key: string, block: string, hasBody: boolean}>} Entries in the PR's order
 */
export function addedEntries(headText, mergeBaseText, baseText) {
    const known = new Set(
        [...parseUnreleasedEntries(mergeBaseText), ...parseUnreleasedEntries(baseText)].map((e) => e.key)
    );
    const out = [];
    for (const entry of parseUnreleasedEntries(headText)) {
        if (!entry.hasBody || known.has(entry.key)) continue;
        known.add(entry.key);
        out.push(entry);
    }
    return out;
}

/**
 * What a PR changed in, or removed from, entries its merge-base already had.
 * @param {string} headText - CHANGELOG.md at the PR head
 * @param {string} mergeBaseText - CHANGELOG.md at the merge-base of the PR and the base
 * @param {string} baseText - CHANGELOG.md at the base
 * @returns {Array<{title: string, key: string, from: string, to: string|null}>} Edits; `to` is null for a removal
 * @throws {Error} When the base changed one of those entries too
 */
export function editedEntries(headText, mergeBaseText, baseText) {
    const byKey = (text) => new Map(parseUnreleasedEntries(text).map((e) => [e.key, e]));
    const head = byKey(headText);
    const base = byKey(baseText);
    const out = [];
    for (const old of parseUnreleasedEntries(mergeBaseText)) {
        const to = head.get(old.key)?.block ?? null;
        if (to === old.block) continue;
        const now = base.get(old.key)?.block ?? null;
        if (now === to) continue; // the base already says the same
        if (now !== old.block) throw new Error(`both sides changed the entry "${old.title}"; merge it by hand`);
        out.push({ title: old.title, key: old.key, from: old.block, to });
    }
    return out;
}

/**
 * Apply edits to the base's Unreleased entries.
 * @param {string} baseText - The base's CHANGELOG.md
 * @param {Array<{title: string, from: string, to: string|null}>} edits - From editedEntries
 * @returns {string} The new file
 */
export function applyEdits(baseText, edits) {
    let text = baseText;
    for (const { title, from, to } of edits) {
        // Whole lines only, and the first match: the current release's entries come before every older one
        const at = `\n${text}`.indexOf(`\n${from}\n`);
        if (at === -1) throw new Error(`could not find the entry "${title}" in the base`);
        const rest = text.slice(at + from.length);
        text = text.slice(0, at) + (to === null ? rest.replace(/^\n+/, '') : to + rest);
    }
    return text;
}

/**
 * Put entries at the top of the base's Unreleased section, one blank line apart.
 * @param {string} baseText - The base's CHANGELOG.md
 * @param {Array<{block: string}>} entries - Entries to add, in order
 * @returns {string} The new file
 */
export function insertEntries(baseText, entries) {
    if (entries.length === 0) return baseText;
    const lines = baseText.split('\n');
    const range = unreleasedRange(lines);
    if (!range) throw new Error('the base CHANGELOG.md has no "## Unreleased" heading');
    const added = [];
    for (const entry of entries) added.push('', ...entry.block.split('\n'));
    // After the heading: blank, entry, blank, entry ... and the base's own blank line (or end) follows
    lines.splice(range.start + 1, 0, ...added);
    const after = lines[range.start + 1 + added.length];
    if (after !== undefined && after.trim() !== '') lines.splice(range.start + 1 + added.length, 0, '');
    return lines.join('\n');
}

/**
 * Keep the edits the PR's own commits made, as they left them.
 * @param {Array<{title: string, key: string, to: string|null}>} edits - From editedEntries
 * @param {Array<{before: string, after: string}>} commits - CHANGELOG.md around each of the PR's own commits that
 *     touched it (never a merge commit), oldest first
 * @returns {{kept: Array<object>, ignored: Array<object>}} ignored: changes only a merge commit made
 * @throws {Error} When a merge changed an entry again after the PR's own edit
 */
export function ownEdits(edits, commits) {
    const last = new Map();
    for (const { before, after } of commits) {
        const old = new Map(parseUnreleasedEntries(before).map((e) => [e.key, e.block]));
        const now = new Map(parseUnreleasedEntries(after).map((e) => [e.key, e.block]));
        for (const key of new Set([...old.keys(), ...now.keys()])) {
            if (old.get(key) !== now.get(key)) last.set(key, now.get(key) ?? null);
        }
    }
    const kept = [];
    const ignored = [];
    for (const edit of edits) {
        if (!last.has(edit.key)) {
            ignored.push(edit);
        } else if (last.get(edit.key) !== edit.to) {
            throw new Error(`a merge changed the entry "${edit.title}" after the PR edited it; merge it by hand`);
        } else {
            kept.push(edit);
        }
    }
    return { kept, ignored };
}

function git(args) {
    return execFileSync('git', args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

/**
 * Compute the new file for a PR ref against a base ref, from the current directory's repository.
 * @param {string} pr - PR branch or ref
 * @param {string} base - Base ref
 * @param {{withEdits?: boolean}} [options] - withEdits: also carry over the PR's edits to entries the base has
 * @returns {{text: string, added: Array<{title: string}>, edits: Array<{title: string, to: string|null}>,
 *     ignored: Array<{title: string}>}} The base's file plus the PR's entries; ignored: changes left out as a merge's own
 */
export function buildChangelog(pr, base, { withEdits = false } = {}) {
    const mergeBase = git(['merge-base', base, pr]).trim();
    const head = git(['show', `${pr}:CHANGELOG.md`]);
    const old = git(['show', `${mergeBase}:CHANGELOG.md`]);
    const baseText = git(['show', `${base}:CHANGELOG.md`]);
    const added = addedEntries(head, old, baseText);
    let edits = [];
    let ignored = [];
    if (withEdits) {
        const own = git([
            'rev-list',
            '--reverse',
            '--topo-order',
            '--no-merges',
            `${base}..${pr}`,
            '--',
            'CHANGELOG.md',
        ]);
        const commits = own
            .split('\n')
            .filter(Boolean)
            .map((sha) => ({
                before: git(['show', `${sha}^:CHANGELOG.md`]),
                after: git(['show', `${sha}:CHANGELOG.md`]),
            }));
        ({ kept: edits, ignored } = ownEdits(editedEntries(head, old, baseText), commits));
    }
    return { text: insertEntries(applyEdits(baseText, edits), added), added, edits, ignored };
}

function main(argv) {
    let pr = null;
    let base = 'origin/main';
    let write = false;
    let withEdits = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--pr') pr = argv[++i];
        else if (arg === '--base') base = argv[++i];
        else if (arg === '--with-edits') withEdits = true;
        else if (arg === '--write' || arg === '--into-worktree') write = true;
        else {
            console.error(`Unknown argument: ${arg}`);
            return 2;
        }
    }
    if (!pr || !base) {
        console.error(
            'Usage: node scripts/changelog-pr-entries.mjs --pr <ref> [--base origin/main] [--with-edits] [--write|--into-worktree]'
        );
        return 2;
    }
    let result;
    try {
        result = buildChangelog(pr, base, { withEdits });
    } catch (error) {
        console.error(`[changelog-pr-entries] ${error.message}`);
        return 1;
    }
    for (const entry of result.added) console.log(`added: ${entry.title}`);
    for (const { title, to } of result.edits) console.log(`${to === null ? 'removed' : 'edited'}: ${title}`);
    for (const { title } of result.ignored) console.log(`kept as the base has it (changed by a merge only): ${title}`);
    if (result.added.length === 0) console.log('no new entries');
    if (write) {
        writeFileSync('CHANGELOG.md', result.text);
        console.log('wrote CHANGELOG.md');
    } else if (result.added.length > 0) {
        console.log('(dry run; pass --write to write CHANGELOG.md)');
    }
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    process.exitCode = main(process.argv.slice(2));
}
