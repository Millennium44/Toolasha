/**
 * Expected Value Calculator Worker Manager
 * Manages a worker pool for parallel EV container calculations
 */

import WorkerPool, { createIdlePoolReaper } from './worker-pool.js';

// Worker pool instance
let workerPool = null;
const idleReaper = createIdlePoolReaper(
    () => terminateEVWorkerPool(),
    undefined,
    () => Boolean(workerPool) && (workerPool.getStats().busyWorkers > 0 || workerPool.getStats().queuedTasks > 0)
);

// Worker script as inline string
export const WORKER_SCRIPT = `
// Cache for EV calculation results
const evCache = new Map();

/**
 * What the seller keeps of one unit listed at \`price\`: the game floors it per unit. Mirrors floorPriceAfterTax in
 * profit-constants (a worker cannot import it): integer basis points, so 25 at 4% is 24, never 23.999...
 */
function floorUnitAfterTax(price, taxRate) {
    const keep = 1 - taxRate;
    if (!(price > 0)) return price * keep;
    const keepBp = Math.round(keep * 10000);
    if (Number.isInteger(price) && Math.abs(keepBp - keep * 10000) < 1e-6) {
        const scaled = price * keepBp;
        if (Number.isSafeInteger(scaled)) return (scaled - (scaled % 10000)) / 10000;
    }
    const exact = price * keep;
    return Math.floor(exact + exact * 1e-12);
}

/**
 * Calculate expected value for a single container
 * @param {Object} data - Container calculation data
 * @returns {Object} {containerHrid, ev}
 */
function calculateContainerEV(data) {
    const { containerHrid, dropTable, priceMap, COIN_HRID, MARKET_TAX } = data;

    if (!dropTable || dropTable.length === 0) {
        return { containerHrid, ev: null };
    }

    let totalExpectedValue = 0;

    // Calculate expected value for each drop
    for (const drop of dropTable) {
        const itemHrid = drop.itemHrid;
        const dropRate = drop.dropRate || 0;
        const minCount = drop.minCount || 0;
        const maxCount = drop.maxCount || 0;

        // Skip invalid drops
        if (dropRate <= 0 || (minCount === 0 && maxCount === 0)) {
            continue;
        }

        // Calculate average drop count
        const avgCount = (minCount + maxCount) / 2;

        // Get price for this drop
        const priceData = priceMap[itemHrid];
        if (!priceData || priceData.price === null) {
            continue; // Skip drops with missing data
        }

        const price = priceData.price;
        const canBeSold = priceData.canBeSold;
        const isCoin = itemHrid === COIN_HRID;

        // Calculate drop value with tax
        const dropValue = isCoin
            ? avgCount * dropRate * price
            : canBeSold
              ? avgCount * dropRate * floorUnitAfterTax(price, MARKET_TAX)
              : avgCount * dropRate * price;

        totalExpectedValue += dropValue;
    }

    return { containerHrid, ev: totalExpectedValue };
}

/**
 * Calculate EV for a batch of containers
 * @param {Array} containers - Array of container data objects
 * @returns {Array} Array of {containerHrid, ev} results
 */
function calculateBatchEV(containers) {
    const results = [];

    for (const container of containers) {
        const result = calculateContainerEV(container);
        if (result.ev !== null) {
            evCache.set(result.containerHrid, result.ev);
        }
        results.push(result);
    }

    return results;
}

self.onmessage = function (e) {
    const { taskId, data } = e.data;
    try {
        const { action, params } = data;

        if (action === 'calculateBatch') {
            const results = calculateBatchEV(params.containers);
            self.postMessage({ taskId, result: results });
        } else if (action === 'clearCache') {
            evCache.clear();
            self.postMessage({ taskId, result: { success: true, message: 'Cache cleared' } });
        } else {
            throw new Error(\`Unknown action: \${action}\`);
        }
    } catch (error) {
        self.postMessage({ taskId, error: error.message || String(error) });
    }
};
`;

/**
 * Get or create the worker pool instance
 */
async function getWorkerPool() {
    idleReaper.touch();

    if (workerPool) {
        return workerPool;
    }

    try {
        // Create worker blob from inline script
        const blob = new Blob([WORKER_SCRIPT], { type: 'application/javascript' });

        // Initialize worker pool with 2-4 workers
        workerPool = new WorkerPool(blob);
        await workerPool.initialize();

        return workerPool;
    } catch (error) {
        throw error;
    }
}

/**
 * Calculate EV for multiple containers in parallel
 * @param {Array} containers - Array of container data objects
 * @returns {Promise<Array>} Array of {containerHrid, ev} results
 */
export async function calculateEVBatch(containers) {
    const pool = await getWorkerPool();

    // Split containers into chunks for parallel processing
    const chunkSize = Math.ceil(containers.length / pool.getStats().poolSize);
    const chunks = [];

    for (let i = 0; i < containers.length; i += chunkSize) {
        chunks.push(containers.slice(i, i + chunkSize));
    }

    // Process chunks in parallel
    const tasks = chunks.map((chunk) => ({
        action: 'calculateBatch',
        params: { containers: chunk },
    }));

    const results = await pool.executeAll(tasks);

    // Flatten results
    return results.flat();
}

/**
 * Clear the worker cache
 */
export async function clearEVCache() {
    if (!workerPool) {
        return;
    }

    const pool = await getWorkerPool();
    return pool.execute({
        action: 'clearCache',
    });
}

/**
 * Get worker pool statistics
 */
export function getEVWorkerStats() {
    return workerPool ? workerPool.getStats() : null;
}

/**
 * Terminate the worker pool
 */
export function terminateEVWorkerPool() {
    idleReaper.cancel();
    if (workerPool) {
        workerPool.terminate();
        workerPool = null;
    }
}
