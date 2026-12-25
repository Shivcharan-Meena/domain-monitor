require("dotenv").config();

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const XLSX = require("xlsx");
const cron = require("node-cron");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");

const { initDb, query, withTransaction } = require("./db");
const {
  normalizeUrl,
  checkUrl,
  checkDomain,
  checkDomainIds,
  checkAllDomains,
  checkDueDomains,
  setOnDomainChecked,
  mapWithConcurrency,
} = require("./monitor");
const {
  REFRESH_TOKEN_DAYS,
  ACCESS_EXPIRES_IN,
  DUMMY_PASSWORD_HASH,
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
} = require("./auth");

const app = express();
app.set("trust proxy", 1);
const RESET_TOKEN_MINUTES = Number(process.env.RESET_TOKEN_MINUTES || 30);
const FRONTEND_URL = process.env.FRONTEND_URL || "";
const MAINTENANCE_MODE = process.env.MAINTENANCE_MODE === "true";
const PUBLIC_APP_URL = String(process.env.PUBLIC_APP_URL || FRONTEND_URL.split(",")[0] || "http://localhost:5173").trim().replace(/\/$/, "");
const MAX_UPLOAD_ROWS = Math.min(Math.max(Number(process.env.MAX_UPLOAD_ROWS || 500), 1), 2000);
const MAX_GUEST_BATCH = 50;
const SMTP_HOST = String(process.env.SMTP_HOST || "").trim();
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "false").toLowerCase() === "true";
const SMTP_USER = String(process.env.SMTP_USER || "").trim();
const SMTP_PASS = String(process.env.SMTP_PASS || "");
const MAIL_FROM = String(process.env.MAIL_FROM || SMTP_USER || "").trim();

const mailTransport = SMTP_HOST && SMTP_USER && SMTP_PASS
  ? nodemailer.createTransport({
      host: SMTP_HOST,
      port: SMTP_PORT,
      secure: SMTP_SECURE,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
    })
  : null;

const resetRequestWindowMs = 15 * 60 * 1000;
const resetRequestLimit = 5;
const resetRequestLog = new Map();

