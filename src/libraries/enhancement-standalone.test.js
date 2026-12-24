import { beforeAll, describe, expect, test } from 'vitest';

let api;
beforeAll(async () => {
    globalThis.window = globalThis.window || {};
    await import('./enhancement-standalone.js');
    api = globalThis.window.ToolashaEnhancement;
});

/** A small seeded generator, so a failing case can be reproduced */
function rng(seed) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

function randomCase(next) {
    const multiplier = 0.6 + next() * 1.2;
    return {
        baseItemPrice: Math.floor(next() * 5_000_000),
        materialCostPerAttempt: Math.floor(next() * 200_000),
        protectionPrice: Math.floor(next() * 20_000_000),
        successRates: api.applyMultiplierToBaseRates(multiplier),
        targetLevel: 3 + Math.floor(next() * 14),
        philosopherMirrorPrice: 1 + Math.floor(next() * 50_000_000),
    };
}

/** Cheapest way to own a +level item, worked out apart from the library: every mirror choice, recursively */
function cheapest(params) {
    const memo = new Map([[0, params.baseItemPrice]]);
    // Expected attempts and protections from +0, solved here by elimination rather than by the library. Every
    // attempt climbs one level or falls (by one when protected, else to +0)
    const solve = (level, protectFrom) => {
        const rows = [];
        for (let i = 0; i < level; i++) {
            const p = params.successRates[i];
            const protectedFall = protectFrom > 0 && i >= protectFrom;
            const row = new Array(level + 2).fill(0);
            row[i] += 1;
            if (i + 1 < level) row[i + 1] -= p;
            row[protectedFall ? i - 1 : 0] -= 1 - p;
            row[level] = 1;
            row[level + 1] = protectedFall ? 1 - p : 0;
            rows.push(row);
        }
        for (let col = 0; col < level; col++) {
            const pivot = rows[col][col];
            rows[col] = rows[col].map((value) => value / pivot);
            for (let other = 0; other < level; other++) {
                const factor = rows[other][col];
                if (other === col || !factor) continue;
                rows[other] = rows[other].map((value, k) => value - factor * rows[col][k]);
            }
        }
        return { attempts: rows[0][level], protectionCount: rows[0][level + 1] };
    };
    const traditional = (level) => {
        let best = Infinity;
        for (let protectFrom = 0; protectFrom <= level; protectFrom++) {
            if (protectFrom === 1) continue;
            const stats = solve(level, protectFrom);
            best = Math.min(
                best,
                params.baseItemPrice +
                    params.materialCostPerAttempt * stats.attempts +
                    params.protectionPrice * stats.protectionCount
            );
        }
        return best;
    };
    const cost = (level) => {
        if (memo.has(level)) return memo.get(level);
        let best = traditional(level);
        if (level >= 3) best = Math.min(best, cost(level - 1) + cost(level - 2) + params.philosopherMirrorPrice);
        memo.set(level, best);
        return best;
    };
    return cost;
}

describe('standalone mirror breakdown', () => {
    test('adds up to the total, which is the cheapest route, over random cases', () => {
        const next = rng(7);
        let mirrored = 0;
        for (let i = 0; i < 60; i++) {
            const params = randomCase(next);
            const result = api.calculate(params);
            const parts =
                result.baseCost +
                result.materialCost +
                result.protectionCost +
                result.consumedItemsCost +
                result.mirrorCost;

            expect(parts / result.totalCost, `case ${i}`).toBeCloseTo(1, 8);
            expect(result.totalCost / cheapest(params)(params.targetLevel), `case ${i}`).toBeCloseTo(1, 6);
            if (result.usedMirror) {
                mirrored++;
                expect(result.mirrorCost).toBe(result.mirrorCount * params.philosopherMirrorPrice);
                for (const item of result.consumedItems) {
                    expect(item.quantity * item.costEach).toBeGreaterThan(0);
                }
            }
        }
        expect(mirrored).toBeGreaterThan(5);
    });
});
