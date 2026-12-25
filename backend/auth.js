const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { query, withTransaction } = require("./db");

const IS_PROD = process.env.NODE_ENV === "production";
const JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET || "";

if (IS_PROD && JWT_ACCESS_SECRET.length < 32) {
  throw new Error("JWT_ACCESS_SECRET (or JWT_SECRET) must be at least 32 characters in production.");
}
if (!JWT_ACCESS_SECRET) {
  throw new Error("Set JWT_ACCESS_SECRET or JWT_SECRET in the backend environment.");
}

const JWT_ISSUER = "domain-monitor";
const JWT_AUDIENCE = "domain-monitor-web";
const ACCESS_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || "15m";
const REFRESH_TOKEN_DAYS = Math.min(Math.max(Number(process.env.REFRESH_TOKEN_DAYS || 7), 1), 30);
const REFRESH_COOKIE_NAME = "dm_refresh_token";
const COOKIE_SAMESITE = (() => {
  const configured = String(process.env.COOKIE_SAMESITE || (IS_PROD ? "none" : "lax")).toLowerCase();
  return ["lax", "strict", "none"].includes(configured) ? configured : "lax";
})();
const COOKIE_SECURE = IS_PROD || COOKIE_SAMESITE === "none";

// Precomputed dummy hash so login responses take comparable time whether or not an email exists.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(24).toString("hex"), 12);

function hashToken(rawToken) {
  return crypto.createHash("sha256").update(String(rawToken)).digest("hex");
}

function generateRefreshToken() {
  return crypto.randomBytes(48).toString("base64url");
}

function parseDurationToSeconds(spec, fallbackSeconds = 900) {
  if (typeof spec === "number" && Number.isFinite(spec)) return spec;
  const match = String(spec || "").trim().match(/^(\d+)([smhd])$/i);
  if (!match) return fallbackSeconds;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[unit];
  return value * mult;
}

const ACCESS_TTL_SECONDS = parseDurationToSeconds(ACCESS_EXPIRES_IN, 900);

function signAccessToken(user, sessionId) {
  const jti = crypto.randomUUID();
  const token = jwt.sign(
    {
      sub: String(user.id),
      id: Number(user.id),
      email: user.email,
      name: user.name,
      isAdmin: Boolean(user.is_admin),
      sid: sessionId,
      typ: "access",
      jti,
    },
    JWT_ACCESS_SECRET,
    {
      algorithm: "HS256",
      expiresIn: ACCESS_EXPIRES_IN,
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }
  );
  return { token, jti, expiresIn: ACCESS_TTL_SECONDS };
}

function verifyAccessToken(token) {
  const payload = jwt.verify(token, JWT_ACCESS_SECRET, {
    algorithms: ["HS256"],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
  });
  if (payload.typ !== "access" || !payload.id || !payload.sid) {
    const err = new Error("Invalid token type");
    err.name = "JsonWebTokenError";
    throw err;
  }
  return payload;
}

function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (!cookieHeader || typeof cookieHeader !== "string") return cookies;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawValue);
    } catch {
      cookies[key] = rawValue;
    }
  }
  return cookies;
}

function getRefreshCookie(req) {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[REFRESH_COOKIE_NAME] || null;
}

