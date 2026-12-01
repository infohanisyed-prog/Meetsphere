// Lightweight IP-based rate limiter middleware (no external Redis required)

function createRateLimiter({ windowMs = 60 * 1000, max = 25, message = "Too many requests. Please slow down and try again shortly." } = {}) {
    const hits = new Map();

    // Periodic cleanup so memory never leaks
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, entry] of hits.entries()) {
            if (now > entry.resetAt) {
                hits.delete(key);
            }
        }
    }, windowMs);

    if (typeof cleanupTimer.unref === "function") {
        cleanupTimer.unref();
    }

    return (req, res, next) => {
        const ip = req.ip || req.socket?.remoteAddress || "unknown";
        const now = Date.now();
        let entry = hits.get(ip);

        if (!entry || now > entry.resetAt) {
            entry = { count: 0, resetAt: now + windowMs };
            hits.set(ip, entry);
        }

        entry.count += 1;
        if (entry.count > max) {
            return res.status(429).json({
                success: false,
                message
            });
        }

        next();
    };
}

module.exports = createRateLimiter;
