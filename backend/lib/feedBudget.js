// One atomic reservation per upstream call, shared across Cloudflare locations.
// Allow one regional scan after idle time. Even a full burst plus a day's
// replenishment stays below the account limit, including across UTC midnight.
const DAY_MS = 86_400_000;
const INTERVAL_MS = Math.ceil(DAY_MS / 950);
const BURST = 4;
const BYTE_BUDGET = 900_000_000;

function createFeedBudget(db) {
    let pausedUntil = 0;
    return {
        async reserve(now = Date.now()) {
            if (now < pausedUntil) return false;
            const day = Math.floor(now / DAY_MS);
            const result = await db.prepare(`
                UPDATE feed_budget SET next_ms = max(next_ms, ?1) + ?2,
                    bytes = CASE WHEN day < ?3 THEN 0 ELSE bytes END, day = ?3
                WHERE id = 1 AND blocked_ms <= ?1 AND next_ms <= ?4
                    AND (day < ?3 OR (day = ?3 AND bytes < ?5))
                RETURNING next_ms
            `).bind(now, INTERVAL_MS, day, now + (BURST - 1) * INTERVAL_MS, BYTE_BUDGET).first();
            if (!result) pausedUntil = now + Math.min(INTERVAL_MS, 15_000);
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
