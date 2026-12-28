/** Scenes for src/features/insights: prediction calibration. Only its unmeasured state: a measured pair needs a loot log */
import { command, defineScene } from './helpers-b.js';

export default [
    defineScene({
        folder: 'insights',
        name: 'calibration',
        size: 'empty',
        panels: ['insights/calibration-panel.js'],
        drive: command('Prediction Calibration'),
        expect: { root: '#toolasha-predictionCalibration-panel', min: 60, has: ['No finished runs measured yet'] },
    }),
];