function isResetRateLimited(key) {
  const now = Date.now();
  if (resetRequestLog.size > 5000) {
    for (const [entry, val] of resetRequestLog) {
      if (now - val.startedAt >= resetRequestWindowMs) resetRequestLog.delete(entry);
    }
  }
  const current = resetRequestLog.get(key) || { count: 0, startedAt: now };
  if (now - current.startedAt >= resetRequestWindowMs) {
    resetRequestLog.set(key, { count: 1, startedAt: now });
    return false;
  }
  current.count += 1;
  resetRequestLog.set(key, current);
  return current.count > resetRequestLimit;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[<>&"']/g, (c) => ({
    "<": "&lt;",
    ">": "&gt;",
    "&": "&amp;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}

function buildResetEmail(resetUrl, name) {
  return {
    subject: "Reset your Domain Monitor password",
    text: `Hi ${name},\n\nWe received a request to reset your Domain Monitor password. Use this link within ${RESET_TOKEN_MINUTES} minutes:\n\n${resetUrl}\n\nThis link can be used only once. If you did not request a password reset, you can ignore this email.`,
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:620px;margin:auto">
        <h2>Reset your Domain Monitor password</h2>
        <p>Hi ${escapeHtml(name)},</p>
        <p>We received a request to reset your Domain Monitor password.</p>
        <p><a href="${resetUrl}" style="display:inline-block;background:#2563eb;color:#fff;text-decoration:none;padding:11px 16px;border-radius:8px;font-weight:700">Reset password</a></p>
        <p>This link expires in <strong>${RESET_TOKEN_MINUTES} minutes</strong> and can be used only once.</p>
        <p>If you did not request this reset, you can safely ignore this email.</p>
      </div>`,
  };
}

async function sendPasswordResetEmail(email, name, resetUrl) {
  if (!mailTransport || !MAIL_FROM) {
    throw new Error("Password reset email service is not configured.");
  }
  const content = buildResetEmail(resetUrl, name);
  await mailTransport.sendMail({ from: MAIL_FROM, to: email, ...content });
}

const VALID_ALERT_STATUSES = new Set(["OK", "Redirect", "Client Error", "Server Error", "Unreachable"]);

function parseRecipientEmails(input) {
  const list = Array.isArray(input)
    ? input
    : String(input || "").split(/[,;\s]+/);
  const unique = new Set();
  for (const item of list) {
    const email = String(item || "").trim().toLowerCase();
    if (!email) continue;
    if (!/^\S+@\S+\.\S+$/.test(email) || email.length > 254) {
      throw new Error(`Invalid email address: ${email}`);
    }
    unique.add(email);
    if (unique.size >= 20) break;
  }
  return Array.from(unique);
}

function isValidTimeHHMM(str) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(str || "").trim());
}

function getCurrentMinutesInZone(timeZone = "Asia/Kolkata") {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    }).formatToParts(new Date());
    const hh = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
    const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
    return hh * 60 + mm;
  } catch {
    const now = new Date();
    return now.getUTCHours() * 60 + now.getUTCMinutes();
  }
}

function isInsideQuietWindow(startStr, endStr, timeZone = "Asia/Kolkata") {
  if (!isValidTimeHHMM(startStr) || !isValidTimeHHMM(endStr)) return false;
  const [sh, sm] = startStr.split(":").map(Number);
  const [eh, em] = endStr.split(":").map(Number);
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  if (start === end) return false;
  const nowMin = getCurrentMinutesInZone(timeZone);
  if (start < end) {
    return nowMin >= start && nowMin < end;
  }
  // Overnight quiet window, e.g. 22:00 to 08:00
  return nowMin >= start || nowMin < end;
}

async function maybeSendGroupAlert(domain) {
  try {
    if (!domain || !domain.group_id || !domain.enabled) return;
    const res = await query(
      `SELECT g.name AS group_name, s.*
       FROM groups g
       JOIN group_alert_settings s ON s.group_id = g.id
       WHERE g.id = $1`,
      [domain.group_id]
    );
    if (!res.rows.length) return;
    const settings = res.rows[0];
    if (!settings.enabled || !Array.isArray(settings.recipient_emails) || !settings.recipient_emails.length) {
      return;
    }

    const triggers = Array.isArray(settings.trigger_statuses) ? settings.trigger_statuses : [];
    if (!triggers.includes(domain.status)) return;

    if (settings.muted_until && new Date(settings.muted_until).getTime() > Date.now()) {
      return;
    }

    if (isInsideQuietWindow(settings.quiet_start_time, settings.quiet_end_time, settings.timezone || "Asia/Kolkata")) {
      return;
    }

    const freq = Math.max(1, Number(settings.frequency_minutes) || 30);
    const recentRes = await query(
      `SELECT id FROM group_alert_logs
       WHERE group_id = $1 AND domain_id = $2
         AND sent_at > NOW() - ($3 * INTERVAL '1 minute')
       LIMIT 1`,
      [domain.group_id, domain.id, freq]
    );
    if (recentRes.rows.length) return;

    if (!mailTransport || !MAIL_FROM) {
      console.warn(`Alert triggered for ${domain.url} (${domain.status}) in group "${settings.group_name}", but SMTP is not configured.`);
      return;
    }

    const statusLabel = domain.status_code ? `${domain.status} (HTTP ${domain.status_code})` : domain.status;
    const subject = `[Domain Monitor] ${settings.group_name}: ${domain.url} is ${statusLabel}`;
    const checkedAt = domain.last_checked_at ? new Date(domain.last_checked_at).toLocaleString("en-IN", { timeZone: settings.timezone || "Asia/Kolkata" }) : new Date().toISOString();

    await mailTransport.sendMail({
      from: MAIL_FROM,
      to: settings.recipient_emails.join(", "),
      subject,
      text: `Group: ${settings.group_name}\nDomain: ${domain.url}\nStatus: ${statusLabel}\nResponse Time: ${domain.response_time_ms ?? "-"} ms\nChecked At: ${checkedAt}\n${domain.error_message ? `Details: ${domain.error_message}\n` : ""}\nNext alert cooldown: ${freq} minute(s).`,
      html: `
        <div style="font-family:Arial,sans-serif;line-height:1.6;color:#0f172a;max-width:620px;margin:auto;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
          <h2 style="margin:0 0 8px;color:#0284c7">Domain Health Alert</h2>
          <p style="margin:0 0 16px;color:#475569">An alert condition occurred in group <strong>${escapeHtml(settings.group_name)}</strong>.</p>
          <table style="width:100%;border-collapse:collapse;font-size:14px">
            <tr><td style="padding:8px 0;color:#64748b">Domain</td><td style="padding:8px 0;font-weight:700">${escapeHtml(domain.url)}</td></tr>
            <tr><td style="padding:8px 0;color:#64748b">Status</td><td style="padding:8px 0;font-weight:700;color:#dc2626">${escapeHtml(statusLabel)}</td></tr>
            <tr><td style="padding:8px 0;color:#64748b">Response Time</td><td style="padding:8px 0">${escapeHtml(domain.response_time_ms ?? "-")} ms</td></tr>
            <tr><td style="padding:8px 0;color:#64748b">Checked At</td><td style="padding:8px 0">${escapeHtml(checkedAt)}</td></tr>
            ${domain.error_message ? `<tr><td style="padding:8px 0;color:#64748b">Details</td><td style="padding:8px 0">${escapeHtml(domain.error_message)}</td></tr>` : ""}
          </table>
          <p style="margin:18px 0 0;font-size:12px;color:#64748b">Alert frequency cooldown: ${freq} minute(s). You can pause or configure notifications in your Group Settings.</p>
        </div>`,
    });

    await query(
      `INSERT INTO group_alert_logs (group_id, domain_id, status, status_code, recipients)
       VALUES ($1, $2, $3, $4, $5)`,
      [domain.group_id, domain.id, domain.status, domain.status_code ?? null, settings.recipient_emails.join(", ")]
    );
  } catch (err) {
    console.error("Failed to process group alert:", err.message);
  }
}

// The React dev server runs on a different origin (5173) from the API (5000).
// Enable CORS and JSON parsing before any routes so browser preflight requests
// and JSON request bodies (guest checks, login, groups, etc.) work correctly.
const allowedOrigins = new Set([
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "https://domain-monitor-eight.vercel.app",
  ...FRONTEND_URL.split(",").map((value) => value.trim().replace(/\/+$/, "")).filter(Boolean),
]);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-site");
  if (req.path.startsWith("/api")) {
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  }
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});
const corsOptions = {
  origin(origin, callback) {
    // Requests without Origin are server-to-server/health checks.
    callback(null, !origin || allowedOrigins.has(origin.replace(/\/+$/, "")));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
  maxAge: 86400,
};
app.use(cors(corsOptions));
app.options(/.*/, cors(corsOptions));
app.use(express.json({ limit: "512kb" }));

// Never cache authentication responses in browsers or intermediary proxies.
app.use("/api/auth", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  next();
});

const ALLOWED_EXCEL_EXTS = new Set([".xlsx", ".xls"]);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    const ext = path.extname(String(file.originalname || "")).toLowerCase();
    if (!ALLOWED_EXCEL_EXTS.has(ext)) {
      return cb(new Error("Only .xlsx or .xls files are allowed."));
    }
    cb(null, true);
  },
});

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

for (const paramName of ["id", "domainId", "userId", "requestId"]) {
  app.param(paramName, (req, res, next, value) => {
    if (!parseId(value)) {
      return res.status(400).json({ message: `Invalid ${paramName} parameter.` });
    }
    next();
  });
}

function sendServerError(res, error, context = "Server error") {
  console.error(`${context}:`, error?.message || error);
  return res.status(500).json({ message: "An unexpected server error occurred." });
}

const requireCsrf = csrfGuard(allowedOrigins);

async function auth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : null;
  if (!token) {
    return res.status(401).json({ code: "AUTH_REQUIRED", message: "Authentication required" });
  }
  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch (err) {
    const expired = err?.name === "TokenExpiredError";
    return res.status(401).json({
      code: expired ? "TOKEN_EXPIRED" : "INVALID_TOKEN",
      message: expired ? "Access token expired" : "Invalid token",
    });
  }

  try {
    const active = await isSessionActive(payload.id, payload.sid);
    if (!active) {
      return res.status(401).json({
        code: "SESSION_REVOKED",
        message: "Your session has been revoked or expired. Please sign in again.",
      });
    }
    req.user = payload;
    next();
  } catch (error) {
    return sendServerError(res, error, "Session check failed");
  }
}

async function adminOnly(req, res, next) {
  try {
    const result = await query(`SELECT is_admin FROM users WHERE id = $1`, [req.user.id]);
    if (!result.rows[0]?.is_admin) return res.status(403).json({ message: "Administrator permission required" });
    next();
  } catch (error) {
    sendServerError(res, error, "Admin check failed");
  }
}

async function getGroupAccess(userId, groupId) {
  const result = await query(
    `SELECT g.id, g.name, g.owner_id, g.join_code, g.check_interval_minutes,
            CASE WHEN g.owner_id = $1 THEN 'admin' ELSE COALESCE(gm.permission, 'none') END AS permission
     FROM groups g LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = $1
     WHERE g.id = $2 AND (g.owner_id = $1 OR gm.user_id = $1)`,
    [userId, groupId]
  );
  return result.rows[0] || null;
}

async function getDomainAccess(userId, domainId) {
  const result = await query(
    `SELECT d.*, CASE WHEN EXISTS (SELECT 1 FROM users pu WHERE pu.id = $1 AND pu.is_admin) OR d.owner_id = $1 OR g.owner_id = $1 THEN 'admin' ELSE COALESCE(gm.permission, 'none') END AS permission
     FROM domains d LEFT JOIN groups g ON g.id = d.group_id
     LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
     WHERE d.id = $2 AND (EXISTS (SELECT 1 FROM users pu WHERE pu.id = $1 AND pu.is_admin) OR d.owner_id = $1 OR g.owner_id = $1 OR gm.user_id = $1)`,
    [userId, domainId]
  );
  return result.rows[0] || null;
}

// Access used specifically by the Group dashboard. A domain owner who is merely
// a group member must still obey the group's permission level; owning the row
// does not bypass group approval rules.
async function getGroupDomainAccess(userId, domainId) {
  const result = await query(
    `SELECT d.*,
            CASE
              WHEN EXISTS (SELECT 1 FROM users pu WHERE pu.id = $1 AND pu.is_admin) THEN 'admin'
              WHEN g.owner_id = $1 THEN 'admin'
              ELSE COALESCE(gm.permission, 'none')
            END AS permission
     FROM domains d
     JOIN groups g ON g.id = d.group_id
     LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
     WHERE d.id = $2
       AND (EXISTS (SELECT 1 FROM users pu WHERE pu.id = $1 AND pu.is_admin)
            OR g.owner_id = $1
            OR gm.user_id = $1)`,
    [userId, domainId]
  );
  return result.rows[0] || null;
}

function canEdit(permission) { return ["admin", "edit", "edit_privileged"].includes(permission); }
function canDirectEdit(permission) { return ["admin", "edit_privileged"].includes(permission); }

function parseExcelDomains(buffer) {
  const workbook = XLSX.read(buffer, { type: "buffer", sheetRows: MAX_UPLOAD_ROWS + 1 });
  if (!workbook.SheetNames.length) return [];
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
  if (!matrix.length) return [];

  const headerPattern = /^(domain|domains|domain[\s_-]*name|url|urls|website|websites|site|sites|host|hostname|link|links|address)$/i;
  const firstRow = Array.isArray(matrix[0]) ? matrix[0] : [];
  const matchedCol = firstRow.findIndex((cell) => headerPattern.test(String(cell ?? "").trim()));
  const hasHeader = matchedCol !== -1;
  const startIndex = hasHeader ? 1 : 0;

  return matrix.slice(startIndex, startIndex + MAX_UPLOAD_ROWS).map((row) => {
    if (!Array.isArray(row)) return "";
    if (hasHeader) return row[matchedCol] ?? "";
    const firstNonEmpty = row.find((cell) => String(cell ?? "").trim() !== "");
    return firstNonEmpty ?? "";
  });
}

async function checkGuestDomains(values) {
  const capped = (values || []).slice(0, MAX_GUEST_BATCH);
  const normalized = [];
  const seen = new Set();
  let invalid = 0;
  for (const raw of capped) {
    const url = normalizeUrl(raw);
    if (!url) { invalid++; continue; }
    if (seen.has(url)) continue;
    seen.add(url); normalized.push(url);
  }
  const results = await mapWithConcurrency(normalized, 6, (url) => checkUrl(url));
  return {
    results,
    invalid,
    skipped: Math.max(0, (values || []).length - normalized.length - invalid),
    truncated: (values || []).length > MAX_GUEST_BATCH,
  };
}

// ---------------- HEALTH ----------------
app.get("/api/health", (req, res) => res.json({ ok: true }));

// Reusable per-process rate limiters. Use a shared store (e.g. Redis) for multi-instance deployments.
const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyFn: (req) => `login:${req.ip}:${crypto.createHash("sha256").update(String(req.body?.email || "").trim().toLowerCase()).digest("hex").slice(0, 16)}`,
  message: "Too many sign-in attempts. Please wait 15 minutes and try again.",
});
const registerLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const refreshLimiter = createRateLimiter({ windowMs: 5 * 60 * 1000, max: 60 });
const resetVerifyLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 15 });
const forgotLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
const guestLimiter = createRateLimiter({
  windowMs: 5 * 60 * 1000,
  max: 40,
  message: "Guest check rate limit reached. Please try again in a few minutes or sign in.",
});
const contactLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 8,
  message: "Too many messages sent. Please wait before submitting again.",
});

app.use("/api/auth/login", loginLimiter);
app.use("/api/auth/register", registerLimiter);
app.use("/api/auth/forgot-password", forgotLimiter);
app.use("/api/auth/reset-password", resetVerifyLimiter);
app.use("/api/auth/refresh", refreshLimiter);
app.use("/api/guest", guestLimiter);
app.use("/api/contact", contactLimiter);

app.use((req, res, next) => {
  if (MAINTENANCE_MODE && req.path !== "/api/health") {
    return res.status(503).json({ maintenance: true, message: "Domain Monitor is temporarily under maintenance." });
  }
  next();
});

// ---------------- GUEST / PUBLIC ----------------
// These endpoints deliberately never access the domains/status tables.
app.post("/api/guest/check", async (req, res) => {
  try {
    const domains = Array.isArray(req.body.domains) ? req.body.domains : [req.body.domain];
    const checked = await checkGuestDomains(domains.filter((value) => value != null));
    res.json({ ...checked, message: "Guest checks are session-only and are not saved." });
  } catch (error) {
    sendServerError(res, error, "Guest check failed");
  }
});

app.post("/api/guest/upload", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "Excel file is required" });
    const values = parseExcelDomains(req.file.buffer);
    const checked = await checkGuestDomains(values);
    res.json({ ...checked, message: "Guest upload checked. Nothing was saved." });
  } catch (error) {
    res.status(400).json({ message: "Could not read the Excel file. Ensure it is a valid .xlsx or .xls file." });
  }
});

// ---------------- AUTH ----------------
function formatAuthPayload(user, session) {
  return {
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      is_admin: Boolean(user.is_admin),
      created_at: user.created_at,
    },
    accessToken: session.accessToken,
    token: session.accessToken, // Backwards compatibility for API callers
    expiresIn: session.expiresIn,
    sessionId: session.sessionId,
    jti: session.jti,
    tokenType: "Bearer",
    refreshTokenDays: REFRESH_TOKEN_DAYS,
    accessExpiresIn: ACCESS_EXPIRES_IN,
  };
}

app.post("/api/auth/register", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().slice(0, 120);
    const email = String(req.body.email || "").trim().toLowerCase().slice(0, 254);
    const password = String(req.body.password || "");
    if (!name || !/^\S+@\S+\.\S+$/.test(email)) {
      return res.status(400).json({ message: "Enter a valid name and email address." });
    }
    const passwordError = validatePassword(password);
    if (passwordError) {
      return res.status(400).json({ message: passwordError });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const result = await query(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, is_admin, created_at`,
      [name, email, passwordHash]
    );
    const user = result.rows[0];
    const session = await createSession(user, req);
    setRefreshCookie(res, session.rawRefreshToken);
    res.status(201).json(formatAuthPayload(user, session));
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "Email is already registered" });
    sendServerError(res, error, "Registration failed");
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase().slice(0, 254);
    const password = String(req.body.password || "");
    if (!email || !password || password.length > 128) {
      return res.status(401).json({ message: "Invalid email or password" });
    }

    const result = await query(
      `SELECT id, name, email, password_hash, is_admin, created_at FROM users WHERE email = $1`,
      [email]
    );
    const user = result.rows[0];
    // Always run bcrypt.compare to keep timing comparable whether or not the account exists.
    const validPassword = await bcrypt.compare(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
    if (!user || !validPassword) {
      return res.status(401).json({ message: "Invalid email or password" });
    }
    delete user.password_hash;

    const session = await createSession(user, req);
    setRefreshCookie(res, session.rawRefreshToken);
    res.json(formatAuthPayload(user, session));
  } catch (error) {
    sendServerError(res, error, "Login failed");
  }
});

app.post("/api/auth/refresh", requireCsrf, async (req, res) => {
  try {
    const rawRefreshToken = getRefreshCookie(req);
    if (!rawRefreshToken) {
      return res.status(401).json({ code: "NO_REFRESH_TOKEN", message: "No active session found." });
    }
    const result = await rotateSession(rawRefreshToken, req);
    if (!result.ok) {
      clearRefreshCookie(res);
      return res.status(401).json({ code: result.code, message: result.message });
    }
    setRefreshCookie(res, result.rawRefreshToken);
    res.json(formatAuthPayload(result.user, result));
  } catch (error) {
    clearRefreshCookie(res);
    sendServerError(res, error, "Token refresh failed");
  }
});

