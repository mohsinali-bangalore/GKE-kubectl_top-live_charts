import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import {
  POSTGRES_IMAGE,
  POSTGRES_NAME,
  POSTGRES_SECRET,
  DB_NAME,
  DB_USER,
  JDBC_URL,
  DEFAULT_PG_VERSION,
  DEFAULT_PG_STORAGE,
  PG_MAJORS,
  INIT_SQL_PREVIEW,
  checkPgVersion,
  checkPgStorage,
  checkDbPassword,
  postgresManifestList,
  dedicatedDbValuesLines,
} from "./postgres.js";
import { checkRegistryLogin } from "./registry.js";
import { existingKeys, parseValues } from "./values-check.js";

/**
 * Provisioning: namespace + master/join key secrets + JFrog Artifactory (Helm).
 * Uses the same kubeconfig / current context as `kubectl` in server.js.
 */

export const PROVISION_ENABLED = !/^(0|false|no|off)$/i.test(String(process.env.PROVISION_ENABLED ?? "true"));

export const MASTER_KEY_SECRET = process.env.MASTER_KEY_SECRET_NAME || "my-masterkey-secret";
export const JOIN_KEY_SECRET = process.env.JOIN_KEY_SECRET_NAME || "my-joinkey-secret";
/** Keys inside the secrets are fixed by the JFrog chart. */
const MASTER_KEY_FIELD = "master-key";
const JOIN_KEY_FIELD = "join-key";

/** Authenticated image registry (replaces releases-docker.jfrog.io) and the default pull-secret name. */
export const IMAGE_REGISTRY = process.env.JFROG_IMAGE_REGISTRY || "releases-authenticated-docker.jfrog.io";
export const DEFAULT_PULL_SECRET = process.env.IMAGE_PULL_SECRET_NAME || "auth-releases";

const RELEASE_NAME = process.env.ARTIFACTORY_RELEASE_NAME || "artifactory";
/** StatefulSet / Secret created by the Artifactory chart's own PostgreSQL subchart. */
const BUILTIN_PG_NAME = `${RELEASE_NAME}-postgresql`;
const CHART_NAME = "artifactory";
/** Upstream used when you supply a username/password instead of a configured Helm repo. */
const CHART_REPO_URL = process.env.JFROG_CHART_REPO_URL || "https://charts.jfrog.io";
/** Preferred pre-configured Helm repo name (see `helm repo list`). */
const DEFAULT_HELM_REPO = process.env.JFROG_HELM_REPO_NAME || "auth-jfrog";
/** Name of the throw-away repo created in a temp Helm config when using credentials. */
const TEMP_REPO_NAME = "jfrog-provision";
/** Optional: pin the Helm chart version (not the Artifactory app version). Empty = latest. */
const CHART_VERSION = process.env.ARTIFACTORY_CHART_VERSION || "";

const KUBECTL_TIMEOUT_MS = 60_000;
const HELM_TIMEOUT_MS = 6 * 60_000;
const MAX_JOBS = 20;
const PG_READY_TIMEOUT_S = 300;
const MAX_CUSTOM_VALUES_BYTES = 256 * 1024;
const MAX_LOG_LINES = 500;

const VERSION_RE = /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const HEX_KEY_RE = /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{48}|[0-9a-fA-F]{64})$/;
const NS_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const SECRET_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

/** @typedef {{ id: string, label: string, status: "pending"|"running"|"done"|"exists"|"failed", detail: string }} Step */
/** @typedef {{ id: string, namespace: string, version: string, chart: object, tls: { mode: string, secretName?: string }, status: "running"|"succeeded"|"failed", steps: Step[], log: string[], error: string|null, startedAt: number, finishedAt: number|null }} Job */

/** @type {Map<string, Job>} */
const jobs = new Map();

/**
 * Run a command, optionally feeding stdin (used so secret values never appear in argv / `ps`).
 * @returns {Promise<{ code: number|null, out: string, err: string }>}
 */
function exec(cmd, args, { input, timeoutMs = KUBECTL_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => {
      clearTimeout(timer);
      if (e.code === "ENOENT") reject(new Error(`\`${cmd}\` not found on PATH`));
      else reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const o = Buffer.concat(out).toString("utf8");
      let e = Buffer.concat(err).toString("utf8");
      if (timedOut) e = `${e}\n${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`.trim();
      resolve({ code: timedOut ? -1 : code, out: o, err: e });
    });
    if (input != null) child.stdin.write(input);
    child.stdin.end();
  });
}

const msg = (r) => (r.err.trim() || r.out.trim() || `exited ${r.code}`);

/** `kubectl get <args> -o name`: true / false (NotFound) / throws on any other failure. */
async function kubectlExists(args) {
  const r = await exec("kubectl", ["get", ...args, "-o", "name"]);
  if (r.code === 0) return true;
  if (/NotFound/i.test(r.err) || /not found/i.test(r.err)) return false;
  throw new Error(msg(r));
}

/** Repos from `helm repo list` (name + url). Empty list when none are configured. */
async function listHelmRepos() {
  const r = await exec("helm", ["repo", "list", "-o", "json"]);
  if (r.code !== 0) {
    if (/no repositories/i.test(r.err) || /no repositories/i.test(r.out)) return [];
    throw new Error(msg(r));
  }
  try {
    const j = JSON.parse(r.out || "[]");
    return (Array.isArray(j) ? j : []).map((x) => ({ name: String(x.name), url: String(x.url) }));
  } catch {
    return [];
  }
}

/**
 * One `kubectl get` for everything we care about in the namespace (names/kinds/types only — no secret data):
 * Secret + StatefulSet + Service. Returns null when the combined call fails (e.g. RBAC on `list`), so the caller
 * can fall back to individual `get`s.
 * @returns {Promise<Array<{ kind: string, name: string, type: string }>|null>}
 */
async function listNamespaceResources(ns) {
  // Default (table) output is built server-side from object metadata only, which is much cheaper than
  // `-o json|jsonpath|name` — those make the API server ship every Secret's full payload (Helm release secrets are huge).
  const r = await exec("kubectl", ["get", "secrets,statefulsets,services", "-n", ns, "--no-headers"]);
  if (r.code !== 0) return null;
  const kinds = { secret: "Secret", statefulset: "StatefulSet", service: "Service" };
  const out = [];
  for (const line of r.out.split("\n")) {
    const cols = line.trim().split(/\s+/);
    const m = /^([a-z]+)(?:\.[a-z0-9.]+)?\/(.+)$/.exec(cols[0] || "");
    const kind = m && kinds[m[1]];
    if (!kind) continue;
    // Secret table columns: NAME TYPE DATA AGE
    out.push({ kind, name: m[2], type: kind === "Secret" ? cols[1] || "" : "" });
  }
  return out;
}

