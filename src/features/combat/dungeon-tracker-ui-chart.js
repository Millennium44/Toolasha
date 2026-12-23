/**
 * Dungeon Tracker UI Chart Integration
 * Handles Chart.js rendering for dungeon run statistics
 */

import dungeonTrackerStorage, {
    filterRunsForCharacter,
    currentCharacter,
    minMaxOf,
} from './dungeon-tracker-storage.js';
import { PANEL_Z_CAP } from '../../utils/panel-z-index.js';
import { markToolashaSurface } from '../../utils/surface-marker.js';

// Chart.js draws every point on every dataset every frame. A run history that
// has years of live tracking behind it, or a JSON backup folded in on import,
// can push the plotted point count into the tens of thousands, which turns
// panning/zooming and even the initial draw janky. Stats (avg/fastest/
// slowest) are still computed from the full, undecimated list — only what
// gets handed to Chart.js is bounded.
const MAX_CHART_POINTS = 1000;

/**
 * Bound the number of points hitting the chart's x-axis and "Run Times"
 * dataset, without changing the run range the axis covers. Below the bound,
 * the labels/durations pass through unchanged. Above it, buckets the full
 * range into MAX_CHART_POINTS even-width slices and averages each slice's
 * duration, then forces the very first and last points back to their exact
 * values — a bucket average would otherwise soften the true fastest/first
 * run and the true latest/last run, which is exactly the two runs a player
 * looking at the chart's edges wants to trust.
 * @param {Array<string>} labels - Run labels ("Run 1", "Run 2", ...), oldest first
 * @param {Array<number>} durations - Run durations in minutes, same order as labels
 * @returns {{ labels: Array<string>, durations: Array<number> }} Decimated for plotting only
 */
function decimateForChart(labels, durations) {
    const total = durations.length;
    if (total <= MAX_CHART_POINTS) {
        return { labels, durations };
    }

    const outLabels = new Array(MAX_CHART_POINTS);
    const outDurations = new Array(MAX_CHART_POINTS);
    const bucketSize = total / MAX_CHART_POINTS;
    for (let i = 0; i < MAX_CHART_POINTS; i++) {
        const start = Math.floor(i * bucketSize);
        const end = i === MAX_CHART_POINTS - 1 ? total : Math.max(start + 1, Math.floor((i + 1) * bucketSize));
        let sum = 0;
        for (let j = start; j < end; j++) {
            sum += durations[j];
        }
        outDurations[i] = sum / (end - start);
        outLabels[i] = labels[end - 1];
    }
    // Endpoints stay exact, not bucket averages — see doc comment above.
    outLabels[0] = labels[0];
    outDurations[0] = durations[0];
    outLabels[MAX_CHART_POINTS - 1] = labels[total - 1];
    outDurations[MAX_CHART_POINTS - 1] = durations[total - 1];

    return { labels: outLabels, durations: outDurations };
}

/**
 * The average, fastest and slowest lines of the chart. A record of no length keeps its point, but is no time: it
 * is left out of all three.
 *
 * `minMaxOf`, not a spread into Math.min/max: see its own doc for why a large enough run history (a JSON backup
 * import folded into years of live history) makes the spread throw a RangeError instead.
 * @param {Array<number>} durations - Every plotted run's minutes
 * @returns {{avgDuration: number, fastestDuration: number, slowestDuration: number}} Zeros when no run has a length
 */
function timeLines(durations) {
    const timed = durations.filter((minutes) => minutes > 0);
    if (timed.length === 0) return { avgDuration: 0, fastestDuration: 0, slowestDuration: 0 };
    const { min: fastestDuration, max: slowestDuration } = minMaxOf(timed);
    return { avgDuration: timed.reduce((a, b) => a + b, 0) / timed.length, fastestDuration, slowestDuration };
}

