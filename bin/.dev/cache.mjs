// Network-result cache for `dev status`.
//
// A full refresh is dominated by network round trips (~3.5s of every git fetch
// is the SSH handshake), and most runs happen minutes apart, so
// results younger than options.fetchTtlMinutes are reused. `--refresh` ignores
// the cache; `--no-fetch` uses it regardless of age.
//
// git needs no entries here: .git/FETCH_HEAD's mtime already records when the
// last fetch happened -- including one done by hand -- and the fetched refs are
// on disk. Only svn, whose "fetch" is a set of queries rather than stored refs,
// keeps its answers in this file.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CACHE_PATH = process.env.DEV_CACHE || path.win32.join(HERE, 'cache.json');

export async function loadCache() {
    try {
        return JSON.parse(await readFile(CACHE_PATH, 'utf8'));
    } catch {
        return {}; // missing or corrupt: just fetch everything
    }
}

export async function saveCache(cache) {
    try {
        await writeFile(CACHE_PATH, JSON.stringify(cache, null, 2) + '\n', 'utf8');
    } catch {
        // A cache that cannot be written costs speed on the next run, nothing more.
    }
}

// Whether a result fetched at `at` (epoch ms) may be reused.
export function isFresh(at, policy) {
    if (!at || policy.refresh) return false;
    if (!policy.fetch) return true;
    return Date.now() - at < policy.ttlMs;
}