app.post("/api/auth/logout", requireCsrf, async (req, res) => {
  try {
    const rawRefreshToken = getRefreshCookie(req);
    if (rawRefreshToken) {
      await revokeSessionByRefreshToken(rawRefreshToken, "logout");
    }
    clearRefreshCookie(res);
    res.json({ message: "Signed out successfully." });
  } catch (error) {
    clearRefreshCookie(res);
    sendServerError(res, error, "Logout failed");
  }
});

app.post("/api/auth/logout-all", requireCsrf, auth, async (req, res) => {
  try {
    const password = String(req.body?.password || "");
    if (!password || password.length > 128) {
      return res.status(400).json({ message: "Please enter your password to confirm." });
    }
    const userRes = await query(`SELECT password_hash FROM users WHERE id = $1`, [req.user.id]);
    const valid = userRes.rows.length && (await bcrypt.compare(password, userRes.rows[0].password_hash));
    if (!valid) {
      return res.status(401).json({ message: "Incorrect password. Sessions were not revoked." });
    }
    const count = await revokeAllUserSessions(req.user.id, "logout_all");
    clearRefreshCookie(res);
    res.json({ message: "Signed out of all devices.", revokedSessions: count });
  } catch (error) {
    sendServerError(res, error, "Logout-all failed");
  }
});

app.get("/api/auth/sessions", auth, async (req, res) => {
  try {
    const sessions = await listUserSessions(req.user.id, req.user.sid);
    res.json({
      sessions,
      currentSessionId: req.user.sid,
      currentTokenId: req.user.jti,
      currentTokenExp: req.user.exp,
      currentTokenIss: req.user.iss,
      accessExpiresIn: ACCESS_EXPIRES_IN,
      refreshTokenDays: REFRESH_TOKEN_DAYS,
    });
  } catch (error) {
    sendServerError(res, error, "Listing sessions failed");
  }
});

const sessionRevokeLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: "Too many password verification attempts. Please wait a few minutes.",
});

app.delete("/api/auth/sessions/:sessionId", sessionRevokeLimiter, auth, async (req, res) => {
  try {
    const sessionId = String(req.params.sessionId || "");
    if (!UUID_REGEX.test(sessionId)) {
      return res.status(400).json({ message: "Invalid session ID." });
    }
    const password = String(req.body?.password || "");
    if (!password || password.length > 128) {
      return res.status(400).json({ message: "Enter your password to revoke this session." });
    }
    const userRes = await query(`SELECT password_hash FROM users WHERE id = $1`, [req.user.id]);
    const valid = userRes.rows.length && (await bcrypt.compare(password, userRes.rows[0].password_hash));
    if (!valid) {
      return res.status(401).json({ message: "Incorrect password. Session was not revoked." });
    }

    const revoked = await revokeSessionFamily(req.user.id, sessionId, "revoked_by_user");
    if (!revoked) {
      return res.status(404).json({ message: "Active session not found." });
    }
    const isCurrent = sessionId === req.user.sid;
    if (isCurrent) clearRefreshCookie(res);
    res.json({ message: isCurrent ? "Current session signed out." : "Session revoked.", isCurrent });
  } catch (error) {
    sendServerError(res, error, "Session revocation failed");
  }
});

app.get("/api/auth/me", auth, async (req, res) => {
  try {
    const result = await query(
      `SELECT id, name, email, is_admin, created_at FROM users WHERE id = $1`,
      [req.user.id]
    );
    if (!result.rows.length) return res.status(404).json({ message: "User not found" });
    res.json({
      ...result.rows[0],
      session: {
        sessionId: req.user.sid,
        jti: req.user.jti,
        exp: req.user.exp,
        iss: req.user.iss,
      },
    });
  } catch (error) {
    sendServerError(res, error, "Fetching profile failed");
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const generic = "If that email is registered, a password reset email has been sent.";
  const rateKey = `${req.ip || "unknown"}:${crypto.createHash("sha256").update(email).digest("hex")}`;

  if (isResetRateLimited(rateKey)) {
    return res.status(429).json({ message: "Too many reset requests. Please try again later." });
  }

  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.json({ message: generic });
  }

  try {
    const userResult = await query(`SELECT id, name, email FROM users WHERE email = $1`, [email]);
    if (!userResult.rows.length) return res.json({ message: generic });

    if (!mailTransport || !MAIL_FROM) {
      console.error("Password reset requested but SMTP is not configured.");
      return res.status(503).json({
        message: "Password reset email service is temporarily unavailable. Please contact the administrator.",
      });
    }

    const user = userResult.rows[0];
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    await query(`UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`, [user.id]);
    await query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + ($3 * INTERVAL '1 minute'))`,
      [user.id, tokenHash, RESET_TOKEN_MINUTES]
    );

    const requestOrigin = String(req.headers.origin || "").trim().replace(/\/+$/, "");
    const appBaseUrl = requestOrigin && allowedOrigins.has(requestOrigin) ? requestOrigin : PUBLIC_APP_URL;
    const resetUrl = `${appBaseUrl}/reset-password/${rawToken}`;
    try {
      await sendPasswordResetEmail(user.email, user.name, resetUrl);
    } catch (mailError) {
      await query(`UPDATE password_reset_tokens SET used_at = NOW() WHERE token_hash = $1`, [tokenHash]);
      console.error("Password reset email failed:", mailError.message);
      return res.status(503).json({
        message: "Password reset email service is temporarily unavailable. Please try again later.",
      });
    }

    // Never return or log the reset token/link. Ownership is verified by control
    // of the registered mailbox that received this one-time link.
    res.json({ message: generic });
  } catch (error) {
    res.status(500).json({ message: "Could not start password reset." });
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const token = String(req.body.token || "").trim();
    const password = String(req.body.password || "");
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      return res.status(400).json({ message: "Reset link is invalid or expired." });
    }
    const passwordError = validatePassword(password);
    if (passwordError) {
      return res.status(400).json({ message: passwordError });
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const updated = await withTransaction(async (client) => {
      const result = await client.query(
        `SELECT id, user_id FROM password_reset_tokens
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
         FOR UPDATE`,
        [tokenHash]
      );
      if (!result.rows.length) return false;

      const userId = result.rows[0].user_id;
      const passwordHash = await bcrypt.hash(password, 12);
      await client.query(`UPDATE users SET password_hash = $1 WHERE id = $2`, [passwordHash, userId]);
      await client.query(`UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`, [userId]);
      // Security: revoke all existing sessions on password reset so stolen tokens cannot persist.
      await client.query(
        `UPDATE refresh_tokens SET revoked_at = NOW(), revoked_reason = 'password_reset'
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [userId]
      );
      return true;
    });

    if (!updated) {
      return res.status(400).json({ message: "Reset link is invalid or expired." });
    }
    clearRefreshCookie(res);
    res.json({ message: "Password reset successfully. All previous sessions have been signed out. You can now log in." });
  } catch (error) {
    sendServerError(res, error, "Password reset failed");
  }
});