function setRefreshCookie(res, rawRefreshToken, maxAgeSeconds = REFRESH_TOKEN_DAYS * 86400) {
  const sameSite = COOKIE_SAMESITE.charAt(0).toUpperCase() + COOKIE_SAMESITE.slice(1);
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(rawRefreshToken)}`,
    "HttpOnly",
    `Path=/api/auth`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    `SameSite=${sameSite}`,
  ];
  if (COOKIE_SECURE) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearRefreshCookie(res) {
  const sameSite = COOKIE_SAMESITE.charAt(0).toUpperCase() + COOKIE_SAMESITE.slice(1);
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    "HttpOnly",
    `Path=/api/auth`,
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    `SameSite=${sameSite}`,
  ];
  if (COOKIE_SECURE) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function getClientMeta(req) {
  const userAgent = String(req.headers["user-agent"] || "Unknown device").slice(0, 300);
  const ip = String(req.ip || req.socket?.remoteAddress || "unknown").slice(0, 64);
  return { userAgent, ip };
}

function validatePassword(password) {
  const value = String(password || "");
  if (value.length < 8) {
    return "Password must be at least 8 characters long.";
  }
  if (value.length > 128) {
    return "Password must be 128 characters or fewer.";
  }
  if (!/[a-zA-Z]/.test(value) || !/[0-9]/.test(value)) {
    return "Password must include at least one letter and one number.";
  }
  return null;
}

async function createSession(user, req) {
  const familyId = crypto.randomUUID();
  const rawRefreshToken = generateRefreshToken();
  const tokenHash = hashToken(rawRefreshToken);
  const { userAgent, ip } = getClientMeta(req);

  await query(
    `INSERT INTO refresh_tokens (user_id, family_id, token_hash, user_agent, ip_address, expires_at, last_used_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + ($6 * INTERVAL '1 day'), NOW())`,
    [user.id, familyId, tokenHash, userAgent, ip, REFRESH_TOKEN_DAYS]
  );

  const access = signAccessToken(user, familyId);
  return {
    accessToken: access.token,
    expiresIn: access.expiresIn,
    jti: access.jti,
    sessionId: familyId,
    rawRefreshToken,
  };
}

/**
 * Rotate a refresh token atomically with reuse detection.
 * - If the token was already revoked/rotated, the entire session family is revoked immediately.
 * - If valid and unexpired, the old token is marked revoked with replaced_by_hash and a brand-new token is minted.
 */
async function rotateSession(rawRefreshToken, req) {
  if (!rawRefreshToken || typeof rawRefreshToken !== "string" || rawRefreshToken.length < 32) {
    return { ok: false, code: "INVALID_REFRESH", message: "Refresh token missing or invalid." };
  }

  const presentedHash = hashToken(rawRefreshToken);
  const { userAgent, ip } = getClientMeta(req);

  return withTransaction(async (client) => {
    const existingRes = await client.query(
      `SELECT rt.*, u.id AS u_id, u.name, u.email, u.is_admin, u.created_at
       FROM refresh_tokens rt
       JOIN users u ON u.id = rt.user_id
       WHERE rt.token_hash = $1
       FOR UPDATE`,
      [presentedHash]
    );

    if (!existingRes.rows.length) {
      return { ok: false, code: "INVALID_REFRESH", message: "Session not found. Please sign in again." };
    }

    const row = existingRes.rows[0];

    // Reuse detection: an already-rotated or revoked token was presented!
    if (row.revoked_at) {
      await client.query(
        `UPDATE refresh_tokens
         SET revoked_at = COALESCE(revoked_at, NOW()),
             revoked_reason = COALESCE(revoked_reason, 'reuse_detected')
         WHERE family_id = $1`,
        [row.family_id]
      );
      return {
        ok: false,
        code: "TOKEN_REUSE_DETECTED",
        message: "Security alert: session token reuse detected. Please sign in again.",
      };
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE refresh_tokens SET revoked_at = NOW(), revoked_reason = 'expired' WHERE id = $1`,
        [row.id]
      );
      return { ok: false, code: "REFRESH_EXPIRED", message: "Session expired. Please sign in again." };
    }

    const newRawRefreshToken = generateRefreshToken();
    const newHash = hashToken(newRawRefreshToken);

    await client.query(
      `UPDATE refresh_tokens
       SET revoked_at = NOW(),
           revoked_reason = 'rotated',
           replaced_by_hash = $2,
           last_used_at = NOW()
       WHERE id = $1`,
      [row.id, newHash]
    );

    await client.query(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, user_agent, ip_address, expires_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + ($6 * INTERVAL '1 day'), NOW())`,
      [row.u_id, row.family_id, newHash, userAgent, ip, REFRESH_TOKEN_DAYS]
    );

    const user = {
      id: row.u_id,
      name: row.name,
      email: row.email,
      is_admin: row.is_admin,
      created_at: row.created_at,
    };

    const access = signAccessToken(user, row.family_id);
    return {
      ok: true,
      user,
      accessToken: access.token,
      expiresIn: access.expiresIn,
      jti: access.jti,
      sessionId: row.family_id,
      rawRefreshToken: newRawRefreshToken,
    };
  });
}

async function isSessionActive(userId, sessionId) {
  if (!userId || !sessionId) return false;
  const result = await query(
    `SELECT 1 FROM refresh_tokens
     WHERE user_id = $1 AND family_id = $2 AND revoked_at IS NULL AND expires_at > NOW()
     LIMIT 1`,
    [userId, sessionId]
  );
  return result.rows.length > 0;
}

async function revokeSessionByRefreshToken(rawRefreshToken, reason = "logout") {
  if (!rawRefreshToken) return;
  const tokenHash = hashToken(rawRefreshToken);
  const res = await query(`SELECT family_id FROM refresh_tokens WHERE token_hash = $1`, [tokenHash]);
  if (!res.rows.length) return;
  await query(
    `UPDATE refresh_tokens
     SET revoked_at = COALESCE(revoked_at, NOW()),
         revoked_reason = COALESCE(revoked_reason, $2)
     WHERE family_id = $1`,
    [res.rows[0].family_id, reason]
  );
}

async function revokeSessionFamily(userId, familyId, reason = "revoked_by_user") {
  const result = await query(
    `UPDATE refresh_tokens
     SET revoked_at = COALESCE(revoked_at, NOW()),
         revoked_reason = COALESCE(revoked_reason, $3)
     WHERE user_id = $1 AND family_id = $2 AND revoked_at IS NULL
     RETURNING id`,
    [userId, familyId, reason]
  );
  return result.rows.length;
}

async function revokeAllUserSessions(userId, reason = "logout_all") {
  const result = await query(
    `UPDATE refresh_tokens
     SET revoked_at = COALESCE(revoked_at, NOW()),
         revoked_reason = COALESCE(revoked_reason, $2)
     WHERE user_id = $1 AND revoked_at IS NULL
     RETURNING id`,
    [userId, reason]
  );
  return result.rows.length;
}

async function listUserSessions(userId, currentSessionId) {
  const result = await query(
    `SELECT family_id,
            MIN(created_at) AS created_at,
            MAX(COALESCE(last_used_at, created_at)) AS last_used_at,
            MAX(expires_at) AS expires_at,
            (ARRAY_AGG(user_agent ORDER BY created_at DESC))[1] AS user_agent,
            (ARRAY_AGG(ip_address ORDER BY created_at DESC))[1] AS ip_address,
            COUNT(*)::int AS rotation_count
     FROM refresh_tokens
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
     GROUP BY family_id
     ORDER BY MAX(COALESCE(last_used_at, created_at)) DESC`,
    [userId]
  );
  return result.rows.map((row) => ({
    sessionId: row.family_id,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    userAgent: row.user_agent,
    ipAddress: row.ip_address,
    rotationCount: row.rotation_count,
    isCurrent: row.family_id === currentSessionId,
  }));
}

async function cleanupExpiredTokens() {
  await query(
    `DELETE FROM refresh_tokens
     WHERE expires_at < NOW() - INTERVAL '7 days'
        OR (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '7 days')`
  );
  await query(
    `DELETE FROM password_reset_tokens
     WHERE expires_at < NOW() - INTERVAL '1 day'
        OR (used_at IS NOT NULL AND used_at < NOW() - INTERVAL '7 days')`
  );
}

/**
 * Lightweight CSRF guard for cookie-authenticated endpoints (/refresh, /logout).
 * Requires a custom header (forces CORS preflight cross-origin) and validates Origin when present.
 */
function csrfGuard(allowedOrigins) {
  return (req, res, next) => {
    const requestedWith = String(req.headers["x-requested-with"] || "");
    if (requestedWith !== "DomainMonitor") {
      return res.status(403).json({ message: "Missing required security header." });
    }
    const origin = req.headers.origin;
    if (origin) {
      const normalized = String(origin).trim().replace(/\/+$/, "");
      if (!allowedOrigins.has(normalized)) {
        return res.status(403).json({ message: "Cross-origin request rejected." });
      }
    }
    next();
  };
}

/**
 * Reusable in-memory rate limiter with bounded storage and standard headers.
 */
function createRateLimiter({ windowMs = 15 * 60 * 1000, max = 20, keyFn, message = "Too many attempts. Please try again later." }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = keyFn ? keyFn(req) : `${req.ip || "unknown"}:${req.baseUrl || ""}${req.path}`;
    let record = hits.get(key);
    if (!record || now >= record.resetAt) {
      record = { count: 0, resetAt: now + windowMs };
    }
    record.count += 1;
    hits.set(key, record);

    const remaining = Math.max(0, max - record.count);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));
    res.setHeader("X-RateLimit-Reset", String(Math.ceil(record.resetAt / 1000)));

    if (hits.size > 5000) {
      for (const [entry, val] of hits) {
        if (val.resetAt <= now) hits.delete(entry);
      }
    }

    if (record.count > max) {
      const retryAfter = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({ message });
    }
    next();
  };
}

module.exports = {
  REFRESH_COOKIE_NAME,
  REFRESH_TOKEN_DAYS,
  ACCESS_EXPIRES_IN,
  ACCESS_TTL_SECONDS,
  DUMMY_PASSWORD_HASH,
  hashToken,
  signAccessToken,
  verifyAccessToken,
  getRefreshCookie,
  setRefreshCookie,
  clearRefreshCookie,
  validatePassword,
  createSession,
  rotateSession,
  isSessionActive,
  revokeSessionByRefreshToken,
  revokeSessionFamily,
  revokeAllUserSessions,
  listUserSessions,
  cleanupExpiredTokens,
  csrfGuard,
  createRateLimiter,
};
