// Bounded-concurrency runner.
//
// `dev status` makes one network round trip per location and a single one costs
// ~5s against a slow host, so running a dozen or so locations sequentially
// takes over a minute. Fanning them out through a small pool brings a full
// refresh down to roughly the cost of the slowest location.
//
// Individual task rejections are captured rather than propagated, so one broken
// location cannot sink the run.

export async function runPool(items, worker, options = {}) {
    const { concurrency = 16 } = options;
    const results = new Array(items.length);
    let next = 0;

    async function drain() {
        for (;;) {
            const index = next++;
            if (index >= items.length) return;
            try {
                results[index] = await worker(items[index], index);
            } catch (err) {
                results[index] = { error: err };
            }
        }
    }

    const width = Math.max(1, Math.min(concurrency, items.length));
    await Promise.all(Array.from({ length: width }, drain));
    return results;
}