// ---------------- GROUPS ----------------
app.get("/api/groups", auth, async (req, res) => {
  try {
    const result = await query(
      `SELECT g.id, g.name, g.owner_id, g.join_code, g.check_interval_minutes, g.created_at,
              CASE WHEN g.owner_id = $1 THEN 'admin' ELSE gm.permission END AS permission,
              (SELECT COUNT(*)::int FROM domains d WHERE d.group_id = g.id) AS domain_count,
              (1 + (SELECT COUNT(*)::int FROM group_members gm2 WHERE gm2.group_id = g.id)) AS member_count,
              CASE WHEN g.owner_id = $1 OR gm.permission = 'admin' THEN (
                (SELECT COUNT(*)::int FROM permission_requests pr WHERE pr.group_id = g.id AND pr.status = 'pending') +
                (SELECT COUNT(*)::int FROM domain_add_requests ar WHERE ar.group_id = g.id AND ar.status = 'pending') +
                (SELECT COUNT(*)::int FROM edit_requests er JOIN domains ed ON ed.id = er.domain_id WHERE ed.group_id = g.id AND er.status = 'pending')
              ) ELSE 0 END AS pending_count
       FROM groups g
       LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = $1
       WHERE g.owner_id = $1 OR gm.user_id = $1
       ORDER BY g.id DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/groups", auth, async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const domainIds = Array.isArray(req.body.domainIds) ? req.body.domainIds.map(Number).filter(Number.isFinite) : [];
    if (!name) return res.status(400).json({ message: "Group name is required" });

    let result;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = `DM-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      try {
        result = await query(
          `INSERT INTO groups (name, owner_id, join_code) VALUES ($1, $2, $3) RETURNING *`,
          [name, req.user.id, code]
        );
        break;
      } catch (error) {
        if (error.code !== "23505") throw error;
      }
    }
    if (!result) return res.status(500).json({ message: "Could not generate a unique group join code" });

    const group = result.rows[0];
    const hasExplicitList = Array.isArray(req.body.domainIds);
    if (domainIds.length) {
      await query(
        `UPDATE domains SET group_id = $1, updated_at = NOW()
         WHERE owner_id = $2 AND id = ANY($3::bigint[])`,
        [group.id, req.user.id, domainIds]
      );
    } else if (!hasExplicitList) {
      // Only auto-attach ungrouped personal domains when no domainIds array was provided at all.
      await query(
        `UPDATE domains
         SET group_id = $1, updated_at = NOW()
         WHERE owner_id = $2 AND group_id IS NULL`,
        [group.id, req.user.id]
      );
    }
    res.status(201).json(group);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/groups/join", auth, async (req, res) => {
  try {
    const code = String(req.body.joinCode || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ message: "Group join code is required" });

    const result = await query(`SELECT id, name, owner_id FROM groups WHERE join_code = $1`, [code]);
    if (!result.rows.length) return res.status(404).json({ message: "Group not found. Check the join code." });
    const group = result.rows[0];
    if (Number(group.owner_id) === Number(req.user.id)) return res.status(400).json({ message: "You already own this group." });

    await query(
      `INSERT INTO group_members (group_id, user_id, permission)
       VALUES ($1, $2, 'view')
       ON CONFLICT (group_id, user_id) DO NOTHING`,
      [group.id, req.user.id]
    );
    res.json({ message: "Joined group with view permission.", group });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get("/api/groups/:id", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });

    const [members, domains, recentHistory, requests, permissionRequests, domainAddRequests, myPermissionRequests, myEditRequests, myDomainAddRequests, stats, alertSettingsRes, alertLogsRes] = await Promise.all([
      query(`SELECT u.id, u.name, u.email, gm.permission
             FROM group_members gm JOIN users u ON u.id = gm.user_id
             WHERE gm.group_id = $1 ORDER BY u.name`, [groupId]),
      query(`SELECT d.* FROM domains d WHERE d.group_id = $1 ORDER BY d.id DESC`, [groupId]),
      query(`SELECT h.*, d.url FROM status_history h JOIN domains d ON d.id = h.domain_id WHERE d.group_id = $1 ORDER BY h.checked_at DESC LIMIT 50`, [groupId]),
      access.permission === "admin"
        ? query(`SELECT er.*, d.url, u.name AS requester_name, u.email AS requester_email
                 FROM edit_requests er JOIN domains d ON d.id = er.domain_id JOIN users u ON u.id = er.requester_id
                 WHERE d.group_id = $1 ORDER BY er.created_at DESC LIMIT 50`, [groupId])
        : Promise.resolve({ rows: [] }),
      access.permission === "admin"
        ? query(`SELECT pr.*, u.name AS requester_name, u.email AS requester_email
                 FROM permission_requests pr JOIN users u ON u.id = pr.user_id
                 WHERE pr.group_id = $1 ORDER BY pr.created_at DESC LIMIT 50`, [groupId])
        : Promise.resolve({ rows: [] }),
      access.permission === "admin"
        ? query(`SELECT ar.*, u.name AS requester_name, u.email AS requester_email
                 FROM domain_add_requests ar JOIN users u ON u.id = ar.requester_id
                 WHERE ar.group_id = $1 ORDER BY ar.created_at DESC LIMIT 50`, [groupId])
        : Promise.resolve({ rows: [] }),
      query(`SELECT * FROM permission_requests WHERE group_id = $1 AND user_id = $2 ORDER BY created_at DESC LIMIT 30`, [groupId, req.user.id]),
      query(`SELECT er.*, COALESCE(d.url, er.old_url) AS url FROM edit_requests er LEFT JOIN domains d ON d.id = er.domain_id
             WHERE er.requester_id = $2
               AND EXISTS (SELECT 1 FROM domains gd WHERE gd.id = er.domain_id AND gd.group_id = $1)
             ORDER BY er.created_at DESC LIMIT 30`, [groupId, req.user.id]),
      query(`SELECT * FROM domain_add_requests WHERE group_id = $1 AND requester_id = $2 ORDER BY created_at DESC LIMIT 30`, [groupId, req.user.id]),
      query(`SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE status = 'OK')::int AS ok,
                    COUNT(*) FILTER (WHERE status = 'Redirect')::int AS redirects,
                    COUNT(*) FILTER (WHERE status = 'Client Error')::int AS client_errors,
                    COUNT(*) FILTER (WHERE status = 'Server Error')::int AS server_errors,
                    COUNT(*) FILTER (WHERE status = 'Unreachable')::int AS unreachable,
                    COUNT(*) FILTER (WHERE status = 'Pending')::int AS pending,
                    COALESCE(ROUND(AVG(response_time_ms))::int, 0) AS avg_response_time
             FROM domains WHERE group_id = $1`, [groupId]),
      canDirectEdit(access.permission)
        ? query(`SELECT * FROM group_alert_settings WHERE group_id = $1`, [groupId])
        : Promise.resolve({ rows: [] }),
      canDirectEdit(access.permission)
        ? query(`SELECT l.*, d.url FROM group_alert_logs l LEFT JOIN domains d ON d.id = l.domain_id WHERE l.group_id = $1 ORDER BY l.sent_at DESC LIMIT 20`, [groupId])
        : Promise.resolve({ rows: [] }),
    ]);

    const alertSettings = alertSettingsRes.rows[0] || {
      group_id: groupId,
      enabled: false,
      recipient_emails: [],
      trigger_statuses: ["Server Error", "Unreachable"],
      frequency_minutes: 30,
      quiet_start_time: "",
      quiet_end_time: "",
      timezone: "Asia/Kolkata",
      muted_until: null,
    };

    res.json({
      group: access,
      members: members.rows,
      domains: domains.rows,
      recentHistory: recentHistory.rows,
      editRequests: requests.rows,
      permissionRequests: permissionRequests.rows,
      domainAddRequests: domainAddRequests.rows,
      myPermissionRequests: myPermissionRequests.rows,
      myEditRequests: myEditRequests.rows,
      myDomainAddRequests: myDomainAddRequests.rows,
      stats: stats.rows[0],
      alertSettings,
      alertLogs: alertLogsRes.rows,
      smtpConfigured: Boolean(mailTransport && MAIL_FROM),
      defaultCheckIntervalMinutes: activeCheckIntervalMinutes,
    });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.put("/api/groups/:id/settings", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });
    if (!canDirectEdit(access.permission)) {
      return res.status(403).json({ message: "Only the group owner, administrator, or privileged editor can update group timer & alert settings." });
    }

    // 1. Validate group health check interval (null => inherit platform default, or 1..1440 min)
    let intervalMinutes = null;
    if (req.body.checkIntervalMinutes !== null && req.body.checkIntervalMinutes !== "" && req.body.checkIntervalMinutes !== undefined) {
      const parsedInterval = Number(req.body.checkIntervalMinutes);
      if (!Number.isInteger(parsedInterval) || parsedInterval < 1 || parsedInterval > 1440) {
        return res.status(400).json({ message: "Group check interval must be between 1 and 1440 minutes (or leave blank for platform default)." });
      }
      intervalMinutes = parsedInterval;
    }

    // 2. Validate alert configuration
    const alertsEnabled = Boolean(req.body.alertsEnabled);
    let recipientEmails = [];
    try {
      recipientEmails = parseRecipientEmails(req.body.recipientEmails);
    } catch (err) {
      return res.status(400).json({ message: err.message });
    }
    if (alertsEnabled && !recipientEmails.length) {
      return res.status(400).json({ message: "Add at least one valid email address to enable error notifications." });
    }

    const rawStatuses = Array.isArray(req.body.triggerStatuses) ? req.body.triggerStatuses : [];
    const triggerStatuses = Array.from(new Set(rawStatuses.filter((s) => VALID_ALERT_STATUSES.has(s))));
    if (alertsEnabled && !triggerStatuses.length) {
      return res.status(400).json({ message: "Select at least one HTTP status category to trigger notifications." });
    }

    const frequencyMinutes = Number(req.body.frequencyMinutes ?? 30);
    if (!Number.isInteger(frequencyMinutes) || frequencyMinutes < 1 || frequencyMinutes > 10080) {
      return res.status(400).json({ message: "Notification frequency must be between 1 and 10080 minutes." });
    }

    const quietStart = String(req.body.quietStartTime || "").trim();
    const quietEnd = String(req.body.quietEndTime || "").trim();
    if ((quietStart && !quietEnd) || (!quietStart && quietEnd)) {
      return res.status(400).json({ message: "Provide both start and end times for the quiet/disabled window, or leave both blank." });
    }
    if (quietStart && (!isValidTimeHHMM(quietStart) || !isValidTimeHHMM(quietEnd))) {
      return res.status(400).json({ message: "Quiet hours must be in HH:MM (24-hour) format." });
    }

    // muteDurationMinutes: "keep" preserves current muted_until, 0 clears mute, >0 mutes for N minutes
    const muteAction = req.body.muteDurationMinutes;
    let updateMuteSql = "";
    let muteParam = null;
    if (muteAction !== undefined && muteAction !== "keep") {
      const muteMins = Number(muteAction);
      if (!Number.isFinite(muteMins) || muteMins < 0 || muteMins > 43200) {
        return res.status(400).json({ message: "Pause duration must be between 0 and 43200 minutes." });
      }
      muteParam = muteMins === 0 ? null : new Date(Date.now() + muteMins * 60 * 1000);
      updateMuteSql = ", muted_until = $9";
    }

    await query(`UPDATE groups SET check_interval_minutes = $1 WHERE id = $2`, [intervalMinutes, groupId]);

    const params = [
      groupId,
      alertsEnabled,
      recipientEmails,
      triggerStatuses.length ? triggerStatuses : ["Server Error", "Unreachable"],
      frequencyMinutes,
      quietStart || null,
      quietEnd || null,
      req.user.id,
    ];

    if (updateMuteSql) {
      params.push(muteParam);
      await query(
        `INSERT INTO group_alert_settings
           (group_id, enabled, recipient_emails, trigger_statuses, frequency_minutes, quiet_start_time, quiet_end_time, updated_by, muted_until, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
         ON CONFLICT (group_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           recipient_emails = EXCLUDED.recipient_emails,
           trigger_statuses = EXCLUDED.trigger_statuses,
           frequency_minutes = EXCLUDED.frequency_minutes,
           quiet_start_time = EXCLUDED.quiet_start_time,
           quiet_end_time = EXCLUDED.quiet_end_time,
           updated_by = EXCLUDED.updated_by,
           muted_until = EXCLUDED.muted_until,
           updated_at = NOW()`,
        params
      );
    } else {
      await query(
        `INSERT INTO group_alert_settings
           (group_id, enabled, recipient_emails, trigger_statuses, frequency_minutes, quiet_start_time, quiet_end_time, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         ON CONFLICT (group_id) DO UPDATE SET
           enabled = EXCLUDED.enabled,
           recipient_emails = EXCLUDED.recipient_emails,
           trigger_statuses = EXCLUDED.trigger_statuses,
           frequency_minutes = EXCLUDED.frequency_minutes,
           quiet_start_time = EXCLUDED.quiet_start_time,
           quiet_end_time = EXCLUDED.quiet_end_time,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()`,
        params
      );
    }

    const [updatedGroup, updatedAlerts] = await Promise.all([
      getGroupAccess(req.user.id, groupId),
      query(`SELECT * FROM group_alert_settings WHERE group_id = $1`, [groupId]),
    ]);
    res.json({
      message: "Group timer and notification settings saved.",
      group: updatedGroup,
      alertSettings: updatedAlerts.rows[0],
    });
  } catch (error) {
    sendServerError(res, error, "Updating group settings failed");
  }
});

app.post("/api/groups/:id/alerts/test", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });
    if (!canDirectEdit(access.permission)) {
      return res.status(403).json({ message: "Only the group owner, administrator, or privileged editor can send test alerts." });
    }
    if (!mailTransport || !MAIL_FROM) {
      return res.status(503).json({ message: "SMTP email service is not configured on the server (.env SMTP_* variables)." });
    }

    let recipients = [];
    if (req.body?.recipientEmails) {
      try {
        recipients = parseRecipientEmails(req.body.recipientEmails);
      } catch (err) {
        return res.status(400).json({ message: err.message });
      }
    } else {
      const cfg = await query(`SELECT recipient_emails FROM group_alert_settings WHERE group_id = $1`, [groupId]);
      recipients = cfg.rows[0]?.recipient_emails || [];
    }
    if (!recipients.length) {
      return res.status(400).json({ message: "Enter at least one recipient email address first." });
    }

    await mailTransport.sendMail({
      from: MAIL_FROM,
      to: recipients.join(", "),
      subject: `[Domain Monitor] Test Alert for ${access.name}`,
      text: `This is a test notification for group "${access.name}". Alerts are working!`,
      html: `<div style="font-family:Arial,sans-serif;padding:20px;color:#0f172a"><h2>Test Alert — ${escapeHtml(access.name)}</h2><p>Email notifications for this group are configured and working.</p></div>`,
    });
    res.json({ message: `Test alert sent to ${recipients.join(", ")}.` });
  } catch (error) {
    console.error("Test alert failed:", error.message);
    res.status(503).json({ message: "Could not send test email. Verify SMTP credentials in backend/.env." });
  }
});

