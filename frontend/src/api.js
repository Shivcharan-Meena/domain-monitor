import axios from "axios";

const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || "/api",
  withCredentials: true,
  headers: {
    "X-Requested-With": "DomainMonitor",
  },
});

const SESSION_HINT_KEY = "dm_session_active";

// Access token lives strictly in memory — never in localStorage — to minimize XSS exposure.
let inMemoryAccessToken = null;
let tokenMeta = null; // { expiresAt, sessionId, jti, accessExpiresIn, refreshTokenDays }
let refreshPromise = null;
let authListeners = new Set();

function notifyListeners(event) {
  for (const listener of authListeners) {
    try {
      listener(event);
    } catch {
      // Ignore subscriber errors
    }
  }
}

export function subscribeAuth(listener) {
  authListeners.add(listener);
  return () => authListeners.delete(listener);
}

export function setSessionFromAuth(data) {
  const token = data?.accessToken || data?.token || null;
  inMemoryAccessToken = token;
  if (token) {
    const expiresInSec = Number(data?.expiresIn || 900);
    tokenMeta = {
      expiresAt: Date.now() + expiresInSec * 1000,
      expiresIn: expiresInSec,
      sessionId: data?.sessionId || null,
      jti: data?.jti || null,
      accessExpiresIn: data?.accessExpiresIn || "15m",
      refreshTokenDays: data?.refreshTokenDays || 7,
      lastRotatedAt: Date.now(),
    };
    try {
      localStorage.setItem(SESSION_HINT_KEY, "1");
      // Purge any legacy static JWT stored by older versions of the app.
      localStorage.removeItem("domain_monitor_token");
    } catch {
      // Ignore storage errors
    }
    notifyListeners({ type: "token_updated", meta: tokenMeta, user: data?.user || null });
  } else {
    clearClientSession();
  }
}

export function clearClientSession() {
  inMemoryAccessToken = null;
  tokenMeta = null;
  try {
    localStorage.removeItem(SESSION_HINT_KEY);
    localStorage.removeItem("domain_monitor_token");
  } catch {
    // Ignore storage errors
  }
  notifyListeners({ type: "logged_out" });
}