/**
 * Status of the Helm release, read from Helm's own release Secrets (labels owner=helm,name=<release>,status,version).
 * `helm status` has to download and decode the whole release (≈10s for Artifactory); this is one cheap metadata call.
 * @returns {Promise<{ status: string, chart: null, revision: number }|null>} null when there is no release
 */
async function helmReleaseFromLabels(ns) {
  const r = await exec("kubectl", [
    "get", "secrets", "-n", ns, "-l", `owner=helm,name=${RELEASE_NAME}`, "--no-headers", "--show-labels",
  ]);
  if (r.code !== 0) throw new Error(`helm release lookup: ${msg(r)}`);
  let best = null;
  for (const line of r.out.split("\n")) {
    const labels = line.trim().split(/\s+/).pop() || "";
    const status = /(?:^|,)status=([^,]+)/.exec(labels)?.[1];
    const version = Number(/(?:^|,)version=(\d+)/.exec(labels)?.[1]);
    if (status && Number.isFinite(version) && (!best || version > best.version)) best = { version, status };
  }
  return best ? { status: best.status, chart: null, revision: best.version } : null;
}

/**
 * Gather everything the UI / job needs to know about the target before changing anything.
 *
 * Latency matters here: every kubectl/helm call costs roughly one API round trip (~1s on GKE), and this runs
 * while the user types. So the independent lookups run in parallel and the in-namespace checks are batched into
 * a single `kubectl get`, making the cost ≈ one round trip instead of ten in a row.
 */
async function inspectTarget(ns, pullSecretName = DEFAULT_PULL_SECRET) {
  const info = {
    namespace: ns,
    registry: IMAGE_REGISTRY,
    pullSecretName,
    pullSecretExists: false,
    /** Type of the existing pull secret (expected kubernetes.io/dockerconfigjson). */
    pullSecretType: null,
    /** Whether the existing pull secret has credentials for IMAGE_REGISTRY. */
    pullSecretHasRegistry: null,
    /** Names of docker-registry secrets already in the namespace (suggestions). */
    dockerSecrets: [],
    context: null,
    helmVersion: null,
    namespaceExists: false,
    masterKeySecretExists: false,
    joinKeySecretExists: false,
    release: null,
    /** Pre-existing resources that a dedicated PostgreSQL would collide with / reuse. */
    postgresName: POSTGRES_NAME,
    postgresStatefulSetExists: false,
    postgresServiceExists: false,
    postgresSecretExists: false,
    /** Which database the existing Helm release uses: "dedicated" | "builtin" | null (no release / can't tell). */
    releaseDatabase: null,
    masterKeySecretName: MASTER_KEY_SECRET,
    joinKeySecretName: JOIN_KEY_SECRET,
    releaseName: RELEASE_NAME,
    errors: [],
  };
  const fail = (e) => {
    info.errors.push(String(e?.message || e));
    return null; // keeps Promise.all results well-typed: "no result"
  };

  // Everything below is independent of each other, so fire it all at once.
  // (Querying a namespace that doesn't exist is harmless: the in-namespace calls just come back empty.)
  const tasks = [
    // kube context
    exec("kubectl", ["config", "current-context"]).then((r) => {
      if (r.code === 0) info.context = r.out.trim();
      else info.errors.push(`kubectl context: ${msg(r)}`);
    }),
    // helm available?
    exec("helm", ["version", "--short"]).then((r) => {
      if (r.code === 0) info.helmVersion = r.out.trim();
      else info.errors.push(`helm: ${msg(r)}`);
    }),
    // does the namespace exist?
    kubectlExists(["namespace", ns]).then((exists) => {
      info.namespaceExists = exists;
    }),
    // secrets / statefulsets / services in one call
    listNamespaceResources(ns),
    // pull-secret credentials (only the registry host names are inspected; quietly empty if it doesn't exist)
    exec("kubectl", ["get", "secret", pullSecretName, "-n", ns, "-o", "jsonpath={.data.\\.dockerconfigjson}"]),
    // existing Helm release
    helmReleaseFromLabels(ns),
  ].map((p) => p.catch(fail));

  const [, , , listing, pullData, release] = await Promise.all(tasks);

  if (info.namespaceExists) {
    let res = listing;
    if (!res) {
      // Combined listing not permitted/failed: fall back to individual (still parallel) lookups.
      const [m, j, ps, pgSecret, pgSts, pgSvc, bSts] = await Promise.all([
        kubectlExists(["secret", MASTER_KEY_SECRET, "-n", ns]),
        kubectlExists(["secret", JOIN_KEY_SECRET, "-n", ns]),
        kubectlExists(["secret", pullSecretName, "-n", ns]),
        kubectlExists(["secret", POSTGRES_SECRET, "-n", ns]),
        kubectlExists(["statefulset", POSTGRES_NAME, "-n", ns]),
        kubectlExists(["service", POSTGRES_NAME, "-n", ns]),
        kubectlExists(["statefulset", BUILTIN_PG_NAME, "-n", ns]),
      ]).catch((e) => {
        fail(e);
        return [false, false, false, false, false, false, false];
      });
      res = [
        ...(m ? [{ kind: "Secret", name: MASTER_KEY_SECRET, type: "" }] : []),
        ...(j ? [{ kind: "Secret", name: JOIN_KEY_SECRET, type: "" }] : []),
        ...(ps ? [{ kind: "Secret", name: pullSecretName, type: "" }] : []),
        ...(pgSecret ? [{ kind: "Secret", name: POSTGRES_SECRET, type: "" }] : []),
        ...(pgSts ? [{ kind: "StatefulSet", name: POSTGRES_NAME, type: "" }] : []),
        ...(pgSvc ? [{ kind: "Service", name: POSTGRES_NAME, type: "" }] : []),
        ...(bSts ? [{ kind: "StatefulSet", name: BUILTIN_PG_NAME, type: "" }] : []),
      ];
    }
    const has = (kind, name) => res.find((x) => x.kind === kind && x.name === name);
    info.masterKeySecretExists = Boolean(has("Secret", MASTER_KEY_SECRET));
    info.joinKeySecretExists = Boolean(has("Secret", JOIN_KEY_SECRET));
    info.postgresSecretExists = Boolean(has("Secret", POSTGRES_SECRET));
    info.postgresStatefulSetExists = Boolean(has("StatefulSet", POSTGRES_NAME));
    info.postgresServiceExists = Boolean(has("Service", POSTGRES_NAME));
    const pull = has("Secret", pullSecretName);
    info.pullSecretExists = Boolean(pull);
    info.dockerSecrets = res
      .filter((x) => x.kind === "Secret" && x.type === "kubernetes.io/dockerconfigjson")
      .map((x) => x.name);

    if (pull) {
      info.pullSecretType = pull.type || null;
      info.pullSecretHasRegistry = false;
      if (pullData && pullData.code === 0 && pullData.out.trim()) {
        try {
          const cfg = JSON.parse(Buffer.from(pullData.out.trim(), "base64").toString("utf8"));
          info.pullSecretHasRegistry = Object.keys(cfg?.auths || {}).some((k) => k.includes(IMAGE_REGISTRY));
        } catch {
          /* leave false */
        }
      }
    }

    info.release = release || null;

    // Which database does the existing release use? (decides what a re-provision may do; see POST handler)
    const builtinPg = Boolean(has("StatefulSet", BUILTIN_PG_NAME) || has("Secret", BUILTIN_PG_NAME));
    if (info.release) {
      if (info.postgresStatefulSetExists && !builtinPg) info.releaseDatabase = "dedicated";
      else if (builtinPg && !info.postgresStatefulSetExists) info.releaseDatabase = "builtin";
    }
  }

  return info;
}