app.post("/api/groups/:id/members", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can manage members" });

    const email = String(req.body.email || "").trim().toLowerCase();
    const permission = String(req.body.permission || "view");
    if (!email || !["view", "edit", "edit_privileged", "admin"].includes(permission)) return res.status(400).json({ message: "Valid email and permission are required" });

    const userResult = await query(`SELECT id, name, email FROM users WHERE email = $1`, [email]);
    if (!userResult.rows.length) return res.status(404).json({ message: "User is not registered yet" });
    if (Number(userResult.rows[0].id) === Number(req.user.id)) return res.status(400).json({ message: "The group owner is already the admin" });

    await query(
      `INSERT INTO group_members (group_id, user_id, permission) VALUES ($1, $2, $3)
       ON CONFLICT (group_id, user_id) DO UPDATE SET permission = EXCLUDED.permission`,
      [groupId, userResult.rows[0].id, permission]
    );
    res.status(201).json({ message: "Member added", member: { ...userResult.rows[0], permission } });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.patch("/api/groups/:id/members/:userId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const userId = Number(req.params.userId);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can manage members" });
    const permission = String(req.body.permission || "view");
    if (!["view", "edit", "edit_privileged", "admin"].includes(permission)) return res.status(400).json({ message: "Invalid permission" });
    await query(`UPDATE group_members SET permission = $1 WHERE group_id = $2 AND user_id = $3`, [permission, groupId, userId]);
    res.json({ message: "Permission updated" });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/groups/:id/members/:userId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const userId = Number(req.params.userId);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can manage members" });
    await query(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, [groupId, userId]);
    res.json({ message: "Member removed" });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/groups/:id/domain", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const url = normalizeUrl(req.body.domain);
    if (!url) return res.status(400).json({ message: "Enter a valid domain or subdomain" });

    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });

    const existing = await query(`SELECT id FROM domains WHERE group_id = $1 AND url = $2`, [groupId, url]);
    if (existing.rows.length) return res.status(409).json({ message: "That domain is already in this group" });

    if (!canDirectEdit(access.permission)) {
      if (access.permission !== "edit") {
        return res.status(403).json({ message: "You need edit permission to request a new group domain." });
      }
      const pending = await query(
        `INSERT INTO domain_add_requests (group_id, requester_id, url) VALUES ($1,$2,$3) RETURNING *`,
        [groupId, req.user.id, url]
      );
      return res.status(202).json({ pending: true, message: "Domain addition sent to the group owner for approval.", request: pending.rows[0] });
    }

    const result = await query(
      `INSERT INTO domains (url, owner_id, group_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (owner_id, url) DO NOTHING
       RETURNING *`,
      [url, req.user.id, groupId]
    );

    if (!result.rows.length) return res.status(409).json({ message: "You already own this domain" });
    const created = result.rows[0];
    const checked = await checkDomain(created.id);
    res.status(201).json(checked);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "A pending request for this domain already exists." });
    sendServerError(res, error);
  }
});

app.post("/api/groups/:id/domains", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can add domains" });
    const domainIds = Array.isArray(req.body.domainIds) ? req.body.domainIds.map(Number).filter(Number.isFinite) : [];
    if (!domainIds.length) return res.status(400).json({ message: "Select at least one domain" });
    await query(`UPDATE domains SET group_id = $1, updated_at = NOW() WHERE owner_id = $2 AND id = ANY($3::bigint[])`, [groupId, req.user.id, domainIds]);
    res.json({ message: "Domains added to group" });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/groups/:id/domains/:domainId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const domainId = Number(req.params.domainId);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can remove domains" });
    await query(`UPDATE domains SET group_id = NULL, updated_at = NOW() WHERE id = $1 AND group_id = $2 AND owner_id = $3`, [domainId, groupId, req.user.id]);
    res.json({ message: "Domain removed from group" });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/groups/:id/edit-requests/:requestId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const decision = String(req.body.decision || "");
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can review edits" });
    if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ message: "Decision must be approved or rejected" });

    const result = await query(
      `SELECT er.* FROM edit_requests er JOIN domains d ON d.id = er.domain_id
       WHERE er.id = $1 AND d.group_id = $2 AND er.status = 'pending'`,
      [requestId, groupId]
    );
    if (!result.rows.length) return res.status(404).json({ message: "Edit request not found" });
    const request = result.rows[0];

    if (decision === "approved") {
      await query(`UPDATE domains SET url = $1, updated_at = NOW() WHERE id = $2`, [request.new_url, request.domain_id]);
      await checkDomain(request.domain_id);
    }

    await query(`UPDATE edit_requests SET status = $1, reviewed_by = $2, reviewed_at = NOW() WHERE id = $3`, [decision, req.user.id, requestId]);
    res.json({ message: `Edit ${decision}` });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "That domain already exists for the owner." });
    sendServerError(res, error);
  }
});


app.post("/api/groups/:id/domain-add-requests/:requestId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const decision = String(req.body.decision || "");
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can review domain additions" });
    if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ message: "Decision must be approved or rejected" });

    const result = await query(`SELECT * FROM domain_add_requests WHERE id=$1 AND group_id=$2 AND status='pending'`, [requestId, groupId]);
    if (!result.rows.length) return res.status(404).json({ message: "Domain add request not found" });
    const request = result.rows[0];

    if (decision === "approved") {
      const duplicate = await query(`SELECT id FROM domains WHERE group_id=$1 AND url=$2`, [groupId, request.url]);
      if (duplicate.rows.length) {
        await query(`UPDATE domain_add_requests SET status='rejected', reviewed_by=$1, reviewed_at=NOW() WHERE id=$2`, [req.user.id, requestId]);
        return res.status(409).json({ message: "That domain is already in the group; request rejected." });
      }
      const inserted = await query(`INSERT INTO domains (url, owner_id, group_id) VALUES ($1,$2,$3) RETURNING id`, [request.url, request.requester_id, groupId]);
      await checkDomain(inserted.rows[0].id);
    }

    await query(`UPDATE domain_add_requests SET status=$1, reviewed_by=$2, reviewed_at=NOW() WHERE id=$3`, [decision, req.user.id, requestId]);
    res.json({ message: `Domain addition ${decision}.` });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "That domain already exists for this owner." });
    sendServerError(res, error);
  }
});

// Member asks the group owner for elevated editing permission.
app.post("/api/groups/:id/permission-requests", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestedPermission = String(req.body.permission || "edit");
    const message = String(req.body.message || "").trim().slice(0, 500);
    if (!["edit", "edit_privileged"].includes(requestedPermission)) {
      return res.status(400).json({ message: "Choose edit or privileged edit." });
    }

    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });
    if (access.permission === "admin") {
      return res.status(400).json({ message: "The group owner already has administrator access." });
    }
    if (access.permission === requestedPermission || (access.permission === "edit_privileged" && requestedPermission === "edit")) {
      return res.status(400).json({ message: "You already have that permission." });
    }

    const result = await query(
      `INSERT INTO permission_requests (group_id, user_id, requested_permission, message)
       VALUES ($1,$2,$3,$4) RETURNING *`,
      [groupId, req.user.id, requestedPermission, message || null]
    );
    res.status(201).json({ message: "Permission request sent to the group owner.", request: result.rows[0] });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "You already have a pending permission request for this group." });
    sendServerError(res, error);
  }
});

app.post("/api/groups/:id/permission-requests/:requestId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const decision = String(req.body.decision || "");
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access || access.permission !== "admin") return res.status(403).json({ message: "Only the group owner can review permission requests" });
    if (!["approved", "rejected"].includes(decision)) return res.status(400).json({ message: "Decision must be approved or rejected" });

    const result = await query(
      `SELECT * FROM permission_requests WHERE id = $1 AND group_id = $2 AND status = 'pending'`,
      [requestId, groupId]
    );
    if (!result.rows.length) return res.status(404).json({ message: "Permission request not found" });
    const request = result.rows[0];

    if (decision === "approved") {
      await query(
        `INSERT INTO group_members (group_id, user_id, permission)
         VALUES ($1,$2,$3)
         ON CONFLICT (group_id,user_id) DO UPDATE SET permission = EXCLUDED.permission`,
        [groupId, request.user_id, request.requested_permission]
      );
    }

    await query(
      `UPDATE permission_requests SET status=$1, reviewed_by=$2, reviewed_at=NOW() WHERE id=$3`,
      [decision, req.user.id, requestId]
    );
    res.json({ message: `Permission request ${decision}.` });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/groups/:id/permission-requests/:requestId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const result = await query(
      `DELETE FROM permission_requests
       WHERE id = $1 AND group_id = $2 AND user_id = $3 AND status = 'pending'
       RETURNING id`,
      [requestId, groupId, req.user.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ message: "Pending permission request not found." });
    }
    res.json({ message: "Permission request revoked." });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/groups/:id/domain-add-requests/:requestId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const result = await query(
      `DELETE FROM domain_add_requests
       WHERE id = $1 AND group_id = $2 AND requester_id = $3 AND status = 'pending'
       RETURNING id`,
      [requestId, groupId, req.user.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ message: "Pending domain request not found." });
    }
    res.json({ message: "Domain request revoked." });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/groups/:id/edit-requests/:requestId", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const requestId = Number(req.params.requestId);
    const result = await query(
      `DELETE FROM edit_requests er
       USING domains d
       WHERE er.id = $1 AND er.domain_id = d.id AND d.group_id = $2 AND er.requester_id = $3 AND er.status = 'pending'
       RETURNING er.id`,
      [requestId, groupId, req.user.id]
    );
    if (!result.rows.length) {
      return res.status(404).json({ message: "Pending edit request not found." });
    }
    res.json({ message: "Edit request revoked." });
  } catch (error) {
    sendServerError(res, error);
  }
});

// ---------------- CONTACT ----------------
app.post("/api/contact", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().slice(0, 120);
    const email = String(req.body.email || "").trim().toLowerCase().slice(0, 254);
    const concern = String(req.body.concern || "").trim().slice(0, 4000);
    if (!name || !/^\S+@\S+\.\S+$/.test(email) || concern.length < 5) {
      return res.status(400).json({ message: "Please enter your name, a valid email address, and your concern." });
    }
    await query(`INSERT INTO contact_messages (name,email,concern) VALUES ($1,$2,$3)`, [name,email,concern]);
    res.status(201).json({ message: "Thanks. Your message has been sent to the administrator." });
  } catch (error) {
    sendServerError(res, error, "Contact submission failed");
  }
});

