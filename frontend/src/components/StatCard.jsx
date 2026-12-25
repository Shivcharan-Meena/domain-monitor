export default function StatCard({ title, value, tone = "", onClick, active = false }) {
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className={`stat-card stat-card-btn ${tone} ${active ? "active" : ""}`}
        aria-pressed={active}
      >
        <div className="stat-title">{title}</div>
        <div className="stat-value">{value}</div>
      </button>
    );
  }
  return (
    <div className={`stat-card ${tone}`}>
      <div className="stat-title">{title}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}
