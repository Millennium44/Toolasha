import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    parseUnreleasedEntries,
    addedEntries,
    applyEdits,
    editedEntries,
    insertEntries,
    ownEdits,
} from './changelog-pr-entries.mjs';
import { checkChangelogFormat, GRANDFATHERED_FROM_RELEASE } from './changelog-format.js';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'changelog-pr-entries.mjs');
const MARKER = `<!-- shipped in ${GRANDFATHERED_FROM_RELEASE} -->`;

/** A changelog shaped like the real file; each entry is [title, body]. */
function changelog(entries) {
    const body = entries.map(([title, text]) => `### ${title}\n\n${text}`).join('\n\n');
    return `# Changelog\n\n## Unreleased — branch \`main\`\n\n${body}\n\n${MARKER}\n\n- Old flat line, grandfathered.\n`;
}

describe('parsing and inserting', () => {
    it('reads entries, stopping at release markers', () => {
        const text = changelog([
            ['One', 'Body one.'],
            ['Two', 'Body two.'],
        ]);
        const entries = parseUnreleasedEntries(text);
        expect(entries.map((e) => e.title)).toEqual(['One', 'Two']);
        expect(entries[1].block).toBe('### Two\n\nBody two.');
    });

    it('adds an entry the PR added, on top, with one blank line between', () => {
        const base = changelog([['Old', 'Old body.']]);
        const head = changelog([
            ['New', 'New body.'],
            ['Old', 'Old body.'],
        ]);
        const added = addedEntries(head, base, base);
        expect(added.map((e) => e.title)).toEqual(['New']);
        expect(insertEntries(base, added)).toBe(
            changelog([
                ['New', 'New body.'],
                ['Old', 'Old body.'],
            ])
        );
    });

    it('adds an entry whose title an earlier release already used', () => {
        // An earlier release, below its own shipped marker, already has a "Small display fixes" entry
        const withOld = (current) =>
            '# Changelog\n\n## Unreleased — branch `main`\n\n' +
            current +
            '<!-- shipped in 9.9.9 -->\n\n### Small display fixes\n\nOld release text.\n\n' +
            `${MARKER}\n\n- Old flat line, grandfathered.\n`;
        const base = withOld('### Old\n\nOld body.\n\n');
        const head = withOld('### Small display fixes\n\nNew text.\n\n### Old\n\nOld body.\n\n');
        const added = addedEntries(head, base, base);
        expect(added.map((e) => e.title)).toEqual(['Small display fixes']);
        expect(parseUnreleasedEntries(head).map((e) => e.title)).toEqual(['Small display fixes', 'Old']);
    });

    it('adds several entries in the PR order', () => {
        const base = changelog([['Old', 'Old body.']]);
        const head = changelog([
            ['A', 'a.'],
            ['B', 'b.'],
            ['Old', 'Old body.'],
        ]);
        const out = insertEntries(base, addedEntries(head, base, base));
        expect(out).toBe(
            changelog([
                ['A', 'a.'],
                ['B', 'b.'],
                ['Old', 'Old body.'],
            ])
        );
        expect(checkChangelogFormat(out)).toEqual([]);
    });

    it('does not count what main added since as the PR own entries', () => {
        // The PR merged main (which had M); the merge-base therefore already has M, and main moved on to N since
        const mergeBase = changelog([
            ['M', 'm.'],
            ['Old', 'o.'],
        ]);
        const head = changelog([
            ['P', 'p.'],
            ['M', 'm.'],
            ['Old', 'o.'],
        ]);
        const base = changelog([
            ['N', 'n.'],
            ['M', 'm.'],
            ['Old', 'o.'],
        ]);
        const out = insertEntries(base, addedEntries(head, mergeBase, base));
        expect(parseUnreleasedEntries(out).map((e) => e.title)).toEqual(['P', 'N', 'M', 'Old']);
    });

    it('never copies a stale heading with no body', () => {
        const base = changelog([['Old', 'o.']]);
        const head = changelog([['Old', 'o.']]).replace('### Old', '### Stale\n\n### Old');
        expect(addedEntries(head, base, base)).toEqual([]);
    });

    it('does not add a title the base already has', () => {
        const base = changelog([['Same', 'from main.']]);
        const head = changelog([
            ['same', 'from the PR.'],
            ['New', 'n.'],
        ]);
        const added = addedEntries(head, changelog([]), base);
        expect(added.map((e) => e.title)).toEqual(['New']);
    });
});

describe('edits to entries the base has', () => {
    const before = changelog([
        ['One', 'Body one.'],
        ['Two', 'Body two.'],
        ['Three', 'Body three.'],
    ]);

    it('carries over a changed and a removed entry, and leaves the rest as the base has it', () => {
        const head = changelog([
            ['One', 'Body one, costs $1 less.'],
            ['Three', 'Body three.'],
        ]);
        const base = changelog([
            ['New on main', 'Main.'],
            ['One', 'Body one.'],
            ['Two', 'Body two.'],
            ['Three', 'Body three, changed on main.'],
        ]);
        const edits = editedEntries(head, before, base);
        expect(edits.map((e) => [e.title, e.to === null])).toEqual([
            ['One', false],
            ['Two', true],
        ]);
        expect(applyEdits(base, edits)).toBe(
            changelog([
                ['New on main', 'Main.'],
                ['One', 'Body one, costs $1 less.'],
                ['Three', 'Body three, changed on main.'],
            ])
        );
    });

    it('refuses an entry both sides changed, unless they changed it alike', () => {
        const mine = changelog([['One', 'Mine.']]);
        const old = changelog([['One', 'Body one.']]);
        expect(() => editedEntries(mine, old, changelog([['One', 'Theirs.']]))).toThrow(/both sides changed/);
        expect(() => editedEntries(mine, old, changelog([['Other', 'x']]))).toThrow(/both sides changed/);
        expect(editedEntries(mine, old, mine)).toEqual([]);
    });
});

