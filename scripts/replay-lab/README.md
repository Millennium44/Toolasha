# Replay lab

A picture tool. It draws Toolasha's panels on two builds (where your branch left `main`, and your checkout) in Chrome and
the installed Firefox, and writes one local contact sheet, before above after. No test server and no game login.

**It gives no verdict.** It was tried on ten past bugs put back one at a time: **3 of 10 were caught**, under the line
of 7 set beforehand. "Worth a look" notes on the sheet point at pictures. **No note does not mean no fault**, a note
does not mean a fault, and nothing here blocks a landing. It is in no gate and not in CI.

## The everyday command

```bash
npm run lab:replay -- --changed
```

It draws the scene folders your branch touches, in Chrome, desktop and phone, and prints the sheet's path
(`.cache/replay-lab/run-<time>/index.html`). Changed shared files it did not look at are named on the sheet.
`node scripts/replay-lab/run.mjs --help` lists the rest (`--folder`, `--scene`, `--browser both`, `--views all`).

Measured for a change to the `actions` folder (14 scenes) with the machine near full load: 18 min 14 s the first time,
7 min 44 s once the before side is kept. The exit code is 0 unless the lab itself broke.

It needs two ignored files in this checkout or the main one: the game's styles and client in `.cache/game-bundle`
(`npm run audit:names -- --fetch`) and static game data (`.cache/game-data/init_client_data.json` or
`dist/live-icd.json`). The sheet warns when either is behind what has been fetched. It cannot ask the game.

## What it cannot see

- Nothing resizes the window, so a panel that does not follow a resize looks fine.
- No mouse on charts: hover boxes are never drawn.
- No folded sections are opened.
- Not the live game: the page around the panels is a small stand-in, the figures are made up, and installed Firefox is
  not Firefox for Android. The check in the game before landing still has to be done.
- Panels with no scene: the sheet names them under "not checked".

## The rest of the folder

`proof/` holds the ten-bug trial that settled the above, `stop-test.mjs` the five-bug one before it. Their pass lines
judge the lab's own checks, not a build. `run.test.js` and the other `.test.js` files run in the suite and start no
browser.
