// One atomic reservation per upstream call, shared across Cloudflare locations.
// Allow one regional scan after idle time. Even a full burst plus a day's
// replenishment stays below the account limit, including across UTC midnight.
const DAY_MS = 86_400_000;
const INTERVAL_MS = Math.ceil(DAY_MS / 950);
const BURST = 4;
// Leave half of the burst for first coverage of uncached views.
const BACKGROUND_BURST = Math.ceil(BURST / 2);
const BYTE_BUDGET = 900_000_000;

function createFeedBudget(db) {
    const readyAt = new Map();
    let pausedUntil = 0;
    return {
        retryAt(priority = true) {
            return Math.max(pausedUntil, readyAt.get(priority) || 0);
        },
        async reserve(now = Date.now(), priority = true) {
            if (now < this.retryAt(priority)) return false;
            const allowance = ((priority ? BURST : BACKGROUND_BURST) - 1) * INTERVAL_MS;
            const day = Math.floor(now / DAY_MS);
            const result = await db.prepare(`
                UPDATE feed_budget SET next_ms = max(next_ms, ?1) + ?2,
                    bytes = CASE WHEN day < ?3 THEN 0 ELSE bytes END, day = ?3
                WHERE id = 1 AND blocked_ms <= ?1 AND next_ms <= ?4
                    AND (day < ?3 OR (day = ?3 AND bytes < ?5))
                RETURNING next_ms
            `).bind(now, INTERVAL_MS, day, now + allowance, BYTE_BUDGET).first();
            // A failed reservation must not block a higher priority caller.
            const state = result || await db.prepare(
                'SELECT next_ms, blocked_ms, bytes, day FROM feed_budget WHERE id = ?1'
            ).bind(1).first();
            if (state) {
                pausedUntil = Math.max(pausedUntil, state.blocked_ms || 0,
                    state.bytes >= BYTE_BUDGET ? (state.day + 1) * DAY_MS : 0);
                for (const [key, slots] of [[true, BURST], [false, BACKGROUND_BURST]]) {
                    readyAt.set(key, Math.max(readyAt.get(key) || 0, state.next_ms - (slots - 1) * INTERVAL_MS));
                }
            }
            return Boolean(result);
        },
        async record(bytes, retryMs = 0, now = Date.now()) {
            const blocked = retryMs ? now + retryMs : 0;
            pausedUntil = Math.max(pausedUntil, blocked);
            await db.prepare(`UPDATE feed_budget SET bytes = bytes + ?1,
                blocked_ms = max(blocked_ms, ?2) WHERE id = 1`).bind(bytes, blocked).run();
        },
    };
}

module.exports = { createFeedBudget };
