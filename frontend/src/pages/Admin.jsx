import { useEffect, useState } from "react";
import {
  assignGroupAdmin,
  deleteAdminDomain,
  deleteAdminGroup,
  deleteAdminUser,
  getAdminContacts,
  getAdminDomains,
  getAdminGroupAdmins,
  getAdminGroupDetail,
  getAdminGroups,
  getAdminSettings,
  getAdminStats,
  getAdminUsers,
  revokeAdminUserSessions,
  revokeGroupAdmin,
  updateAdminSettings,
} from "../api";
import StatusBadge from "../components/StatusBadge";

export default function Admin() {
  const [stats, setStats] = useState({});
  const [users, setUsers] = useState([]);
  const [groups, setGroups] = useState([]);
  const [groupAdmins, setGroupAdmins] = useState([]);
  const [domains, setDomains] = useState([]);
  const [contacts, setContacts] = useState([]);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [busyAction, setBusyAction] = useState("");
  const [selectedUser, setSelectedUser] = useState("");
  const [selectedGroup, setSelectedGroup] = useState("");
  const [activeTab, setActiveTab] = useState("all"); // 'all' | 'users' | 'groups' | 'domains' | 'contacts'
  const [userSearch, setUserSearch] = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null); // { type: 'user' | 'group' | 'domain', item, expectedText, label }
  const [confirmInput, setConfirmInput] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState(5);
  const [savingInterval, setSavingInterval] = useState(false);
  const [inspectedGroup, setInspectedGroup] = useState(null);
  const [loadingGroupId, setLoadingGroupId] = useState(null);

  async function load() {
    const [s, u, g, ga, d, c, cfg] = await Promise.all([
      getAdminStats(),
      getAdminUsers(),
      getAdminGroups(),
      getAdminGroupAdmins(),
      getAdminDomains(),
      getAdminContacts(),
      getAdminSettings(),
    ]);
    setStats(s.data);
    setUsers(u.data);
    setGroups(g.data);
    setGroupAdmins(ga.data);
    setDomains(d.data);
    setContacts(c.data);
    if (cfg?.data?.checkIntervalMinutes) {
      setIntervalMinutes(Number(cfg.data.checkIntervalMinutes));
    }
  }

  useEffect(() => {
    load().catch((e) => {
      setError(true);
      setMessage(e.response?.data?.message || "Could not load admin data.");
    });
  }, []);

  async function makeGroupAdmin() {
    if (!selectedUser || !selectedGroup) return;
    const key = `group-admin-${selectedUser}-${selectedGroup}`;
    setBusyAction(key);
    setError(false);
    try {
      const r = await assignGroupAdmin(Number(selectedUser), Number(selectedGroup));
      setMessage(r.data.message);
      await load();
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not assign group administrator.");
    } finally {
      setBusyAction("");
    }
  }

  async function removeGroupAdmin(a) {
    const key = `revoke-ga-${a.group_id}-${a.user_id}`;
    setBusyAction(key);
    setError(false);
    try {
      const r = await revokeGroupAdmin(a.user_id, a.group_id);
      setMessage(r.data.message);
      await load();
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not remove group administrator.");
    } finally {
      setBusyAction("");
    }
  }

  async function forceSignOut(u) {
    if (!window.confirm(`Revoke all active sessions for ${u.email} and force them to sign in again?`)) return;
    const key = `force-logout-${u.id}`;
    setBusyAction(key);
    setError(false);
    try {
      const r = await revokeAdminUserSessions(u.id);
      setMessage(r.data.message);
      await load();
    } catch (e) {
      setError(true);
      setMessage(e.response?.data?.message || "Could not revoke user sessions.");
    } finally {
      setBusyAction("");
    }
  }

  function openDeleteUser(u) {
    setDeleteTarget({
      type: "user",
      item: u,
      expectedText: u.email,
      label: `user ${u.name} (${u.email}) and all their owned data`,
    });
    setConfirmInput("");
  }

  function openDeleteGroup(g) {
    setDeleteTarget({
      type: "group",
      item: g,
      expectedText: g.name,
      label: `group "${g.name}"`,
    });
    setConfirmInput("");
  }

  function openDeleteDomain(d) {
    setDeleteTarget({
      type: "domain",
      item: d,
      expectedText: d.url,
      label: `domain ${d.url}`,
    });
    setConfirmInput("");
  }

  async function confirmDelete(e) {
    e.preventDefault();
    if (!deleteTarget || confirmInput.trim() !== deleteTarget.expectedText || busyAction) return;
    const { type, item } = deleteTarget;
    const key = `delete-${type}-${item.id}`;
    setBusyAction(key);
    setError(false);
    try {
      if (type === "user") {
        await deleteAdminUser(item.id);
        setMessage(`Deleted user ${item.email}.`);
      } else if (type === "group") {
        await deleteAdminGroup(item.id);
        setMessage(`Deleted group ${item.name}.`);
      } else if (type === "domain") {
        await deleteAdminDomain(item.id);
        setMessage(`Deleted domain ${item.url}.`);
      }
      setDeleteTarget(null);
      setConfirmInput("");
      await load();
    } catch (err) {
      setError(true);
      setMessage(err.response?.data?.message || `Could not delete ${type}.`);
    } finally {
      setBusyAction("");
    }
  }

  async function saveInterval(e) {
    e.preventDefault();
    const val = Number(intervalMinutes);
    if (!Number.isInteger(val) || val < 1 || val > 1440) {
      setError(true);
      setMessage("Interval must be a whole number between 1 and 1440 minutes.");
      return;
    }
    setSavingInterval(true);
    setError(false);
    try {
      const r = await updateAdminSettings(val);
      setIntervalMinutes(Number(r.data.checkIntervalMinutes));
      setMessage(r.data.message);
    } catch (err) {
      setError(true);
      setMessage(err.response?.data?.message || "Could not update check interval.");
    } finally {
      setSavingInterval(false);
    }
  }

  async function openGroupInspector(groupId) {
    setLoadingGroupId(groupId);
    setError(false);
    try {
      const r = await getAdminGroupDetail(groupId);
      setInspectedGroup(r.data);
    } catch (err) {
      setError(true);
      setMessage(err.response?.data?.message || "Could not load group details.");
    } finally {
      setLoadingGroupId(null);
    }
  }

  function toggleTab(tab) {
    setActiveTab((current) => (current === tab ? "all" : tab));
  }

  const filteredUsers = users.filter((u) => {
    const q = userSearch.trim().toLowerCase();
    if (!q) return true;
    const inGroups = (u.groups || []).some((g) => String(g.group_name || "").toLowerCase().includes(q));
    return (
      String(u.name || "").toLowerCase().includes(q) ||
      String(u.email || "").toLowerCase().includes(q) ||
      inGroups
    );
  });

  const showUsers = activeTab === "all" || activeTab === "users";
  const showGroups = activeTab === "all" || activeTab === "groups";
  const showDomains = activeTab === "all" || activeTab === "domains";
  const showContacts = activeTab === "all" || activeTab === "contacts";

  return (
    <div>
      <div className="page-header">
        <div>
          <span className="eyebrow">Platform control</span>
          <h1>Administrator</h1>
          <p>Click any tile below to filter and inspect users, groups, domains, or messages.</p>
        </div>
        {activeTab !== "all" && (
          <button className="small outline-dark" onClick={() => setActiveTab("all")}>
            Show all sections
          </button>
        )}
      </div>

      {message && (
        <div className={`message panel ${error ? "error-banner" : "success-banner"}`} role="status">
          {message}
        </div>
      )}

      <section className="admin-tiles-grid" aria-label="Admin sections">
        <button
          type="button"
          className={`stat-card admin-tile ${activeTab === "users" ? "active" : ""}`}
          onClick={() => toggleTab("users")}
        >
          <div className="stat-title">Users</div>
          <div className="stat-value">{stats.users ?? 0}</div>
          <span className="tile-hint">{activeTab === "users" ? "Showing users" : "Click to view all users →"}</span>
        </button>

        <button
          type="button"
          className={`stat-card admin-tile green ${activeTab === "groups" ? "active" : ""}`}
          onClick={() => toggleTab("groups")}
        >
          <div className="stat-title">Groups</div>
          <div className="stat-value">{stats.groups ?? 0}</div>
          <span className="tile-hint">{activeTab === "groups" ? "Showing groups" : "Click to view groups →"}</span>
        </button>

        <button
          type="button"
          className={`stat-card admin-tile yellow ${activeTab === "domains" ? "active" : ""}`}
          onClick={() => toggleTab("domains")}
        >
          <div className="stat-title">Domains</div>
          <div className="stat-value">{stats.domains ?? 0}</div>
          <span className="tile-hint">{activeTab === "domains" ? "Showing domains" : "Click to view domains →"}</span>
        </button>

        <button
          type="button"
          className={`stat-card admin-tile orange ${activeTab === "contacts" ? "active" : ""}`}
          onClick={() => toggleTab("contacts")}
        >
          <div className="stat-title">Pending edits · Messages</div>
          <div className="stat-value">{stats.pending_requests ?? 0} · {contacts.length}</div>
          <span className="tile-hint">{activeTab === "contacts" ? "Showing messages" : "Click to view messages →"}</span>
        </button>
      </section>

      <section className="panel">
        <div className="section-title">
          <div>
            <h2>Health Check Interval</h2>
            <span>Choose how often the automated monitor checks all enabled domains (1 to 1440 minutes).</span>
          </div>
          <span className="badge ok">Active: every {stats.checkIntervalMinutes ?? intervalMinutes} min</span>
        </div>
        <form onSubmit={saveInterval} className="interval-form">
          <div className="interval-presets">
            {[1, 2, 5, 10, 15, 30, 60].map((preset) => (
              <button
                key={preset}
                type="button"
                className={`small ${Number(intervalMinutes) === preset ? "" : "outline-dark"}`}
                onClick={() => setIntervalMinutes(preset)}
              >
                {preset}m
              </button>
            ))}
          </div>
          <div className="interval-input-group">
            <input
              type="number"
              min={1}
              max={1440}
              value={intervalMinutes}
              onChange={(e) => setIntervalMinutes(e.target.value)}
              aria-label="Check interval in minutes"
            />
            <span className="subtle">minutes</span>
            <button type="submit" disabled={savingInterval} aria-busy={savingInterval}>
              {savingInterval ? "Saving…" : "Save interval"}
            </button>
          </div>
        </form>
      </section>

      {showUsers && (
        <section className="panel">
          <div className="section-title">
            <div>
              <h2>Users ({filteredUsers.length})</h2>
              <span>Shows each user’s groups (with Owner tag on owned groups), active sessions, and force sign-out controls.</span>
            </div>
            <input
              className="admin-search"
              value={userSearch}
              onChange={(e) => setUserSearch(e.target.value)}
              placeholder="Search name, email, or group…"
              aria-label="Search users"
            />
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>Groups &amp; Ownership</th>
                  <th>Domains</th>
                  <th>Active Sessions</th>
                  <th>Joined</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredUsers.map((u) => {
                  const userGroups = Array.isArray(u.groups) ? u.groups : [];
                  const forceKey = `force-logout-${u.id}`;
                  const delKey = `delete-user-${u.id}`;
                  return (
                    <tr key={u.id}>
                      <td>
                        <strong>{u.name}</strong>
                        <br />
                        <span className="subtle">{u.email}</span>
                      </td>
                      <td>
                        {u.is_admin ? (
                          <span className="badge ok">Platform Admin</span>
                        ) : (
                          <span className="badge pending">User</span>
                        )}
                      </td>
                      <td className="admin-groups-cell">
                        {userGroups.length ? (
                          <div className="admin-group-badges">
                            {userGroups.map((g) => (
                              <span
                                key={`${u.id}-${g.group_id}-${g.is_owner ? "own" : "mem"}`}
                                className={`group-pill ${g.is_owner ? "owner" : ""}`}
                              >
                                {g.is_owner ? (
                                  <>
                                    <strong>Owner</strong> · {g.group_name}
                                  </>
                                ) : (
                                  <>
                                    {g.group_name} ({g.role})
                                  </>
                                )}
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="subtle">No groups</span>
                        )}
                      </td>
                      <td>{u.domain_count}</td>
                      <td>
                        <span className={`badge ${u.active_sessions > 0 ? "ok" : "down"}`}>
                          {u.active_sessions ?? 0} active
                        </span>
                      </td>
                      <td>{u.created_at ? new Date(u.created_at).toLocaleDateString() : "—"}</td>
                      <td className="actions">
                        {u.is_admin ? (
                          <span className="subtle">Protected platform admin</span>
                        ) : (
                          <>
                            {u.active_sessions > 0 ? (
                              <button
                                className="small secondary"
                                onClick={() => forceSignOut(u)}
                                disabled={Boolean(busyAction)}
                                aria-busy={busyAction === forceKey}
                                title="Revoke all active sessions and force this user to sign in again"
                              >
                                {busyAction === forceKey ? "Revoking…" : "Force sign out"}
                              </button>
                            ) : (
                              <span className="subtle" title="This user has no active refresh-token sessions">
                                No active session
                              </span>
                            )}
                            <button
                              className="small danger"
                              onClick={() => openDeleteUser(u)}
                              disabled={Boolean(busyAction)}
                              aria-busy={busyAction === delKey}
                            >
                              {busyAction === delKey ? "Deleting…" : "Delete"}
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!filteredUsers.length && (
                  <tr>
                    <td colSpan="7" className="empty-cell">No matching users found.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {showGroups && (
        <>
          <section className="panel">
            <div className="section-title">
              <div>
                <h2>Assign group administrator</h2>
                <span>Grants administrator rights only inside the selected group.</span>
              </div>
            </div>
            <div className="dashboard-builder inline-builder">
              <select value={selectedUser} onChange={(e) => setSelectedUser(e.target.value)}>
                <option value="">Select user</option>
                {users.filter((u) => !u.is_admin).map((u) => (
                  <option key={u.id} value={u.id}>{u.name} — {u.email}</option>
                ))}
              </select>
              <select value={selectedGroup} onChange={(e) => setSelectedGroup(e.target.value)}>
                <option value="">Select group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </select>
              <button onClick={makeGroupAdmin} disabled={!selectedUser || !selectedGroup || Boolean(busyAction)}>
                {busyAction?.startsWith("group-admin-") ? "Saving…" : "Make group admin"}
              </button>
            </div>
          </section>

          <section className="panel">
            <div className="section-title"><h2>Groups ({groups.length})</h2></div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Group</th><th>Owner</th><th>Members</th><th>Domains</th><th>Join code</th><th></th></tr>
                </thead>
                <tbody>
                  {groups.map((g) => (
                    <tr
                      key={g.id}
                      className="clickable-row"
                      onClick={() => openGroupInspector(g.id)}
                      title="Click to open group details"
                    >
                      <td>
                        <button
                          type="button"
                          className="link-button-inline"
                          onClick={(e) => { e.stopPropagation(); openGroupInspector(g.id); }}
                        >
                          {loadingGroupId === g.id ? "Loading…" : g.name}
                        </button>
                      </td>
                      <td>{g.owner_name}<br /><span className="subtle">{g.owner_email}</span></td>
                      <td>{g.member_count}</td>
                      <td>{g.domain_count}</td>
                      <td><code>{g.join_code}</code></td>
                      <td onClick={(e) => e.stopPropagation()}>
                        <button
                          className="small danger"
                          onClick={() => openDeleteGroup(g)}
                          disabled={Boolean(busyAction)}
                          aria-busy={busyAction === `delete-group-${g.id}`}
                        >
                          {busyAction === `delete-group-${g.id}` ? "Deleting…" : "Delete"}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!groups.length && <tr><td colSpan="6" className="empty-cell">No groups created yet.</td></tr>}
                </tbody>
              </table>
            </div>
          </section>

          <section className="panel">
            <div className="section-title">
              <div>
                <h2>Group administrators</h2>
                <span>Scoped administrators for specific groups.</span>
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>User</th><th>Email</th><th>Group</th><th></th></tr></thead>
                <tbody>
                  {groupAdmins.map((a) => (
                    <tr key={`${a.group_id}-${a.user_id}`}>
                      <td>{a.user_name}</td>
                      <td>{a.user_email}</td>
                      <td>{a.group_name}</td>
                      <td>
                        <button
                          className="small danger"
                          onClick={() => removeGroupAdmin(a)}
                          disabled={Boolean(busyAction)}
                          aria-busy={busyAction === `revoke-ga-${a.group_id}-${a.user_id}`}
                        >
                          {busyAction === `revoke-ga-${a.group_id}-${a.user_id}` ? "Removing…" : "Revoke"}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!groupAdmins.length && (
                    <tr><td colSpan="4" className="empty-cell">No group administrators assigned yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}

      {showDomains && (
        <section className="panel">
          <div className="section-title"><h2>Domains ({domains.length})</h2><span>Latest 1000</span></div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>Domain</th><th>Status</th><th>Owner</th><th>Group</th><th>Enabled</th><th></th></tr></thead>
              <tbody>
                {domains.map((d) => (
                  <tr key={d.id}>
                    <td><code>{d.url}</code></td>
                    <td><StatusBadge status={d.status} /></td>
                    <td>{d.owner_name || "—"}<br /><span className="subtle">{d.owner_email || ""}</span></td>
                    <td>{d.group_name || "Not in any group"}</td>
                    <td>{d.enabled ? "Yes" : "No"}</td>
                    <td>
                      <button
                        className="small danger"
                        onClick={() => openDeleteDomain(d)}
                        disabled={Boolean(busyAction)}
                        aria-busy={busyAction === `delete-domain-${d.id}`}
                      >
                        {busyAction === `delete-domain-${d.id}` ? "Deleting…" : "Delete"}
                      </button>
                    </td>
                  </tr>
                ))}
                {!domains.length && <tr><td colSpan="6" className="empty-cell">No domains yet.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {showContacts && (
        <section className="panel">
          <div className="section-title"><h2>Contact messages</h2><span>{contacts.length} latest message(s)</span></div>
          <div className="contact-admin-list">
            {contacts.length ? contacts.map((c) => (
              <div className="contact-admin-row" key={c.id}>
                <div><strong>{c.name}</strong> <span className="subtle">{c.email}</span></div>
                <p>{c.concern}</p>
                <small>{new Date(c.created_at).toLocaleString()}</small>
              </div>
            )) : <p className="empty-state">No contact messages yet.</p>}
          </div>
        </section>
      )}

      {inspectedGroup && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="admin-group-title">
          <div className="modal-card modal-card-lg">
            <div className="section-title" style={{ marginBottom: 12 }}>
              <div>
                <h2 id="admin-group-title">{inspectedGroup.group.name}</h2>
                <span>
                  Owner: {inspectedGroup.group.owner_name} ({inspectedGroup.group.email || inspectedGroup.group.owner_email}) · Join code: <code>{inspectedGroup.group.join_code}</code>
                </span>
              </div>
              <button type="button" className="small outline-dark" onClick={() => setInspectedGroup(null)}>
                Close
              </button>
            </div>

            <div className="admin-group-detail-grid">
              <div>
                <h3>Members ({inspectedGroup.members.length})</h3>
                {inspectedGroup.members.length ? (
                  <ul className="compact-list">
                    {inspectedGroup.members.map((m) => (
                      <li key={m.id}>
                        <span>{m.name} ({m.email})</span>
                        <span className="badge pending">{m.permission}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="subtle">No additional members.</p>
                )}
              </div>

              <div>
                <h3>Domains ({inspectedGroup.domains.length})</h3>
                {inspectedGroup.domains.length ? (
                  <ul className="compact-list">
                    {inspectedGroup.domains.map((d) => (
                      <li key={d.id}>
                        <code>{d.url}</code>
                        <StatusBadge status={d.status} code={d.status_code} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="subtle">No domains in this group.</p>
                )}
              </div>
            </div>

            {(inspectedGroup.pendingPermissionRequests.length > 0 ||
              inspectedGroup.pendingDomainAddRequests.length > 0 ||
              inspectedGroup.pendingEditRequests.length > 0) && (
              <div style={{ marginTop: 14 }}>
                <h3>Pending Requests</h3>
                <p className="subtle">
                  {inspectedGroup.pendingPermissionRequests.length} permission ·{" "}
                  {inspectedGroup.pendingDomainAddRequests.length} domain add ·{" "}
                  {inspectedGroup.pendingEditRequests.length} edit request(s)
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="admin-delete-title">
          <div className="modal-card">
            <h2 id="admin-delete-title">Confirm permanent deletion</h2>
            <p className="modal-desc">
              You are about to permanently delete {deleteTarget.label}. This action cannot be undone.
              <br />
              Type <code>{deleteTarget.expectedText}</code> below to confirm:
            </p>
            <form onSubmit={confirmDelete} className="auth-form">
              <input
                value={confirmInput}
                onChange={(e) => setConfirmInput(e.target.value)}
                placeholder={deleteTarget.expectedText}
                autoFocus
                required
              />
              <div className="modal-actions">
                <button
                  type="button"
                  className="outline-dark"
                  onClick={() => { if (!busyAction) { setDeleteTarget(null); setConfirmInput(""); } }}
                  disabled={Boolean(busyAction)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="danger"
                  disabled={confirmInput.trim() !== deleteTarget.expectedText || Boolean(busyAction)}
                  aria-busy={Boolean(busyAction)}
                >
                  {busyAction ? "Deleting…" : "Delete permanently"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
