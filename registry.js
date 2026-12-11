// Verify image-registry credentials the same way the kubelet will use them: the Docker registry token flow
// (GET /v2/ -> 401 + `WWW-Authenticate: Bearer realm=...,service=...` -> GET realm with Basic auth).
// A 401 here is exactly what shows up in `kubectl describe pod` as
//   "failed to authorize: failed to fetch oauth token: ... 401"
// Passwords are only ever sent to the registry; they never appear in returned messages.

const TIMEOUT_MS = Number(process.env.REGISTRY_CHECK_TIMEOUT_MS) || 10_000;
/** Any repository the account is expected to pull from; only used to request a pull-scoped token. */
const PROBE_REPO = process.env.REGISTRY_PROBE_REPO || "jfrog/echo-mini";

const basic = (u, p) => "Basic " + Buffer.from(`${u}:${p}`, "utf8").toString("base64");

/** Parse `Bearer realm="…",service="…"` (also tolerates Basic). */
function parseChallenge(header) {
  if (!header) return null;
  const scheme = /^\s*(\w+)/.exec(header)?.[1]?.toLowerCase();
  const params = {};
  for (const m of header.matchAll(/(\w+)="([^"]*)"/g)) params[m[1].toLowerCase()] = m[2];
  return { scheme, params };
}

async function get(url, headers = {}) {
  return fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
}

/**
 * @param {string} username
 * @param {string} password
 * @param {{ baseUrl?: string, host?: string }} [opts]  baseUrl overrides https://<host> (tests)
 * @returns {Promise<{ result: "ok"|"invalid"|"forbidden"|"unreachable"|"unknown", message: string }>}
 *   ok          credentials accepted
 *   invalid     registry answered 401 — wrong username/password/token
 *   forbidden   registry answered 403 — account is not allowed to pull
 *   unreachable could not complete the check (network/DNS/timeout/unexpected response) — not a verdict
 *   unknown     registry does not require auth, so nothing to verify
 */
export async function checkRegistryLogin(username, password, opts = {}) {
  const host = opts.host || "releases-authenticated-docker.jfrog.io";
  const base = (opts.baseUrl || `https://${host}`).replace(/\/+$/, "");
  try {
    // 1. Ask the registry how to authenticate.
    const ping = await get(`${base}/v2/`);
    if (ping.status === 200) {
      return { result: "unknown", message: `${host} does not require authentication; credentials not verified` };
    }
    const ch = parseChallenge(ping.headers.get("www-authenticate"));
    if (ping.status !== 401 || !ch) {
      return { result: "unreachable", message: `${host}/v2/ answered ${ping.status} without an auth challenge` };
    }

    // 2. Authenticate exactly as the kubelet/containerd does.
    let res;
    if (ch.scheme === "basic") {
      res = await get(`${base}/v2/`, { Authorization: basic(username, password) });
    } else if (ch.scheme === "bearer" && ch.params.realm) {
      const realm = new URL(ch.params.realm);
      if (realm.protocol !== "https:" && !opts.baseUrl) {
        return { result: "unreachable", message: `registry returned a non-HTTPS token endpoint (${realm.protocol})` };
      }
      if (ch.params.service) realm.searchParams.set("service", ch.params.service);
      realm.searchParams.set("scope", `repository:${PROBE_REPO}:pull`);
      res = await get(realm.toString(), { Authorization: basic(username, password) });
    } else {
      return { result: "unreachable", message: `unsupported auth scheme "${ch.scheme}"` };
    }

    if (res.status === 200) return { result: "ok", message: `${host} accepted the credentials` };
    if (res.status === 401) {
      return {
        result: "invalid",
        message: `${host} rejected the credentials (401 Unauthorized) — check the username and password / identity token`,
      };
    }
    if (res.status === 403) {
      return {
        result: "forbidden",
        message: `${host} denied access (403 Forbidden) — the account is not allowed to pull from this registry`,
      };
    }
    return { result: "unreachable", message: `${host} answered ${res.status} to the login check` };
  } catch (e) {
    const why = e?.name === "TimeoutError" ? `timed out after ${TIMEOUT_MS / 1000}s` : e?.cause?.code || e?.message || String(e);
    return { result: "unreachable", message: `could not reach ${host} to verify credentials (${why})` };
  }
}
