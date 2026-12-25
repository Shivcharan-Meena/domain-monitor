import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { resetPassword } from "../api";
import { BrandMark } from "../components/AppShell";

export default function ResetPassword() {
  const { token } = useParams();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [message, setMessage] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setMessage("");
    if (busy) return;
    if (password.length < 8 || !/[a-zA-Z]/.test(password) || !/[0-9]/.test(password)) {
      return setMessage("Password must be at least 8 characters and include letters and numbers.");
    }
    if (password !== confirm) return setMessage("Passwords do not match.");
    try {
      setBusy(true);
      const response = await resetPassword(token, password);
      setMessage(response.data.message);
      setDone(true);
    } catch (error) {
      setMessage(error.response?.data?.message || "Reset link is invalid or expired.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <div className="auth-card">
        <Link className="auth-mini-brand" to="/"><BrandMark /> Domain Monitor</Link>
        <h1>Choose a new password</h1>
        <p>Resetting your password will automatically sign out all existing active sessions.</p>
        {!done && (
          <form className="auth-form" onSubmit={submit}>
            <div className="password-input-wrap">
              <input
                type={showPassword ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={8}
                placeholder="New password (8+ chars, letters & numbers)"
                autoComplete="new-password"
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
            <input
              type={showPassword ? "text" : "password"}
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              minLength={8}
              placeholder="Confirm new password"
              autoComplete="new-password"
              required
            />
            <button disabled={busy} aria-busy={busy}>
              {busy ? "Updating password…" : "Reset password"}
            </button>
          </form>
        )}
        {message && <div className={`auth-message ${done ? "success" : ""}`}>{message}</div>}
        {done && <Link className="button" style={{ marginTop: 14, width: "100%" }} to="/login">Go to sign in</Link>}
      </div>
    </div>
  );
}
