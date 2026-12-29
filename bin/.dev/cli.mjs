// Node dispatcher, and the whole of dev's command line. The launchers -- `dev`
// for git bash, `dev.cmd` for cmd and PowerShell -- only start node here, so
// every shell behaves the same.
import status from './status.mjs';
import clean from './clean.mjs';
import pull from './pull.mjs';
import config from './config-cmd.mjs';
import { USAGE, VERSION } from './help.mjs';

const COMMANDS = { status, pull, update: pull, clean, config };

async function dispatch(argv) {
    const [group, ...rest] = argv;
    if (['-h', '--help', 'help'].includes(group)) return console.log(USAGE);
    if (['-v', '--version', 'version'].includes(group)) return console.log(`dev ${VERSION}`);
    // Status is the everyday view, so it is what plain `dev` does. Flags with
    // no command are status flags (`dev --dirty`); a bare word is still taken
    // as a command, so a typo like `dev stauts` is reported rather than read
    // as a location name.
    if (group === undefined) return status([]);
    if (group.startsWith('-')) return status(argv);

    const command = COMMANDS[group];
    if (!command) {
        throw new Error(
            `Unknown command '${group}'. Use: ${Object.keys(COMMANDS).join(', ')}, or dev -h.`
        );
    }
    return command(rest);
}

// The terminal tab says dev is running while it is. On Windows process.title
// is the console title, which Windows Terminal shows on the tab; the shell's
// own title is read first and put back however dev ends, Ctrl+C included.
function titleTab(argv) {
    if (!process.stdout.isTTY) return;
    const before = process.title;
    process.title = `⚙ dev ${argv.join(' ') || 'status'}`;
    process.on('exit', () => (process.title = before));
    process.on('SIGINT', () => process.exit(130));
}

// Every git dev starts inherits this. Without it, git status takes
// .git/index.lock to refresh its stat cache -- an optional lock, but one the
// background refresh would hold over and over, failing a checkout in another
// terminal ("index.lock: File exists"). A status killed at its timeout leaves
// the lock behind for good. Locks a write needs (pull, clean) are unaffected.
process.env.GIT_OPTIONAL_LOCKS = '0';

titleTab(process.argv.slice(2));
dispatch(process.argv.slice(2)).catch(err => {
    console.error(err.message);
    process.exit(1);
});