function secretManifest(ns, name, field, value) {
  return JSON.stringify({
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name,
      namespace: ns,
      labels: { "app.kubernetes.io/managed-by": "gke-monitoring-ui" },
    },
    type: "Opaque",
    stringData: { [field]: value },
  });
}

/**
 * The chart's nginx has HTTPS on by default and refuses to install without a certificate choice.
 * @param {{ mode: "http"|"selfsigned"|"secret", secretName?: string }} tls
 */
function tlsHelmArgs(tls) {
  if (tls.mode === "http") return ["--set", "nginx.https.enabled=false"];
  if (tls.mode === "secret") return ["--set", `nginx.tlsSecretName=${tls.secretName}`];
  return []; // "selfsigned": nginx.generateSelfSignedCert is part of the base values YAML
}

const TLS_LABELS = {
  http: "HTTP only (HTTPS disabled)",
  selfsigned: "self-signed certificate (dev/test)",
  secret: "existing TLS secret",
};

/** Equivalent of `kubectl create secret docker-registry`, sent on stdin so the password never hits argv. */
function pullSecretManifest(ns, name, username, password) {
  const auth = Buffer.from(`${username}:${password}`).toString("base64");
  const dockerConfig = { auths: { [IMAGE_REGISTRY]: { username, password, auth } } };
  return JSON.stringify({
    apiVersion: "v1",
    kind: "Secret",
    metadata: { name, namespace: ns, labels: { "app.kubernetes.io/managed-by": "gke-monitoring-ui" } },
    type: "kubernetes.io/dockerconfigjson",
    data: { ".dockerconfigjson": Buffer.from(JSON.stringify(dockerConfig)).toString("base64") },
  });
}

/**
 * Base values passed to Helm on stdin (`-f -`) — never on argv. Only contains a credential (the database
 * password) when a dedicated PostgreSQL is selected, and the job log redacts it.
 *  - global: authenticated registry + pull secret
 *  - nginx:  GKE internal load balancer annotations (optional) and, for the self-signed TLS mode, generateSelfSignedCert
 *  - postgresql/database: only for the dedicated database option (built-in = chart defaults)
 */
export function baseValuesYaml(job, dbPassword = "") {
  const lines = [
    "global:",
    "  security:",
    "    allowInsecureImages: true",
    `  imageRegistry: ${JSON.stringify(IMAGE_REGISTRY)}`,
    "  imagePullSecrets:",
    `    - ${JSON.stringify(job.pullSecret.name)}`,
  ];
  const selfSigned = job.tls.mode === "selfsigned";
  if (job.internalLb || selfSigned) {
    lines.push("nginx:");
    if (job.internalLb) {
      lines.push(
        "  service:",
        "    annotations:",
        '      networking.gke.io/load-balancer-type: "Internal"',
        '      networking.gke.io/internal-load-balancer-allow-global-access: "true"'
      );
    }
    if (selfSigned) lines.push("  generateSelfSignedCert: true");
  }
  if (job.database.mode === "dedicated") lines.push(...dedicatedDbValuesLines(dbPassword));
  lines.push("");
  return lines.join("\n");
}

function newJob(ns, version, tls, chart, pullSecret, customValues, internalLb, database) {
  /** @type {Job} */
  const job = {
    id: crypto.randomUUID(),
    namespace: ns,
    version,
    tls,
    chart,
    pullSecret,
    internalLb,
    /** { mode, version?, storage? } — never contains the password. */
    database,
    /** Metadata only — the file's content is never stored on the job. */
    customValues,
    status: "running",
    steps: [
      {
        id: "repo",
        label:
          chart.mode === "repo"
            ? `Chart repository: configured Helm repo "${chart.repoName}"`
            : `Chart repository: ${CHART_REPO_URL} (username ${chart.username})`,
        status: "pending",
        detail: "",
      },
      ...(customValues
        ? [
            {
              id: "values",
              label: `Validate custom values (${customValues.name}, ${customValues.lines} lines)`,
              status: "pending",
              detail: "",
            },
          ]
        : []),
      { id: "namespace", label: `Namespace ${ns}`, status: "pending", detail: "" },
      { id: "master", label: `Secret ${MASTER_KEY_SECRET}`, status: "pending", detail: "" },
      { id: "join", label: `Secret ${JOIN_KEY_SECRET}`, status: "pending", detail: "" },
      { id: "pullsecret", label: `Image pull secret ${pullSecret.name} (${IMAGE_REGISTRY})`, status: "pending", detail: "" },
      ...(database.mode === "dedicated"
        ? [
            {
              id: "postgres",
              label: `Dedicated PostgreSQL ${database.version} (StatefulSet ${POSTGRES_NAME}, ${database.storage}) — database ${DB_NAME}, user ${DB_USER}`,
              status: "pending",
              detail: "",
            },
            { id: "dbready", label: "PostgreSQL ready and artifactory user can log in", status: "pending", detail: "" },
          ]
        : []),
      {
        id: "helm",
        label: `Install Artifactory ${version} (helm release ${RELEASE_NAME}, TLS: ${TLS_LABELS[tls.mode]}${database.mode === "dedicated" ? `, dedicated PostgreSQL ${database.version}` : ", built-in PostgreSQL"}, ${internalLb ? "internal" : "default"} load balancer${customValues ? ", custom values" : ""})`,
        status: "pending",
        detail: "",
      },
    ],
    log: [],
    error: null,
    startedAt: Date.now(),
    finishedAt: null,
  };
  jobs.set(job.id, job);
  while (jobs.size > MAX_JOBS) {
    const oldest = jobs.keys().next().value;
    if (oldest === job.id) break;
    jobs.delete(oldest);
  }
  return job;
}