// ---------------- DOMAINS ----------------
app.get("/api/domains", auth, async (req, res) => {
  try {
    // Domains management shows domains owned by the authenticated user,
    // including domains that the user owns and has shared into a group.
    // Domains belonging to other group members remain available only from
    // that group dashboard.
    const result = await query(
      `SELECT d.*,
              CASE WHEN d.group_id IS NULL THEN 'Personal' ELSE g.name END AS group_name,
              CASE
                WHEN d.owner_id = $1 OR g.owner_id = $1 THEN 'admin'
                ELSE COALESCE(gm.permission, 'none')
              END AS permission
       FROM domains d
       LEFT JOIN groups g ON g.id = d.group_id
       LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
       WHERE d.owner_id = $1
       ORDER BY d.id DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/domains", auth, async (req, res) => {
  try {
    const url = normalizeUrl(req.body.domain);
    if (!url) return res.status(400).json({ message: "Enter a valid domain or subdomain, e.g. h1.h2.google.com" });
    const result = await query(`INSERT INTO domains (url, owner_id) VALUES ($1, $2) ON CONFLICT (owner_id, url) DO NOTHING RETURNING *`, [url, req.user.id]);
    if (!result.rows.length) return res.status(409).json({ message: "Domain already exists" });
    const created = result.rows[0];
    // Do the first check before responding so the UI never has to show a
    // misleading long-lived "Pending" row.
    const checked = await checkDomain(created.id);
    res.status(201).json(checked);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.put("/api/domains/:id", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const url = normalizeUrl(req.body.domain);
    if (!url) return res.status(400).json({ message: "Enter a valid domain or subdomain" });
    const access = await getDomainAccess(req.user.id, id);
    if (!access) return res.status(404).json({ message: "Domain not found" });

    // A change made from a Group dashboard must obey the group's role, even when
    // the requester happens to own the underlying domain row.
    if (req.body.scope === "group" && access.group_id != null) {
      const groupAccess = await getGroupDomainAccess(req.user.id, id);
      if (!groupAccess || !canEdit(groupAccess.permission)) {
        return res.status(403).json({ message: "You do not have edit permission for this group domain" });
      }
      if (!canDirectEdit(groupAccess.permission)) {
        const result = await query(
          `INSERT INTO edit_requests (domain_id, requester_id, old_url, new_url) VALUES ($1, $2, $3, $4) RETURNING id, status`,
          [id, req.user.id, groupAccess.url, url]
        );
        return res.status(202).json({ message: "Edit submitted for group owner approval", pending: true, request: result.rows[0] });
      }
    } else if (!canEdit(access.permission)) {
      return res.status(403).json({ message: "You do not have permission to edit this domain" });
    }

    if (req.body.scope !== "group" && !canDirectEdit(access.permission)) {
      const result = await query(
        `INSERT INTO edit_requests (domain_id, requester_id, old_url, new_url) VALUES ($1, $2, $3, $4) RETURNING id, status`,
        [id, req.user.id, access.url, url]
      );
      return res.status(202).json({ message: "Edit submitted for admin approval", pending: true, request: result.rows[0] });
    }

    const result = await query(
      `UPDATE domains SET url = $1, enabled = COALESCE($2, enabled), updated_at = NOW() WHERE id = $3 RETURNING *`,
      [url, typeof req.body.enabled === "boolean" ? req.body.enabled : null, id]
    );
    res.json(await checkDomain(result.rows[0].id));
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ message: "Domain already exists" });
    sendServerError(res, error);
  }
});

app.patch("/api/domains/:id/toggle", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await getDomainAccess(req.user.id, id);
    if (!access) return res.status(404).json({ message: "Domain not found" });
    const effectiveAccess = req.body?.scope === "group" && access.group_id != null
      ? await getGroupDomainAccess(req.user.id, id)
      : access;
    if (!effectiveAccess || !canEdit(effectiveAccess.permission)) return res.status(403).json({ message: "You do not have permission to edit this domain" });
    if (!canDirectEdit(effectiveAccess.permission)) return res.status(403).json({ message: "Changing enabled state requires administrator or privileged edit permission" });
    const result = await query(`UPDATE domains SET enabled = NOT enabled, updated_at = NOW() WHERE id = $1 RETURNING *`, [id]);
    if (!result.rows.length) return res.status(404).json({ message: "Domain not found" });
    res.json(result.rows[0]);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/domains", auth, async (req, res) => {
  try {
    // Domains management belongs to the domain owner. Deleting all removes
    // every domain owned by the authenticated user, including domains they
    // have shared into groups. Shared copies are the same underlying domain
    // row, so group dashboards will update after the deletion.
    const result = await query(
      `DELETE FROM domains WHERE owner_id = $1 RETURNING id`,
      [req.user.id]
    );
    res.json({ message: "All domains owned by you were deleted.", deleted: result.rows.length });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/domains/:id", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await getDomainAccess(req.user.id, id);
    if (!access) return res.status(404).json({ message: "Domain not found" });

    const adminResult = await query(`SELECT is_admin FROM users WHERE id = $1`, [req.user.id]);
    const isPlatformAdmin = Boolean(adminResult.rows[0]?.is_admin);

    if (req.body?.scope === "group" && access.group_id != null) {
      const groupAccess = await getGroupDomainAccess(req.user.id, id);
      if (!groupAccess || !["admin", "edit_privileged"].includes(groupAccess.permission)) {
        return res.status(403).json({ message: "Only the group owner, administrator, or privileged editor can delete this group domain" });
      }
      const groupResult = await query(`DELETE FROM domains WHERE id = $1 RETURNING id`, [id]);
      if (!groupResult.rows.length) return res.status(404).json({ message: "Domain not found" });
      return res.json({ message: "Deleted" });
    }

    // Personal domains: the owner can delete them.
    if (access.group_id == null && Number(access.owner_id) === Number(req.user.id)) {
      const result = await query(
        `DELETE FROM domains WHERE id = $1 AND owner_id = $2 AND group_id IS NULL RETURNING id`,
        [id, req.user.id]
      );
      if (!result.rows.length) return res.status(404).json({ message: "Domain not found" });
      return res.json({ message: "Deleted" });
    }

    // Shared group domains: platform admins, group owners, and privileged
    // editors can delete them. Ordinary editors/viewers cannot.
    if (!isPlatformAdmin && !["admin", "edit_privileged"].includes(access.permission)) {
      return res.status(403).json({ message: "Only an administrator, group owner, or privileged editor can delete this domain" });
    }

    const result = await query(`DELETE FROM domains WHERE id = $1 RETURNING id`, [id]);
    if (!result.rows.length) return res.status(404).json({ message: "Domain not found" });
    res.json({ message: "Deleted" });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/domains/:id/check", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await getDomainAccess(req.user.id, id);
    if (!access) return res.status(404).json({ message: "Domain not found" });
    // This endpoint intentionally checks exactly one requested domain.
    res.json(await checkDomain(id));
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/domains/check-all", auth, async (req, res) => {
  try {
    const result = await query(
      `SELECT DISTINCT d.id
       FROM domains d
       LEFT JOIN groups g ON g.id = d.group_id
       LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
       WHERE d.enabled = TRUE
         AND (d.owner_id = $1 OR g.owner_id = $1 OR gm.user_id = $1)
       ORDER BY d.id`,
      [req.user.id]
    );
    const domains = await checkDomainIds(result.rows.map((row) => Number(row.id)));
    res.json({ domains });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/groups/:id/check-all", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });
    const result = await query(`SELECT id FROM domains WHERE group_id = $1 AND enabled = TRUE ORDER BY id`, [groupId]);
    const domains = await checkDomainIds(result.rows.map((row) => Number(row.id)));
    res.json({ domains });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get("/api/domains/:id/history", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await getDomainAccess(req.user.id, id);
    if (!access) return res.status(404).json({ message: "Domain not found" });
    const result = await query(`SELECT * FROM status_history WHERE domain_id = $1 ORDER BY checked_at DESC LIMIT 100`, [id]);
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get("/api/dashboard", auth, async (req, res) => {
  try {
    // Dashboard shows the user's personal domains AND domains from groups they own or joined.
    const visibility = `(d.owner_id = $1 OR g.owner_id = $1 OR gm.user_id = $1)`;
    const params = [req.user.id];

    const [stats, domains, history] = await Promise.all([
      query(
        `SELECT COUNT(DISTINCT d.id)::int AS total,
                COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'OK')::int AS ok,
                COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'Redirect')::int AS redirects,
                COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'Client Error')::int AS client_errors,
                COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'Server Error')::int AS server_errors,
                COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'Unreachable')::int AS unreachable,
                COUNT(DISTINCT d.id) FILTER (WHERE d.status = 'Pending')::int AS pending,
                COALESCE(ROUND(AVG(d.response_time_ms))::int, 0) AS avg_response_time
         FROM domains d
         LEFT JOIN groups g ON g.id = d.group_id
         LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
         WHERE ${visibility}`,
        params
      ),
      query(
        `SELECT DISTINCT ON (d.id) d.*,
                g.name AS group_name,
                CASE
                  WHEN d.group_id IS NULL AND d.owner_id = $1 THEN 'admin'
                  WHEN g.owner_id = $1 THEN 'admin'
                  WHEN gm.permission IS NOT NULL THEN gm.permission
                  WHEN d.owner_id = $1 THEN 'admin'
                  ELSE 'view'
                END AS permission
         FROM domains d
         LEFT JOIN groups g ON g.id = d.group_id
         LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
         WHERE ${visibility}
         ORDER BY d.id DESC`,
        params
      ),
      query(
        `SELECT h.*, d.url,
                g.name AS group_name
         FROM status_history h
         JOIN domains d ON d.id = h.domain_id
         LEFT JOIN groups g ON g.id = d.group_id
         LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
         WHERE ${visibility}
         ORDER BY h.checked_at DESC LIMIT 50`,
        params
      ),
    ]);
    res.json({
      stats: stats.rows[0],
      domains: domains.rows,
      history: history.rows,
      checkIntervalMinutes: activeCheckIntervalMinutes,
    });
  } catch (error) {
    console.error("Dashboard error:", error);
    sendServerError(res, error);
  }
});

app.get("/api/history/recent", auth, async (req, res) => {
  try {
    const result = await query(
      `SELECT h.*, d.url FROM status_history h JOIN domains d ON d.id = h.domain_id
       LEFT JOIN groups g ON g.id = d.group_id
       LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
       WHERE d.owner_id = $1 OR g.owner_id = $1 OR gm.user_id = $1
       ORDER BY h.checked_at DESC LIMIT 50`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get("/api/groups/:id/dashboard", auth, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });

    const [domains, history, stats] = await Promise.all([
      query(`SELECT d.*
             FROM domains d
             WHERE d.group_id = $1
             ORDER BY d.id DESC`, [groupId]),
      query(`SELECT h.*, d.url
             FROM status_history h
             JOIN domains d ON d.id = h.domain_id
             WHERE d.group_id = $1
             ORDER BY h.checked_at DESC
             LIMIT 50`, [groupId]),
      query(`SELECT COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE status = 'OK')::int AS ok,
                    COUNT(*) FILTER (WHERE status = 'Redirect')::int AS redirects,
                    COUNT(*) FILTER (WHERE status = 'Client Error')::int AS client_errors,
                    COUNT(*) FILTER (WHERE status = 'Server Error')::int AS server_errors,
                    COUNT(*) FILTER (WHERE status = 'Unreachable')::int AS unreachable,
                    COUNT(*) FILTER (WHERE status = 'Pending')::int AS pending,
                    COALESCE(ROUND(AVG(response_time_ms))::int, 0) AS avg_response_time
             FROM domains WHERE group_id = $1`, [groupId]),
    ]);

    res.json({ group: access, domains: domains.rows, history: history.rows, stats: stats.rows[0] });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/groups/:id/upload", auth, upload.single("file"), async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    if (!req.file) return res.status(400).json({ message: "Excel file is required" });

    const access = await getGroupAccess(req.user.id, groupId);
    if (!access) return res.status(404).json({ message: "Group not found" });
    if (!canEdit(access.permission)) {
      return res.status(403).json({ message: "You need edit permission to upload group domains." });
    }

    const rows = parseExcelDomains(req.file.buffer);
    let added = 0;
    let skipped = 0;
    let pending = 0;
    const ids = [];

    for (const raw of rows) {
      const url = normalizeUrl(raw);
      if (!url) { skipped++; continue; }

      const existing = await query(`SELECT id FROM domains WHERE group_id = $1 AND url = $2`, [groupId, url]);
      if (existing.rows.length) { skipped++; continue; }

      if (!canDirectEdit(access.permission)) {
        const result = await query(
          `INSERT INTO domain_add_requests (group_id, requester_id, url) VALUES ($1,$2,$3)
           ON CONFLICT DO NOTHING RETURNING id`,
          [groupId, req.user.id, url]
        );
        if (result.rows.length) pending++;
        else skipped++;
      } else {
        const result = await query(
          `INSERT INTO domains (url, owner_id, group_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (owner_id, url) DO NOTHING
           RETURNING id`,
          [url, req.user.id, groupId]
        );
        if (result.rows.length) {
          added++;
          ids.push(result.rows[0].id);
        } else skipped++;
      }
    }

    if (ids.length) await checkDomainIds(ids);
    const message = canDirectEdit(access.permission)
      ? `Upload complete: ${added} added, ${skipped} skipped.`
      : `Upload submitted: ${pending} domain(s) are waiting for owner approval, ${skipped} skipped.`;
    res.json({ message, added, pending, skipped });
  } catch (error) {
    res.status(400).json({ message: `Could not process the Excel file: ${error.message}` });
  }
});

app.post("/api/domains/upload", auth, upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: "Excel file is required" });
    const rows = parseExcelDomains(req.file.buffer);
    const ids = [];
    let added = 0;
    let skipped = 0;

    for (const raw of rows) {
      const url = normalizeUrl(raw);
      if (!url) {
        skipped++;
        continue;
      }
      const result = await query(
        `INSERT INTO domains (url, owner_id) VALUES ($1, $2)
         ON CONFLICT (owner_id, url) DO NOTHING RETURNING id`,
        [url, req.user.id]
      );
      if (result.rows.length) {
        added++;
        ids.push(result.rows[0].id);
      } else skipped++;
    }

    await checkDomainIds(ids);
    res.json({ message: "Upload complete", added, skipped });
  } catch (error) {
    res.status(400).json({ message: `Could not process the Excel file: ${error.message}` });
  }
});

// ---------------- PERSONAL DASHBOARDS ----------------
app.get("/api/dashboards", auth, async (req, res) => {
  try {
    const result = await query(
      `SELECT d.id, d.name, d.group_id, d.created_at, g.name AS group_name,
              (SELECT COUNT(*)::int FROM domains dom WHERE dom.group_id = d.group_id) AS domain_count
       FROM dashboards d LEFT JOIN groups g ON g.id = d.group_id
       WHERE d.owner_id = $1 ORDER BY d.id DESC`,
      [req.user.id]
    );
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.post("/api/dashboards", auth, async (req, res) => {
  try {
    const name = String(req.body.name || "").trim();
    const groupId = req.body.groupId == null || req.body.groupId === "" ? null : Number(req.body.groupId);
    if (!name) return res.status(400).json({ message: "Dashboard name is required" });

    if (groupId != null) {
      const access = await getGroupAccess(req.user.id, groupId);
      if (!access) return res.status(403).json({ message: "You do not have access to that group" });
    }

    const result = await query(`INSERT INTO dashboards (owner_id, name, group_id) VALUES ($1, $2, $3) RETURNING *`, [req.user.id, name, groupId]);
    res.status(201).json(result.rows[0]);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get("/api/dashboards/:id", auth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const dashboardResult = await query(
      `SELECT d.*, g.name AS group_name FROM dashboards d LEFT JOIN groups g ON g.id = d.group_id WHERE d.id = $1 AND d.owner_id = $2`,
      [id, req.user.id]
    );
    if (!dashboardResult.rows.length) return res.status(404).json({ message: "Dashboard not found" });
    const dashboard = dashboardResult.rows[0];

    const condition = dashboard.group_id
      ? { sql: `WHERE d.group_id = $2`, params: [req.user.id, dashboard.group_id] }
      : { sql: `WHERE d.owner_id = $1 AND d.group_id IS NULL`, params: [req.user.id] };
    const stats = await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'OK')::int AS ok,
              COUNT(*) FILTER (WHERE status = 'Redirect')::int AS redirects,
              COUNT(*) FILTER (WHERE status = 'Client Error')::int AS client_errors,
              COUNT(*) FILTER (WHERE status = 'Server Error')::int AS server_errors,
              COUNT(*) FILTER (WHERE status = 'Unreachable')::int AS unreachable,
              COUNT(*) FILTER (WHERE status = 'Pending')::int AS pending,
              COALESCE(ROUND(AVG(response_time_ms))::int, 0) AS avg_response_time
       FROM domains d ${condition.sql}`,
      condition.params
    );
    const domains = await query(
      `SELECT d.*,
              CASE WHEN d.owner_id = $1 OR g.owner_id = $1 THEN 'admin' ELSE COALESCE(gm.permission, 'view') END AS permission
       FROM domains d LEFT JOIN groups g ON g.id = d.group_id
       LEFT JOIN group_members gm ON gm.group_id = d.group_id AND gm.user_id = $1
       ${condition.sql}
       ORDER BY d.id DESC`,
      condition.params
    );
    res.json({ dashboard, stats: stats.rows[0], domains: domains.rows });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/dashboards/:id", auth, async (req, res) => {
  try {
    const result = await query(`DELETE FROM dashboards WHERE id = $1 AND owner_id = $2 RETURNING id`, [Number(req.params.id), req.user.id]);
    if (!result.rows.length) return res.status(404).json({ message: "Dashboard not found" });
    res.json({ message: "Dashboard deleted" });
  } catch (error) {
    sendServerError(res, error);
  }
});

