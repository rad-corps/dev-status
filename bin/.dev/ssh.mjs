// How a working copy reaches its remote: the transport, and for ssh the key it
// authenticates with -- so checkouts for different organisations can be told
// apart, and a "Permission denied (publickey)" traced to the key that was
// actually offered.
//
// The key is not guessed from the URL. The ssh command git would run (the
// repo's core.sshCommand, say `ssh -i ~/.ssh/work_key -o IdentitiesOnly=yes`)
// is asked with `-G`, which prints the configuration ssh would use for that
// host -- ~/.ssh/config Host blocks, -i and -o flags all applied -- and exits
// without connecting. Of the identity files it lists, the ones present on disk
// are the keys ssh will offer, in order.
import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run, runOut, lines } from './exec.mjs';

// Split a command line the way sh would for the simple cases git config
// holds: whitespace-separated words, with '...' and "..." grouping. Backslashes
// stay literal so a Windows path survives.
export function splitCommand(command) {
    const words = [];
    let word = null;
    let quote = null;
    for (const ch of command) {
        if (quote) {
            if (ch === quote) quote = null;
            else word += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            word ??= '';
        } else if (/\s/.test(ch)) {
            if (word !== null) words.push(word);
            word = null;
        } else {
            word = (word ?? '') + ch;
        }
    }
    if (word !== null) words.push(word);
    return words;
}

// Remote URL -> { transport, user, host, port }. scp-like `git@host:path` is
// ssh, as git treats it; a Windows drive path (`C:\repo`) is not.
export function parseRemote(url) {
    if (!url) return null;
    const scheme = url.match(/^([a-z][a-z0-9+.-]*):\/\//i);
    if (scheme) {
        const transport = scheme[1].toLowerCase();
        let parsed;
        try {
            parsed = new URL(url.replace(/^[^:]+/, 'ssh'));
        } catch {
            return { transport };
        }
        const ssh = transport === 'ssh' || transport === 'git+ssh' || transport === 'ssh+git' || transport === 'svn+ssh';
        return {
            transport: ssh ? 'ssh' : transport,
            user: decodeURIComponent(parsed.username) || null,
            host: parsed.hostname || null,
            port: parsed.port || null,
        };
    }
    const scp = url.match(/^(?:([^@/]+)@)?([^:/]+):(?!\\)/);
    if (scp && !/^[a-z]$/i.test(scp[2])) return { transport: 'ssh', user: scp[1] || null, host: scp[2], port: null };
    return { transport: 'file' };
}

// A URL safe to show: a password or token embedded in an https remote is
// masked, the user name kept.
export function displayUrl(url) {
    if (!url) return url;
    return url.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/@:]*):[^/@]*@/i, '$1:***@');
}

// git for Windows runs a bare `ssh` from its own usr/bin, not the Windows
// OpenSSH on PATH; ask that one too, so -G reports what git's ssh would do.
let gitSsh;
function bundledSsh() {
    gitSsh ??= process.platform !== 'win32'
        ? Promise.resolve(null)
        : runOut('git', ['--exec-path'], { timeoutSeconds: 10 }).then(execPath => {
              if (!execPath) return null;
              const candidate = path.resolve(execPath, '..', '..', '..', 'usr', 'bin', 'ssh.exe');
              return existsSync(candidate) ? candidate : null;
          });
    return gitSsh;
}

// ssh prints paths its own way: ~ unexpanded for defaults, and git's msys ssh
// as /c/Users/... -- make them something existsSync() and a reader understand.
function nativePath(file) {
    let p = file.replace(/^~(?=[\\/]|$)/, os.homedir());
    if (process.platform === 'win32') {
        p = p.replace(/^\/([a-z])(?=\/|$)/i, (_, drive) => `${drive.toUpperCase()}:`);
        p = path.normalize(p);
    }
    return p;
}

// ~/.ssh/config can change while the status view is open; its mtime is part of
// the cache key so an edit is picked up on the next re-check.
function sshConfigStamp() {
    try {
        return statSync(path.join(os.homedir(), '.ssh', 'config')).mtimeMs;
    } catch {
        return 0;
    }
}

const resolved = new Map();

// What ssh would authenticate with for this remote, without connecting.
// `sshCommand` is the command git (or svn) would run, e.g. from core.sshCommand.
//   { transport: 'https', ... }                     no key involved
//   { transport: 'ssh', host, user, port, command, keys: [paths that exist],
//     configured: [every identity file ssh would look for], identitiesOnly, agent }
export async function accessFor(url, { sshCommand = 'ssh', timeoutSeconds = 10 } = {}) {
    const remote = parseRemote(url);
    if (!remote) return null;
    if (remote.transport !== 'ssh') return { transport: remote.transport };

    const [program, ...flags] = splitCommand(sshCommand);
    const base = { ...remote, command: sshCommand };
    if (!program) return { ...base, error: 'no ssh command' };
    // PuTTY's plink has no -G; it gets its keys from Pageant or a saved session.
    if (/plink(\.exe)?$/i.test(program)) return { ...base, program: 'plink', keys: [], configured: [] };

    const exe = program === 'ssh' ? (await bundledSsh()) || 'ssh' : nativePath(program);
    const args = [...flags, '-G'];
    if (remote.user) args.push('-l', remote.user);
    if (remote.port) args.push('-p', remote.port);
    args.push(remote.host);

    const key = [exe, ...args, sshConfigStamp()].join('\0');
    if (!resolved.has(key)) {
        resolved.set(key, run(exe, args, { timeoutSeconds }).then(result => {
            if (!result.ok) {
                resolved.delete(key);
                return { error: lines(result.stderr)[0] || `${program} -G failed` };
            }
            const config = { identityfile: [] };
            for (const line of lines(result.stdout)) {
                const [, name, value] = line.match(/^(\S+)\s+(.*)$/) || [];
                if (name === 'identityfile') config.identityfile.push(value);
                else if (name) config[name] = value;
            }
            const configured = config.identityfile.map(nativePath);
            return {
                user: config.user || null,
                hostname: config.hostname || null,
                port: config.port || null,
                configured,
                keys: configured.filter(file => existsSync(file)),
                identitiesOnly: config.identitiesonly === 'yes',
            };
        }));
    }
    const info = await resolved.get(key);
    // An agent offers its keys before the files unless IdentitiesOnly is set.
    const agent = !info.error && !info.identitiesOnly && Boolean(process.env.SSH_AUTH_SOCK);
    return { ...base, ...info, user: info.user || remote.user, agent };
}

// The KEY column: the full path of the key ssh offers first -- only files that
// exist are counted -- with `+N` when it would go on to try more.
export function keyLabel(access) {
    if (!access) return null;
    if (access.transport !== 'ssh') return access.transport;
    if (access.error) return '!ssh -G failed';
    if (access.program === 'plink') return 'plink';
    if (!access.keys.length) return access.agent ? 'agent' : 'no key';
    const first = access.keys[0];
    return access.keys.length > 1 ? `${first} +${access.keys.length - 1}` : first;
}
