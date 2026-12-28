/**
 * The R4a scenes as data: every one names a panel file that is there, a place to look, and something only its state
 * shows. Whether they open is what `run-a.mjs` checks, in a browser.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FIRST_HALF as SCENES } from './index.js';

const features = new URL('../../../src/features/', import.meta.url);

describe('R4a scenes', () => {
    it('gives every scene its own id', () => {
        const ids = SCENES.map((scene) => scene.id);
        expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    });

    it('names a panel file that exists and the folder of the id', () => {
        for (const scene of SCENES) {
            expect(scene.id.startsWith(`${scene.folder}/`), scene.id).toBe(true);
            expect(scene.panels.length, scene.id).toBeGreaterThan(0);
            for (const panel of scene.panels) {
                expect(existsSync(fileURLToPath(new URL(panel, features))), `${scene.id}: ${panel}`).toBe(true);
            }
        }
    });

    it('states where to look, the least text and a mark, for the scene and each of its steps', () => {
        for (const scene of SCENES) {
            const folded = (scene.steps ?? []).filter((step) => step.expect);
            for (const want of [scene.expect, ...folded.map((step) => step.expect)]) {
                expect(want.root, scene.id).toBeTruthy();
                expect(want.minText, scene.id).toBeGreaterThan(0);
                expect(Array.isArray(want.marks), scene.id).toBe(true);
            }
            expect(scene.expect.marks.length, scene.id).toBeGreaterThan(0);
            // A letter or two is on every panel: it could not refuse a wrong input
            for (const mark of [scene.expect, ...folded.map((step) => step.expect)].flatMap((want) => want.marks)) {
                expect(mark.length, `${scene.id}: ${mark}`).toBeGreaterThan(2);
            }
            expect(typeof scene.open, scene.id).toBe('function');
        }
    });

    it('tells each state of a panel from its others', () => {
        const groups = Map.groupBy(SCENES, (scene) => scene.group);
        for (const [group, states] of groups) {
            const marks = states.map((scene) => JSON.stringify([scene.expect.root, scene.expect.marks]));
            expect(new Set(marks).size, group).toBe(states.length);
        }
    });
});
