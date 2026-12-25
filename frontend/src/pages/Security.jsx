import { useEffect, useState } from "react";
import {
  getAccessTokenMeta,
  getSessions,
  logoutAllSessions,
  refreshSession,
  revokeSession,
  subscribeAuth,
} from "../api";

function parseDevice(userAgent) {
  const ua = String(userAgent || "");
  if (!ua) return "Unknown device";
  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Microsoft Edge";
  else if (/Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";

  let os = "Unknown OS";
  if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad/i.test(ua)) os = "iOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  return `${browser} on ${os}`;
}

function formatCountdown(seconds) {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function maskId(value) {
  const text = String(value || "");
  if (text.length <= 12) return text || "—";
  return `${text.slice(0, 8)}…${text.slice(-4)}`;
}

const SECURITY_CONTROLS = [
  {
    title: "Short-lived JWT Access Tokens",
    detail: "Kept strictly in memory (never localStorage), signed HS256 with unique jti, iss & aud claims.",
  },
  {
    title: "Rotating HttpOnly Refresh Tokens",
    detail: "48-byte CSPRNG opaque tokens stored SHA-256 hashed in PostgreSQL and rotated on every refresh.",
  },
  {
    title: "Token Reuse Detection",
    detail: "Presenting a previously rotated token revokes the entire session family immediately.",
  },
  {
    title: "CSRF & Header Protection",
    detail: "Custom security header checks, exact CORS origin allowlists, no-store auth headers & HSTS.",
  },
  {
    title: "SSRF & Upload Hardening",
    detail: "Blocks private/loopback/metadata IPs on every redirect hop; caps Excel uploads to 5MB / 500 rows.",
  },
  {
    title: "Password Hashing & Rate Limits",
    detail: "bcrypt (12 rounds), timing-safe login failures, and route-specific throttling.",
  },
];

export default function Security({ user }) {
  const [sessions, setSessions] = useState([]);
  const [serverMeta, setServerMeta] = useState(null);
  const [tokenMeta, setTokenMeta] = useState(() => getAccessTokenMeta());
  const [remainingSec, setRemainingSec] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busyAction, setBusyAction] = useState("");

  async function loadSessions() {
    const response = await getSessions();
    setSessions(response.data.sessions || []);
    setServerMeta({
      currentSessionId: response.data.currentSessionId,
      currentTokenId: response.data.currentTokenId,
      currentTokenIss: response.data.currentTokenIss,
      accessExpiresIn: response.data.accessExpiresIn,
      refreshTokenDays: response.data.refreshTokenDays,
    });
  }

  useEffect(() => {
    loadSessions().catch((e) => {
      setError(true);
      setMessage(e.response?.data?.message || "Could not load active sessions.");
    });

    const unsub = subscribeAuth((event) => {
      if (event.type === "token_updated") {
        setTokenMeta(event.meta);
      }
    });
    return unsub;
  }, []);

  useEffect(() => {
    const tick = () => {
      const meta = getAccessTokenMeta();
      if (!meta) return;
      setTokenMeta(meta);
      setRemainingSec(Math.max(0, Math.floor((meta.expiresAt - Date.now()) / 1000)));
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);

  async function handleRotateNow() {
    if (busyAction) return;
    setBusyAction("rotate");
    setMessage("");
    setError(false);
    try {
      await refreshSession();
      await loadSessions();
      setMessage("Access token and refresh token rotated successfully. Old refresh token is now revoked.");
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not rotate session token.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleRevoke(sessionId, isCurrent) {
    if (busyAction) return;
    const label = isCurrent ? "sign out this current device" : "revoke this device's session";
    if (!window.confirm(`Are you sure you want to ${label}?`)) return;
    setBusyAction(`revoke-${sessionId}`);
    setMessage("");
    setError(false);
    try {
      await revokeSession(sessionId);
      if (!isCurrent) {
        setSessions((current) => current.filter((s) => s.sessionId !== sessionId));
        setMessage("Session revoked immediately.");
      }
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not revoke session.");
    } finally {
      setBusyAction("");
    }
  }

  async function handleLogoutAll() {
    if (busyAction) return;
    if (!window.confirm("Sign out of ALL devices including this one?")) return;
    setBusyAction("logout-all");
    try {
      await logoutAllSessions();
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not sign out all devices.");
      setBusyAction("");
    }
  }

  const totalTtl = Math.max(1, tokenMeta?.expiresIn || 900);
  const progressPct = Math.min(100, Math.max(0, (remainingSec / totalTtl) * 100));

  return (
    <div>
      <div className="page-header">
        <div>
          <span className="eyebrow">Account &amp; authentication</span>
          <h1>Security &amp; Active Sessions</h1>
          <p>
            Signed in as <strong>{user.email}</strong>. Monitor your live short-lived JWT access token,
            rotating refresh token family, and every active device.
          </p>
        </div>
        <div className="actions">
          <button
            className="secondary"
            onClick={handleRotateNow}
            disabled={Boolean(busyAction)}
            aria-busy={busyAction === "rotate"}
          >
            {busyAction === "rotate" ? "Rotating…" : "Rotate token now"}
          </button>
          <button
            className="danger"
            onClick={handleLogoutAll}
            disabled={Boolean(busyAction)}
            aria-busy={busyAction === "logout-all"}
          >
            {busyAction === "logout-all" ? "Signing out…" : "Sign out all devices"}
          </button>
        </div>
      </div>

      {message && (
        <div className={`message panel ${error ? "error-banner" : "success-banner"}`} role="status">
          {message}
        </div>
      )}

      <section className="security-hero-grid">
        <div className="panel token-card">
          <div className="section-title">
            <div>
              <h2>Live Access Token (JWT)</h2>
              <span>Auto-rotates silently 60s before expiry</span>
            </div>
            <span className="badge ok">
              <span className="badge-dot" aria-hidden="true" />
              Active · HS256
            </span>
          </div>

          <div className="token-timer-row">
            <div>
              <span className="subtle">Time until expiry</span>
              <div className="token-countdown">{formatCountdown(remainingSec)}</div>
            </div>
            <div className="token-storage-pill">Stored in RAM only</div>
          </div>

          <div className="token-progress-track" aria-hidden="true">
            <div
              className={`token-progress-bar ${remainingSec < 120 ? "expiring" : ""}`}
              style={{ width: `${progressPct}%` }}
            />
          </div>

          <div className="token-meta-grid">
            <div>
              <span className="meta-label">Token ID (jti)</span>
              <code>{maskId(serverMeta?.currentTokenId || tokenMeta?.jti)}</code>
            </div>
            <div>
              <span className="meta-label">Session Family (sid)</span>
              <code>{maskId(serverMeta?.currentSessionId || tokenMeta?.sessionId)}</code>
            </div>
            <div>
              <span className="meta-label">Access TTL</span>
              <code>{serverMeta?.accessExpiresIn || tokenMeta?.accessExpiresIn || "15m"}</code>
            </div>
            <div>
              <span className="meta-label">Refresh Lifetime</span>
              <code>{serverMeta?.refreshTokenDays || tokenMeta?.refreshTokenDays || 7} days (rotating)</code>
            </div>
          </div>
        </div>

        <div className="panel security-score-card">
          <div className="security-shield-badge" aria-hidden="true">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none">
              <path
                d="M12 2L20 6V12C20 16.97 16.58 21.17 12 22.5C7.42 21.17 4 16.97 4 12V6L12 2Z"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
              />
              <path
                d="M9 12.2L11.2 14.4L15.4 9.8"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </div>
          <h2>Session Protection Active</h2>
          <p className="subtle">
            Every login generates a unique session family with a hashed opaque refresh token in an{" "}
            <code>HttpOnly</code> cookie. Static long-lived JWTs are completely disabled.
          </p>
          <div className="mini-stat-row">
            <div>
              <strong>{sessions.length}</strong>
              <span>Active sessions</span>
            </div>
            <div>
              <strong>{sessions.reduce((sum, s) => sum + (s.rotationCount || 1), 0)}</strong>
              <span>Total rotations</span>
            </div>
          </div>
        </div>
      </section>

      <section className="panel">
        <div className="section-title">
          <div>
            <h2>Active Devices &amp; Sessions</h2>
            <span>Revoking a session immediately invalidates both its refresh token and access token.</span>
          </div>
        </div>
        <div className="session-list">
          {sessions.map((session) => (
            <div className={`session-row ${session.isCurrent ? "current" : ""}`} key={session.sessionId}>
              <div className="session-info">
                <div className="session-title-line">
                  <strong>{parseDevice(session.userAgent)}</strong>
                  {session.isCurrent && <span className="badge ok">This device</span>}
                </div>
                <span className="subtle">
                  IP: <code>{session.ipAddress || "unknown"}</code> · Rotations: {session.rotationCount} ·
                  Signed in {new Date(session.createdAt).toLocaleString()}
                </span>
                <span className="subtle">
                  Last active {new Date(session.lastUsedAt).toLocaleString()} · Expires{" "}
                  {new Date(session.expiresAt).toLocaleDateString()}
                </span>
              </div>
              <button
                className="small danger"
                onClick={() => handleRevoke(session.sessionId, session.isCurrent)}
                disabled={Boolean(busyAction)}
                aria-busy={busyAction === `revoke-${session.sessionId}`}
              >
                {busyAction === `revoke-${session.sessionId}`
                  ? "Revoking…"
                  : session.isCurrent
                    ? "Sign out"
                    : "Revoke"}
              </button>
            </div>
          ))}
          {!sessions.length && <p className="empty-state">No active sessions found.</p>}
        </div>
      </section>

      <section className="panel">
        <div className="section-title">
          <div>
            <h2>Active Security Controls</h2>
            <span>Server-enforced protections running across Domain Monitor</span>
          </div>
        </div>
        <div className="controls-grid">
          {SECURITY_CONTROLS.map((item) => (
            <div className="control-item" key={item.title}>
              <span className="control-check" aria-hidden="true">✓</span>
              <div>
                <strong>{item.title}</strong>
                <p>{item.detail}</p>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
