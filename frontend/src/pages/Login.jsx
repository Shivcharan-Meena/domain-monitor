import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { login, register, setSessionFromAuth } from "../api";
import { BrandMark, ThemeToggle } from "../components/AppShell";

function evaluatePassword(pw) {
  const value = String(pw || "");
  if (!value) return { score: 0, label: "", tone: "" };
  let score = 0;
  if (value.length >= 8) score += 1;
  if (value.length >= 12) score += 1;
  if (/[a-z]/.test(value) && /[A-Z]/.test(value)) score += 1;
  if (/[0-9]/.test(value)) score += 1;
  if (/[^a-zA-Z0-9]/.test(value)) score += 1;

  if (score <= 2) return { score, label: "Weak", tone: "weak" };
  if (score === 3) return { score, label: "Good", tone: "fair" };
  if (score === 4) return { score, label: "Strong", tone: "strong" };
  return { score, label: "Excellent", tone: "excellent" };
}

export default function Login({ onLogin }) {
  const [params] = useSearchParams();
  const [registerMode, setRegisterMode] = useState(params.get("register") === "1");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => setRegisterMode(params.get("register") === "1"), [params]);

  const strength = useMemo(() => evaluatePassword(password), [password]);

  async function submit(e) {
    e.preventDefault();
    setMessage("");
    setLoading(true);
    try {
      const response = registerMode
        ? await register({ name, email, password })
        : await login({ email, password });
      setSessionFromAuth(response.data);
      onLogin(response.data.user);
    } catch (error) {
      setMessage(error.response?.data?.message || "Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-shell">
      <aside className="auth-showcase">
        <Link className="auth-showcase-brand" to="/">
          <BrandMark />
          <span>Domain Monitor</span>
        </Link>
        <div className="auth-showcase-copy">
          <span className="showcase-pill">
            <span className="pulse-dot" aria-hidden="true" />
            Live Domain Health
          </span>
          <h2>Keep every domain &amp; subdomain healthy, fast, and online.</h2>
          <p>
            Track HTTP/HTTPS availability, redirect chains, and response latency across your
            personal inventory and shared team dashboards.
          </p>
        </div>
        <ul className="security-features">
          <li>
            <span className="feat-icon" aria-hidden="true">✓</span>
            <div>
              <strong>Real-Time Health Checks</strong>
              <span>Automated 5-minute polling for root domains and unlimited nested subdomains.</span>
            </div>
          </li>
          <li>
            <span className="feat-icon" aria-hidden="true">✓</span>
            <div>
              <strong>Latency &amp; Status History</strong>
              <span>Spot 4xx/5xx spikes, redirect loops, and downtime with persistent check logs.</span>
            </div>
          </li>
          <li>
            <span className="feat-icon" aria-hidden="true">✓</span>
            <div>
              <strong>Team Workspaces &amp; Approvals</strong>
              <span>Share group dashboards with role-based permissions and change approvals.</span>
            </div>
          </li>
        </ul>
      </aside>

      <main className="auth-panel">
        <div className="auth-top-toggle">
          <ThemeToggle />
        </div>
        <div className="auth-card-modern">
          <Link className="back-link" to="/">← Back to Domain Monitor</Link>
          <h1>{registerMode ? "Create your account" : "Welcome back"}</h1>
          <p className="auth-subtitle">
            {registerMode
              ? "Monitor domains, track latency history, and collaborate with groups."
              : "Sign in to view your domain health dashboard and team monitors."}
          </p>

          <form onSubmit={submit} className="auth-form">
            {registerMode && (
              <label className="field">
                <span>Full name</span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Aarav Sharma"
                  autoComplete="name"
                  required
                />
              </label>
            )}

            <label className="field">
              <span>Email address</span>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
                autoComplete="email"
                required
              />
            </label>

            <label className="field">
              <div className="field-label-row">
                <span>Password</span>
                {!registerMode && (
                  <Link className="text-link-sm" to="/forgot-password">Forgot password?</Link>
                )}
              </div>
              <div className="password-input-wrap">
                <input
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={registerMode ? "8+ chars with letters & numbers" : "Enter your password"}
                  minLength={registerMode ? 8 : 1}
                  autoComplete={registerMode ? "new-password" : "current-password"}
                  required
                />
                <button
                  type="button"
                  className="password-toggle"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </label>

            {registerMode && password.length > 0 && (
              <div className="password-strength" aria-live="polite">
                <div className="strength-bars">
                  {[1, 2, 3, 4].map((step) => (
                    <span
                      key={step}
                      className={`strength-bar ${strength.score >= step ? strength.tone : ""}`}
                    />
                  ))}
                </div>
                <span className={`strength-label ${strength.tone}`}>
                  {strength.label}
                  {password.length < 8 ? " · Min 8 chars" : !(/[a-zA-Z]/.test(password) && /[0-9]/.test(password)) ? " · Add letters & numbers" : ""}
                </span>
              </div>
            )}

            <button className="auth-submit" disabled={loading} aria-busy={loading}>
              {loading ? "Authenticating…" : registerMode ? "Create account" : "Sign in"}
            </button>
          </form>

          {message && <div className="auth-message" role="alert">{message}</div>}

          <div className="auth-switch">
            <span>{registerMode ? "Already have an account?" : "New to Domain Monitor?"}</span>
            <button
              type="button"
              className="link-button-inline"
              onClick={() => {
                setRegisterMode(!registerMode);
                setMessage("");
              }}
            >
              {registerMode ? "Sign in" : "Create an account"}
            </button>
          </div>
        </div>
      </main>
    </div>
  );
}
