import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  addDomainsToGroup,
  addDomainToGroup,
  uploadGroupExcel,
  addGroupMember,
  checkAllGroupDomains,
  checkDomain,
  createGroup,
  getDomains,
  getGroup,
  getGroups,
  joinGroup,
  removeDomainFromGroup,
  deleteDomain,
  removeGroupMember,
  requestGroupPermission,
  reviewEditRequest,
  reviewGroupPermissionRequest,
  reviewDomainAddRequest,
  revokeEditRequest,
  revokeGroupPermissionRequest,
  revokeDomainAddRequest,
  safeHref,
  sendTestGroupAlert,
  updateDomain,
  updateGroupMember,
  updateGroupSettings,
} from "../api";
import StatCard from "../components/StatCard";
import StatusBadge from "../components/StatusBadge";

function DomainLink({ url }) {
  return <a className="domain-link" href={safeHref(url)} target="_blank" rel="noopener noreferrer">{url}</a>;
}

function RequestStatus({ status }) {
  const normalized = String(status || "pending").toLowerCase();
  const label = normalized === "approved" ? "Approved" : normalized === "rejected" ? "Rejected" : "Pending approval";
  const className = normalized === "approved" ? "ok" : normalized === "rejected" ? "danger" : "pending";
  return <span className={`request-status ${className}`}>{label}</span>;
}

function statsFromDomains(domains) {
  const count = (name) => domains.filter((d) => d.status === name).length;
  const times = domains.map((d) => Number(d.response_time_ms)).filter(Number.isFinite);
  return {
    total: domains.length,
    ok: count("OK"),
    redirects: count("Redirect"),
    client_errors: count("Client Error"),
    server_errors: count("Server Error"),
    unreachable: count("Unreachable"),
    avg_response_time: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : 0,
  };
}

const ALERT_STATUS_OPTIONS = [
  { value: "Client Error", label: "4xx Client Error" },
  { value: "Server Error", label: "5xx Server Error" },
  { value: "Unreachable", label: "Unreachable" },
  { value: "Redirect", label: "3xx Redirect" },
  { value: "OK", label: "2xx OK" },
];