/**
 * Helm value arguments shared by `helm template` (validation) and `helm upgrade --install`.
 * Precedence (lowest → highest): chart defaults < global registry values (stdin) < your values file < --set flags.
 */
function helmValueArgs(job, valuesFile) {
  return [
    "-f",
    "-",
    ...(valuesFile ? ["-f", valuesFile] : []),
    "--set",
    `artifactory.masterKeySecretName=${MASTER_KEY_SECRET}`,
    "--set",
    `artifactory.joinKeySecretName=${JOIN_KEY_SECRET}`,
    "--set-string",
    `artifactory.image.tag=${job.version}`,
    // JFrog publishes nginx-artifactory-pro with the same tags; keep it aligned with Artifactory.
    "--set-string",
    `nginx.image.tag=${job.version}`,
    ...tlsHelmArgs(job.tls),
    ...(CHART_VERSION ? ["--version", CHART_VERSION] : []),
  ];
}

async function runJob(
  job,
  target,
  { masterKey, joinKey, chartPassword, registryUsername, registryPassword, customValues, dbPassword, registryNote = "", dbNote = "" }
) {
  const secrets = [masterKey, joinKey, chartPassword, registryPassword, dbPassword].filter(Boolean);
  const clean = (s) => {
    let t = String(s);
    for (const v of secrets) t = t.split(v).join("********");
    return t;
  };
  const log = (line) => {
    for (const l of clean(line).split("\n")) {
      if (l.trim() === "") continue;
      job.log.push(l);
    }
    if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
  };
  const step = (id, status, detail = "") => {
    const s = job.steps.find((x) => x.id === id);
    if (s) {
      s.status = status;
      s.detail = detail;
    }
  };
  const ns = job.namespace;

  /** Create a secret from stdin JSON; treat "AlreadyExists" as success (race with another actor). */
  async function ensureSecret(stepId, name, field, value, existsAlready) {
    step(stepId, "running");
    if (existsAlready) {
      log(`Secret ${name} already exists in ${ns}; leaving it unchanged.`);
      step(stepId, "exists", "already exists — not modified");
      return;
    }
    log(`$ kubectl create -f - (Secret ${name} in ${ns})`);
    const r = await exec("kubectl", ["create", "-f", "-"], { input: secretManifest(ns, name, field, value) });
    if (r.code === 0) {
      log(r.out.trim());
      step(stepId, "done", "created");
    } else if (/AlreadyExists/i.test(r.err)) {
      log(`Secret ${name} already exists; leaving it unchanged.`);
      step(stepId, "exists", "already exists — not modified");
    } else {
      throw new Error(msg(r));
    }
  }

  let current = "repo";
  /** @type {string|null} */
  let tmpDir = null;
  try {
    // 0. Chart repository access — verified first so nothing is created if auth/network is wrong.
    step("repo", "running");
    let helmEnv = process.env;
    let chartRef;
    // Private scratch dir (0700): holds the custom values file and/or an isolated Helm config. Removed in `finally`.
    if (job.chart.mode === "credentials" || customValues) {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "monitoring-ui-helm-"));
    }
    if (job.chart.mode === "repo") {
      chartRef = `${job.chart.repoName}/${CHART_NAME}`;
      log(`$ helm repo update ${job.chart.repoName}`);
      const r = await exec("helm", ["repo", "update", job.chart.repoName], { timeoutMs: HELM_TIMEOUT_MS });
      if (r.code !== 0) throw new Error(`helm repo update failed: ${msg(r)}`);
    } else {
      // Isolated Helm config so credentials never touch the user's repositories.yaml (deleted in `finally`).
      helmEnv = {
        ...process.env,
        HELM_REPOSITORY_CONFIG: path.join(tmpDir, "repositories.yaml"),
        HELM_REPOSITORY_CACHE: path.join(tmpDir, "repository"),
        HELM_CACHE_HOME: path.join(tmpDir, "cache"),
      };
      chartRef = `${TEMP_REPO_NAME}/${CHART_NAME}`;
      log(`$ helm repo add ${TEMP_REPO_NAME} ${CHART_REPO_URL} --username ${job.chart.username} --password-stdin`);
      const r = await exec(
        "helm",
        ["repo", "add", TEMP_REPO_NAME, CHART_REPO_URL, "--username", job.chart.username, "--password-stdin", "--pass-credentials-all"],
        { input: `${chartPassword}\n`, env: helmEnv, timeoutMs: HELM_TIMEOUT_MS }
      );
      if (r.code !== 0) throw new Error(`helm repo add failed (check username/password): ${msg(r)}`);
      log(r.out.trim());
    }
    const versionArgs = CHART_VERSION ? ["--version", CHART_VERSION] : [];
    log(`$ helm show chart ${chartRef}${CHART_VERSION ? ` --version ${CHART_VERSION}` : ""}`);
    const shown = await exec("helm", ["show", "chart", chartRef, ...versionArgs], { env: helmEnv, timeoutMs: HELM_TIMEOUT_MS });
    if (shown.code !== 0) throw new Error(`Cannot fetch chart ${chartRef}: ${msg(shown)}`);
    const chartVer = /^version:\s*(\S+)/m.exec(shown.out)?.[1];
    log(`Chart ${CHART_NAME}${chartVer ? ` ${chartVer}` : ""} is accessible.`);
    step("repo", "done", chartVer ? `chart ${chartVer} accessible` : "chart accessible");

    // 0b. Optional custom values.yaml — render the chart locally so a bad file fails before anything is created.
    let valuesFile = null;
    const psName = job.pullSecret.name;
    if (customValues) {
      current = "values";
      step("values", "running");
      valuesFile = path.join(tmpDir, "custom-values.yaml");
      await fs.writeFile(valuesFile, customValues, { mode: 0o600 });
      log(`Using custom values file "${job.customValues.name}" (${job.customValues.lines} lines, ${job.customValues.bytes} bytes; content not logged).`);
      const tplArgs = ["template", RELEASE_NAME, chartRef, "--namespace", ns, ...helmValueArgs(job, valuesFile)];
      log(`$ helm template ${RELEASE_NAME} ${chartRef} -n ${ns} -f - -f <custom values> …`);
      const t = await exec("helm", tplArgs, { timeoutMs: HELM_TIMEOUT_MS, env: helmEnv, input: baseValuesYaml(job, dbPassword) });
      if (t.code !== 0) throw new Error(`Custom values are not valid for this chart: ${msg(t)}`);
      step("values", "done", "renders OK with the chart");
    }

    // 1. namespace
    current = "namespace";
    step("namespace", "running");
    if (target.namespaceExists) {
      log(`Namespace ${ns} already exists.`);
      step("namespace", "exists", "already exists");
    } else {
      log(`$ kubectl create namespace ${ns}`);
      const r = await exec("kubectl", ["create", "namespace", ns]);
      if (r.code === 0) {
        log(r.out.trim());
        step("namespace", "done", "created");
      } else if (/AlreadyExists/i.test(r.err)) {
        step("namespace", "exists", "already exists");
      } else {
        throw new Error(msg(r));
      }
    }

    // 2. master key secret, 3. join key secret
    current = "master";
    await ensureSecret("master", MASTER_KEY_SECRET, MASTER_KEY_FIELD, masterKey, target.masterKeySecretExists);
    current = "join";
    await ensureSecret("join", JOIN_KEY_SECRET, JOIN_KEY_FIELD, joinKey, target.joinKeySecretExists);

    // 4. image pull secret for the authenticated registry
    current = "pullsecret";
    step("pullsecret", "running");
    if (registryNote) log(registryNote);
    if (target.pullSecretExists) {
      log(`Image pull secret ${psName} already exists in ${ns}; using it unchanged.`);
      if (target.pullSecretType && target.pullSecretType !== "kubernetes.io/dockerconfigjson") {
        log(`WARNING: ${psName} has type ${target.pullSecretType}, expected kubernetes.io/dockerconfigjson.`);
      } else if (target.pullSecretHasRegistry === false) {
        log(`WARNING: ${psName} has no credentials for ${IMAGE_REGISTRY}; image pulls may fail.`);
      }
      step("pullsecret", "exists", "already exists — not modified");
    } else {
      log(`$ kubectl create -f - (docker-registry Secret ${psName} for ${IMAGE_REGISTRY} in ${ns})`);
      const r = await exec("kubectl", ["create", "-f", "-"], {
        input: pullSecretManifest(ns, psName, registryUsername, registryPassword),
      });
      if (r.code === 0) {
        log(r.out.trim());
        step("pullsecret", "done", "created");
      } else if (/AlreadyExists/i.test(r.err)) {
        step("pullsecret", "exists", "already exists — not modified");
      } else {
        throw new Error(msg(r));
      }
    }

    // 5. Dedicated PostgreSQL (created and verified BEFORE Artifactory is installed)
    if (job.database.mode === "dedicated") {
      if (dbNote) log(dbNote);
      if (target.release && target.releaseDatabase !== "dedicated") {
        log(
          "WARNING: a Helm release named " +
            RELEASE_NAME +
            " already exists in this namespace. Switching it to a different database does NOT migrate existing data."
        );
      }
      current = "postgres";
      step("postgres", "running");
      if (target.postgresStatefulSetExists) {
        log(`StatefulSet ${POSTGRES_NAME} already exists in ${ns}; reusing it unchanged.`);
        step("postgres", "exists", "already exists — not modified");
      } else {
        const superuserPassword = crypto.randomBytes(24).toString("hex");
        secrets.push(superuserPassword);
        log(
          `$ kubectl create -f - (Secret ${POSTGRES_SECRET}, Service ${POSTGRES_NAME}, StatefulSet ${POSTGRES_NAME}: ${POSTGRES_IMAGE}:${job.database.version}, ${job.database.storage})`
        );
        log(`Init SQL (runs once on the empty data directory):\n${INIT_SQL_PREVIEW}`);
        const r = await exec("kubectl", ["create", "-f", "-"], {
          input: postgresManifestList(ns, {
            version: job.database.version,
            storage: job.database.storage,
            password: dbPassword,
            superuserPassword,
          }),
        });
        if (r.code !== 0) throw new Error(msg(r));
        log(r.out.trim());
        step("postgres", "done", "created");
      }

      current = "dbready";
      step("dbready", "running");
      log(`$ kubectl rollout status statefulset/${POSTGRES_NAME} -n ${ns} --timeout=${PG_READY_TIMEOUT_S}s`);
      const w = await exec(
        "kubectl",
        ["rollout", "status", `statefulset/${POSTGRES_NAME}`, "-n", ns, `--timeout=${PG_READY_TIMEOUT_S}s`],
        { timeoutMs: (PG_READY_TIMEOUT_S + 30) * 1000 }
      );
      if (w.code !== 0) {
        const pods = await exec("kubectl", ["get", "pods", "-n", ns, "-l", `app=${POSTGRES_NAME}`, "-o", "wide"]);
        log(pods.out.trim() || pods.err.trim());
        throw new Error(
          `PostgreSQL did not become ready: ${msg(w)} (check the pod events / PVC for ${POSTGRES_NAME}-0 in ${ns})`
        );
      }
      log(w.out.trim());

      // Prove the Artifactory login works (also catches a wrong password when an existing server is reused).
      // The password is sent on stdin, not in the command line.
      log(`Checking login: psql -U ${DB_USER} -d ${DB_NAME} on ${POSTGRES_NAME}-0`);
      let lastErr = "";
      let ok = false;
      for (let i = 0; i < 10 && !ok; i++) {
        const v = await exec(
          "kubectl",
          [
            "exec",
            "-i",
            `${POSTGRES_NAME}-0`,
            "-n",
            ns,
            "--",
            "sh",
            "-c",
            // The official image trusts 127.0.0.1 without a password, so connect via the pod IP to really test the login.
            'IFS= read -r PGPASSWORD; export PGPASSWORD; H=$(hostname -i | cut -d" " -f1); psql -h "$H" -U ' +
              DB_USER +
              " -d " +
              DB_NAME +
              ' -tAc "select 1"',
          ],
          { input: `${dbPassword}\n` }
        );
        if (v.code === 0 && v.out.trim() === "1") ok = true;
        else {
          lastErr = msg(v);
          await new Promise((r) => setTimeout(r, 3000));
        }
      }
      if (!ok) {
        throw new Error(
          `Cannot log in to database ${DB_NAME} as ${DB_USER}: ${lastErr}. ` +
            `If PostgreSQL already existed, the password you entered must match the existing ${DB_USER} user's password.`
        );
      }
      log(`Login OK — Artifactory will use ${JDBC_URL}`);
      step("dbready", "done", `${DB_USER}@${DB_NAME} reachable`);
    }

    // 6. Artifactory via Helm
    current = "helm";
    step("helm", "running");
    const args = ["upgrade", "--install", RELEASE_NAME, chartRef, "--namespace", ns, ...helmValueArgs(job, valuesFile)];
    const valuesYaml = baseValuesYaml(job, dbPassword);
    log(
      `$ helm ${args.join(" ").replace(valuesFile || "\u0000", "<custom values>")}   # first -f (stdin):\n${valuesYaml}`
    );
    const r = await exec("helm", args, { timeoutMs: HELM_TIMEOUT_MS, env: helmEnv, input: valuesYaml });
    if (r.code !== 0) throw new Error(msg(r));
    log(r.out.trim());
    step(
      "helm",
      "done",
      target.release ? "release upgraded — pods are rolling out" : "release installed — pods are starting (this can take several minutes)"
    );

    job.status = "succeeded";
  } catch (e) {
    const m = clean(String(e.message || e));
    log(`ERROR: ${m}`);
    step(current, "failed", m.split("\n")[0].slice(0, 300));
    job.error = m;
    job.status = "failed";
  } finally {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    job.finishedAt = Date.now();
  }
}