// ---------------- PLATFORM ADMIN ----------------
let activeCheckIntervalMinutes = Math.min(Math.max(Number(process.env.CHECK_INTERVAL_MINUTES || 5), 1), 1440);
let monitorTimer = null;
let scheduledCheckRunning = false;

async function runScheduledCheck() {
  if (scheduledCheckRunning) {
    console.log("Skipping scheduled check because the previous run is still active.");
    return;
  }
  scheduledCheckRunning = true;
  try {
    const updated = await checkDueDomains(activeCheckIntervalMinutes);
    if (updated.length) {
      console.log(`Scheduled domain check finished (${updated.length} domain(s) checked).`);
    }
  } catch (error) {
    console.error("Scheduled domain check failed:", error.message);
  } finally {
    scheduledCheckRunning = false;
  }
}

function rescheduleMonitor(minutes) {
  const safeMinutes = Math.min(Math.max(Math.round(Number(minutes) || 5), 1), 1440);
  activeCheckIntervalMinutes = safeMinutes;
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
  // Tick every 60s so both per-group custom timers and the platform default timer run accurately.
  monitorTimer = setInterval(runScheduledCheck, 60 * 1000);
  console.log(`Automatic monitoring dispatcher active (platform default ${safeMinutes} minute(s); supports per-group timers).`);
}

app.get("/api/admin/settings", auth, adminOnly, async (req, res) => {
  res.json({ checkIntervalMinutes: activeCheckIntervalMinutes });
});

app.put("/api/admin/settings", auth, adminOnly, async (req, res) => {
  try {
    const minutes = Number(req.body?.checkIntervalMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      return res.status(400).json({ message: "Interval must be a whole number between 1 and 1440 minutes." });
    }
    await query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ('check_interval_minutes', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [String(minutes)]
    );
    rescheduleMonitor(minutes);
    res.json({
      checkIntervalMinutes: activeCheckIntervalMinutes,
      message: `Domain health check interval updated to every ${activeCheckIntervalMinutes} minute(s).`,
    });
  } catch (error) {
    sendServerError(res, error, "Updating admin settings failed");
  }
});

app.get("/api/admin/stats", auth, adminOnly, async (req, res) => {
  const [users, groups, domains, pending] = await Promise.all([
    query(`SELECT COUNT(*)::int AS count FROM users`),
    query(`SELECT COUNT(*)::int AS count FROM groups`),
    query(`SELECT COUNT(*)::int AS count FROM domains`),
    query(`SELECT COUNT(*)::int AS count FROM edit_requests WHERE status = 'pending'`),
  ]);
  res.json({
    users: users.rows[0].count,
    groups: groups.rows[0].count,
    domains: domains.rows[0].count,
    pending_requests: pending.rows[0].count,
    checkIntervalMinutes: activeCheckIntervalMinutes,
  });
});

app.get("/api/admin/users", auth, adminOnly, async (req, res) => {
  try {
    const result = await query(
      `SELECT u.id, u.name, u.email, u.is_admin, u.created_at,
              (SELECT COUNT(*)::int FROM domains d WHERE d.owner_id = u.id) AS domain_count,
              (SELECT COUNT(*)::int FROM groups g WHERE g.owner_id = u.id) AS owned_group_count,
              (SELECT COUNT(DISTINCT rt.family_id)::int
               FROM refresh_tokens rt
               WHERE rt.user_id = u.id AND rt.revoked_at IS NULL AND rt.expires_at > NOW()) AS active_sessions,
              COALESCE(
                (SELECT json_agg(grp ORDER BY grp.is_owner DESC, grp.group_name ASC)
                 FROM (
                   SELECT g.id AS group_id, g.name AS group_name, TRUE AS is_owner, 'owner' AS role
                   FROM groups g
                   WHERE g.owner_id = u.id
                   UNION ALL
                   SELECT g.id AS group_id, g.name AS group_name, FALSE AS is_owner, gm.permission AS role
                   FROM group_members gm
                   JOIN groups g ON g.id = gm.group_id
                   WHERE gm.user_id = u.id AND g.owner_id <> u.id
                 ) grp),
                '[]'::json
              ) AS groups
       FROM users u
       ORDER BY u.id DESC`
    );
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error, "Admin users load failed");
  }
});

app.post("/api/admin/users/:id/revoke-sessions", auth, adminOnly, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (id === Number(req.user.id)) {
      return res.status(400).json({ message: "Use your Profile page to sign out your own sessions." });
    }
    const target = await query(`SELECT id, email, is_admin FROM users WHERE id = $1`, [id]);
    if (!target.rows.length) return res.status(404).json({ message: "User not found" });
    if (target.rows[0].is_admin) {
      return res.status(403).json({ message: "Protected platform administrator sessions cannot be revoked here." });
    }
    const revokedCount = await revokeAllUserSessions(id, "revoked_by_admin");
    res.json({
      message: revokedCount
        ? `Force signed out ${target.rows[0].email} (${revokedCount} session token(s) revoked).`
        : `${target.rows[0].email} had no active sessions.`,
      revokedCount,
    });
  } catch (error) {
    sendServerError(res, error, "Admin revoke sessions failed");
  }
});

