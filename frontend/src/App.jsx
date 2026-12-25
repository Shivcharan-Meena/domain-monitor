import { lazy, Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { getAccessTokenMeta, hasSessionHint, refreshSession, subscribeAuth } from "./api";
import { PublicLayout, ProtectedLayout, Protected } from "./components/AppShell";
import Maintenance from "./pages/Maintenance";

const Dashboard = lazy(() => import("./pages/Dashboard"));
const Domains = lazy(() => import("./pages/Domains"));
const Groups = lazy(() => import("./pages/Groups"));
const Profile = lazy(() => import("./pages/Profile"));
const Login = lazy(() => import("./pages/Login"));
const Home = lazy(() => import("./pages/Home"));
const About = lazy(() => import("./pages/About"));
const Contact = lazy(() => import("./pages/Contact"));
const ForgotPassword = lazy(() => import("./pages/ForgotPassword"));
const ResetPassword = lazy(() => import("./pages/ResetPassword"));
const Admin = lazy(() => import("./pages/Admin"));
const NotFound = lazy(() => import("./pages/NotFound"));

function LoadingScreen({ label = "Loading Domain Monitor…" }) {
  return (
    <div className="auth-page">
      <div className="loading-card">
        <div className="brand-mark-lg" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
            <path d="M12 2L20 6V12C20 16.97 16.58 21.17 12 22.5C7.42 21.17 4 16.97 4 12V6L12 2Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
            <path d="M8 12.5H10.2L11.6 9.5L13.3 15L14.6 12.5H16.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
        <div className="loading-spinner" />
        <p>{label}</p>
      </div>
    </div>
  );
}

export default function App() {
  const [user, setUser] = useState(null);
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    const unsubscribe = subscribeAuth((event) => {
      if (event.type === "logged_out") {
        setUser(null);
      } else if (event.type === "token_updated" && event.user) {
        setUser(event.user);
      }
    });
    return unsubscribe;
  }, []);

  // Silent session restoration via HttpOnly rotating refresh token cookie on startup.
  useEffect(() => {
    if (import.meta.env.VITE_MAINTENANCE_MODE === "true") {
      setChecking(false);
      return;
    }
    // Remove any stale static JWT from older versions.
    try {
      localStorage.removeItem("domain_monitor_token");
    } catch {
      // Ignore
    }
    if (!hasSessionHint()) {
      setChecking(false);
      return;
    }
    refreshSession()
      .then((response) => setUser(response.data.user))
      .catch(() => setUser(null))
      .finally(() => setChecking(false));
  }, []);

  // Proactive silent rotation ~60 seconds before the short-lived JWT expires.
  useEffect(() => {
    if (!user) return undefined;
    const interval = setInterval(() => {
      const meta = getAccessTokenMeta();
      if (!meta) return;
      const remainingMs = meta.expiresAt - Date.now();
      if (remainingMs <= 60 * 1000) {
        refreshSession().catch(() => {
          // Listener handles clearing user state on failure
        });
      }
    }, 15 * 1000);
    return () => clearInterval(interval);
  }, [user]);

  if (import.meta.env.VITE_MAINTENANCE_MODE === "true") return <Maintenance />;
  if (checking) return <LoadingScreen label="Restoring secure session…" />;

  return (
    <Suspense fallback={<LoadingScreen label="Loading page…" />}>
      <Routes>
        <Route path="/login" element={user ? <Navigate to="/" replace /> : <Login onLogin={setUser} />} />
        <Route path="/forgot-password" element={user ? <Navigate to="/" replace /> : <ForgotPassword />} />
        <Route path="/reset-password/:token" element={<ResetPassword />} />
        <Route path="/about" element={<PublicLayout><About /></PublicLayout>} />
        <Route path="/contact" element={<PublicLayout><Contact /></PublicLayout>} />
        <Route
          path="/"
          element={
            user ? (
              <ProtectedLayout user={user} onLogout={() => setUser(null)}>
                <Dashboard />
              </ProtectedLayout>
            ) : (
              <PublicLayout>
                <Home />
              </PublicLayout>
            )
          }
        />
        <Route
          path="/domains"
          element={
            <Protected user={user}>
              <ProtectedLayout user={user} onLogout={() => setUser(null)}>
                <Domains />
              </ProtectedLayout>
            </Protected>
          }
        />
        <Route
          path="/groups"
          element={
            <Protected user={user}>
              <ProtectedLayout user={user} onLogout={() => setUser(null)}>
                <Groups />
              </ProtectedLayout>
            </Protected>
          }
        />
        <Route
          path="/profile"
          element={
            <Protected user={user}>
              <ProtectedLayout user={user} onLogout={() => setUser(null)}>
                <Profile user={user} />
              </ProtectedLayout>
            </Protected>
          }
        />
        <Route
          path="/security"
          element={<Navigate to="/profile" replace />}
        />
        <Route
          path="/admin"
          element={
            <Protected user={user}>
              {user?.is_admin ? (
                <ProtectedLayout user={user} onLogout={() => setUser(null)}>
                  <Admin />
                </ProtectedLayout>
              ) : (
                <Navigate to="/" replace />
              )}
            </Protected>
          }
        />
        <Route path="*" element={<PublicLayout><NotFound /></PublicLayout>} />
      </Routes>
    </Suspense>
  );
}