export function hasSessionHint() {
  try {
    return localStorage.getItem(SESSION_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function getAccessTokenMeta() {
  return tokenMeta;
}

export function safeHref(url) {
  const raw = String(url || "").trim();
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // Invalid URL
  }
  return "#";
}

// Single-flight refresh: concurrent 401s share a single POST /auth/refresh call
// so rotating refresh tokens never trigger false reuse-detection alarms.
export function refreshSession() {
  if (!refreshPromise) {
    refreshPromise = api
      .post("/auth/refresh", {}, { _skipAuthRetry: true })
      .then((response) => {
        setSessionFromAuth(response.data);
        return response;
      })
      .catch((error) => {
        clearClientSession();
        throw error;
      })
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

api.interceptors.request.use((config) => {
  config.headers = config.headers || {};
  config.headers["X-Requested-With"] = "DomainMonitor";
  if (inMemoryAccessToken && !config._skipAuthHeader) {
    config.headers.Authorization = `Bearer ${inMemoryAccessToken}`;
  }
  return config;
});

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const originalRequest = error.config;
    const status = error.response?.status;
    const code = error.response?.data?.code;
    const url = String(originalRequest?.url || "");

    const isAuthEndpoint =
      url.includes("/auth/login") ||
      url.includes("/auth/register") ||
      url.includes("/auth/refresh") ||
      url.includes("/auth/logout") ||
      url.includes("/auth/forgot-password") ||
      url.includes("/auth/reset-password");

    if (
      status === 401 &&
      !originalRequest?._skipAuthRetry &&
      !originalRequest?._retry &&
      !isAuthEndpoint &&
      (code === "TOKEN_EXPIRED" || code === "AUTH_REQUIRED" || !code)
    ) {
      originalRequest._retry = true;
      try {
        await refreshSession();
        if (inMemoryAccessToken) {
          originalRequest.headers = originalRequest.headers || {};
          originalRequest.headers.Authorization = `Bearer ${inMemoryAccessToken}`;
        }
        return api(originalRequest);
      } catch (refreshError) {
        return Promise.reject(refreshError);
      }
    }

    if (status === 401 && (code === "SESSION_REVOKED" || code === "TOKEN_REUSE_DETECTED")) {
      clearClientSession();
    }

    return Promise.reject(error);
  }
);

export const register = (data) => api.post("/auth/register", data);
export const login = (data) => api.post("/auth/login", data);
export const logoutSession = () =>
  api.post("/auth/logout", {}, { _skipAuthRetry: true }).finally(() => clearClientSession());
export const logoutAllSessions = (password) =>
  api.post("/auth/logout-all", { password }).then((res) => {
    clearClientSession();
    return res;
  });
export const getSessions = () => api.get("/auth/sessions");
export const revokeSession = (sessionId, password) =>
  api.delete(`/auth/sessions/${encodeURIComponent(sessionId)}`, { data: { password } });
export const getMe = () => api.get("/auth/me");
export const forgotPassword = (email) => api.post("/auth/forgot-password", { email });
export const resetPassword = (token, password) => api.post("/auth/reset-password", { token, password });

export const guestCheck = (domains) => api.post("/guest/check", { domains });
export const guestUploadExcel = (file) => {
  const form = new FormData();
  form.append("file", file);
  return api.post("/guest/upload", form);
};

export const getDashboard = () => api.get("/dashboard");
export const getDomains = () => api.get("/domains");
export const getRecentHistory = () => api.get("/history/recent");
export const getHistory = (id) => api.get(`/domains/${id}/history`);
export const addDomain = (domain) => api.post("/domains", { domain });
export const updateDomain = (id, data) => api.put(`/domains/${id}`, data);
export const toggleDomain = (id) => api.patch(`/domains/${id}/toggle`);
export const deleteDomain = (id, options = {}) => api.delete(`/domains/${id}`, { data: options });
export const deleteAllDomains = () => api.delete("/domains");
export const checkDomain = (id) => api.post(`/domains/${id}/check`);
export const checkAllDomains = () => api.post("/domains/check-all");
export const checkAllGroupDomains = (groupId) => api.post(`/groups/${groupId}/check-all`);
export const uploadExcel = (file) => {
  const form = new FormData();
  form.append("file", file);
  return api.post("/domains/upload", form);
};

export const getGroups = () => api.get("/groups");
export const getGroup = (id) => api.get(`/groups/${id}`);
export const createGroup = (data) => api.post("/groups", data);
export const joinGroup = (joinCode) => api.post("/groups/join", { joinCode });
export const addGroupMember = (id, data) => api.post(`/groups/${id}/members`, data);
export const updateGroupMember = (groupId, userId, data) => api.patch(`/groups/${groupId}/members/${userId}`, data);
export const removeGroupMember = (groupId, userId) => api.delete(`/groups/${groupId}/members/${userId}`);
export const addDomainsToGroup = (groupId, domainIds) => api.post(`/groups/${groupId}/domains`, { domainIds });
export const addDomainToGroup = (groupId, domain) => api.post(`/groups/${groupId}/domain`, { domain });
export const uploadGroupExcel = (groupId, file) => {
  const form = new FormData();
  form.append("file", file);
  return api.post(`/groups/${groupId}/upload`, form);
};
export const removeDomainFromGroup = (groupId, domainId) => api.delete(`/groups/${groupId}/domains/${domainId}`);
export const reviewEditRequest = (groupId, requestId, decision) => api.post(`/groups/${groupId}/edit-requests/${requestId}`, { decision });
export const revokeEditRequest = (groupId, requestId) => api.delete(`/groups/${groupId}/edit-requests/${requestId}`);
export const reviewDomainAddRequest = (groupId, requestId, decision) => api.post(`/groups/${groupId}/domain-add-requests/${requestId}`, { decision });
export const revokeDomainAddRequest = (groupId, requestId) => api.delete(`/groups/${groupId}/domain-add-requests/${requestId}`);
export const requestGroupPermission = (groupId, permission, message = "") => api.post(`/groups/${groupId}/permission-requests`, { permission, message });
export const reviewGroupPermissionRequest = (groupId, requestId, decision) => api.post(`/groups/${groupId}/permission-requests/${requestId}`, { decision });
export const revokeGroupPermissionRequest = (groupId, requestId) => api.delete(`/groups/${groupId}/permission-requests/${requestId}`);
export const updateGroupSettings = (groupId, data) => api.put(`/groups/${groupId}/settings`, data);
export const sendTestGroupAlert = (groupId, recipientEmails) => api.post(`/groups/${groupId}/alerts/test`, { recipientEmails });

export const getDashboards = () => api.get("/dashboards");
export const createDashboard = (data) => api.post("/dashboards", data);
export const getDashboardById = (id) => api.get(`/dashboards/${id}`);
export const deleteDashboard = (id) => api.delete(`/dashboards/${id}`);

export const getAdminStats = () => api.get("/admin/stats");
export const getAdminUsers = () => api.get("/admin/users");
export const revokeAdminUserSessions = (userId) => api.post(`/admin/users/${userId}/revoke-sessions`);
export const assignGroupAdmin = (userId, groupId) => api.post("/admin/group-admins", { userId, groupId });
export const getAdminGroupAdmins = () => api.get("/admin/group-admins");
export const revokeGroupAdmin = (userId, groupId) => api.delete("/admin/group-admins", { data: { userId, groupId } });
export const deleteAdminUser = (id) => api.delete(`/admin/users/${id}`);
export const getAdminGroups = () => api.get("/admin/groups");
export const getAdminGroupDetail = (id) => api.get(`/admin/groups/${id}`);
export const deleteAdminGroup = (id) => api.delete(`/admin/groups/${id}`);
export const getAdminSettings = () => api.get("/admin/settings");
export const updateAdminSettings = (checkIntervalMinutes) => api.put("/admin/settings", { checkIntervalMinutes });
export const getAdminDomains = () => api.get("/admin/domains");
export const getAdminContacts = () => api.get("/admin/contacts");
export const sendContactMessage = (data) => api.post("/contact", data);
export const deleteAdminDomain = (id) => api.delete(`/admin/domains/${id}`);

export default api;
