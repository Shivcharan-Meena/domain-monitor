const axios = require("axios");
const dns = require("dns").promises;
const net = require("net");
const http = require("http");
const https = require("https");
const { query } = require("./db");

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

const MAX_REDIRECTS = 5;
const CHECK_CONCURRENCY = Math.min(Math.max(Number(process.env.CHECK_CONCURRENCY || 8), 1), 20);
const ALLOW_PRIVATE_TARGETS = process.env.ALLOW_PRIVATE_TARGETS === "true";
const URL_CACHE_TTL_MS = Math.max(0, Number(process.env.URL_CACHE_TTL_MS || 20000));
const urlResultCache = new Map();

function isPrivateIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIp(address) {
  const ip = String(address || "").trim().toLowerCase();
  if (!ip) return true;
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    if (ip === "::" || ip === "::1") return true;
    // IPv4-mapped IPv6 e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1
    if (ip.startsWith("::ffff:")) {
      const tail = ip.slice(7);
      if (net.isIP(tail) === 4) return isPrivateIpv4(tail);
      const hexParts = tail.split(":");
      if (hexParts.length === 2) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        if (Number.isFinite(hi) && Number.isFinite(lo)) {
          const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
          return isPrivateIpv4(ipv4);
        }
      }
      return true;
    }
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // Unique local fc00::/7
    if (/^fe[89ab]/.test(ip)) return true; // Link-local fe80::/10
    if (ip.startsWith("ff")) return true; // Multicast ff00::/8
    return false;
  }
  return true;
}

function isBlockedHostname(hostname) {
  const host = String(hostname || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    host === "metadata"
  ) {
    return true;
  }
  return false;
}

function normalizeUrl(value) {
  let raw = String(value ?? "").trim();
  if (!raw || raw.length > 2048) return null;

  // Reject explicit non-http(s) schemes like javascript:, file:, ftp:, data:, etc.
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) {
    return null;
  }

  if (!/^https?:\/\//i.test(raw)) {
    raw = `https://${raw}`;
  }

  try {
    const parsed = new URL(raw);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    if (!parsed.hostname) return null;
    // Disallow embedded credentials (user:pass@host)
    if (parsed.username || parsed.password) return null;
    // Allow only standard HTTP/HTTPS ports unless empty
    if (parsed.port && !["80", "443"].includes(parsed.port)) return null;

    parsed.protocol = parsed.protocol.toLowerCase();
    parsed.hostname = parsed.hostname.toLowerCase();
    parsed.hash = "";

    if (!ALLOW_PRIVATE_TARGETS) {
      if (isBlockedHostname(parsed.hostname)) return null;
      const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
      if (net.isIP(bareHost) && isPrivateIp(bareHost)) return null;
    }

    // Treat a bare domain and a trailing slash as the same value.
    if (parsed.pathname === "/") parsed.pathname = "";
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

async function assertSafeTarget(url) {
  if (ALLOW_PRIVATE_TARGETS) return;
  const parsed = new URL(url);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("Blocked URL protocol");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (isBlockedHostname(hostname)) {
    throw new Error("Target host is not allowed");
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) throw new Error("Private or internal IP addresses are blocked");
    return;
  }
  const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!addresses.length) {
    throw new Error("ENOTFOUND");
  }
  for (const record of addresses) {
    if (isPrivateIp(record.address)) {
      throw new Error("Target resolves to a private or internal IP address");
    }
  }
}

function categorize(code) {
  if (code >= 200 && code < 300) return "OK";
  if (code >= 300 && code < 400) return "Redirect";
  if (code >= 400 && code < 500) return "Client Error";
  if (code >= 500 && code < 600) return "Server Error";
  return "Unknown";
}

async function singleRequest(url, timeout, method = "get", extraHeaders = {}) {
  return axios({
    method,
    url,
    timeout,
    maxRedirects: 0, // Validate redirects manually to prevent redirect-based SSRF
    validateStatus: () => true,
    httpAgent,
    httpsAgent,
    maxContentLength: 2 * 1024 * 1024,
    maxBodyLength: 0,
    headers: {
      "User-Agent": process.env.MONITOR_USER_AGENT ||
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "gzip, deflate, br",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "none",
      "Sec-Fetch-User": "?1",
      "Upgrade-Insecure-Requests": "1",
      ...extraHeaders,
    },
  });
}

async function requestWithSafeRedirects(startUrl, timeout, method = "head") {
  let currentUrl = startUrl;
  let lastResponse = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertSafeTarget(currentUrl);
    const response = await singleRequest(currentUrl, timeout, method);
    lastResponse = response;

    if (response.status >= 300 && response.status < 400 && response.headers?.location) {
      let nextUrl;
      try {
        nextUrl = new URL(response.headers.location, currentUrl).toString();
      } catch {
        break;
      }
      const normalizedNext = normalizeUrl(nextUrl);
      if (!normalizedNext) {
        throw new Error("Blocked redirect target");
      }
      currentUrl = normalizedNext;
      continue;
    }

    return response;
  }

  return lastResponse;
}

const HEAD_FALLBACK_CODES = new Set([0, 400, 401, 403, 404, 405, 406, 409, 415, 429, 501, 503]);