/** Reject cross-origin browser requests (the API has no auth; this blocks drive-by POSTs). */
function sameOriginOnly(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).host;
    } catch {
      /* invalid */
    }
    if (host !== req.get("host")) {
      return res.status(403).json({ error: "Cross-origin request rejected" });
    }
  }
  next();
}

function checkNamespace(ns) {
  if (typeof ns !== "string" || ns.length > 63 || !NS_RE.test(ns)) {
    return "Invalid namespace (lowercase letters, digits and '-', max 63 chars)";
  }
  if (ns.startsWith("kube-")) return "Provisioning into kube-* namespaces is not allowed";
  return null;
}

/**
 * Read the credentials stored for IMAGE_REGISTRY in an existing pull secret (server-side only — never sent to the client).
 * @returns {Promise<{ username: string, password: string }|null>}
 */
async function readPullSecretCreds(ns, name) {
  const r = await exec("kubectl", ["get", "secret", name, "-n", ns, "-o", "jsonpath={.data.\\.dockerconfigjson}"]);
  if (r.code !== 0 || !r.out.trim()) return null;
  try {
    const cfg = JSON.parse(Buffer.from(r.out.trim(), "base64").toString("utf8"));
    const entry = Object.entries(cfg?.auths || {}).find(([host]) => host.includes(IMAGE_REGISTRY))?.[1];
    if (!entry) return null;
    if (entry.username && entry.password) return { username: entry.username, password: entry.password };
    if (entry.auth) {
      const decoded = Buffer.from(entry.auth, "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i > 0) return { username: decoded.slice(0, i), password: decoded.slice(i + 1) };
    }
  } catch {
    /* unreadable secret: nothing to verify */
  }
  return null;
}

/**
 * Password of the `artifactory` DB user of an existing dedicated PostgreSQL, taken from the init SQL we stored in
 * Secret postgresql-credentials (`CREATE USER artifactory WITH PASSWORD '...'`). Server-side only.
 * @returns {Promise<string|null>}
 */
async function readDedicatedDbPassword(ns) {
  const r = await exec("kubectl", ["get", "secret", POSTGRES_SECRET, "-n", ns, "-o", "jsonpath={.data.init-artifactory\\.sql}"]);
  if (r.code !== 0 || !r.out.trim()) return null;
  try {
    const sql = Buffer.from(r.out.trim(), "base64").toString("utf8");
    const m = /CREATE USER \S+ WITH PASSWORD '((?:[^']|'')*)'\s*;/.exec(sql);
    return m ? m[1].replace(/''/g, "'") : null;
  } catch {
    return null;
  }
}

