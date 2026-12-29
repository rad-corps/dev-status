// dev clean -- revert working copies, and optionally clear out what isn't
// versioned.
//
// By default only tracked changes are reverted. Untracked and ignored files are
// separate opt-ins (--untracked, --ignored; --pristine for both), since ignored
// covers build output and untracked covers work not yet added. Every run shows
// a preview of what goes and what stays, then asks.
//
// Stashes are deliberately left alone. They are not working-tree state and,
// once dropped, are only recoverable through the reflog.
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from './args.mjs';
import { loadConfig, selectLocations } from './config.mjs';
import { runPool } from './pool.mjs';
import { paint } from './table.mjs';
import * as gitVcs from './git.mjs';
import * as svnVcs from './svn.mjs';

const SPEC = {
    all: { type: 'bool' },
    untracked: { type: 'bool', alias: '-u' },
    ignored: { type: 'bool', alias: '-i' },
    pristine: { type: 'bool', alias: '-p' },
    yes: { type: 'bool', alias: '-y' },
    'dry-run': { type: 'bool', alias: '-n' },
};

export function vcsFor(loc) {
    return loc.vcs === 'git' ? gitVcs : svnVcs;
}

// How to ask for each removal, for the "kept" hints: flags on the command
// line, keys in the interactive view.
const FLAG_HINTS = { untracked: '--untracked', ignored: '--ignored' };

function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
}

export function describe(loc, preview, options = {}, hints = FLAG_HINTS) {
    const out = [];
    out.push(paint(`${loc.name}  (${loc.vcs})  ${loc.display}`, 'bold'));

    for (const command of preview.commands) out.push(`    ${paint(command, 'dim')}`);

    out.push(`    ${plural(preview.trackedChanges.length, 'tracked change', 'tracked changes')} reverted`);
    const incomplete = (preview.incomplete || []).length;
    if (incomplete) {
        out.push(
            paint(
                `    ${plural(incomplete, 'incomplete directory', 'incomplete directories')} left alone: ` +
                    'an update was cut off, and only a pull finishes it',
                'yellow'
            )
        );
    }
    for (const [kind, count] of [['untracked', preview.untrackedCount], ['ignored', preview.ignoredCount]]) {
        if (!count) continue;
        const what = plural(count, `${kind} entry`, `${kind} entries`);
        out.push(
            options[kind]
                ? paint(`    ${what} removed`, 'yellow')
                : paint(`    ${what} kept (${hints[kind]} to remove)`, 'dim')
        );
    }

    if (preview.excludes && preview.excludes.length > 0) {
        out.push(paint(`    protecting: ${preview.excludes.join(', ')}`, 'cyan'));
    }

    // Links are kept and never followed; say so, with where they point.
    const links = preview.keptLinks || [];
    if (links.length > 0) {
        out.push(paint(`    keeping ${links.length} link${links.length === 1 ? '' : 's'} (never followed):`, 'cyan'));
        for (const link of links.slice(0, 8)) {
            const note = link.kind === 'replaces a versioned folder' ? '  (replaces a versioned folder)' : '';
            out.push(paint(`        ${link.path} -> ${link.target}${note}`, 'cyan'));
        }
        if (links.length > 8) out.push(paint(`        ... and ${links.length - 8} more`, 'cyan'));
    }
    if (preview.nestedLinks > 0) {
        out.push(
            paint(
                `    ${preview.nestedLinks} link${preview.nestedLinks === 1 ? '' : 's'} inside removed ` +
                    'folders: the links go, their targets are untouched',
                'dim'
            )
        );
    }

    if (preview.blockedByLinks && preview.blockedByLinks.length > 0) {
        out.push(paint('    BLOCKED: reverting would have to go through a link -', 'red'));
        for (const item of preview.blockedByLinks) out.push(paint(`        ${item}`, 'red'));
    }

    if (preview.inProgress) {
        out.push(paint(`    BLOCKED: ${preview.inProgress} in progress - finish or abort it first`, 'red'));
    }

    if (preview.violations && preview.violations.length > 0) {
        out.push(paint('    REFUSING: the exclusion did not take effect -', 'red'));
        for (const violation of preview.violations) {
            out.push(
                paint(`        '${violation.entry}' would remove protected '${violation.protects}'`, 'red')
            );
        }
    }

    if (preview.blockedByChildren && preview.blockedByChildren.length > 0) {
        out.push(
            paint(
                `    BLOCKED: contains ${preview.blockedByChildren.join(', ')} and ` +
                `svn cleanup cannot exclude paths`,
                'red'
            )
        );
    }

    if (preview.unpushed.length > 0) {
        out.push(
            paint(
                `    WARNING: ${preview.unpushed.length} unpushed commit` +
                `${preview.unpushed.length === 1 ? '' : 's'} will be destroyed:`,
                'red'
            )
        );
        for (const commit of preview.unpushed.slice(0, 10)) {
            out.push(paint(`        ${commit}`, 'red'));
        }
        if (preview.unpushed.length > 10) {
            out.push(paint(`        ... and ${preview.unpushed.length - 10} more`, 'red'));
        }
    }

    return out.join('\n');
}

