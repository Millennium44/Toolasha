/** Scenes for src/features/dev panels. Both report on the running script, so size changes nothing in them */
import { command, defineScene } from './helpers-b.js';

const health = defineScene({
    folder: 'dev',
    name: 'health',
    size: 'normal',
    panels: ['dev/health-status.js'],
    drive: command('Health report'),
    expect: { root: '#toolasha-health-status', min: 60, has: ['health', 'Copy diagnostic report'] },
});

const performancePanel = defineScene({
    folder: 'dev',
    name: 'performance',
    size: 'normal',
    panels: ['dev/pformance-panel.js'],
    drive: command('Performance'),
    expect: { root: '#toolasha-pformance-panel', min: 500, has: ['Startup', 'Feature Init', 'startup:complete'] },
});

export default [health, performancePanel];
