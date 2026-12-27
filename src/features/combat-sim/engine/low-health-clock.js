/**
 * How long each player spends hurt, measured exactly: hitpoints only move inside events, so the time between two
 * events is spent at the hitpoints the first one left. The charts' sampler reads every 5 s outside dungeons, which
 * is too coarse for a dip and says nothing of the other worker chunks.
 */
export class LowHealthClock {
    /** @param {Array<Object>} players - The party */
    constructor(players) {
        this.players = players;
        this.fight = new Float64Array(players.length);
        this.under50 = new Float64Array(players.length);
        this.under25 = new Float64Array(players.length);
        this.dead = new Float64Array(players.length);
    }

    /**
     * Count a stretch in which nothing happened. Call before the event that ends it changes anything.
     * @param {number} elapsed - Its length, in sim-ns
     * @param {boolean} fighting - Whether monsters were up: the wait for the next wave is not fight time
     */
    add(elapsed, fighting) {
        const players = this.players;
        for (let i = 0; i < players.length; i++) {
            const { currentHitpoints, maxHitpoints } = players[i].combatDetails;
            if (currentHitpoints <= 0) {
                this.dead[i] += elapsed;
            } else if (fighting) {
                this.fight[i] += elapsed;
                if (currentHitpoints * 2 < maxHitpoints) {
                    this.under50[i] += elapsed;
                    if (currentHitpoints * 4 < maxHitpoints) this.under25[i] += elapsed;
                }
            }
        }
    }

    /** @returns {Object<string, {fight: number, under50: number, under25: number, dead: number}>} sim-ns by player */
    toResult() {
        return Object.fromEntries(
            this.players.map((player, i) => [
                player.hrid,
                { fight: this.fight[i], under50: this.under50[i], under25: this.under25[i], dead: this.dead[i] },
            ])
        );
    }
}
