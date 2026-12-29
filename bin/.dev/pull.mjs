// dev pull -- bring working copies up to date: `git pull --ff-only` for git,
// `svn update` for svn.
//
// Locations are independent, so they run through the same pool as status; the
// results are printed in the order the locations were named once all are done.
import { existsSync } from 'node:fs';
import { parseArgs } from './args.mjs';
import { loadConfig, selectLocations } from './config.mjs';
import { runPool } from './pool.mjs';
import { paint } from './table.mjs';
import * as gitVcs from './git.mjs';
import * as svnVcs from './svn.mjs';

// Back to the start of the line and erase it, for redrawing one status line.
const CLEAR_LINE = '\r\x1b[K';

const SPEC = {
    all: { type: 'bool' },
};

export default async function pull(argv) {
    const { flags, positional } = parseArgs(argv, SPEC);
    const config = await loadConfig();

    if (!flags.all && positional.length === 0) {
        throw new Error(
            'Nothing to pull.\n' +
            'Name one or more locations, or pass --all to update every configured location.'
        );
    }

    const selected = flags.all
        ? config.locations.filter(loc => loc.enabled)
        : selectLocations(config, positional);

    const { timeoutSeconds, concurrency } = config.options;
    if (selected.length > 1 && process.stdout.isTTY) {
        process.stderr.write(`updating ${selected.length} locations...\n`);
    }

    // The transfers have no time limit -- a catch-up svn update of a large checkout, or
    // a 2 GB .git, can run for many minutes, and killing svn
    // part way leaves the working copy incomplete. In a terminal, one line on
    // stderr shows the latest progress so it is visibly alive.
    const live = process.stderr.isTTY;
    let lastDrawn = 0;
    const progress = (loc, text) => {
        const now = Date.now();
        if (!live || now - lastDrawn < 100) return;
        lastDrawn = now;
        const line = `${loc.name}: ${text}`;
        const width = (process.stderr.columns || 100) - 1;
        process.stderr.write(CLEAR_LINE + (line.length > width ? line.slice(0, width - 1) + '…' : line));
    };

    const results = await runPool(
        selected,
        loc => {
            if (!existsSync(loc.path)) return { skipped: 'not present' };
            const vcs = loc.vcs === 'git' ? gitVcs : svnVcs;
            return vcs.pull(loc, {
                timeoutSeconds: loc.timeoutSeconds || timeoutSeconds,
                onProgress: text => progress(loc, text),
            });
        },
        { concurrency }
    );
    if (live) process.stderr.write(CLEAR_LINE);

    const width = Math.max(...selected.map(loc => loc.display.length));
    let failures = 0;
    selected.forEach((loc, i) => {
        const result = results[i] || {};
        const label = loc.display.padEnd(width);
        if (result.skipped) {
            console.log(paint(`${label}  ${result.skipped}, skipped`, 'dim'));
        } else if (result.error instanceof Error) {
            failures++;
            console.log(paint(`${label}  ${result.error.message}`, 'red'));
        } else if (!result.ok) {
            failures++;
            console.log(paint(`${label}  ${result.message}`, 'red'));
        } else {
            const colour = result.summary === 'already up to date' ? 'dim' : 'green';
            console.log(`${label}  ${paint(result.summary, colour)}`);
        }
    });

    if (failures > 0) process.exitCode = 1;
}