class DungeonTrackerUIChart {
    constructor(state, formatTimeFunc) {
        this.state = state;
        this.formatTime = formatTimeFunc;
        this.chartInstance = null;
        this.modalChartInstance = null; // Store modal chart for cleanup
        this.closeModal = null; // Set while the pop-out modal is on the page
        // Set by dispose(), read by every render that resumes from an await.
        //
        // Not an init-ownership ticket: `stillOurs()` also fails when the
        // character moves, and a render interrupted by a switch that has not
        // yet torn the panel down must still finish — it draws the runs of the
        // character that asked into that character's still-live canvas, which
        // is what the identity fix settled. What a resumed render must never do
        // is build against a panel that has been taken down. That is a
        // teardown question only, and it is answered by the object being asked:
        // the parent builds a fresh section for the arriving character, so a
        // disposed section's tail is reading its own flag and can neither
        // overwrite nor destroy the new section's chart.
        this.disposed = false;
        // Bumped on every pop-out open and close. renderModalChart snapshots it
        // before its await and compares after: a close (destroys/clears
        // modalChartInstance) or a close-then-reopen (builds its own chart under
        // a newer generation) landing inside that await must not let the stale
        // call touch modalChartInstance or construct against its now-detached
        // canvas.
        this.modalGeneration = 0;
    }

    /**
     * Tear the section down: destroy both Chart.js instances and stop any
     * render still in flight from constructing another.
     *
     * Chart.js instances hold a resize observer, an animation loop and a slot
     * in Chart's own instance registry, so one built against the canvas of a
     * removed panel is never collected and never destroyed — one leak per
     * teardown that lands inside a render's storage read.
     * @returns {void}
     */
    dispose() {
        this.disposed = true;
        if (this.chartInstance) {
            this.chartInstance.destroy();
            this.chartInstance = null;
        }
        if (this.closeModal) {
            // Destroys modalChartInstance and takes the modal, and its
            // document-level ESC handler, off the page with it
            this.closeModal();
        }
        if (this.modalChartInstance) {
            this.modalChartInstance.destroy();
            this.modalChartInstance = null;
        }
    }