/**
 * Key paths in the custom values file that are already set in the deployed release's values.
 * Reads the release's user-supplied values with `helm get values --revision N` (single revision = one Secret read;
 * without --revision Helm loads the whole release history, which is ~10x slower for Artifactory).
 * Only key paths leave this function, never values.
 * @returns {Promise<string[]>}
 */
async function customKeysAlreadyDeployed(ns, revision, customValuesText) {
  const custom = parseValues(customValuesText); // throws on invalid YAML (message contains no values)
  const args = ["get", "values", RELEASE_NAME, "-n", ns, "-o", "json"];
  if (revision) args.push("--revision", String(revision));
  const r = await exec("helm", args, { timeoutMs: HELM_TIMEOUT_MS });
  if (r.code !== 0) throw new Error(`could not read the values of the deployed release: ${msg(r)}`);
  let deployed;
  try {
    deployed = JSON.parse(r.out);
  } catch {
    throw new Error("could not parse the values of the deployed release");
  }
  return existingKeys(custom, deployed);
}

export function registerProvisionRoutes(app) {
  app.get("/api/provision/config", async (_req, res) => {
    const errors = [];
    let context = null;
    let helmVersion = null;
    try {
      const r = await exec("kubectl", ["config", "current-context"]);
      if (r.code === 0) context = r.out.trim();
      else errors.push(`kubectl context: ${msg(r)}`);
    } catch (e) {
      errors.push(String(e.message || e));
    }
    try {
      const r = await exec("helm", ["version", "--short"]);
      if (r.code === 0) helmVersion = r.out.trim();
      else errors.push(`helm: ${msg(r)}`);
    } catch (e) {
      errors.push(String(e.message || e));
    }
    let helmRepos = [];
    try {
      helmRepos = await listHelmRepos();
    } catch (e) {
      errors.push(`helm repo list: ${String(e.message || e)}`);
    }
    const jfrogRepo = helmRepos.find((r) => r.name === DEFAULT_HELM_REPO) || helmRepos.find((r) => /jfrog/i.test(r.url));
    res.json({
      context,
      helmVersion,
      errors,
      helmRepos,
      defaultHelmRepo: jfrogRepo?.name ?? null,
      enabled: PROVISION_ENABLED,
      masterKeySecretName: MASTER_KEY_SECRET,
      joinKeySecretName: JOIN_KEY_SECRET,
      imageRegistry: IMAGE_REGISTRY,
      postgres: {
        majors: PG_MAJORS,
        defaultVersion: DEFAULT_PG_VERSION,
        defaultStorage: DEFAULT_PG_STORAGE,
        image: POSTGRES_IMAGE,
        serviceName: POSTGRES_NAME,
        database: DB_NAME,
        user: DB_USER,
        jdbcUrl: JDBC_URL,
        initSqlPreview: INIT_SQL_PREVIEW,
      },
      defaultPullSecretName: DEFAULT_PULL_SECRET,
      releaseName: RELEASE_NAME,
      chartRepoUrl: CHART_REPO_URL,
      chartVersion: CHART_VERSION || null,
    });
  });

  app.get("/api/provision/artifactory/preflight", async (req, res) => {
    const ns = String(req.query.namespace || "");
    const bad = checkNamespace(ns);
    if (bad) return res.status(400).json({ error: bad });
    const pullSecret = String(req.query.pullSecret || DEFAULT_PULL_SECRET);
    if (!(pullSecret.length <= 253 && SECRET_NAME_RE.test(pullSecret))) {
      return res.status(400).json({ error: "Invalid pull secret name" });
    }
    try {
      res.json(await inspectTarget(ns, pullSecret));
    } catch (e) {
      res.status(500).json({ error: String(e.message || e) });
    }
  });

  app.post("/api/provision/artifactory", sameOriginOnly, async (req, res) => {
    if (!PROVISION_ENABLED) {
      return res.status(403).json({ error: "Provisioning is disabled (PROVISION_ENABLED=false)" });
    }
    const ns = String(req.body?.namespace ?? "").trim();
    const version = String(req.body?.version ?? "").trim();
    const masterKey = String(req.body?.masterKey ?? "").trim();
    const joinKey = String(req.body?.joinKey ?? "").trim();

    const bad = checkNamespace(ns);
    if (bad) return res.status(400).json({ error: bad });
    if (!VERSION_RE.test(version) || version.length > 40) {
      return res.status(400).json({ error: "Invalid Artifactory version (expected e.g. 7.98.9)" });
    }

    const tlsMode = String(req.body?.tlsMode ?? "selfsigned");
    if (!["http", "selfsigned", "secret"].includes(tlsMode)) {
      return res.status(400).json({ error: "Invalid tlsMode (http | selfsigned | secret)" });
    }
    const tlsSecretName = String(req.body?.tlsSecretName ?? "").trim();
    if (tlsMode === "secret" && !(tlsSecretName.length <= 253 && SECRET_NAME_RE.test(tlsSecretName))) {
      return res.status(400).json({ error: "Invalid TLS secret name" });
    }
    const tls = tlsMode === "secret" ? { mode: tlsMode, secretName: tlsSecretName } : { mode: tlsMode };

    // Chart source: a Helm repo already configured on this machine, or a username/password for the upstream.
    const chartSource = String(req.body?.chartSource ?? "repo");
    let chart;
    let chartPassword = "";
    if (chartSource === "repo") {
      const repoName = String(req.body?.helmRepo ?? "").trim();
      if (!REPO_NAME_RE.test(repoName)) return res.status(400).json({ error: "Invalid Helm repo name" });
      let repos;
      try {
        repos = await listHelmRepos();
      } catch (e) {
        return res.status(500).json({ error: String(e.message || e) });
      }
      if (!repos.some((r) => r.name === repoName)) {
        return res.status(400).json({ error: `Helm repo "${repoName}" is not configured (see \`helm repo list\`)` });
      }
      chart = { mode: "repo", repoName };
    } else if (chartSource === "credentials") {
      const username = String(req.body?.chartUsername ?? "").trim();
      chartPassword = String(req.body?.chartPassword ?? "");
      if (!username || username.length > 256 || /[\r\n]/.test(username)) {
        return res.status(400).json({ error: "Chart repository username is required" });
      }
      if (!chartPassword || chartPassword.length > 4096 || /[\r\n]/.test(chartPassword)) {
        return res.status(400).json({ error: "Chart repository password/token is required" });
      }
      chart = { mode: "credentials", username };
    } else {
      return res.status(400).json({ error: "Invalid chartSource (repo | credentials)" });
    }

    const pullSecretName = String(req.body?.pullSecretName ?? DEFAULT_PULL_SECRET).trim();
    if (!(pullSecretName.length <= 253 && SECRET_NAME_RE.test(pullSecretName))) {
      return res.status(400).json({ error: "Invalid image pull secret name" });
    }
    // Optional custom values.yaml (merged on top of the registry values, below the dialog's own --set options).
    let customValues = "";
    let customValuesMeta = null;
    if (req.body?.customValues != null && String(req.body.customValues).trim() !== "") {
      customValues = String(req.body.customValues);
      if (Buffer.byteLength(customValues, "utf8") > MAX_CUSTOM_VALUES_BYTES) {
        return res.status(400).json({ error: `Custom values file is too large (max ${MAX_CUSTOM_VALUES_BYTES / 1024} KB)` });
      }
      if (customValues.includes("\u0000")) {
        return res.status(400).json({ error: "Custom values file contains invalid characters" });
      }
      if (!customValues.endsWith("\n")) customValues += "\n";
      const rawName = String(req.body?.customValuesName ?? "values.yaml").replace(/[^\w.\- ]/g, "_").slice(0, 80);
      customValuesMeta = {
        name: rawName || "values.yaml",
        lines: customValues.split("\n").length - 1,
        bytes: Buffer.byteLength(customValues, "utf8"),
      };
    }
    // Database: the chart's built-in PostgreSQL (default) or a dedicated PostgreSQL deployed first.
    const dbMode = String(req.body?.dbMode ?? "builtin");
    if (!["builtin", "dedicated"].includes(dbMode)) {
      return res.status(400).json({ error: "Invalid dbMode (builtin | dedicated)" });
    }
    let database = { mode: dbMode };
    let dbPassword = "";
    if (dbMode === "dedicated") {
      const dbVersion = String(req.body?.dbVersion ?? DEFAULT_PG_VERSION).trim();
      const dbStorage = String(req.body?.dbStorage ?? DEFAULT_PG_STORAGE).trim();
      dbPassword = String(req.body?.dbPassword ?? "");
      // A blank password is allowed when a dedicated PostgreSQL already exists (the stored one is reused; see below).
      const dbErr = checkPgVersion(dbVersion) || checkPgStorage(dbStorage) || (dbPassword ? checkDbPassword(dbPassword) : null);
      if (dbErr) return res.status(400).json({ error: dbErr });
      database = { mode: dbMode, version: dbVersion, storage: dbStorage };
    }

    // GKE internal load balancer for nginx (default on).
    const internalLb = req.body?.internalLb !== false;
    const registryUsername = String(req.body?.registryUsername ?? "").trim();
    const registryPassword = String(req.body?.registryPassword ?? "");

    for (const j of jobs.values()) {
      if (j.status === "running" && j.namespace === ns) {
        return res.status(409).json({ error: `A provisioning job for namespace ${ns} is already running`, id: j.id });
      }
    }

    let target;
    try {
      target = await inspectTarget(ns, pullSecretName);
    } catch (e) {
      return res.status(500).json({ error: String(e.message || e) });
    }
    if (!target.context) return res.status(500).json({ error: target.errors.join("; ") || "kubectl context unavailable" });
    if (!target.helmVersion) return res.status(500).json({ error: target.errors.join("; ") || "helm unavailable" });
    if (target.errors.length) return res.status(500).json({ error: target.errors.join("; ") });

    if (
      database.mode === "dedicated" &&
      !target.postgresStatefulSetExists &&
      (target.postgresServiceExists || target.postgresSecretExists)
    ) {
      return res.status(409).json({
        error:
          `Namespace ${ns} already has a Service "${POSTGRES_NAME}" or Secret "${POSTGRES_SECRET}" but no StatefulSet "${POSTGRES_NAME}". ` +
          "Remove or rename them first, or choose the built-in database.",
      });
    }

    // Re-provisioning a release that uses a dedicated PostgreSQL with "built-in" would enable the chart's PostgreSQL
    // subchart on an upgrade, which Helm refuses ("PASSWORDS ERROR: You must provide your current passwords").
    if (database.mode === "builtin" && target.releaseDatabase === "dedicated") {
      return res.status(409).json({
        error:
          `The Helm release in ${ns} uses a dedicated PostgreSQL ("${POSTGRES_NAME}"). Select "Dedicated PostgreSQL" ` +
          "when re-provisioning it — switching it to the chart's built-in database is not supported (Helm would fail).",
      });
    }

    let dbNote = "";
    if (database.mode === "dedicated" && !dbPassword) {
      if (target.postgresStatefulSetExists && target.postgresSecretExists) {
        dbPassword = (await readDedicatedDbPassword(ns)) || "";
        if (dbPassword) dbNote = `Reusing the ${DB_USER} database password stored in Secret ${POSTGRES_SECRET}.`;
      }
      if (!dbPassword) {
        return res.status(400).json({
          error: target.postgresStatefulSetExists
            ? `Enter the password of the existing "${DB_USER}" database user (it could not be read from Secret ${POSTGRES_SECRET}).`
            : "Database password must be 8–128 characters",
        });
      }
    }

    // Custom values may only ADD keys to an existing release: refuse keys the deployed release already sets.
    if (customValues && target.release) {
      let clashes;
      try {
        clashes = await customKeysAlreadyDeployed(ns, target.release.revision, customValues);
      } catch (e) {
        return res.status(400).json({ error: `Custom values check failed: ${String(e.message || e)}` });
      }
      if (clashes.length) {
        const shown = clashes.slice(0, 15).join(", ");
        const more = clashes.length > 15 ? ` … and ${clashes.length - 15} more` : "";
        return res.status(409).json({
          error:
            `Custom values already exist in the deployed Helm release "${RELEASE_NAME}" in ${ns}: ${shown}${more}. ` +
            "Remove them from the file — only keys that are not already set can be added.",
        });
      }
    }

    if (!target.masterKeySecretExists && !HEX_KEY_RE.test(masterKey)) {
      return res.status(400).json({
        error: `Master key required (${MASTER_KEY_SECRET} does not exist): hex string of 32, 48 or 64 characters`,
      });
    }
    if (!target.joinKeySecretExists && !HEX_KEY_RE.test(joinKey)) {
      return res.status(400).json({
        error: `Join key required (${JOIN_KEY_SECRET} does not exist): hex string of 32, 48 or 64 characters`,
      });
    }

    if (!target.pullSecretExists) {
      const okUser = registryUsername && registryUsername.length <= 256 && !/[\r\n]/.test(registryUsername);
      const okPass = registryPassword && registryPassword.length <= 4096 && !/[\r\n]/.test(registryPassword);
      if (!okUser || !okPass) {
        return res.status(400).json({
          error: `Image pull secret ${pullSecretName} does not exist in ${ns}: registry username and password are required to create it`,
        });
      }
    }

    // Verify the registry credentials BEFORE changing anything — a bad login only shows up much later as ImagePullBackOff.
    let registryNote = "";
    {
      let creds = null;
      let what;
      if (!target.pullSecretExists) {
        creds = { username: registryUsername, password: registryPassword };
        what = "The registry credentials you entered";
      } else if (target.pullSecretHasRegistry) {
        creds = await readPullSecretCreds(ns, pullSecretName);
        what = `The credentials in the existing pull secret ${pullSecretName}`;
      }
      if (creds) {
        const chk = await checkRegistryLogin(creds.username, creds.password, { host: IMAGE_REGISTRY });
        if (chk.result === "invalid" || chk.result === "forbidden") {
          return res.status(400).json({
            error:
              `${what} do not work: ${chk.message}.` +
              (target.pullSecretExists
                ? ` Delete the secret (kubectl delete secret ${pullSecretName} -n ${ns}) or pick another secret name so it can be recreated with valid credentials.`
                : ""),
          });
        }
        if (chk.result === "unreachable") {
          registryNote = `WARNING: registry login not verified — ${chk.message}. Continuing.`;
        }
      }
    }

    if (tls.mode === "secret") {
      // Must exist in the namespace (or be created by this job's namespace step — it can't be), so check up front.
      let found = false;
      try {
        found = target.namespaceExists && (await kubectlExists(["secret", tls.secretName, "-n", ns]));
      } catch (e) {
        return res.status(500).json({ error: String(e.message || e) });
      }
      if (!found) {
        return res.status(400).json({
          error: `TLS secret "${tls.secretName}" does not exist in namespace ${ns}. Create it first (kubernetes.io/tls) or pick another TLS option.`,
        });
      }
    }

    const job = newJob(ns, version, tls, chart, { name: pullSecretName }, customValuesMeta, internalLb, database);
    // Fire and forget; the client polls /api/provision/jobs/:id.
    runJob(job, target, {
      masterKey: target.masterKeySecretExists ? "" : masterKey,
      joinKey: target.joinKeySecretExists ? "" : joinKey,
      chartPassword,
      registryUsername: target.pullSecretExists ? "" : registryUsername,
      registryPassword: target.pullSecretExists ? "" : registryPassword,
      customValues,
      dbPassword,
      registryNote,
      dbNote,
    }).catch((e) => {
      job.status = "failed";
      job.error = String(e.message || e);
      job.finishedAt = Date.now();
    });
    res.status(202).json({ id: job.id, context: target.context });
  });

  // Lets the dialog test registry credentials before provisioning (credentials are only forwarded to the registry).
  app.post("/api/provision/registry-check", sameOriginOnly, async (req, res) => {
    if (!PROVISION_ENABLED) return res.status(403).json({ error: "Provisioning is disabled" });
    const username = String(req.body?.username ?? "").trim();
    const password = String(req.body?.password ?? "");
    if (!username || !password || username.length > 256 || password.length > 4096 || /[\r\n]/.test(username + password)) {
      return res.status(400).json({ error: "Enter the registry username and password / identity token" });
    }
    res.json(await checkRegistryLogin(username, password, { host: IMAGE_REGISTRY }));
  });

  app.get("/api/provision/jobs/:id", (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Unknown job" });
    res.json(job);
  });
}
