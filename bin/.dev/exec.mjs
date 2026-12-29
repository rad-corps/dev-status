// Child-process helper shared by the git and svn probes.
//
// Uses execFile rather than exec so arguments are passed as an argv array and
// never go through a shell. Branch names and paths therefore need no quoting
// and cannot be reinterpreted as shell syntax.
//
// run() never rejects. A non-zero exit, a missing binary or a timeout all come
// back as { ok: false, ... } so a single unreachable location degrades to one
// bad row instead of aborting the whole report.
import { execFile, spawn } from 'node:child_process';

const MAX_BUFFER = 64 * 1024 * 1024;

export function run(cmd, args, options = {}) {
    const { cwd, timeoutSeconds = 60, env } = options;
    return new Promise(resolve => {
        execFile(
            cmd,
            args,
            {
                cwd,
                timeout: timeoutSeconds * 1000,
                maxBuffer: MAX_BUFFER,
                windowsHide: true,
                encoding: 'utf8',
                env: env ? { ...process.env, ...env } : process.env,
            },
            (err, stdout, stderr) => {
                resolve({
                    ok: !err,
                    // execFile reports a timeout kill via `killed`, not an exit code.
                    timedOut: Boolean(err && err.killed),
                    stdout: (stdout || '').trimEnd(), // leading space is significant in porcelain output
                    stderr: (stderr || '').trim(),
                });
            }
        );
    });
}

// For long transfers (pull): no timeout, since killing `svn update` part way
// leaves the working copy incomplete, and output is passed to onProgress as it
// arrives, one line at a time. git redraws its progress with \r, so that ends
// a line too. Resolves like run().
export function stream(cmd, args, options = {}) {
    const { cwd, env, onProgress = () => {} } = options;
    return new Promise(resolve => {
        const out = { stdout: '', stderr: '' };
        let child;
        try {
            child = spawn(cmd, args, {
                cwd,
                windowsHide: true,
                env: env ? { ...process.env, ...env } : process.env,
            });
        } catch (err) {
            resolve({ ok: false, timedOut: false, stdout: '', stderr: err.message });
            return;
        }
        for (const name of ['stdout', 'stderr']) {
            let partial = '';
            child[name].setEncoding('utf8');
            child[name].on('data', chunk => {
                out[name] += chunk;
                const parts = (partial + chunk).split(/\r\n|\r|\n/);
                partial = parts.pop();
                for (const part of parts) if (part.trim()) onProgress(part, name);
            });
        }
        child.on('error', err => resolve({ ok: false, timedOut: false, stdout: out.stdout, stderr: err.message }));
        child.on('close', code =>
            resolve({ ok: code === 0, timedOut: false, stdout: out.stdout.trimEnd(), stderr: out.stderr.trim() })
        );
    });
}

// Convenience for probes that only care about the text of a successful run.
export async function runOut(cmd, args, options) {
    const result = await run(cmd, args, options);
    return result.ok ? result.stdout : null;
}

export function lines(text) {
    if (!text) return [];
    return text.split(/\r?\n/).filter(line => line.length > 0);
}