app.patch("/api/admin/users/:id", auth, adminOnly, async (req, res) => {
  return res.status(403).json({ message: "Platform administrator status cannot be granted or changed from this screen. Use Group Admin assignment for group-scoped administration." });
});

app.post("/api/admin/group-admins", auth, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.body.userId);
    const groupId = Number(req.body.groupId);
    if (!Number.isInteger(userId) || !Number.isInteger(groupId)) {
      return res.status(400).json({ message: "A valid user and group are required." });
    }
    const [userResult, groupResult] = await Promise.all([
      query(`SELECT id, name, email, is_admin FROM users WHERE id = $1`, [userId]),
      query(`SELECT id, name, owner_id FROM groups WHERE id = $1`, [groupId]),
    ]);
    if (!userResult.rows.length) return res.status(404).json({ message: "User not found" });
    if (!groupResult.rows.length) return res.status(404).json({ message: "Group not found" });
    if (Number(groupResult.rows[0].owner_id) === userId) {
      return res.status(400).json({ message: "The group owner is already the group administrator." });
    }
    await query(
      `INSERT INTO group_members (group_id, user_id, permission) VALUES ($1, $2, 'admin')
       ON CONFLICT (group_id, user_id) DO UPDATE SET permission = 'admin'`,
      [groupId, userId]
    );
    res.json({
      message: `${userResult.rows[0].email} is now an administrator of ${groupResult.rows[0].name}.`,
      user: userResult.rows[0],
      group: groupResult.rows[0],
      permission: 'admin',
    });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/admin/group-admins", auth, adminOnly, async (req, res) => {
  try {
    const userId = Number(req.body.userId);
    const groupId = Number(req.body.groupId);
    if (!Number.isInteger(userId) || !Number.isInteger(groupId)) {
      return res.status(400).json({ message: "A valid user and group are required." });
    }
    const groupResult = await query(`SELECT owner_id FROM groups WHERE id = $1`, [groupId]);
    if (!groupResult.rows.length) return res.status(404).json({ message: "Group not found" });
    if (Number(groupResult.rows[0].owner_id) === userId) {
      return res.status(400).json({ message: "The group owner cannot be removed as administrator of their group." });
    }
    await query(`UPDATE group_members SET permission = 'view' WHERE group_id = $1 AND user_id = $2 AND permission = 'admin'`, [groupId, userId]);
    res.json({ message: "Group administrator access removed." });
  } catch (error) {
    sendServerError(res, error);
  }
});

app.delete("/api/admin/users/:id", auth, adminOnly, async (req, res) => {
  const id = Number(req.params.id);
  const target = await query(`SELECT id, is_admin FROM users WHERE id = $1`, [id]);
  if (!target.rows.length) return res.status(404).json({ message: "User not found" });
  if (target.rows[0].is_admin) return res.status(400).json({ message: "Administrator accounts cannot be deleted by another administrator." });
  const result = await query(`DELETE FROM users WHERE id = $1 RETURNING id`, [id]);
  if (!result.rows.length) return res.status(404).json({ message: "User not found" });
  res.json({ message: "User and owned data deleted" });
});

app.get("/api/admin/group-admins", auth, adminOnly, async (req, res) => {
  try {
    const result = await query(
      `SELECT gm.group_id, g.name AS group_name, u.id AS user_id, u.name AS user_name, u.email AS user_email
       FROM group_members gm
       JOIN groups g ON g.id = gm.group_id
       JOIN users u ON u.id = gm.user_id
       WHERE gm.permission = 'admin'
       ORDER BY g.name, u.name`
    );
    res.json(result.rows);
  } catch (error) {
    sendServerError(res, error);
  }
});

app.get("/api/admin/groups", auth, adminOnly, async (req, res) => {
  const result = await query(
    `SELECT g.id, g.name, g.join_code, g.created_at, u.name AS owner_name, u.email AS owner_email,
            (SELECT COUNT(*)::int FROM group_members gm WHERE gm.group_id = g.id) AS member_count,
            (SELECT COUNT(*)::int FROM domains d WHERE d.group_id = g.id) AS domain_count
     FROM groups g JOIN users u ON u.id = g.owner_id ORDER BY g.id DESC`
  );
  res.json(result.rows);
});

app.get("/api/admin/groups/:id", auth, adminOnly, async (req, res) => {
  try {
    const groupId = Number(req.params.id);
    const groupRes = await query(
      `SELECT g.id, g.name, g.join_code, g.owner_id, g.created_at, u.name AS owner_name, u.email AS owner_email
       FROM groups g JOIN users u ON u.id = g.owner_id WHERE g.id = $1`,
      [groupId]
    );
    if (!groupRes.rows.length) return res.status(404).json({ message: "Group not found" });
    const [membersRes, domainsRes, permRes, addRes, editRes] = await Promise.all([
      query(
        `SELECT u.id, u.name, u.email, gm.permission
         FROM group_members gm JOIN users u ON u.id = gm.user_id
         WHERE gm.group_id = $1 ORDER BY u.name`,
        [groupId]
      ),
      query(`SELECT * FROM domains WHERE group_id = $1 ORDER BY id DESC`, [groupId]),
      query(
        `SELECT pr.*, u.name AS requester_name, u.email AS requester_email
         FROM permission_requests pr JOIN users u ON u.id = pr.user_id
         WHERE pr.group_id = $1 AND pr.status = 'pending' ORDER BY pr.created_at DESC`,
        [groupId]
      ),
      query(
        `SELECT ar.*, u.name AS requester_name, u.email AS requester_email
         FROM domain_add_requests ar JOIN users u ON u.id = ar.requester_id
         WHERE ar.group_id = $1 AND ar.status = 'pending' ORDER BY ar.created_at DESC`,
        [groupId]
      ),
      query(
        `SELECT er.*, d.url, u.name AS requester_name, u.email AS requester_email
         FROM edit_requests er JOIN domains d ON d.id = er.domain_id JOIN users u ON u.id = er.requester_id
         WHERE d.group_id = $1 AND er.status = 'pending' ORDER BY er.created_at DESC`,
        [groupId]
      ),
    ]);
    res.json({
      group: groupRes.rows[0],
      members: membersRes.rows,
      domains: domainsRes.rows,
      pendingPermissionRequests: permRes.rows,
      pendingDomainAddRequests: addRes.rows,
      pendingEditRequests: editRes.rows,
    });
  } catch (error) {
    sendServerError(res, error, "Admin group detail failed");
  }
});

app.delete("/api/admin/groups/:id", auth, adminOnly, async (req, res) => {
  const result = await query(`DELETE FROM groups WHERE id = $1 RETURNING id`, [Number(req.params.id)]);
  if (!result.rows.length) return res.status(404).json({ message: "Group not found" });
  res.json({ message: "Group deleted" });
});

app.get("/api/admin/contacts", auth, adminOnly, async (req, res) => {
  const result = await query(`SELECT id, name, email, concern, created_at FROM contact_messages ORDER BY created_at DESC LIMIT 500`);
  res.json(result.rows);
});

app.get("/api/admin/domains", auth, adminOnly, async (req, res) => {
  const result = await query(
    `SELECT d.id, d.url, d.status, d.enabled, d.last_checked_at, u.name AS owner_name, u.email AS owner_email, g.name AS group_name
     FROM domains d LEFT JOIN users u ON u.id = d.owner_id LEFT JOIN groups g ON g.id = d.group_id ORDER BY d.id DESC LIMIT 1000`
  );
  res.json(result.rows);
});

app.delete("/api/admin/domains/:id", auth, adminOnly, async (req, res) => {
  const result = await query(`DELETE FROM domains WHERE id = $1 RETURNING id`, [Number(req.params.id)]);
  if (!result.rows.length) return res.status(404).json({ message: "Domain not found" });
  res.json({ message: "Domain deleted" });
});

// API fallback and centralized error handling must be registered after all routes.
app.use("/api", (req, res) => res.status(404).json({ message: "API route not found." }));

// Serve built frontend if present; otherwise redirect SPA routes (like /reset-password/:token)
// to the configured frontend origin so email links never hit an Express "Cannot GET" 404.
const frontendDistDir = path.resolve(__dirname, "../frontend/dist");
const frontendIndexFile = path.join(frontendDistDir, "index.html");
if (fs.existsSync(frontendIndexFile)) {
  app.use(express.static(frontendDistDir));
  app.get(/.*/, (req, res) => res.sendFile(frontendIndexFile));
} else {
  app.get(/^\/reset-password\/([0-9a-f]{64})$/i, (req, res) => {
    const currentHost = String(req.get("host") || "").toLowerCase();
    const candidates = [PUBLIC_APP_URL, ...allowedOrigins];
    const targetBase = candidates.find((candidate) => {
      try {
        return new URL(candidate).host.toLowerCase() !== currentHost;
      } catch {
        return false;
      }
    });
    if (targetBase) {
      return res.redirect(302, `${targetBase.replace(/\/+$/, "")}/reset-password/${req.params[0]}`);
    }
    res.status(404).send("Frontend app is not running at this URL. Set PUBLIC_APP_URL to your frontend URL.");
  });
}

app.use((error, req, res, next) => {
  console.error("Request failed:", error.message);
  if (res.headersSent) return next(error);
  if (error.name === "MulterError" || /Only \.xlsx or \.xls/i.test(error.message || "")) {
    return res.status(400).json({ message: error.message });
  }
  const status = Number.isInteger(error.status) ? error.status : 500;
  res.status(status).json({
    message: status >= 500 ? "An unexpected server error occurred." : error.message,
  });
});

const port = Number(process.env.PORT || 5000);

initDb()
  .then(async () => {
    setOnDomainChecked(maybeSendGroupAlert);
    cleanupExpiredTokens().catch((err) => console.error("Initial token cleanup failed:", err.message));

    try {
      const settingRes = await query(`SELECT value FROM app_settings WHERE key = 'check_interval_minutes'`);
      const savedMinutes = Number(settingRes.rows[0]?.value);
      if (Number.isInteger(savedMinutes) && savedMinutes >= 1 && savedMinutes <= 1440) {
        activeCheckIntervalMinutes = savedMinutes;
      }
    } catch (err) {
      console.error("Could not load check interval setting:", err.message);
    }

    app.listen(port, () => {
      console.log(`API running at http://localhost:${port}`);
      console.log(`Maintenance mode: ${MAINTENANCE_MODE ? "ON" : "OFF"}`);
      console.log(`Auth: Short-lived JWT (${ACCESS_EXPIRES_IN}) + rotating HttpOnly refresh tokens (${REFRESH_TOKEN_DAYS}d).`);
    });

    // Periodically purge expired/revoked refresh tokens and reset tokens.
    cron.schedule("0 * * * *", () => {
      cleanupExpiredTokens().catch((err) => console.error("Scheduled token cleanup failed:", err.message));
    }, { timezone: "Asia/Kolkata" });

    rescheduleMonitor(activeCheckIntervalMinutes);
  })
  .catch((error) => {
    console.error("Database initialization failed:", error);
    process.exit(1);
  });
