# shellcheck shell=bash
# Sourced by gates.sh, fast-check.sh, open-pr.sh, land-stack.sh and dev-load-branch.sh: lower this shell's priority
# on Windows, so everything it starts (ESLint, Prettier, Vitest, Rollup, git) gives way to a game open on the same
# machine. Children inherit it. Idle, as in yield-to-game.mjs: hidden browser tabs run at Idle, so one step up still
# starves them. It only ever lowers, prints nothing and never fails the script.
# See yield-to-game.mjs, which Vitest and Rollup also import when run by hand.
case "${OSTYPE:-}" in
    msys* | cygwin*)
        if [ -r "/proc/$$/winpid" ]; then
            node -e 'const os = require("os");
                const pid = Number(process.argv[1]);
                const low = os.constants.priority.PRIORITY_LOW;
                if (os.getPriority(pid) < low) os.setPriority(pid, low);' "$(cat "/proc/$$/winpid")" >/dev/null 2>&1 || true
        fi
        ;;
esac