    /**
     * Render chart with filtered run data
     * @param {HTMLElement} container - Main container element
     */
    async render(container) {
        const canvas = container.querySelector('#mwi-dt-chart-canvas');
        if (!canvas) return;

        // Who the panel is speaking for, settled before the store is read: a
        // character switch landing inside that read used to move the answer,
        // and the chart drawn into the departing character's still-live canvas
        // plotted the arriving character's runs.
        const character = currentCharacter();

        // Get filtered runs based on current filters
        const allRuns = await dungeonTrackerStorage.getAllRuns();
        // A teardown landing inside that read has already destroyed this
        // section's chart and dropped the panel the canvas above belongs to.
        // Everything below draws: abandon it rather than build a Chart.js
        // instance nobody holds and nobody will ever destroy.
        if (this.disposed) return;
        // Narrowed to the character the panel is speaking for before anything
        // else, so the chart plots the same runs the list beneath it counts
        let filteredRuns = filterRunsForCharacter(allRuns, this.state.filterCharacter, character);

        if (this.state.filterDungeon !== 'all') {
            filteredRuns = filteredRuns.filter((r) => r.dungeonName === this.state.filterDungeon);
        }
        if (this.state.filterTier !== 'all') {
            filteredRuns = filteredRuns.filter((r) => String(r.tier) === this.state.filterTier);
        }
        if (this.state.filterTeam !== 'all') {
            filteredRuns = filteredRuns.filter((r) => r.teamKey === this.state.filterTeam);
        }

        if (filteredRuns.length === 0) {
            // Destroy existing chart
            if (this.chartInstance) {
                this.chartInstance.destroy();
                this.chartInstance = null;
            }
            return;
        }

        // Sort by timestamp (oldest to newest)
        filteredRuns.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

        // Prepare data
        // Label runs oldest to newest (Run 1 = oldest, Run N = most recent)
        const labels = filteredRuns.map((_, i) => `Run ${i + 1}`);
        const durations = filteredRuns.map((r) => (r.duration || r.totalTime || 0) / 60000); // Convert to minutes

        // Calculate stats over the FULL list, before any decimation for plotting
        const { avgDuration, fastestDuration, slowestDuration } = timeLines(durations);

        // Bound what actually reaches Chart.js — see decimateForChart's doc
        const plotted = decimateForChart(labels, durations);

        // Create datasets
        const datasets = [
            {
                label: 'Run Times',
                data: plotted.durations,
                borderColor: 'rgb(75, 192, 192)',
                backgroundColor: 'rgba(75, 192, 192, 0.2)',
                borderWidth: 2,
                pointRadius: 3,
                pointHoverRadius: 5,
                tension: 0.1,
                fill: false,
            },
            {
                label: 'Average',
                data: new Array(plotted.durations.length).fill(avgDuration),
                borderColor: 'rgb(255, 159, 64)',
                borderWidth: 2,
                borderDash: [5, 5],
                pointRadius: 0,
                tension: 0,
                fill: false,
            },
            {
                label: 'Fastest',
                data: new Array(plotted.durations.length).fill(fastestDuration),
                borderColor: 'rgb(75, 192, 75)',
                borderWidth: 2,
                borderDash: [5, 5],
                pointRadius: 0,
                tension: 0,
                fill: false,
            },
            {
                label: 'Slowest',
                data: new Array(plotted.durations.length).fill(slowestDuration),
                borderColor: 'rgb(255, 99, 132)',
                borderWidth: 2,
                borderDash: [5, 5],
                pointRadius: 0,
                tension: 0,
                fill: false,
            },
        ];

        // Destroy existing chart
        if (this.chartInstance) {
            this.chartInstance.destroy();
        }

        // Create new chart
        const ctx = canvas.getContext('2d');
        this.chartInstance = new Chart(ctx, {
            type: 'line',
            data: {
                labels: plotted.labels,
                datasets: datasets,
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: {
                    mode: 'index',
                    intersect: false,
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        labels: {
                            color: '#ccc',
                            usePointStyle: true,
                            padding: 15,
                        },
                        onClick: (e, legendItem, legend) => {
                            const index = legendItem.datasetIndex;
                            const ci = legend.chart;
                            const meta = ci.getDatasetMeta(index);

                            // Toggle visibility
                            meta.hidden = meta.hidden === null ? !ci.data.datasets[index].hidden : null;
                            ci.update();
                        },
                    },
                    title: {
                        display: false,
                    },
                    tooltip: {
                        callbacks: {
                            label: function (context) {
                                const label = context.dataset.label || '';
                                const value = context.parsed.y;
                                const minutes = Math.floor(value);
                                const seconds = Math.floor((value - minutes) * 60);
                                return `${label}: ${minutes}m ${seconds}s`;
                            },
                        },
                    },
                },
                scales: {
                    x: {
                        title: {
                            display: true,
                            text: 'Run Number',
                            color: '#ccc',
                        },
                        ticks: {
                            color: '#999',
                        },
                        grid: {
                            color: '#333',
                        },
                    },
                    y: {
                        title: {
                            display: true,
                            text: 'Duration (minutes)',
                            color: '#ccc',
                        },
                        ticks: {
                            color: '#999',
                        },
                        grid: {
                            color: '#333',
                        },
                        beginAtZero: false,
                    },
                },
            },
        });
    }

    /**
     * Create pop-out modal with larger chart
     */
    createPopoutModal() {
        // Remove existing modal if any
        // The old pop-out goes through its own close: a bare removal left its ESC
        // listener on the document, which then destroyed the new pop-out's chart
        if (this.closeModal) this.closeModal();
        const existingModal = document.getElementById('mwi-dt-chart-modal');
        if (existingModal) {
            existingModal.remove();
        }

        // Create modal container
        const modal = document.createElement('div');
        modal.id = 'mwi-dt-chart-modal';
        modal.style.cssText = `
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            width: 90%;
            max-width: 1200px;
            height: 80%;
            max-height: 700px;
            background: #1a1a1a;
            border: 2px solid #555;
            border-radius: 8px;
            padding: 20px;
            z-index: ${PANEL_Z_CAP};
            display: flex;
            flex-direction: column;
        `;

        // Create header with close button
        const header = document.createElement('div');
        header.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            margin-bottom: 15px;
        `;

        const title = document.createElement('h3');
        title.textContent = '📊 Dungeon Run Chart';
        title.style.cssText = 'color: #ccc; margin: 0; font-size: 18px;';

        const closeBtn = document.createElement('button');
        closeBtn.textContent = '✕';
        closeBtn.style.cssText = `
            background: #a33;
            color: #fff;
            border: none;
            cursor: pointer;
            font-size: 20px;
            padding: 4px 12px;
            border-radius: 4px;
            font-weight: bold;
        `;
        const closeModal = () => {
            // Invalidate any renderModalChart call still awaiting its storage
            // read, so it does not act on the modalChartInstance/canvas below
            this.modalGeneration++;
            // Destroy chart before removing modal
            if (this.modalChartInstance) {
                this.modalChartInstance.destroy();
                this.modalChartInstance = null;
            }
            modal.remove();
            document.removeEventListener('keydown', escHandler);
            this.closeModal = null;
        };
        // Held so dispose() can take the modal down with the panel: it lives on
        // document.body rather than inside the container the teardown removes
        this.closeModal = closeModal;
        closeBtn.addEventListener('click', closeModal);

        header.appendChild(title);
        header.appendChild(closeBtn);

        // Create canvas container
        const canvasContainer = document.createElement('div');
        canvasContainer.style.cssText = `
            flex: 1;
            position: relative;
            min-height: 0;
        `;

        const canvas = document.createElement('canvas');
        canvas.id = 'mwi-dt-chart-modal-canvas';
        canvasContainer.appendChild(canvas);

        modal.appendChild(header);
        modal.appendChild(canvasContainer);
        markToolashaSurface(modal, 'panel');
        document.body.appendChild(modal);

        // A new pop-out; invalidate any render left over from a previous one
        this.modalGeneration++;

        // Render chart in modal
        this.renderModalChart(canvas);

        // Close on ESC key (closeModal removes this listener on either close path)
        const escHandler = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault(); // spent: a panel behind this stays open
                closeModal();
            }
        };
        document.addEventListener('keydown', escHandler);
    }

    /**
     * Render chart in pop-out modal
     * @param {HTMLElement} canvas - Canvas element
     */
    async renderModalChart(canvas) {
        // Settled before the read, for the same reason render() does it
        const character = currentCharacter();
        // Snapshotted before the read; compared after against this.modalGeneration
        const generation = this.modalGeneration;

        // Get filtered runs (same as main chart)
        const allRuns = await dungeonTrackerStorage.getAllRuns();
        // Same reason as render(): a section torn down inside the read must not
        // construct a chart the teardown has already gone past destroying.
        // A pop-out closed (and possibly reopened) inside the read bumps
        // modalGeneration: closing already destroyed/cleared modalChartInstance,
        // and a reopen has built its own chart under a newer generation, so a
        // stale call here must not destroy that live chart or construct one
        // against this now-detached canvas.
        if (this.disposed || generation !== this.modalGeneration) return;
        // Narrowed to the character the panel is speaking for before anything
        // else, so the chart plots the same runs the list beneath it counts
        let filteredRuns = filterRunsForCharacter(allRuns, this.state.filterCharacter, character);

        if (this.state.filterDungeon !== 'all') {
            filteredRuns = filteredRuns.filter((r) => r.dungeonName === this.state.filterDungeon);
        }
        if (this.state.filterTier !== 'all') {
            filteredRuns = filteredRuns.filter((r) => String(r.tier) === this.state.filterTier);
        }
        if (this.state.filterTeam !== 'all') {
            filteredRuns = filteredRuns.filter((r) => r.teamKey === this.state.filterTeam);
        }

        // This now runs again on a filter-scope change while the modal is
        // already open, not just once at modal creation, so `modalChartInstance`
        // may already hold a live Chart.js instance — destroy it either way, the
        // same as render() does for the inline chart, so a scope change into an
        // empty result set does not leave the modal showing the old scope's chart.
        if (this.modalChartInstance) {
            this.modalChartInstance.destroy();
            this.modalChartInstance = null;
        }
        if (filteredRuns.length === 0) return;

        // Sort by timestamp
        filteredRuns.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

        // Prepare data (same as main chart)
        // Label runs oldest to newest (Run 1 = oldest), matching the inline chart and run list
        const labels = filteredRuns.map((_, i) => `Run ${i + 1}`);
        const durations = filteredRuns.map((r) => (r.duration || r.totalTime || 0) / 60000);

        const { avgDuration, fastestDuration, slowestDuration } = timeLines(durations);

        // Bound what actually reaches Chart.js — see decimateForChart's doc
        const plotted = decimateForChart(labels, durations);

        const datasets = [
            {
                label: 'Run Times',
                data: plotted.durations,
                borderColor: 'rgb(75, 192, 192)',
                backgroundColor: 'rgba(75, 192, 192, 0.2)',
                borderWidth: 2,
                pointRadius: 3,
                pointHoverRadius: 5,
                tension: 0.1,
                fill: false,
            },
            {
                label: 'Average',
                data: new Array(plotted.durations.length).fill(avgDuration),
                borderColor: 'rgb(255, 159, 64)',
                borderWidth: 2,
                borderDash: [5, 5],
                pointRadius: 0,
                tension: 0,
                fill: false,
            },
            {
                label: 'Fastest',
                data: new Array(plotted.durations.length).fill(fastestDuration),
                borderColor: 'rgb(75, 192, 75)',
                borderWidth: 2,
                borderDash: [5, 5],
                pointRadius: 0,
                tension: 0,
                fill: false,
            },
            {
                label: 'Slowest',
                data: new Array(plotted.durations.length).fill(slowestDuration),
                borderColor: 'rgb(255, 99, 132)',
                borderWidth: 2,
                borderDash: [5, 5],
                pointRadius: 0,
                tension: 0,
                fill: false,
            },
        ];

        // Create chart
        const ctx = canvas.getContext('2d');
        this.modalChartInstance = new Chart(ctx, {
            type: 'line',
            data: {
                labels: plotted.labels,
                datasets: datasets,
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: {
                    mode: 'index',
                    intersect: false,
                },
                plugins: {
                    legend: {
                        display: true,
                        position: 'top',
                        labels: {
                            color: '#ccc',
                            usePointStyle: true,
                            padding: 15,
                            font: {
                                size: 14,
                            },
                        },
                        onClick: (e, legendItem, legend) => {
                            const index = legendItem.datasetIndex;
                            const ci = legend.chart;
                            const meta = ci.getDatasetMeta(index);

                            meta.hidden = meta.hidden === null ? !ci.data.datasets[index].hidden : null;
                            ci.update();
                        },
                    },
                    tooltip: {
                        callbacks: {
                            label: function (context) {
                                const label = context.dataset.label || '';
                                const value = context.parsed.y;
                                const minutes = Math.floor(value);
                                const seconds = Math.floor((value - minutes) * 60);
                                return `${label}: ${minutes}m ${seconds}s`;
                            },
                        },
                    },
                },
                scales: {
                    x: {
                        title: {
                            display: true,
                            text: 'Run Number',
                            color: '#ccc',
                            font: {
                                size: 14,
                            },
                        },
                        ticks: {
                            color: '#999',
                        },
                        grid: {
                            color: '#333',
                        },
                    },
                    y: {
                        title: {
                            display: true,
                            text: 'Duration (minutes)',
                            color: '#ccc',
                            font: {
                                size: 14,
                            },
                        },
                        ticks: {
                            color: '#999',
                        },
                        grid: {
                            color: '#333',
                        },
                        beginAtZero: false,
                    },
                },
            },
        });
    }
}

export default DungeonTrackerUIChart;