describe('ownEdits', () => {
    it('stops when a merge changed an entry again after the PR edited it', () => {
        const commits = [{ before: changelog([['One', 'a.']]), after: changelog([['One', 'b.']]) }];
        const edit = (body) => [{ title: 'One', key: 'one', from: '### One\n\na.', to: `### One\n\n${body}` }];
        expect(ownEdits(edit('b.'), commits).kept).toHaveLength(1);
        expect(() => ownEdits(edit('b. and more'), commits)).toThrow(/a merge changed the entry "One"/);
        expect(ownEdits(edit('b.'), [])).toMatchObject({ kept: [], ignored: [{ title: 'One' }] });
    });
});

describe('the command, in a real repository', { timeout: 60_000 }, () => {
    let dir;
    const run = (...args) =>
        execFileSync(
            'git',
            [
                '-c',
                'user.name=t',
                '-c',
                'user.email=t@t',
                '-c',
                'commit.gpgsign=false',
                '-c',
                'core.autocrlf=false',
                ...args,
            ],
            { cwd: dir, encoding: 'utf8' }
        );
    const commitChangelog = (entries, message) => {
        writeFileSync(join(dir, 'CHANGELOG.md'), changelog(entries));
        run('add', '.');
        run('commit', '-q', '-m', message);
    };

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'cl-pr-'));
        run('init', '-q', '-b', 'main');
        commitChangelog([['Old', 'o.']], 'chore: base');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('after the PR merged main, writes main plus only the PR entries', () => {
        run('checkout', '-q', '-b', 'pr');
        commitChangelog(
            [
                ['P1', 'p1.'],
                ['P2', 'p2.'],
                ['Old', 'o.'],
            ],
            'feat: pr'
        );
        run('checkout', '-q', 'main');
        commitChangelog(
            [
                ['M', 'm.'],
                ['Old', 'o.'],
            ],
            'feat: main entry'
        );
        // Auto-fix style: merge main into the PR, keeping both sides
        run('checkout', '-q', 'pr');
        run('merge', '-q', '--no-commit', '--no-ff', '-s', 'ours', 'main');
        writeFileSync(
            join(dir, 'CHANGELOG.md'),
            changelog([
                ['P1', 'p1.'],
                ['P2', 'p2.'],
                ['M', 'm.'],
                ['Old', 'o.'],
            ])
        );
        run('add', '.');
        run('commit', '-q', '-m', 'Merge main');
        // main moves on again
        run('checkout', '-q', 'main');
        commitChangelog(
            [
                ['N', 'n.'],
                ['M', 'm.'],
                ['Old', 'o.'],
            ],
            'feat: more main'
        );

        const out = execFileSync(process.execPath, [SCRIPT, '--pr', 'pr', '--base', 'main', '--into-worktree'], {
            cwd: dir,
            encoding: 'utf8',
        });
        expect(out).toContain('added: P1');
        expect(out).toContain('added: P2');
        expect(out).not.toContain('added: M');
        const written = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
        expect(parseUnreleasedEntries(written).map((e) => e.title)).toEqual(['P1', 'P2', 'N', 'M', 'Old']);
        expect(checkChangelogFormat(written)).toEqual([]);
    });

    it('carries over an entry the PR edited itself, and not one its merge of main mangled', () => {
        run('checkout', '-q', 'main');
        commitChangelog(
            [
                ['Old', 'o.'],
                ['Other', 'x.'],
                ['Gone', 'g.'],
            ],
            'feat: more on main'
        );
        run('checkout', '-q', '-b', 'pr');
        commitChangelog(
            [
                ['Old', 'o, and now faster.'],
                ['Other', 'x.'],
            ],
            'feat: fold a fix into an entry, drop another'
        );
        run('checkout', '-q', 'main');
        commitChangelog(
            [
                ['M', 'm.'],
                ['Old', 'o.'],
                ['Other', 'x.'],
                ['Gone', 'g.'],
            ],
            'feat: main entry'
        );
        run('checkout', '-q', 'pr');
        run('merge', '-q', '--no-commit', '--no-ff', '-s', 'ours', 'main');
        writeFileSync(
            join(dir, 'CHANGELOG.md'),
            changelog([
                ['M', 'm.'],
                ['Old', 'o, and now faster.'],
                ['Other', 'x.\n\nm.'],
            ])
        );
        run('add', '.');
        run('commit', '-q', '-m', 'Merge main');
        const out = execFileSync(
            process.execPath,
            [SCRIPT, '--pr', 'pr', '--base', 'main', '--with-edits', '--write'],
            {
                cwd: dir,
                encoding: 'utf8',
            }
        );
        expect(out).toContain('edited: Old');
        expect(out).toContain('removed: Gone');
        expect(out).toContain('changed by a merge only): Other');
        expect(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')).toBe(
            changelog([
                ['M', 'm.'],
                ['Old', 'o, and now faster.'],
                ['Other', 'x.'],
            ])
        );
    });

    it('prints and leaves the file alone without --write', () => {
        run('checkout', '-q', '-b', 'pr');
        commitChangelog(
            [
                ['P', 'p.'],
                ['Old', 'o.'],
            ],
            'feat: pr'
        );
        run('checkout', '-q', 'main');
        const before = readFileSync(join(dir, 'CHANGELOG.md'), 'utf8');
        const out = execFileSync(process.execPath, [SCRIPT, '--pr', 'pr', '--base', 'main'], {
            cwd: dir,
            encoding: 'utf8',
        });
        expect(out).toContain('added: P');
        expect(readFileSync(join(dir, 'CHANGELOG.md'), 'utf8')).toBe(before);
    });
});
