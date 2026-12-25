import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { addDomain, checkAllDomains, checkDomain, getDashboard, safeHref, toggleDomain, uploadExcel } from "../api";
import StatusBadge from "../components/StatusBadge";
import StatCard from "../components/StatCard";

function DomainLink({ url }) {
  return <a className="domain-link" href={safeHref(url)} target="_blank" rel="noopener noreferrer">{url}</a>;
}

function calculateStats(domains) {
  const count = (status) => domains.filter((d) => d.status === status).length;
  const responseTimes = domains.map((d) => Number(d.response_time_ms)).filter((v) => Number.isFinite(v) && v > 0);
  return {
    total: domains.length,
    ok: count("OK"),
    redirects: count("Redirect"),
    client_errors: count("Client Error"),
    server_errors: count("Server Error"),
    unreachable: count("Unreachable"),
    avg_response_time: responseTimes.length
      ? Math.round(responseTimes.reduce((sum, value) => sum + value, 0) / responseTimes.length)
      : 0,
  };
}

export default function Dashboard() {
  const [stats, setStats] = useState({});
  const [domains, setDomains] = useState([]);
  const [history, setHistory] = useState([]);
  const [checkIntervalMinutes, setCheckIntervalMinutes] = useState(
    Number(import.meta.env.VITE_CHECK_INTERVAL_MINUTES || 5)
  );
  const [domain, setDomain] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkingIds, setCheckingIds] = useState(() => new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [actionBusy, setActionBusy] = useState("");
  const [message, setMessage] = useState("");
  const [statusFilter, setStatusFilter] = useState(null);
  const [groupFilter, setGroupFilter] = useState("all"); // 'all' | 'ungrouped' | groupName
  const [sortBy, setSortBy] = useState("id"); // 'url' | 'status' | 'group' | 'last_checked_at' | 'enabled' | 'id'
  const [sortDir, setSortDir] = useState("desc"); // 'asc' | 'desc'
  const loadVersion = useRef(0);

  async function load() {
    const versionAtStart = loadVersion.current;
    const response = await getDashboard();
    if (versionAtStart !== loadVersion.current) return;
    setStats(response.data.stats || {});
    setDomains(response.data.domains || []);
    setHistory(response.data.history || []);
    if (response.data.checkIntervalMinutes) {
      setCheckIntervalMinutes(Number(response.data.checkIntervalMinutes));
    }
  }

  useEffect(() => {
    let active = true;
    load().catch((e) => active && setMessage(e.response?.data?.message || "Could not load dashboard."));
    const timer = setInterval(() => load().catch(() => {}), 30000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  async function handleAdd() {
    const value = domain.trim();
    if (!value || busy || checkingAll) return;
    try {
      setBusy(true);
      loadVersion.current += 1;
      const response = await addDomain(value);
      setDomain("");
      setDomains((current) => {
        const next = [response.data, ...current.filter((x) => x.id !== response.data.id)];
        setStats(calculateStats(next));
        return next;
      });
      setMessage("Domain added and checked.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not add domain.");
    } finally {
      setBusy(false);
    }
  }

  async function handleUpload(e) {
    const file = e.target.files?.[0];
    if (!file || busy || checkingAll) return;
    try {
      setBusy(true);
      loadVersion.current += 1;
      const response = await uploadExcel(file);
      setMessage(`Upload complete: ${response.data.added} added, ${response.data.skipped} skipped.`);
      await load();
    } catch (err) {
      setMessage(err.response?.data?.message || "Upload failed.");
    } finally {
      setBusy(false);
      e.target.value = "";
    }
  }

  async function handleCheck(id) {
    if (checkingAll || checkingIds.has(id)) return;
    setCheckingIds((current) => new Set(current).add(id));
    try {
      const response = await checkDomain(id);
      setDomains((current) => {
        const next = current.map((item) => item.id === id ? { ...item, ...response.data } : item);
        setStats(calculateStats(next));
        return next;
      });
      setMessage("Domain checked.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Check failed.");
    } finally {
      setCheckingIds((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
    }
  }

  async function handleCheckAll() {
    if (checkingAll || checkingIds.size) return;
    setCheckingAll(true);
    try {
      const response = await checkAllDomains();
      const byId = new Map(response.data.domains.map((item) => [Number(item.id), item]));
      setDomains((current) => {
        const next = current.map((item) => byId.get(Number(item.id)) || item);
        setStats(calculateStats(next));
        return next;
      });
      setMessage(`Checked ${response.data.domains.length} enabled domain(s).`);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not check all domains.");
    } finally {
      setCheckingAll(false);
    }
  }

  async function handleToggle(id) {
    try {
      setActionBusy(`toggle-${id}`);
      const response = await toggleDomain(id);
      setDomains((current) => {
        const next = current.map((item) => item.id === id ? { ...item, ...response.data } : item);
        setStats(calculateStats(next));
        return next;
        console.log(id);
      });
      setMessage(`Monitoring ${response.data.enabled ? "enabled" : "disabled"} for ${response.data.url}.`);

    } catch (e) {
      setMessage(e.response?.data?.message || "Could not change monitoring state.");
    } finally {
      setActionBusy("");
    }
  }

  const groupNames = useMemo(() => {
    const names = new Set();
    for (const d of domains) {
      if (d.group_id && d.group_name) names.add(d.group_name);
    }
    return Array.from(names).sort((a, b) => a.localeCompare(b));
  }, [domains]);

  const ungroupedCount = useMemo(
    () => domains.filter((d) => !d.group_id).length,
    [domains]
  );

  const groupScopedDomains = useMemo(() => {
    if (groupFilter === "ungrouped") {
      return domains.filter((d) => !d.group_id);
    }
    if (groupFilter !== "all") {
      return domains.filter((d) => d.group_name === groupFilter);
    }
    return domains;
  }, [domains, groupFilter]);

  const displayStats = useMemo(() => {
    if (domains.length > 0 || groupFilter !== "all") {
      return calculateStats(groupScopedDomains);
    }
    return stats;
  }, [domains.length, groupFilter, groupScopedDomains, stats]);

  const visibleDomains = useMemo(() => {
    let list = groupScopedDomains;
    if (statusFilter) {
      list = list.filter((d) => d.status === statusFilter);
    }

    const dir = sortDir === "asc" ? 1 : -1;
    return [...list].sort((a, b) => {
      if (sortBy === "url") return String(a.url || "").localeCompare(String(b.url || "")) * dir;
      if (sortBy === "status") return String(a.status || "").localeCompare(String(b.status || "")) * dir;
      if (sortBy === "group") {
        const ga = a.group_id ? String(a.group_name || "") : "";
        const gb = b.group_id ? String(b.group_name || "") : "";
        return ga.localeCompare(gb) * dir;
      }
      if (sortBy === "last_checked_at") {
        const ta = a.last_checked_at ? new Date(a.last_checked_at).getTime() : 0;
        const tb = b.last_checked_at ? new Date(b.last_checked_at).getTime() : 0;
        return (ta - tb) * dir;
      }
      if (sortBy === "enabled") return ((a.enabled ? 1 : 0) - (b.enabled ? 1 : 0)) * dir;
      return (Number(a.id) - Number(b.id)) * dir;
    });
  }, [domains, statusFilter, groupFilter, sortBy, sortDir]);

  function handleSort(column) {
    if (sortBy === column) {
      setSortDir((cur) => (cur === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(column);
      setSortDir(column === "last_checked_at" ? "desc" : "asc");
    }
  }

  function sortIndicator(column) {
    if (sortBy !== column) return " ↕";
    return sortDir === "asc" ? " ↑" : " ↓";
  }

  const anyChecking = checkingAll || checkingIds.size > 0;
  const hasDomains = useMemo(() => domains.length > 0, [domains]);
  const toggleFilter = (status) => setStatusFilter((cur) => (cur === status ? null : status));
  useEffect(() => {
    if (message) {
      const timeoutId = setTimeout(() => {
        setMessage("");
       
      }, 3000);
      return () => clearTimeout(timeoutId);
    }
  }, [message]);

  return (
    <div>
      <div className="page-header">
        <div>
          <span className="eyebrow">Your workspace</span>
          <h1>Domain Status Dashboard</h1>
          <p>
            Saved domains are checked automatically every <strong>{checkIntervalMinutes}</strong> minute(s).
            Includes your personal domains and any group domains you joined.
          </p>
        </div>
        <button className="secondary" onClick={handleCheckAll} disabled={anyChecking || !hasDomains} aria-busy={checkingAll}>
          {checkingAll ? "Checking all…" : "Check all domains"}
        </button>
      </div>

      <section className="quick-add panel">
        <input
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
          placeholder="Add domain or subdomain, e.g. h1.h2.google.com"
          onKeyDown={(e) => e.key === "Enter" && handleAdd()}
        />
        <button onClick={handleAdd} disabled={busy || checkingAll || !domain.trim()} aria-busy={busy}>
          {busy ? "Saving…" : "Add Domain"}
        </button>
        <label className={`button upload-button ${busy ? "is-busy" : ""}`}>
          {busy ? "Uploading…" : "Upload Excel"}
          <input type="file" accept=".xlsx,.xls" hidden onChange={handleUpload} disabled={busy || checkingAll} />
        </label>
        {message && <span className="message inline-message">{message}</span>}
      </section>

      <section className="stats-grid">
        <StatCard title="Total" value={displayStats.total ?? 0} onClick={() => setStatusFilter(null)} active={statusFilter === null} />
        <StatCard title="200 OK" value={displayStats.ok ?? 0} tone="green" onClick={() => toggleFilter("OK")} active={statusFilter === "OK"} />
        <StatCard title="Redirects" value={displayStats.redirects ?? 0} tone="yellow" onClick={() => toggleFilter("Redirect")} active={statusFilter === "Redirect"} />
        <StatCard title="4xx Errors" value={displayStats.client_errors ?? 0} tone="orange" onClick={() => toggleFilter("Client Error")} active={statusFilter === "Client Error"} />
        <StatCard title="5xx Errors" value={displayStats.server_errors ?? 0} tone="red" onClick={() => toggleFilter("Server Error")} active={statusFilter === "Server Error"} />
        <StatCard title="Unreachable" value={displayStats.unreachable ?? 0} tone="gray" onClick={() => toggleFilter("Unreachable")} active={statusFilter === "Unreachable"} />
        <StatCard title="Avg Response" value={`${displayStats.avg_response_time ?? 0} ms`} />
      </section>

      <section className="panel">
        <div className="section-title">
          <div>
            <h2>Monitored domains</h2>
            <span>
              Showing {visibleDomains.length} of {domains.length} domain(s)
              {statusFilter ? ` · Status: ${statusFilter}` : ""}
              {groupFilter === "ungrouped" ? " · Not in any group" : groupFilter !== "all" ? ` · Group: ${groupFilter}` : ""}
            </span>
          </div>
          <div className="actions">
            <select
              className="filter-select"
              value={groupFilter}
              onChange={(e) => setGroupFilter(e.target.value)}
              aria-label="Filter by group"
            >
              <option value="all">All domains ({domains.length})</option>
              <option value="ungrouped">Not in any group ({ungroupedCount})</option>
              {groupNames.map((gName) => (
                <option key={gName} value={gName}>Group: {gName}</option>
              ))}
            </select>
            {(statusFilter || groupFilter !== "all") && (
              <button
                className="small outline-dark"
                onClick={() => { setStatusFilter(null); setGroupFilter("all"); }}
              >
                Clear filters
              </button>
            )}
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th><button type="button" className="sort-header" onClick={() => handleSort("url")}>Domain{sortIndicator("url")}</button></th>
                <th><button type="button" className="sort-header" onClick={() => handleSort("status")}>Status{sortIndicator("status")}</button></th>
                <th><button type="button" className="sort-header" onClick={() => handleSort("group")}>Group{sortIndicator("group")}</button></th>
                <th><button type="button" className="sort-header" onClick={() => handleSort("last_checked_at")}>Last checked{sortIndicator("last_checked_at")}</button></th>
                <th><button type="button" className="sort-header" onClick={() => handleSort("enabled")}>Monitoring{sortIndicator("enabled")}</button></th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {visibleDomains.map((item) => {
                const adminLike = ["admin", "edit_privileged"].includes(item.permission);
                const rowChecking = checkingIds.has(Number(item.id));
                const toggleBusy = actionBusy === `toggle-${item.id}`;
                return (
                  <tr key={item.id}>
                    <td><DomainLink url={item.url} /></td>
                    <td><StatusBadge status={item.status} code={item.status_code} /></td>
                    <td>
                      {item.group_id && item.group_name ? (
                        <Link to={`/groups?open=${item.group_id}`} className="group-pill owner" title="Open group">
                          {item.group_name} · {item.permission || "view"}
                        </Link>
                      ) : (
                        <span className="group-pill">Not in any group</span>
                      )}
                    </td>
                    <td>{item.last_checked_at ? new Date(item.last_checked_at).toLocaleString() : "Never"}</td>
                    <td>
                      {adminLike ? (
                        <button
                          className={`small outline-dark ${toggleBusy ? "is-processing" : ""}`}
                          onClick={() => handleToggle(item.id)}
                          disabled={toggleBusy}
                          aria-busy={toggleBusy}
                          title="Click to toggle scheduled monitoring"
                        >
                          {toggleBusy ? "Working…" : item.enabled ? "Enabled" : "Disabled"}
                        </button>
                      ) : (
                        item.enabled ? "Enabled" : "Disabled"
                      )}
                    </td>
                    <td>
                      <div className="actions">
                        <button
                          className={`small ${rowChecking ? "is-processing" : ""}`}
                          onClick={() => handleCheck(item.id)}
                          disabled={checkingAll || rowChecking}
                          aria-busy={rowChecking}
                        >
                          {rowChecking ? "Checking…" : "Check now"}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!visibleDomains.length && (
                <tr>
                  <td colSpan="6" className="empty-cell">
                    No domains match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel">
        <div className="section-title"><div><h2>Recent checks</h2><span>Latest persistent history</span></div></div>
        <div className="history-list">
          {history.slice(0, 20).map((item) => (
            <div className="history-row" key={item.id}>
              <div className="history-domain"><DomainLink url={item.url} /></div>
              <StatusBadge status={item.status} code={item.status_code} />
              <div>{item.response_time_ms ?? "-"} ms</div>
              <div>{new Date(item.checked_at).toLocaleString()}</div>
            </div>
          ))}
          {!history.length && <p className="empty-state">No history yet.</p>}
        </div>
      </section>
    </div>
  );
}
