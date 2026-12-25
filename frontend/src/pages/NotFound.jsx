import { Link } from "react-router-dom";

export default function NotFound() {
  return <section className="auth-card page-message"><p className="eyebrow">404 · Page not found</p><h1>We couldn’t find that page.</h1><p>The link may be outdated, or the page may have moved.</p><Link className="button" to="/">Return home</Link></section>;
}