export default function Groups() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [groups, setGroups] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [group, setGroup] = useState(null);
  const [allDomains, setAllDomains] = useState([]);
  const [name, setName] = useState("");
  const [selectedDomains, setSelectedDomains] = useState([]);
  const [joinCode, setJoinCode] = useState("");
  const [email, setEmail] = useState("");
  const [permission, setPermission] = useState("view");
  const [requestedPermission, setRequestedPermission] = useState("edit");
  const [requestMessage, setRequestMessage] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [checkingIds, setCheckingIds] = useState(() => new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [editingDomainId, setEditingDomainId] = useState(null);
  const [editingDomainValue, setEditingDomainValue] = useState("");
  const [groupDomainInput, setGroupDomainInput] = useState("");
  const [groupActionBusy, setGroupActionBusy] = useState(false);
  const [actionBusy, setActionBusy] = useState("");
  const [permissionDrafts, setPermissionDrafts] = useState({});
  const [statusFilter, setStatusFilter] = useState(null);
  const [overviewTab, setOverviewTab] = useState("groups"); // 'groups' | 'personal'
  const [timerInput, setTimerInput] = useState("");
  const [alertsEnabled, setAlertsEnabled] = useState(false);
  const [recipientEmails, setRecipientEmails] = useState("");
  const [triggerStatuses, setTriggerStatuses] = useState(["Server Error", "Unreachable"]);
  const [frequencyMinutes, setFrequencyMinutes] = useState(30);
  const [quietStartTime, setQuietStartTime] = useState("");
  const [quietEndTime, setQuietEndTime] = useState("");
  const [muteDurationMinutes, setMuteDurationMinutes] = useState("keep");

  async function loadGroups() {
    const response = await getGroups();
    setGroups(response.data);
    return response.data;
  }

  async function loadGroup(id) {
    const response = await getGroup(id);
    setGroup(response.data);
    return response.data;
  }


  useEffect(() => {
    Promise.all([loadGroups(), getDomains().then((r) => setAllDomains(r.data))])
      .then(([loadedGroups]) => {
        const openId = Number(searchParams.get("open"));
        if (openId && loadedGroups.some((g) => Number(g.id) === openId)) {
          openGroup(openId);
        }
      })
      .catch((e) => setMessage(e.response?.data?.message || "Could not load groups."));
  }, []);

  // Keep every open group dashboard synchronized for all members. The backend
  // remains the source of truth; polling avoids requiring a manual refresh.
  useEffect(() => {
    if (!selectedId) return undefined;
    let active = true;
    const refresh = () => {
      loadGroup(selectedId).catch((e) => {
        if (active) setMessage(e.response?.data?.message || "Could not refresh group dashboard.");
      });
    };
    const timer = setInterval(refresh, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [selectedId]);

  function hydrateSettingsForm(data) {
    setTimerInput(data?.group?.check_interval_minutes ? String(data.group.check_interval_minutes) : "");
    const alertCfg = data?.alertSettings || {};
    setAlertsEnabled(Boolean(alertCfg.enabled));
    setRecipientEmails(Array.isArray(alertCfg.recipient_emails) ? alertCfg.recipient_emails.join(", ") : "");
    setTriggerStatuses(
      Array.isArray(alertCfg.trigger_statuses) && alertCfg.trigger_statuses.length
        ? alertCfg.trigger_statuses
        : ["Server Error", "Unreachable"]
    );
    setFrequencyMinutes(Number(alertCfg.frequency_minutes || 30));
    setQuietStartTime(alertCfg.quiet_start_time || "");
    setQuietEndTime(alertCfg.quiet_end_time || "");
    setMuteDurationMinutes("keep");
  }

  async function openGroup(id) {
    try {
      setBusy(true);
      const data = await loadGroup(id);
      hydrateSettingsForm(data);
      setPermissionDrafts({});
      setSelectedDomains([]);
      setStatusFilter(null);
      setSelectedId(id);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not load group dashboard.");
    } finally {
      setBusy(false);
    }
  }

  async function create() {
    if (!name.trim()) return;
    try {
      setBusy(true);
      const response = await createGroup({ name, domainIds: selectedDomains });
      setMessage(`Group created. Share join code ${response.data.join_code}.`);
      setName("");
      setSelectedDomains([]);
      await loadGroups();
      await openGroup(response.data.id);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not create group.");
    } finally {
      setBusy(false);
    }
  }

  async function join() {
    if (!joinCode.trim()) return;
    try {
      setBusy(true);
      const response = await joinGroup(joinCode);
      setMessage(response.data.message);
      setJoinCode("");
      await loadGroups();
      if (response.data.group?.id) await openGroup(response.data.group.id);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not join group.");
    } finally {
      setBusy(false);
    }
  }

  async function addMember() {
    try {
      setActionBusy("add-member");
      await addGroupMember(selectedId, { email, permission });
      setEmail("");
      setMessage("Member permission saved.");
      await loadGroup(selectedId);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not add member.");
    } finally {
      setActionBusy("");
    }
  }

  function perm(id, value) {
    setPermissionDrafts((current) => ({ ...current, [id]: value }));
    setMessage("Permission changed locally. Click Save to apply it.");
  }

  async function saveMemberPermission(id) {
    const value = permissionDrafts[id];
    if (!value) return;
    try {
      setActionBusy(`permission-${id}`);
      await updateGroupMember(selectedId, id, { permission: value });
      setPermissionDrafts((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      setMessage("Member permission saved successfully.");
      await loadGroup(selectedId);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not update permission.");
    } finally {
      setActionBusy("");
    }
  }

  async function removeMember(id) {
    if (!window.confirm("Remove this member?")) return;
    try {
      setActionBusy(`remove-${id}`);
      await removeGroupMember(selectedId, id);
      await loadGroup(selectedId);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not remove member.");
    } finally {
      setActionBusy("");
    }
  }

  async function addDomains() {
    if (!selectedDomains.length) return;
    try {
      setGroupActionBusy(true);
      await addDomainsToGroup(selectedId, selectedDomains);
      setSelectedDomains([]);
      await Promise.all([loadGroup(selectedId), loadGroups(), getDomains().then((r) => setAllDomains(r.data))]);
      setMessage("Domains added to group.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not add domains.");
    } finally {
      setGroupActionBusy(false);
    }
  }

  async function removeDomain(id) {
    const item = (group?.domains || []).find((d) => Number(d.id) === Number(id));
    if (!item || !window.confirm(`Delete ${item.url} from the system? This cannot be undone.`)) return;
    try {
      setActionBusy(`delete-domain-${id}`);
      await deleteDomain(id, { scope: "group" });
      await Promise.all([loadGroup(selectedId), loadGroups(), getDomains().then((r) => setAllDomains(r.data))]);
      setMessage("Domain deleted.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not delete domain.");
    } finally {
      setActionBusy("");
    }
  }

  async function checkOneDomain(id) {
    if (checkingAll || checkingIds.has(id)) return;
    setCheckingIds((current) => new Set(current).add(id));
    try {
      const response = await checkDomain(id);
      setGroup((current) => {
        if (!current) return current;
        const nextDomains = current.domains.map((d) => d.id === id ? { ...d, ...response.data } : d);
        return { ...current, domains: nextDomains, stats: statsFromDomains(nextDomains) };
      });
    } catch (e) {
      setMessage(e.response?.data?.message || "Check failed.");
    } finally {
      setCheckingIds((current) => { const next = new Set(current); next.delete(id); return next; });
    }
  }

  async function handleCheckAllGroupDomains() {
    if (checkingAll || checkingIds.size || !group?.domains?.length) return;
    setCheckingAll(true);
    try {
      const response = await checkAllGroupDomains(selectedId);
      const byId = new Map(response.data.domains.map((d) => [Number(d.id), d]));
      setGroup((current) => {
        if (!current) return current;
        const nextDomains = current.domains.map((d) => byId.get(Number(d.id)) || d);
        return { ...current, domains: nextDomains, stats: statsFromDomains(nextDomains) };
      });
      setMessage(`Checked ${response.data.domains.length} enabled group domain(s).`);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not check all domains.");
    } finally {
      setCheckingAll(false);
    }
  }

  async function saveDomainEdit(id) {
    try {
      setActionBusy(`save-edit-${id}`);
      const response = await updateDomain(id, { domain: editingDomainValue, scope: "group" });
      setEditingDomainId(null);
      setGroup((current) => current ? {
        ...current,
        domains: current.domains.map((d) => d.id === id && !response.data.pending ? { ...d, ...response.data } : d),
      } : current);
      setMessage(response.data.pending ? "Edit request sent to the group owner for approval." : "Domain updated.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not edit domain.");
    } finally {
      setActionBusy("");
    }
  }

  async function addSingleGroupDomain() {
    const value = groupDomainInput.trim();
    if (!value || groupActionBusy) return;
    try {
      setGroupActionBusy(true);
      const response = await addDomainToGroup(selectedId, value);
      setGroupDomainInput("");
      if (response.data.pending) {
        await loadGroup(selectedId);
        setMessage(response.data.message || "Domain addition sent for approval.");
        return;
      }
      setGroup((current) => {
        if (!current) return current;
        const next = [response.data, ...current.domains.filter((d) => d.id !== response.data.id)];
        return { ...current, domains: next, stats: statsFromDomains(next) };
      });
      setMessage("Domain added and checked successfully.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not add the group domain.");
    } finally {
      setGroupActionBusy(false);
    }
  }

  async function handleGroupUpload(e) {
    const file = e.target.files?.[0];
    if (!file || groupActionBusy) return;
    try {
      setGroupActionBusy(true);
      const response = await uploadGroupExcel(selectedId, file);
      await loadGroup(selectedId);
      setMessage(response.data.message || `Upload complete: ${response.data.added} added, ${response.data.skipped} skipped.`);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not upload group domains.");
    } finally {
      setGroupActionBusy(false);
      e.target.value = "";
    }
  }

  async function requestPermission() {
    try {
      setActionBusy("permission-request");
      await requestGroupPermission(selectedId, requestedPermission, requestMessage);
      setRequestMessage("");
      setMessage("Permission request sent to the group owner.");
      await loadGroup(selectedId);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not send permission request.");
    } finally {
      setActionBusy("");
    }
  }

  async function reviewPermission(id, decision) {
    try {
      setActionBusy(`permission-review-${id}`);
      await reviewGroupPermissionRequest(selectedId, id, decision);
      await loadGroup(selectedId);
      setMessage(`Permission request ${decision}.`);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not review permission request.");
    } finally {
      setActionBusy("");
    }
  }

  async function reviewEdit(id, decision) {
    try {
      setActionBusy(`edit-review-${id}`);
      await reviewEditRequest(selectedId, id, decision);
      await loadGroup(selectedId);
      setMessage(`Edit ${decision}.`);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not review edit request.");
    } finally {
      setActionBusy("");
    }
  }

  async function reviewDomainAdd(id, decision) {
    try {
      setActionBusy(`add-review-${id}`);
      await reviewDomainAddRequest(selectedId, id, decision);
      await loadGroup(selectedId);
      setMessage(`Domain addition ${decision}.`);
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not review domain addition.");
    } finally {
      setActionBusy("");
    }
  }

  async function revokeMyPermissionRequest(id) {
    if (!window.confirm("Revoke your pending permission request?")) return;
    try {
      setActionBusy(`revoke-perm-${id}`);
      await revokeGroupPermissionRequest(selectedId, id);
      await loadGroup(selectedId);
      setMessage("Permission request revoked.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not revoke permission request.");
    } finally {
      setActionBusy("");
    }
  }

  async function revokeMyDomainAddRequest(id) {
    if (!window.confirm("Revoke your pending domain request?")) return;
    try {
      setActionBusy(`revoke-add-${id}`);
      await revokeDomainAddRequest(selectedId, id);
      await loadGroup(selectedId);
      setMessage("Domain request revoked.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not revoke domain request.");
    } finally {
      setActionBusy("");
    }
  }

  async function revokeMyEditRequest(id) {
    if (!window.confirm("Revoke your pending edit request?")) return;
    try {
      setActionBusy(`revoke-edit-${id}`);
      await revokeEditRequest(selectedId, id);
      await loadGroup(selectedId);
      setMessage("Edit request revoked.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Could not revoke edit request.");
    } finally {
      setActionBusy("");
    }
  }

  async function checkPersonalDomain(id) {
    if (checkingIds.has(id)) return;
    setCheckingIds((cur) => new Set(cur).add(id));
    try {
      const response = await checkDomain(id);
      setAllDomains((cur) => cur.map((d) => d.id === id ? { ...d, ...response.data } : d));
      setMessage("Personal domain checked.");
    } catch (e) {
      setMessage(e.response?.data?.message || "Check failed.");
    } finally {
      setCheckingIds((cur) => { const next = new Set(cur); next.delete(id); return next; });
    }
  }

  function toggleTriggerStatus(statusVal) {
    setTriggerStatuses((cur) =>
      cur.includes(statusVal) ? cur.filter((s) => s !== statusVal) : [...cur, statusVal]
    );
  }

  async function saveGroupTimerAndAlerts(e) {
    e.preventDefault();
    if (!selectedId || actionBusy) return;
    try {
      setActionBusy("save-settings");
      const payload = {
        checkIntervalMinutes: timerInput.trim() === "" ? null : Number(timerInput),
        alertsEnabled,
        recipientEmails,
        triggerStatuses,
        frequencyMinutes: Number(frequencyMinutes),
        quietStartTime: quietStartTime.trim(),
        quietEndTime: quietEndTime.trim(),
        muteDurationMinutes: muteDurationMinutes === "keep" ? "keep" : Number(muteDurationMinutes),
      };
      const response = await updateGroupSettings(selectedId, payload);
      setGroup((current) =>
        current
          ? {
              ...current,
              group: response.data.group || current.group,
              alertSettings: response.data.alertSettings || current.alertSettings,
            }
          : current
      );
      setMuteDurationMinutes("keep");
      await loadGroups();
      setMessage(response.data.message || "Group timer and alert settings saved.");
    } catch (err) {
      setMessage(err.response?.data?.message || "Could not save group settings.");
    } finally {
      setActionBusy("");
    }
  }

  async function handleTestAlert() {
    if (!selectedId || actionBusy) return;
    try {
      setActionBusy("test-alert");
      const response = await sendTestGroupAlert(selectedId, recipientEmails);
      setMessage(response.data.message || "Test alert sent.");
    } catch (err) {
      setMessage(err.response?.data?.message || "Could not send test alert.");
    } finally {
      setActionBusy("");
    }
  }


  const groupAdmin = group?.group?.permission === "admin";
  const memberPermission = groupAdmin ? "admin" : (group?.group?.permission || "view");
  const groupedIds = new Set((group?.domains || []).map((d) => Number(d.id)));
  const selectableDomains = useMemo(
    () => allDomains.filter((d) => d.permission === "admin" && !groupedIds.has(Number(d.id))),
    [allDomains, groupedIds]
  );
  const canDirectManageDomains = groupAdmin || memberPermission === "edit_privileged";
  const canEditDomains = canDirectManageDomains || memberPermission === "edit";
  const ownedDomains = useMemo(
    () => allDomains.filter((d) => d.permission === "admin"),
    [allDomains]
  );
  const personalDomains = useMemo(
    () => allDomains.filter((d) => !d.group_id),
    [allDomains]
  );

  if (selectedId && group) {
    const pendingPermReqs = (group.permissionRequests || []).filter((r) => r.status === "pending");
    const pendingAddReqs = (group.domainAddRequests || []).filter((r) => r.status === "pending");
    const pendingEditReqs = (group.editRequests || []).filter((r) => r.status === "pending");
    const totalPendingApprovals = pendingPermReqs.length + pendingAddReqs.length + pendingEditReqs.length;
    const visibleGroupDomains = statusFilter
      ? (group.domains || []).filter((d) => d.status === statusFilter)
      : (group.domains || []);
    const toggleGroupFilter = (status) => setStatusFilter((cur) => (cur === status ? null : status));

    return (
      <div>
    <div className="page-header">
      <div>
        <span className="eyebrow">Shared workspace dashboard</span>
        <h1>{group.group.name}</h1>
        <p>Group ID: <code>{group.group.id}</code> · Owner ID: <code>{group.group.owner_id}</code> · Your permission: <b>{memberPermission}</b></p>
      </div>
      <button className="small back-button" onClick={() => { setSelectedId(null); setGroup(null); setStatusFilter(null); setSearchParams({}); }}>← Back to groups</button>
    </div>

    {message && <div className="message panel">{message}</div>}

    {groupAdmin && totalPendingApprovals > 0 && (
      <section className="panel pending-work" aria-label="Pending owner approvals">
        <div className="section-title">
          <div>
            <h2>Pending approvals ({totalPendingApprovals})</h2>
            <span>Review member requests below to approve or reject them.</span>
          </div>
        </div>
        <div className="request-list">
          {pendingPermReqs.map((r) => (
            <div className="request-row" key={`top-perm-${r.id}`}>
              <div>
                <strong>Permission request · {r.requester_name}</strong>
                <span>{r.requester_email} requested <b>{r.requested_permission}</b>{r.message ? ` — ${r.message}` : ""}</span>
              </div>
              <div className="actions">
                <button className="small" onClick={() => reviewPermission(r.id, "approved")} disabled={actionBusy === `permission-review-${r.id}`}>
                  {actionBusy === `permission-review-${r.id}` ? "Approving…" : "Approve"}
                </button>
                <button className="small danger" onClick={() => reviewPermission(r.id, "rejected")} disabled={actionBusy === `permission-review-${r.id}`}>
                  Reject
                </button>
              </div>
            </div>
          ))}
          {pendingAddReqs.map((r) => (
            <div className="request-row" key={`top-add-${r.id}`}>
              <div>
                <strong>New domain request · {r.requester_name}</strong>
                <span>{r.requester_email} requested <b>{r.url}</b></span>
              </div>
              <div className="actions">
                <button className="small" onClick={() => reviewDomainAdd(r.id, "approved")} disabled={actionBusy === `add-review-${r.id}`}>
                  {actionBusy === `add-review-${r.id}` ? "Approving…" : "Approve"}
                </button>
                <button className="small danger" onClick={() => reviewDomainAdd(r.id, "rejected")} disabled={actionBusy === `add-review-${r.id}`}>
                  Reject
                </button>
              </div>
            </div>
          ))}
          {pendingEditReqs.map((r) => (
            <div className="request-row" key={`top-edit-${r.id}`}>
              <div>
                <strong>Domain edit · {r.requester_name}</strong>
                <span>{r.url || r.old_url} → <b>{r.new_url}</b></span>
              </div>
              <div className="actions">
                <button className="small" onClick={() => reviewEdit(r.id, "approved")} disabled={actionBusy === `edit-review-${r.id}`}>
                  {actionBusy === `edit-review-${r.id}` ? "Approving…" : "Approve"}
                </button>
                <button className="small danger" onClick={() => reviewEdit(r.id, "rejected")} disabled={actionBusy === `edit-review-${r.id}`}>
                  Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>
    )}

    <section className="panel group-summary">
      <div><strong>Group ID</strong><span>{group.group.id}</span></div>
      <div><strong>Group name</strong><span>{group.group.name}</span></div>
      <div><strong>Your permission</strong><span>{memberPermission}</span></div>
      <div><strong>Members</strong><span>{1 + group.members.length}</span></div>
      <div><strong>Domains</strong><span>{group.domains.length}</span></div>
      <div>
        <strong>Check timer</strong>
        <span>
          {group.group.check_interval_minutes
            ? `Every ${group.group.check_interval_minutes} min`
            : `Default (${group.defaultCheckIntervalMinutes ?? 5} min)`}
        </span>
      </div>
      {groupAdmin && <div><strong>Join code</strong><span className="join-code">{group.group.join_code}</span></div>}
    </section>

    {canDirectManageDomains && (
      <section className="panel settings-card">
        <div className="section-title">
          <div>
            <h2>Health Check Timer &amp; Error Notifications</h2>
            <span>Set a custom monitoring interval and optional email alerts for HTTP errors in this group.</span>
          </div>
          {!group.smtpConfigured && (
            <span className="badge redirect">SMTP not configured</span>
          )}
        </div>

        <form onSubmit={saveGroupTimerAndAlerts} className="group-settings-form">
          <div className="settings-block">
            <label className="field">
              <span>Domain health check interval (minutes)</span>
              <div className="interval-form">
                <div className="interval-presets">
                  <button type="button" className={`small ${timerInput === "" ? "" : "outline-dark"}`} onClick={() => setTimerInput("")}>
                    Default ({group.defaultCheckIntervalMinutes ?? 5}m)
                  </button>
                  {[1, 2, 5, 10, 15, 30, 60].map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`small ${Number(timerInput) === m && timerInput !== "" ? "" : "outline-dark"}`}
                      onClick={() => setTimerInput(String(m))}
                    >
                      {m}m
                    </button>
                  ))}
                </div>
                <div className="interval-input-group">
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    placeholder={`${group.defaultCheckIntervalMinutes ?? 5}`}
                    value={timerInput}
                    onChange={(e) => setTimerInput(e.target.value)}
                  />
                  <span className="subtle">min (blank = default)</span>
                </div>
              </div>
            </label>
          </div>

          <div className="settings-divider" />

          <div className="settings-block">
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={alertsEnabled}
                onChange={(e) => setAlertsEnabled(e.target.checked)}
              />
              <span><strong>Enable email error notifications</strong> for this group</span>
            </label>

            <div className={`alert-config-grid ${alertsEnabled ? "" : "dimmed"}`}>
              <label className="field" style={{ gridColumn: "1 / -1" }}>
                <span>Recipient email address(es) (comma-separated for multiple)</span>
                <input
                  value={recipientEmails}
                  onChange={(e) => setRecipientEmails(e.target.value)}
                  placeholder="ops@company.com, oncall@company.com"
                />
              </label>

              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <span>Notify on HTTP status</span>
                <div className="status-checkbox-row">
                  {ALERT_STATUS_OPTIONS.map((opt) => (
                    <label className="status-pill-check" key={opt.value}>
                      <input
                        type="checkbox"
                        checked={triggerStatuses.includes(opt.value)}
                        onChange={() => toggleTriggerStatus(opt.value)}
                      />
                      <span>{opt.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <label className="field">
                <span>Notification frequency / cooldown (minutes)</span>
                <input
                  type="number"
                  min={1}
                  max={10080}
                  value={frequencyMinutes}
                  onChange={(e) => setFrequencyMinutes(e.target.value)}
                />
              </label>

              <label className="field">
                <span>Temporarily disable notifications</span>
                <select value={muteDurationMinutes} onChange={(e) => setMuteDurationMinutes(e.target.value)}>
                  <option value="keep">
                    {group.alertSettings?.muted_until && new Date(group.alertSettings.muted_until) > new Date()
                      ? `Paused until ${new Date(group.alertSettings.muted_until).toLocaleString()}`
                      : "Keep current state (not paused)"}
                  </option>
                  <option value="0">Resume notifications now</option>
                  <option value="60">Pause for 1 hour</option>
                  <option value="240">Pause for 4 hours</option>
                  <option value="720">Pause for 12 hours</option>
                  <option value="1440">Pause for 24 hours</option>
                  <option value="10080">Pause for 7 days</option>
                </select>
              </label>

              <label className="field">
                <span>Daily quiet hours start (optional, 24h IST)</span>
                <input
                  type="time"
                  value={quietStartTime}
                  onChange={(e) => setQuietStartTime(e.target.value)}
                />
              </label>

              <label className="field">
                <span>Daily quiet hours end (optional, 24h IST)</span>
                <input
                  type="time"
                  value={quietEndTime}
                  onChange={(e) => setQuietEndTime(e.target.value)}
                />
              </label>
            </div>
          </div>

          <div className="actions" style={{ marginTop: 6 }}>
            <button type="submit" disabled={Boolean(actionBusy)} aria-busy={actionBusy === "save-settings"}>
              {actionBusy === "save-settings" ? "Saving…" : "Save timer & alert settings"}
            </button>
            <button
              type="button"
              className="outline-dark"
              onClick={handleTestAlert}
              disabled={Boolean(actionBusy) || !recipientEmails.trim()}
              aria-busy={actionBusy === "test-alert"}
            >
              {actionBusy === "test-alert" ? "Sending…" : "Send test email"}
            </button>
          </div>
        </form>

        {(group.alertLogs || []).length > 0 && (
          <div style={{ marginTop: 18 }}>
            <h3 style={{ margin: "0 0 8px", fontSize: 14 }}>Recent alert emails sent</h3>
            <div className="compact-list">
              {group.alertLogs.slice(0, 5).map((log) => (
                <li key={log.id} style={{ listStyle: "none" }}>
                  <span><strong>{log.url || "Domain"}</strong> · {log.status}{log.status_code ? ` (${log.status_code})` : ""} → {log.recipients}</span>
                  <span className="subtle">{new Date(log.sent_at).toLocaleString()}</span>
                </li>
              ))}
            </div>
          </div>
        )}
      </section>
    )}

    <section className="panel group-normal-dashboard">
      <div className="section-title">
        <div><h2>Group dashboard</h2><span>Same monitoring view as your normal dashboard, scoped to this group. Changes sync automatically for all members.</span></div>
        <button className="secondary" onClick={handleCheckAllGroupDomains} disabled={checkingAll || checkingIds.size || !group.domains.length} aria-busy={checkingAll}>
          {checkingAll ? "Checking all…" : "Check all group domains"}
        </button>
      </div>

      {canDirectManageDomains ? (
        <div className="quick-add panel nested-panel">
          <input
            value={groupDomainInput}
            onChange={(e) => setGroupDomainInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && addSingleGroupDomain()}
            placeholder="Add a domain or subdomain to this group"
          />
          <button onClick={addSingleGroupDomain} disabled={groupActionBusy || !groupDomainInput.trim()} aria-busy={groupActionBusy}>
            {groupActionBusy ? "Processing…" : "Add Domain"}
          </button>
          <label className={`button upload-button ${groupActionBusy ? "is-busy" : ""}`}>
            {groupActionBusy ? "Uploading…" : "Upload Excel"}
            <input type="file" accept=".xlsx,.xls" hidden onChange={handleGroupUpload} disabled={groupActionBusy} />
          </label>
          {groupAdmin && selectableDomains.length > 0 && (
            <div className="domain-checklist-box">
              <div className="checklist-header">
                <strong>Include existing personal domains ({selectedDomains.length}/{selectableDomains.length})</strong>
                <div className="actions">
                  <button
                    type="button"
                    className="small outline-dark"
                    onClick={() => setSelectedDomains(selectableDomains.map((d) => Number(d.id)))}
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    className="small outline-dark"
                    onClick={() => setSelectedDomains([])}
                  >
                    Deselect all
                  </button>
                </div>
              </div>
              <div className="checklist-items">
                {selectableDomains.map((d) => {
                  const idNum = Number(d.id);
                  const checked = selectedDomains.includes(idNum);
                  return (
                    <label className="checklist-item" key={d.id}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setSelectedDomains((cur) =>
                            checked ? cur.filter((x) => x !== idNum) : [...cur, idNum]
                          )
                        }
                      />
                      <span>{d.url}</span>
                      <small className="subtle">{d.group_id ? d.group_name : "Not in any group"}</small>
                    </label>
                  );
                })}
              </div>
              <button className="secondary" onClick={addDomains} disabled={groupActionBusy || !selectedDomains.length}>
                {groupActionBusy ? "Adding…" : `Add ${selectedDomains.length} selected domain(s)`}
              </button>
            </div>
          )}
        </div>
      ) : memberPermission === "edit" ? (
        <div className="quick-add panel nested-panel">
          <div className="permission-hint"><strong>Edit permission</strong><span>New domains and changes are submitted to the group owner for approval. Nothing becomes visible in the group until approved.</span></div>
          <div className="quick-add-row">
            <input
              value={groupDomainInput}
              onChange={(e) => setGroupDomainInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && addSingleGroupDomain()}
              placeholder="Add a domain or subdomain — sends approval request"
            />
            <button onClick={addSingleGroupDomain} disabled={groupActionBusy || !groupDomainInput.trim()} aria-busy={groupActionBusy}>
              {groupActionBusy ? "Sending…" : "Request domain"}
            </button>
            <label className={`button upload-button ${groupActionBusy ? "is-busy" : ""}`}>
              {groupActionBusy ? "Uploading…" : "Upload Excel for approval"}
              <input type="file" accept=".xlsx,.xls" hidden onChange={handleGroupUpload} disabled={groupActionBusy} />
            </label>
          </div>
        </div>
      ) : (
        <div className="notice-card">
          <strong>View permission</strong>
          <span>You can monitor and check the group domains. Editing or adding domains is restricted until the owner grants a higher permission.</span>
        </div>
      )}
    </section>

    <section className="stats-grid compact-stats">
      <StatCard title="Total" value={group.stats?.total ?? 0} onClick={() => setStatusFilter(null)} active={statusFilter === null} />
      <StatCard title="OK" value={group.stats?.ok ?? 0} tone="green" onClick={() => toggleGroupFilter("OK")} active={statusFilter === "OK"} />
      <StatCard title="Redirects" value={group.stats?.redirects ?? 0} tone="yellow" onClick={() => toggleGroupFilter("Redirect")} active={statusFilter === "Redirect"} />
      <StatCard title="4xx" value={group.stats?.client_errors ?? 0} tone="orange" onClick={() => toggleGroupFilter("Client Error")} active={statusFilter === "Client Error"} />
      <StatCard title="5xx" value={group.stats?.server_errors ?? 0} tone="red" onClick={() => toggleGroupFilter("Server Error")} active={statusFilter === "Server Error"} />
      <StatCard title="Unreachable" value={group.stats?.unreachable ?? 0} tone="gray" onClick={() => toggleGroupFilter("Unreachable")} active={statusFilter === "Unreachable"} />
      <StatCard title="Avg response" value={`${group.stats?.avg_response_time ?? 0} ms`}/>
    </section>

    <section className="panel">
      <div className="section-title">
        <div>
          <h2>Monitored group domains</h2>
          <span>
            {statusFilter
              ? `Showing ${visibleGroupDomains.length} domain(s) with status "${statusFilter}"`
              : `${group.domains.length} shared domain(s) · Click a status tile above to filter`}
          </span>
        </div>
        {statusFilter && (
          <button className="small outline-dark" onClick={() => setStatusFilter(null)}>Clear filter</button>
        )}
      </div>
      <div className="table-wrap"><table><thead><tr><th>Domain</th><th>Status</th><th>Last checked</th><th>Monitoring</th><th>Actions</th></tr></thead>
        <tbody>
          {visibleGroupDomains.map((d) => {
            const rowChecking = checkingIds.has(Number(d.id));
            return <tr key={d.id}>
              <td>{editingDomainId === d.id ? (
                <input
                  value={editingDomainValue}
                  onChange={(e) => setEditingDomainValue(e.target.value)}
                  autoFocus
                  aria-label={`Edit ${d.url}`}
                />
              ) : (
                <div className="domain-cell">
                  <DomainLink url={d.url}/>
                  {(group.myEditRequests || []).some((r) => Number(r.domain_id) === Number(d.id)) && <span className="pending-chip">Edit pending approval</span>}
                </div>
              )}</td>
              <td><StatusBadge status={d.status} code={d.status_code}/></td>
              <td>{d.last_checked_at ? new Date(d.last_checked_at).toLocaleString() : "Never"}</td>
              <td>{d.enabled ? "Enabled" : "Disabled"}</td>
              <td>
                <div className="actions">
                  <button className="small" onClick={() => checkOneDomain(d.id)} disabled={checkingAll || rowChecking} aria-busy={rowChecking}>
                    {rowChecking ? "Checking…" : "Check now"}
                  </button>
                  {canEditDomains && (editingDomainId === d.id ? (
                    <button className={`small ${actionBusy === `save-edit-${d.id}` ? "is-processing" : ""}`} onClick={() => saveDomainEdit(d.id)} disabled={actionBusy === `save-edit-${d.id}`} aria-busy={actionBusy === `save-edit-${d.id}`}>
                      {actionBusy === `save-edit-${d.id}` ? "Sending…" : "Save"}
                    </button>
                  ) : (
                    <button className="small" onClick={() => { setEditingDomainId(d.id); setEditingDomainValue(d.url); }}>Edit</button>
                  ))}
                  {canDirectManageDomains && (
                    <button className={`small danger ${actionBusy === `delete-domain-${d.id}` ? "is-processing" : ""}`} onClick={() => removeDomain(d.id)} disabled={actionBusy === `delete-domain-${d.id}`} aria-busy={actionBusy === `delete-domain-${d.id}`}>
                      {actionBusy === `delete-domain-${d.id}` ? "Deleting…" : "Delete"}
                    </button>
                  )}
                </div>
              </td>
            </tr>;
          })}
          {!visibleGroupDomains.length && <tr><td colSpan="5" className="empty-cell">{statusFilter ? `No group domains with status "${statusFilter}".` : "No group domains yet. An owner or privileged editor can add them above."}</td></tr>}
        </tbody>
      </table></div>
    </section>

    <section className="panel">
      <div className="section-title"><div><h2>Recent group checks</h2><span>Latest status history for shared domains</span></div></div>
      <div className="history-list">
        {(group.recentHistory || []).slice(0, 20).map((item) => <div className="history-row" key={item.id}>
          <div className="history-domain"><DomainLink url={item.url}/></div>
          <StatusBadge status={item.status} code={item.status_code}/>
          <div>{item.response_time_ms ?? "-"} ms</div>
          <div>{new Date(item.checked_at).toLocaleString()}</div>
        </div>)}
        {!(group.recentHistory || []).length && <p className="empty-state">No group history yet.</p>}
      </div>
    </section>

    {!groupAdmin && <section className="panel permission-card">
      <div><h2>Access to edit</h2><p>Your current group permission is <b>{memberPermission}</b>. View members cannot change domains. Request <b>Edit</b> for owner-approved changes or <b>Privileged Edit</b> for immediate changes.</p></div>
      <div className="permission-request-row">
        <select value={requestedPermission} onChange={(e) => setRequestedPermission(e.target.value)} disabled={memberPermission === "edit_privileged"}>
          <option value="edit">Edit — owner approval</option>
          <option value="edit_privileged">Privileged Edit — immediate changes</option>
        </select>
        <input value={requestMessage} onChange={(e) => setRequestMessage(e.target.value)} placeholder="Optional reason" disabled={memberPermission === "edit_privileged"}/>
        <button onClick={requestPermission} disabled={memberPermission === "edit_privileged" || actionBusy === "permission-request"} aria-busy={actionBusy === "permission-request"}>{actionBusy === "permission-request" ? "Sending…" : "Request permission"}</button>
      </div>
      {memberPermission === "view" && <p className="subtle">You can use all read-only dashboard features now and request edit access here.</p>}
    </section>}

    <section className="panel pending-work">
      <div className="section-title"><div><h2>My requests</h2><span>Permission and domain changes raised by you. You can revoke any pending request before it is reviewed.</span></div></div>
      <div className="request-list">
        {(group.myPermissionRequests || []).map((r) => (
          <div className="request-row" key={`perm-${r.id}`}>
            <div><strong>Permission request</strong><span>{r.requested_permission === "edit_privileged" ? "Privileged Edit" : "Edit"}{r.message ? ` — ${r.message}` : ""}</span></div>
            <div className="actions">
              <RequestStatus status={r.status}/>
              {r.status === "pending" && (
                <button className="small danger" onClick={() => revokeMyPermissionRequest(r.id)} disabled={actionBusy === `revoke-perm-${r.id}`}>
                  {actionBusy === `revoke-perm-${r.id}` ? "Revoking…" : "Revoke"}
                </button>
              )}
            </div>
          </div>
        ))}
        {(group.myEditRequests || []).map((r) => (
          <div className="request-row" key={`edit-${r.id}`}>
            <div><strong>Domain edit</strong><span><DomainLink url={r.old_url}/> → {r.new_url}</span></div>
            <div className="actions">
              <RequestStatus status={r.status}/>
              {r.status === "pending" && (
                <button className="small danger" onClick={() => revokeMyEditRequest(r.id)} disabled={actionBusy === `revoke-edit-${r.id}`}>
                  {actionBusy === `revoke-edit-${r.id}` ? "Revoking…" : "Revoke"}
                </button>
              )}
            </div>
          </div>
        ))}
        {(group.myDomainAddRequests || []).map((r) => (
          <div className="request-row" key={`add-${r.id}`}>
            <div><strong>New domain</strong><span>{r.url}</span></div>
            <div className="actions">
              <RequestStatus status={r.status}/>
              {r.status === "pending" && (
                <button className="small danger" onClick={() => revokeMyDomainAddRequest(r.id)} disabled={actionBusy === `revoke-add-${r.id}`}>
                  {actionBusy === `revoke-add-${r.id}` ? "Revoking…" : "Revoke"}
                </button>
              )}
            </div>
          </div>
        ))}
        {!(group.myPermissionRequests || []).length && !(group.myEditRequests || []).length && !(group.myDomainAddRequests || []).length && <p className="empty-state">No requests yet.</p>}
      </div>
    </section>

    {groupAdmin && <>
      <section className="panel"><h3>Members & permissions</h3>
        <div className="member-add"><input value={email} onChange={(e) => setEmail(e.target.value)} placeholder="Registered user's email"/><select value={permission} onChange={(e) => setPermission(e.target.value)}><option value="view">View only</option><option value="edit">Edit — requires approval</option><option value="edit_privileged">Privileged edit — instant</option></select><button onClick={addMember} disabled={!email.trim() || actionBusy === "add-member"}>{actionBusy === "add-member" ? "Saving…" : "Save member"}</button></div>
        <div className="member-list"><div className="member-row"><div><strong>Group owner</strong><span>Full administrator access</span></div><span>Admin</span></div>{group.members.map((m) => { const draft = permissionDrafts[m.id] ?? m.permission; const changed = draft !== m.permission; return (
          <div className="member-row" key={m.id}>
            <div><strong>{m.name}</strong><span>{m.email}</span></div>
            <div className="actions">
              <select value={draft} onChange={(e) => perm(m.id, e.target.value)}>
                <option value="view">View</option>
                <option value="edit">Edit — approval</option>
                <option value="edit_privileged">Privileged edit</option>
                <option value="admin">Group admin</option>
              </select>
              {changed && <button className="small" onClick={() => saveMemberPermission(m.id)} disabled={actionBusy === `permission-${m.id}`}>{actionBusy === `permission-${m.id}` ? "Saving…" : "Save"}</button>}
              <button className="small danger" onClick={() => removeMember(m.id)} disabled={actionBusy === `remove-${m.id}`}>{actionBusy === `remove-${m.id}` ? "Removing…" : "Remove"}</button>
            </div>
          </div>
        ); })}</div>
      </section>

      <section className="panel"><h3>Permission request activity</h3><div className="request-list">{group.permissionRequests?.length ? group.permissionRequests.map((r) => <div className="request-row" key={r.id}><div><strong>{r.requester_name}</strong><span>{r.requester_email} requested <b>{r.requested_permission}</b>{r.message ? ` — ${r.message}` : ""}</span></div>{r.status === "pending" ? <div className="actions"><button className="small" onClick={() => reviewPermission(r.id, "approved")} disabled={actionBusy === `permission-review-${r.id}`}>{actionBusy === `permission-review-${r.id}` ? "Approving…" : "Approve"}</button><button className="small danger" onClick={() => reviewPermission(r.id, "rejected")} disabled={actionBusy === `permission-review-${r.id}`}>{actionBusy === `permission-review-${r.id}` ? "Processing…" : "Reject"}</button></div> : <RequestStatus status={r.status}/>}</div>) : <p className="empty-state">No permission requests yet.</p>}</div></section>

      <section className="panel"><h3>Domain addition activity</h3><div className="request-list">{group.domainAddRequests?.length ? group.domainAddRequests.map((r) => <div className="request-row" key={r.id}><div><strong>{r.requester_name}</strong><span>{r.requester_email} requested <b>{r.url}</b></span></div>{r.status === "pending" ? <div className="actions"><button className="small" onClick={() => reviewDomainAdd(r.id, "approved")} disabled={actionBusy === `add-review-${r.id}`}>{actionBusy === `add-review-${r.id}` ? "Approving…" : "Approve"}</button><button className="small danger" onClick={() => reviewDomainAdd(r.id, "rejected")} disabled={actionBusy === `add-review-${r.id}`}>{actionBusy === `add-review-${r.id}` ? "Processing…" : "Reject"}</button></div> : <RequestStatus status={r.status}/>}</div>) : <p className="empty-state">No domain addition requests yet.</p>}</div></section>

      <section className="panel"><h3>Domain edit activity</h3><div className="request-list">{group.editRequests.length ? group.editRequests.map((r) => <div className="request-row" key={r.id}><div><strong><DomainLink url={r.url || r.old_url}/></strong><span>{r.requester_name} requested <b>{r.new_url}</b></span></div>{r.status === "pending" ? <div className="actions"><button className="small" onClick={() => reviewEdit(r.id, "approved")} disabled={actionBusy === `edit-review-${r.id}`}>{actionBusy === `edit-review-${r.id}` ? "Approving…" : "Approve"}</button><button className="small danger" onClick={() => reviewEdit(r.id, "rejected")} disabled={actionBusy === `edit-review-${r.id}`}>{actionBusy === `edit-review-${r.id}` ? "Processing…" : "Reject"}</button></div> : <RequestStatus status={r.status}/>}</div>) : <p className="empty-state">No domain edit requests yet.</p>}</div></section>
    </>}
      </div>
    );
  }

  return (
    <div>
    <div className="page-header"><div><span className="eyebrow">Shared workspaces</span><h1>Groups &amp; Personal Domains</h1><p>Switch between your ungrouped personal domains and all groups you have created or joined.</p></div></div>
    {message && <div className="message panel">{message}</div>}

    <section className="two-tile-grid" aria-label="Workspace view switcher">
      <button
        type="button"
        className={`stat-card admin-tile ${overviewTab === "personal" ? "active" : ""}`}
        onClick={() => setOverviewTab("personal")}
      >
        <div className="stat-title">Personal (Not in any group)</div>
        <div className="stat-value">{personalDomains.length}</div>
        <span className="tile-hint">{overviewTab === "personal" ? "Showing personal domains" : "Click to view ungrouped domains →"}</span>
      </button>

      <button
        type="button"
        className={`stat-card admin-tile green ${overviewTab === "groups" ? "active" : ""}`}
        onClick={() => setOverviewTab("groups")}
      >
        <div className="stat-title">Groups (Created &amp; Joined)</div>
        <div className="stat-value">{groups.length}</div>
        <span className="tile-hint">{overviewTab === "groups" ? "Showing all groups" : "Click to view your groups →"}</span>
      </button>
    </section>

    {overviewTab === "personal" && (
      <section className="panel">
        <div className="section-title">
          <div>
            <h2>Personal domains ({personalDomains.length})</h2>
            <span>Domains you haven’t added to any group yet.</span>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Domain</th><th>Status</th><th>Last checked</th><th>Monitoring</th><th>Actions</th></tr></thead>
            <tbody>
              {personalDomains.map((d) => {
                const rowChecking = checkingIds.has(d.id);
                return (
                  <tr key={d.id}>
                    <td><DomainLink url={d.url} /></td>
                    <td><StatusBadge status={d.status} code={d.status_code} /></td>
                    <td>{d.last_checked_at ? new Date(d.last_checked_at).toLocaleString() : "Never"}</td>
                    <td>{d.enabled ? "Enabled" : "Disabled"}</td>
                    <td>
                      <button
                        className={`small ${rowChecking ? "is-processing" : ""}`}
                        onClick={() => checkPersonalDomain(d.id)}
                        disabled={rowChecking}
                        aria-busy={rowChecking}
                      >
                        {rowChecking ? "Checking…" : "Check now"}
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!personalDomains.length && (
                <tr><td colSpan="5" className="empty-cell">All your domains are currently assigned to a group.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    )}

    {overviewTab === "groups" && (
      <section className="panel"><div className="section-title"><h2>Your groups</h2><span>{groups.length} group(s)</span></div>{!groups.length ? <p className="empty-state">No groups yet. Create or join one below.</p> : <div className="group-card-grid">{groups.map((item) => <button key={item.id} className="group-card" onClick={() => { setSearchParams({ open: String(item.id) }); openGroup(item.id); }} disabled={busy}><div className="group-card-head"><strong>{item.name}</strong><span>→</span></div><p>Group ID: {item.id}{item.check_interval_minutes ? ` · Timer: ${item.check_interval_minutes}m` : ""}</p><span>{item.domain_count} domains · {item.member_count} members · {item.permission}</span>{Number(item.pending_count) > 0 && <span className="pending-chip" style={{ marginTop: 8 }}>{item.pending_count} pending request(s)</span>}</button>)}</div>}</section>
    )}

    <div className="group-actions-grid">
      <section className="panel group-create">
        <h2>Create a group</h2>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Group name" />
        <div className="domain-checklist-box">
          <div className="checklist-header">
            <strong>Select domains to include ({selectedDomains.length}/{ownedDomains.length})</strong>
            {ownedDomains.length > 0 && (
              <div className="actions">
                <button
                  type="button"
                  className="small outline-dark"
                  onClick={() => setSelectedDomains(ownedDomains.map((d) => Number(d.id)))}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="small outline-dark"
                  onClick={() => setSelectedDomains([])}
                >
                  Deselect all
                </button>
              </div>
            )}
          </div>
          {ownedDomains.length > 0 ? (
            <div className="checklist-items">
              {ownedDomains.map((d) => {
                const idNum = Number(d.id);
                const checked = selectedDomains.includes(idNum);
                return (
                  <label className="checklist-item" key={d.id}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setSelectedDomains((cur) =>
                          checked ? cur.filter((x) => x !== idNum) : [...cur, idNum]
                        )
                      }
                    />
                    <span>{d.url}</span>
                    <small className="subtle">{d.group_id ? `In: ${d.group_name}` : "Not in any group"}</small>
                  </label>
                );
              })}
            </div>
          ) : (
            <p className="subtle" style={{ margin: 0 }}>You don’t have any personal domains yet — you can add them after creating the group.</p>
          )}
        </div>
        <button onClick={create} disabled={busy || !name.trim()}>Create Group</button>
      </section>
      <section className="panel group-create"><h2>Join a group</h2><p className="subtle">Joining always starts with view permission. You can request elevated access from the group dashboard.</p><input value={joinCode} onChange={(e) => setJoinCode(e.target.value.toUpperCase())} placeholder="DM-XXXXXXXX"/><button onClick={join} disabled={busy || !joinCode.trim()}>Join with view access</button></section>
    </div>

    </div>
  );
}
