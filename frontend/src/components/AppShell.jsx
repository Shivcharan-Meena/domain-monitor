import { useEffect, useState } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { logoutSession } from "../api";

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

export function ThemeToggle() {
  const [theme, setTheme] = useState(() => {
    try {
      return document.documentElement.getAttribute("data-theme") || "light";
    } catch {
      return "light";
    }
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("dm_theme", theme);
    } catch {
      // Ignore storage errors
    }
  }, [theme]);

  const isDark = theme === "dark";

  return (
    <button
      type="button"
      className="theme-toggle"
      onClick={() => setTheme(isDark ? "light" : "dark")}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
    >
      {isDark ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="4" stroke="currentColor" strokeWidth="2" />
          <path d="M12 2V4M12 20V22M4.93 4.93L6.34 6.34M17.66 17.66L19.07 19.07M2 12H4M20 12H22M4.93 19.07L6.34 17.66M17.66 6.34L19.07 4.93" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
      <span>{isDark ? "Light" : "Dark"}</span>
    </button>
  );
}

export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.1" />
        <path
          d="M5.5 12.5H9L11 8.5L13.2 15.5L15 12.5H18.5"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

export function Navbar({ user, onLogout }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [signingOut, setSigningOut] = useState(false);
  const isActive = (path) =>
    path === "/" ? location.pathname === "/" : location.pathname.startsWith(path);

  async function logout() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await logoutSession();
    } catch {
      // Client state is cleared in finally / api helper regardless
    } finally {
      setSigningOut(false);
      onLogout();
      navigate("/");
    }
  }

  return (
    <header className="navbar">
      <Link className="brand" to="/">
        <BrandMark />
        <span>Domain Monitor</span>
      </Link>
      {user ? (
        <>
          <nav className="main-nav" aria-label="Main navigation">
            <Link className={isActive("/") ? "active" : ""} to="/">Dashboard</Link>
            <Link className={isActive("/domains") ? "active" : ""} to="/domains">Domains</Link>
            <Link className={isActive("/groups") ? "active" : ""} to="/groups">Groups</Link>
            <Link className={isActive("/profile") ? "active" : ""} to="/profile">Profile</Link>
            {user.is_admin && (
              <Link className={isActive("/admin") ? "active" : ""} to="/admin">Admin</Link>
            )}
          </nav>
          <div className="user-menu">
            <Link to="/profile" className="user-chip" title="View your profile & sessions">
              <span
                className="user-avatar-initials"
                style={{ background: getAvatarGradient(`${user.id}-${user.email}`) }}
                aria-hidden="true"
              >
                {getInitials(user.name, user.email)}
              </span>
              <span className="user-name">{user.name}</span>
              {user.is_admin && <span className="role-pill">Admin</span>}
            </Link>
            <button className="small outline nav-logout" onClick={logout} disabled={signingOut}>
              {signingOut ? "Signing out…" : "Logout"}
            </button>
            <ThemeToggle />
          </div>
        </>
      ) : (
        <nav className="main-nav public-nav" aria-label="Public navigation">
          <Link className={isActive("/about") ? "active" : ""} to="/about">About</Link>
          <Link className={isActive("/contact") ? "active" : ""} to="/contact">Contact</Link>
          <Link className="button small nav-login" to="/login">Sign in</Link>
          <Link className="button small primary-light" to="/login?register=1">Get started</Link>
          <ThemeToggle />
        </nav>
      )}
    </header>
  );
}

export function PublicLayout({ children }) {
  return (
    <div className="app">
      <Navbar user={null} onLogout={() => {}} />
      <main className="content public-content">{children}</main>
      <footer className="app-footer">
        <div className="footer-inner">
          <span className="footer-brand"><BrandMark /> Domain Monitor</span>
          <div className="footer-links">
            <Link to="/about">About</Link>
            <Link to="/contact">Contact</Link>
            <Link to="/login">Sign in</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

export function ProtectedLayout({ user, onLogout, children }) {
  return (
    <div className="app">
      <Navbar user={user} onLogout={onLogout} />
      <main className="content">{children}</main>
    </div>
  );
}

export function Protected({ user, children }) {
  return user ? children : <Navigate to="/login" replace />;
}