// What a clean with these options leaves behind, e.g. "kept 1 untracked (u to
// remove)", or '' when nothing. Without this a clean that kept untracked files
// reads as "done" while the row stays dirty -- which looks like a failure.
export function keptSummary(preview, options = {}, hints = FLAG_HINTS) {
    const kept = [];
    if (!options.untracked && preview.untrackedCount) kept.push(`${preview.untrackedCount} untracked (${hints.untracked} to remove)`);
    if (!options.ignored && preview.ignoredCount) kept.push(`${preview.ignoredCount} ignored (${hints.ignored} to remove)`);
    return kept.length ? `kept ${kept.join(', ')}` : '';
}

// "Clean", "Clean + untracked", ..., "Pristine clean" for the preview title.
export function cleanTitle({ untracked, ignored }) {
    if (untracked && ignored) return 'Pristine clean';
    if (untracked) return 'Clean + untracked';
    if (ignored) return 'Clean + ignored';
    return 'Clean (tracked changes only)';
}

// A plan the preview has already shown cannot be carried out safely.
export function isBlocked(preview) {
    return Boolean(
        preview.inProgress ||
        (preview.violations && preview.violations.length > 0) ||
        (preview.blockedByChildren && preview.blockedByChildren.length > 0) ||
        (preview.blockedByLinks && preview.blockedByLinks.length > 0)
    );
}

async function confirm(question) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
        const answer = await rl.question(question);
        return /^y(es)?$/i.test(answer.trim());
    } finally {
        rl.close();
    }
}

export default async function clean(argv) {
    const { flags, positional } = parseArgs(argv, SPEC);
    const config = await loadConfig();
    const removal = {
        untracked: Boolean(flags.untracked || flags.pristine),
        ignored: Boolean(flags.ignored || flags.pristine),
    };

    if (!flags.all && positional.length === 0) {
        throw new Error(
            'Nothing to clean.\n' +
            'Name one or more locations, or pass --all to clean every configured location.\n' +
            'Add --dry-run to preview without changing anything.'
        );
    }

    const selected = flags.all
        ? config.locations.filter(loc => loc.enabled)
        : selectLocations(config, positional);

    const present = selected.filter(loc => {
        if (existsSync(loc.path)) return true;
        console.log(paint(`${loc.name}: ${loc.display} not present, skipping`, 'dim'));
        return false;
    });

    if (present.length === 0) return;

    const { timeoutSeconds, concurrency } = config.options;
    const previews = await runPool(
        present,
        loc => vcsFor(loc).preview(loc, { timeoutSeconds, ...removal }),
        { concurrency }
    );

    const plans = [];
    for (let i = 0; i < present.length; i++) {
        const preview = previews[i];
        if (preview instanceof Error || (preview && preview.error instanceof Error)) {
            console.log(paint(`${present[i].name}: could not inspect, skipping`, 'red'));
            continue;
        }
        plans.push({ loc: present[i], preview });
    }

    if (plans.length === 0) return;

    console.log(paint(`${cleanTitle(removal)} would apply the following:\n`, 'bold'));
    for (const plan of plans) console.log(describe(plan.loc, plan.preview, removal) + '\n');

    if (flags['dry-run']) {
        console.log(paint('Dry run: nothing was changed.', 'dim'));
        return;
    }

    const blocked = plans.filter(plan => isBlocked(plan.preview));
    const runnable = plans.filter(plan => !blocked.includes(plan));

    if (blocked.length > 0) {
        console.log(
            paint(`Skipping ${blocked.map(p => p.loc.name).join(', ')} - see the blocks above.\n`, 'red')
        );
        process.exitCode = 1;
    }
    if (runnable.length === 0) return;
    plans.length = 0;
    plans.push(...runnable);

    if (!flags.yes) {
        if (!process.stdin.isTTY) {
            throw new Error('Refusing to clean without confirmation. Pass --yes for non-interactive use.');
        }
        const ok = await confirm(`Clean ${plans.length} location${plans.length === 1 ? '' : 's'}? [y/N] `);
        if (!ok) {
            console.log('Aborted.');
            return;
        }
    }

    // Innermost first, so a nested working copy is cleaned before the repo that
    // contains it.
    plans.sort((a, b) => b.loc.depth - a.loc.depth);

    let failures = 0;
    for (const { loc, preview } of plans) {
        const result = await vcsFor(loc).clean(loc, { timeoutSeconds: Math.max(timeoutSeconds, 300), ...removal });
        if (result.ok) {
            const kept = keptSummary(preview, removal);
            console.log(kept ? paint(`${loc.name}: clean · ${kept}`, 'yellow') : paint(`${loc.name}: clean`, 'green'));
            if (result.recovery) {
                // reset --hard leaves no trace of uncommitted work; point at the
                // snapshot taken just before it ran.
                console.log(
                    paint(
                        `    discarded changes saved: git -C ${loc.display} stash apply ${result.recovery}`,
                        'dim'
                    )
                );
            }
        } else {
            failures++;
            console.log(paint(`${loc.name}: ${result.step} failed - ${result.message}`, 'red'));
        }
    }

    if (failures > 0) process.exitCode = 1;
}