async function checkUrl(url, { bypassCache = false } = {}) {
  const timeout = Number(process.env.REQUEST_TIMEOUT_MS || 10000);
  const started = Date.now();

  try {
    const safeUrl = normalizeUrl(url);
    if (!safeUrl) {
      throw new Error("Invalid or disallowed URL");
    }

    if (!bypassCache && URL_CACHE_TTL_MS > 0) {
      const cached = urlResultCache.get(safeUrl);
      if (cached && Date.now() - cached.storedAt < URL_CACHE_TTL_MS) {
        return { ...cached.result, cached: true };
      }
    }

    // Try HEAD first; many CDNs/WAFs reject HEAD with 400/403/404/405/406/429,
    // so fall back to a browser-like GET before accepting any non-2xx/3xx result.
    let response = await requestWithSafeRedirects(safeUrl, Math.min(timeout, 5000), "head");
    if (HEAD_FALLBACK_CODES.has(response.status)) {
      const getResponse = await requestWithSafeRedirects(safeUrl, timeout, "get");
      // Prefer GET response if it succeeded or gave a more accurate status
      if (getResponse && (getResponse.status < 400 || response.status === 405 || response.status === 501 || response.status === 403 || response.status === 400)) {
        response = getResponse;
      }
    }

    const result = {
      url: safeUrl,
      status: categorize(response.status),
      statusCode: response.status,
      responseTimeMs: Date.now() - started,
      errorMessage: response.status === 403
        ? "Remote website rejected the monitoring request (HTTP 403). The site is reachable, but automated access is blocked."
        : null,
      checkedAt: new Date().toISOString(),
    };

    if (URL_CACHE_TTL_MS > 0 && response.status < 500) {
      urlResultCache.set(safeUrl, { storedAt: Date.now(), result });
      if (urlResultCache.size > 1000) {
        const oldestKey = urlResultCache.keys().next().value;
        urlResultCache.delete(oldestKey);
      }
    }

    return result;
  } catch (error) {
    return {
      url,
      status: "Unreachable",
      statusCode: null,
      responseTimeMs: Date.now() - started,
      errorMessage: error.code || error.message,
      checkedAt: new Date().toISOString(),
    };
  }
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function run() {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => run());
  await Promise.all(workers);
  return results;
}

let onDomainCheckedHook = null;

function setOnDomainChecked(handler) {
  onDomainCheckedHook = typeof handler === "function" ? handler : null;
}

async function checkDomain(domainId) {
  const result = await query("SELECT id, url FROM domains WHERE id = $1", [domainId]);
  if (!result.rows.length) throw new Error("Domain not found");

  const domain = result.rows[0];
  const check = await checkUrl(domain.url, { bypassCache: true });

  // Update the current status and append history in one DB round trip.
  const saved = await query(
    `WITH updated AS (
       UPDATE domains
       SET status = $1,
           status_code = $2,
           response_time_ms = $3,
           error_message = $4,
           last_checked_at = NOW(),
           updated_at = NOW()
       WHERE id = $5
       RETURNING *
     ), history AS (
       INSERT INTO status_history
         (domain_id, status, status_code, response_time_ms, error_message)
       SELECT id, status, status_code, response_time_ms, error_message
       FROM updated
       RETURNING id
     )
     SELECT * FROM updated`,
    [check.status, check.statusCode, check.responseTimeMs, check.errorMessage, domainId]
  );

  if (!saved.rows.length) throw new Error("Could not save domain check");
  const updatedRow = saved.rows[0];
  if (onDomainCheckedHook) {
    Promise.resolve(onDomainCheckedHook(updatedRow)).catch((err) => {
      console.error("Post-check alert hook failed:", err.message);
    });
  }
  return updatedRow;
}

async function checkDomainIds(ids) {
  const rows = await mapWithConcurrency(ids, CHECK_CONCURRENCY, async (id) => {
    try {
      return await checkDomain(id);
    } catch (error) {
      console.error(`Check failed for domain ${id}:`, error.message);
      return null;
    }
  });
  return rows.filter(Boolean);
}

async function checkAllDomains() {
  const result = await query("SELECT id FROM domains WHERE enabled = TRUE ORDER BY id");
  return checkDomainIds(result.rows.map((row) => row.id));
}

async function checkDueDomains(defaultIntervalMinutes = 5) {
  const fallback = Math.max(1, Number(defaultIntervalMinutes) || 5);
  const result = await query(
    `SELECT d.id
     FROM domains d
     LEFT JOIN groups g ON g.id = d.group_id
     WHERE d.enabled = TRUE
       AND (
         d.last_checked_at IS NULL
         OR d.last_checked_at <= NOW() - (GREATEST(1, COALESCE(g.check_interval_minutes, $1)) * INTERVAL '1 minute')
       )
     ORDER BY d.id`,
    [fallback]
  );
  if (!result.rows.length) return [];
  return checkDomainIds(result.rows.map((row) => row.id));
}

module.exports = {
  normalizeUrl,
  checkUrl,
  checkDomain,
  checkDomainIds,
  checkAllDomains,
  checkDueDomains,
  setOnDomainChecked,
  mapWithConcurrency,
};
