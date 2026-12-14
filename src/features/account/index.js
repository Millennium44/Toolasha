/**
 * Account view
 *
 * One place that treats the account as the account rather than as whichever
 * character happens to be logged in.
 *
 * Every store in this script is per character — `networth_<id>`,
 * `lootLog_<id>`, `tradeHistory_<id>`, one queue snapshot per character — which
 * is right for recording and useless for the questions that are actually about
 * the whole account: what is it all worth, and has one of the alts stopped.
 * This feature answers those by reading the other characters' own records back
 * out.
 *
 * The reading is in `account-data.js` and the drawing in `account-panel.js`;
 * this module is where they are put together and handed to the feature registry.
 */

import { accountPanel, registerAccountRow } from './account-panel.js';
import { initializeBriefingSnapshots, snapshotNow } from '../briefing/briefing-snapshot.js';
import { clearAccountCache, rememberCurrentCharacter } from './account-data.js';
import { recordCurrentCharacterMode } from './account-modes.js';
import { registerCommand, unregisterCommand } from '../../utils/command-registry.js';

export { accountPanel };

export default {
    name: 'Account View',

    initialize: async () => {
        // Names are the one thing no store keeps against an id, so each login
        // records its own — that is what lets the other characters be named
        await rememberCurrentCharacter();
        // And its game mode, so the account totals never add Standard and Iron Cow together
        await recordCurrentCharacterMode();

        // The recorder lives with the reader. Its listener is registered once
        // and never removed — feature-registry disables every feature during
        // `character_switching`, so a listener taken down on disable would be
        // gone before the switch it exists for (`queue-snapshot.js` says the
        // same thing at more length).
        initializeBriefingSnapshots();

        // Features re-initialize on a character switch, and the cache is keyed
        // to nothing: what it holds is the previous character's idea of who is
        // "here". Dropping it makes the next draw read the account afresh.
        //
        // Deliberately not read here — a dozen IndexedDB reads on every login
        // for a panel nobody has opened is work paid for by everyone and used
        // by whoever opens it. The first draw asks for it instead.
        clearAccountCache();

        // Snapshots are otherwise written only by leaving, which makes the
        // feature impossible to check and impossible to use as a mark before
        // something you are about to change.
        registerCommand({
            name: 'Snapshot briefing now',
            hint: "Record this character's briefing facts on demand",
            kind: 'verb',
            run: async () => {
                const written = await snapshotNow();
                if (!written) return 'no character to snapshot';
                return 'snapshot written';
            },
        });

        registerCommand({
            name: 'Account',
            row: 'accountView',
            hint: 'Every character at once: networth, idle queues, goals',
            run: () => accountPanel.toggle(),
        });

        registerAccountRow();
    },

    cleanup: () => {
        unregisterCommand('Snapshot briefing now');
        unregisterCommand('Account');
        accountPanel.hide({ remember: false });
        clearAccountCache();
    },
};
