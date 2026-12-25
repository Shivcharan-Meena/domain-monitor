import { useEffect, useState } from "react";
import { getSessions, logoutAllSessions, revokeSession } from "../api";

function getInitials(name, email) {
  const source = String(name || email || "U").trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function getAvatarGradient(seed) {
  const gradients = [
    "linear-gradient(135deg, #0284c7, #0d9488)",
    "linear-gradient(135deg, #059669, #0284c7)",
    "linear-gradient(135deg, #0ea5e9, #2563eb)",
    "linear-gradient(135deg, #0d9488, #10b981)",
    "linear-gradient(135deg, #2563eb, #0d9488)",
  ];
  let hash = 0;
  const text = String(seed || "user");
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return gradients[hash % gradients.length];
}

function parseDevice(userAgent) {
  const ua = String(userAgent || "");
  if (!ua) return "Unknown platform";
  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Microsoft Edge";
  else if (/Chrome\//i.test(ua)) browser = "Google Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Mozilla Firefox";
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = "Safari";

  let os = "Unknown OS";
  if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X|Macintosh/i.test(ua)) os = "macOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/iPhone|iPad/i.test(ua)) os = "iOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  return `${browser} · ${os}`;
}

export default function Profile({ user }) {
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);

  // Password confirmation modal state
  const [pendingTarget, setPendingTarget] = useState(null); // { type: 'single' | 'all', session? }
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [modalError, setModalError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function loadSessions() {
    setLoading(true);
    try {
      const response = await getSessions();
      setSessions(response.data.sessions || []);
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not load your active sessions.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadSessions();
  }, []);

  function openRevokeModal(session) {
    setPendingTarget({ type: "single", session });
    setPassword("");
    setShowPassword(false);
    setModalError("");
  }

  function openRevokeAllModal() {
    setPendingTarget({ type: "all" });
    setPassword("");
    setShowPassword(false);
    setModalError("");
  }

  function closeModal() {
    if (submitting) return;
    setPendingTarget(null);
    setPassword("");
    setModalError("");
  }

  async function confirmRevoke(e) {
    e.preventDefault();
    if (!pendingTarget || !password || submitting) return;
    setSubmitting(true);
    setModalError("");

    try {
      if (pendingTarget.type === "all") {
        await logoutAllSessions(password);
        // App listener handles redirect on logout
        return;
      }

      const targetSession = pendingTarget.session;
      const response = await revokeSession(targetSession.sessionId, password);
      setPendingTarget(null);
      setPassword("");

      if (response.data?.isCurrent) {
        window.location.href = "/login";
        return;
      }

      setSessions((current) => current.filter((s) => s.sessionId !== targetSession.sessionId));
      setError(false);
      setMessage(`Revoked session on ${parseDevice(targetSession.userAgent)}.`);
    } catch (err) {
      setModalError(err.response?.data?.message || "Incorrect password. Please try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="profile-page">
      <section className="panel profile-hero-card">
        <div
          className="profile-photo-lg"
          style={{ background: getAvatarGradient(`${user.id}-${user.email}`) }}
          aria-label={`${user.name} avatar`}
        >
          {getInitials(user.name, user.email)}
        </div>
        <h1 className="profile-name">{user.name}</h1>
        <p className="profile-email">{user.email}</p>
        <div className="profile-badges">
          <span className="badge ok">
            <span className="badge-dot" aria-hidden="true" />
            Active Account
          </span>
          {user.is_admin && <span className="role-pill">Platform Admin</span>}
        </div>
      </section>

      {message && (
        <div className={`message panel ${error ? "error-banner" : "success-banner"}`} role="status">
          {message}
        </div>
      )}

      <section className="panel">
        <div className="section-title">
          <div>
            <h2>Where you’re logged in</h2>
            <span>Active sessions across your devices &amp; browsers. Password confirmation is required to revoke.</span>
          </div>
          {sessions.length > 1 && (
            <button className="small danger" onClick={openRevokeAllModal}>
              Sign out all devices
            </button>
          )}
        </div>

        {loading ? (
          <p className="subtle">Loading active sessions…</p>
        ) : (
          <div className="session-list">
            {sessions.map((session) => (
              <div className={`session-row ${session.isCurrent ? "current" : ""}`} key={session.sessionId}>
                <div className="session-info">
                  <div className="session-title-line">
                    <strong>{parseDevice(session.userAgent)}</strong>
                    {session.isCurrent && <span className="badge ok">Current device</span>}
                  </div>
                  <span className="subtle">
                    IP: <code>{session.ipAddress || "unknown"}</code> · Signed in{" "}
                    {new Date(session.createdAt).toLocaleString()}
                  </span>
                  <span className="subtle">
                    Last active {new Date(session.lastUsedAt).toLocaleString()} · Expires{" "}
                    {new Date(session.expiresAt).toLocaleDateString()}
                  </span>
                </div>
                <button
                  className="small danger"
                  onClick={() => openRevokeModal(session)}
                >
                  {session.isCurrent ? "Revoke & Sign out" : "Revoke session"}
                </button>
              </div>
            ))}
            {!sessions.length && <p className="empty-state">No active sessions found.</p>}
          </div>
        )}
      </section>

      {pendingTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="revoke-modal-title">
          <div className="modal-card">
            <h2 id="revoke-modal-title">
              {pendingTarget.type === "all" ? "Confirm sign out everywhere" : "Confirm session revocation"}
            </h2>
            <p className="modal-desc">
              {pendingTarget.type === "all"
                ? "Enter your account password to sign out of all active sessions on every device."
                : <>Enter your password to revoke the session on <strong>{parseDevice(pendingTarget.session?.userAgent)}</strong>.</>}
            </p>
            <form onSubmit={confirmRevoke} className="auth-form">
              <div className="password-input-wrap">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  autoFocus
                  required
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword((v) => !v)}
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
              {modalError && <div className="auth-message" role="alert">{modalError}</div>}
              <div className="modal-actions">
                <button type="button" className="outline-dark" onClick={closeModal} disabled={submitting}>
                  Cancel
                </button>
                <button type="submit" className="danger" disabled={submitting || !password} aria-busy={submitting}>
                  {submitting ? "Verifying…" : "Verify & Revoke"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
