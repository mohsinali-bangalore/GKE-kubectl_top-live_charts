/**
 * "Provision Artifactory" dialog: namespace + master/join key secrets + Helm install.
 * Talks to /api/provision/*; on success dispatches `provision:done` ({ detail: { namespace } }).
 */

const NS_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[.-][0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const SECRET_NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const PG_VERSION_RE = /^(13|14|15|16|17)(\.\d{1,2})?$/;
const PG_STORAGE_RE = /^[1-9]\d{0,4}Gi$/;
const HEX_KEY_RE = /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{48}|[0-9a-fA-F]{64})$/;

const $ = (id) => document.getElementById(id);

const els = {
  openBtn: $("provision-open-btn"),
  backdrop: $("modal-provision-backdrop"),
  context: $("provision-context"),
  form: $("provision-form"),
  ns: $("provision-namespace"),
  nsList: $("provision-ns-list"),
  nsStatus: $("provision-ns-status"),
  version: $("provision-version"),
  masterKey: $("provision-master-key"),
  masterGen: $("provision-master-gen"),
  masterName: $("provision-master-name"),
  masterStatus: $("provision-master-status"),
  joinKey: $("provision-join-key"),
  joinGen: $("provision-join-gen"),
  joinName: $("provision-join-name"),
  joinStatus: $("provision-join-status"),
  showKeys: $("provision-show-keys"),
  dbMode: $("provision-db-mode"),
  dbHint: $("provision-db-hint"),
  dbGroup: $("provision-db-dedicated"),
  dbVersion: $("provision-db-version"),
  dbVersionList: $("provision-db-version-list"),
  dbImage: $("provision-db-image"),
  dbStorage: $("provision-db-storage"),
  dbPassword: $("provision-db-password"),
  dbGen: $("provision-db-gen"),
  dbStatus: $("provision-db-status"),
  dbSql: $("provision-db-sql"),
  internalLb: $("provision-internal-lb"),
  valuesDetails: $("provision-values-details"),
  valuesFile: $("provision-values-file"),
  valuesText: $("provision-values-text"),
  valuesClear: $("provision-values-clear"),
  valuesBadge: $("provision-values-badge"),
  valuesError: $("provision-values-error"),
  pullSecret: $("provision-pull-secret"),
  pullList: $("provision-pull-list"),
  pullStatus: $("provision-pull-status"),
  registry: $("provision-registry"),
  regCredGroup: $("provision-reg-cred-group"),
  regSameWrap: $("provision-reg-same-wrap"),
  regSame: $("provision-reg-same"),
  regUserGroup: $("provision-reg-user-group"),
  regPassGroup: $("provision-reg-pass-group"),
  regUser: $("provision-reg-user"),
  regPass: $("provision-reg-pass"),
  regTest: $("provision-reg-test"),
  regTestStatus: $("provision-reg-test-status"),
  chartSource: $("provision-chart-source"),
  chartHint: $("provision-chart-hint"),
  repoGroup: $("provision-repo-group"),
  helmRepo: $("provision-helm-repo"),
  credGroup: $("provision-cred-group"),
  chartUser: $("provision-chart-user"),
  chartPass: $("provision-chart-pass"),
  tlsMode: $("provision-tls-mode"),
  tlsSecretGroup: $("provision-tls-secret-group"),
  tlsSecret: $("provision-tls-secret"),
  releaseStatus: $("provision-release-status"),
  submit: $("provision-submit-btn"),
  steps: $("provision-steps"),
  log: $("provision-log"),
  error: $("provision-error"),
  closeBtn: $("provision-close-btn"),
  closeX: $("provision-close-x"),
};

/** Latest preflight result for the namespace currently typed (null = unknown / loading / invalid). */
let target = null;
let preflightTimer = null;
let preflightSeq = 0;
/** Aborts the in-flight preflight request when a newer one starts (or the form becomes invalid). */
let preflightAbort = null;
let pollTimer = null;
let running = false;

function setText(el, text, cls) {
  el.textContent = text;
  el.classList.remove("ok-text", "warn-text", "err-text");
  if (cls) el.classList.add(cls);
}

function randomHex(bytes = 32) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function showError(text) {
  els.error.textContent = text || "";
  els.error.hidden = !text;
}

function keyNeeded(which) {
  return Boolean(target) && !(which === "master" ? target.masterKeySecretExists : target.joinKeySecretExists);
}

/** Enable/disable inputs and the Provision button based on form + preflight state. */
function syncForm() {
  const nsOk = NS_RE.test(els.ns.value) && els.ns.value.length <= 63 && !els.ns.value.startsWith("kube-");
  const versionOk = VERSION_RE.test(els.version.value.trim());

  const needMaster = keyNeeded("master");
  const needJoin = keyNeeded("join");
  els.masterKey.disabled = running || !target || !needMaster;
  els.masterGen.disabled = els.masterKey.disabled;
  els.joinKey.disabled = running || !target || !needJoin;
  els.joinGen.disabled = els.joinKey.disabled;

  const masterOk = !needMaster || HEX_KEY_RE.test(els.masterKey.value.trim());
  const joinOk = !needJoin || HEX_KEY_RE.test(els.joinKey.value.trim());
  const toolsOk = Boolean(target && target.context && target.helmVersion && !target.errors?.length);

  const useRepo = els.chartSource.value === "repo";
  els.repoGroup.hidden = !useRepo;
  els.credGroup.hidden = useRepo;
  const chartOk = useRepo ? Boolean(els.helmRepo.value) : Boolean(els.chartUser.value.trim() && els.chartPass.value);
  for (const el of [els.chartSource, els.helmRepo, els.chartUser, els.chartPass]) el.disabled = running;

  // Image pull secret: reuse if it exists in the namespace, otherwise collect registry credentials to create it.
  const pullName = els.pullSecret.value.trim();
  const pullNameOk = pullName.length > 0 && pullName.length <= 253 && SECRET_NAME_RE.test(pullName);
  const needPull = Boolean(target) && !target.pullSecretExists;
  els.regCredGroup.hidden = !needPull;
  const canReuseChartCreds = !useRepo; // chart repo username/password were typed in this dialog
  els.regSameWrap.hidden = !(needPull && canReuseChartCreds);
  const sameCreds = needPull && canReuseChartCreds && els.regSame.checked;
  els.regUserGroup.hidden = sameCreds;
  els.regPassGroup.hidden = sameCreds;
  const pullOk =
    pullNameOk && (!needPull || sameCreds || Boolean(els.regUser.value.trim() && els.regPass.value));
  els.internalLb.disabled = running;

  // Database: built-in (chart default) or dedicated PostgreSQL deployed first.
  const dedicated = els.dbMode.value === "dedicated";
  els.dbGroup.hidden = !dedicated;
  for (const el of [els.dbMode, els.dbVersion, els.dbStorage, els.dbPassword, els.dbGen]) el.disabled = running;
  const dbConflict = Boolean(
    target && dedicated && !target.postgresStatefulSetExists && (target.postgresServiceExists || target.postgresSecretExists)
  );
  // An existing dedicated PostgreSQL keeps its password in Secret postgresql-credentials: the server can reuse it.
  const canReuseDbPassword = Boolean(target && target.postgresStatefulSetExists && target.postgresSecretExists);
  // The existing release runs on a dedicated PostgreSQL; "built-in" would make Helm fail on upgrade.
  const dbSwitchBlocked = Boolean(target && !dedicated && target.release && target.releaseDatabase === "dedicated");
  const pwLen = els.dbPassword.value.length;
  const dbOk =
    !dbSwitchBlocked &&
    (!dedicated ||
      (PG_VERSION_RE.test(els.dbVersion.value.trim()) &&
        PG_STORAGE_RE.test(els.dbStorage.value.trim()) &&
        (pwLen >= 8 || (pwLen === 0 && canReuseDbPassword)) &&
        !dbConflict));
  if (dedicated && target) {
    if (dbConflict) {
      setText(
        els.dbStatus,
        `This namespace already has a Service "${target.postgresName}" or Secret "postgresql-credentials" but no StatefulSet. Remove them or use the built-in database.`,
        "err-text"
      );
    } else if (target.postgresStatefulSetExists) {
      setText(
        els.dbStatus,
        canReuseDbPassword
          ? `StatefulSet "${target.postgresName}" already exists — it will be reused unchanged. Leave the password blank to reuse the one stored in Secret postgresql-credentials (or type it; it is verified before Artifactory is installed).`
          : `StatefulSet "${target.postgresName}" already exists — it will be reused unchanged. The password must match the existing artifactory user's password (it is verified before Artifactory is installed).`,
        "warn-text"
      );
    } else if (pwLen > 0 && pwLen < 8) {
      setText(els.dbStatus, "Password must be at least 8 characters.", "err-text");
    } else {
      setText(els.dbStatus, "A new PostgreSQL will be created with this password.", "ok-text");
    }
  } else if (!dedicated) {
    setText(els.dbStatus, "");
  }
  els.dbHint.textContent = dbSwitchBlocked
    ? `The existing Helm release uses a dedicated PostgreSQL ("${target.postgresName}"). Select "Dedicated" — switching it to the built-in database is not supported (Helm fails on upgrade).`
    : dedicated
      ? "A separate PostgreSQL StatefulSet is created and verified first; Artifactory's built-in database is disabled."
      : "The chart's own PostgreSQL subchart is used; its version is pinned by the chart.";
  els.dbHint.classList.toggle("err-text", dbSwitchBlocked);
  els.dbHint.classList.toggle("muted", !dbSwitchBlocked);
  els.dbPassword.placeholder = canReuseDbPassword ? "blank = reuse stored password" : "8+ characters";
  for (const el of [els.pullSecret, els.regSame, els.regUser, els.regPass]) el.disabled = running;
  els.regTest.disabled = running || !(registryCreds().username && registryCreds().password);

  syncValuesUi();
  updateReleaseStatus();
  els.tlsSecretGroup.hidden = els.tlsMode.value !== "secret";
  const tlsOk = els.tlsMode.value !== "secret" || /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(els.tlsSecret.value.trim());

  els.ns.disabled = running;
  els.version.disabled = running;
  els.tlsMode.disabled = running;
  els.tlsSecret.disabled = running;
  els.submit.disabled = running || !(nsOk && versionOk && target && toolsOk && masterOk && joinOk && tlsOk && chartOk && pullOk && dbOk && !valuesTooBig());

  if (target && needMaster && els.masterKey.value && !masterOk) {
    setText(els.masterStatus, "Must be a hex string of 32, 48 or 64 characters.", "err-text");
  }
  if (target && needJoin && els.joinKey.value && !joinOk) {
    setText(els.joinStatus, "Must be a hex string of 32, 48 or 64 characters.", "err-text");
  }
}

/** Status line about the Helm release (and a data-migration warning when switching to a dedicated DB). */
function updateReleaseStatus() {
  if (!target) return;
  if (target.release) {
    setText(
      els.releaseStatus,
      `Helm release "${target.releaseName}" already exists in this namespace (status: ${target.release.status}) — it will be upgraded.` +
        (els.dbMode.value === "dedicated" && target.releaseDatabase !== "dedicated"
          ? " Warning: switching an existing release to a dedicated database does not migrate its data."
          : ""),
      "warn-text"
    );
  } else {
    setText(els.releaseStatus, `Helm release "${target.releaseName}" will be installed.`, "ok-text");
  }
}

/** True once the user changed the database type by hand for the current namespace (stop auto-selecting). */
let dbModeTouched = false;

function renderTarget() {
  if (!target) {
    setText(els.masterStatus, "");
    setText(els.joinStatus, "");
    setText(els.releaseStatus, "");
    els.masterKey.placeholder = "hex string, 32 / 48 / 64 chars";
    els.joinKey.placeholder = "hex string, 32 / 48 / 64 chars";
    syncForm();
    return;
  }

  // Re-provisioning an existing release: default to the database type it already runs on.
  if (target.release && target.releaseDatabase && !dbModeTouched && els.dbMode.value !== target.releaseDatabase) {
    els.dbMode.value = target.releaseDatabase;
  }

  els.masterName.textContent = `(${target.masterKeySecretName})`;
  els.joinName.textContent = `(${target.joinKeySecretName})`;

  if (target.context) {
    setText(els.context, `Cluster context: ${target.context}${target.helmVersion ? ` · helm ${target.helmVersion}` : ""}`);
  }
  if (target.errors?.length) setText(els.context, target.errors.join(" · "), "err-text");

  setText(
    els.nsStatus,
    target.namespaceExists ? "Namespace already exists — it will be reused." : "Namespace does not exist — it will be created.",
    target.namespaceExists ? "warn-text" : "ok-text"
  );

  const secretMsg = (exists, name) =>
    exists
      ? [`${name} already exists in this namespace — it will be left unchanged.`, "warn-text"]
      : [`${name} will be created with the key above.`, "ok-text"];

  const [mMsg, mCls] = secretMsg(target.masterKeySecretExists, target.masterKeySecretName);
  const [jMsg, jCls] = secretMsg(target.joinKeySecretExists, target.joinKeySecretName);
  setText(els.masterStatus, mMsg, mCls);
  setText(els.joinStatus, jMsg, jCls);
  els.masterKey.placeholder = target.masterKeySecretExists ? "not needed — secret exists" : "hex string, 32 / 48 / 64 chars";
  els.joinKey.placeholder = target.joinKeySecretExists ? "not needed — secret exists" : "hex string, 32 / 48 / 64 chars";
  if (target.masterKeySecretExists) els.masterKey.value = "";
  if (target.joinKeySecretExists) els.joinKey.value = "";

  els.pullList.replaceChildren();
  for (const n of target.dockerSecrets || []) {
    const o = document.createElement("option");
    o.value = n;
    els.pullList.appendChild(o);
  }
  if (target.pullSecretExists) {
    if (target.pullSecretType && target.pullSecretType !== "kubernetes.io/dockerconfigjson") {
      setText(els.pullStatus, `${target.pullSecretName} exists but has type ${target.pullSecretType} (expected kubernetes.io/dockerconfigjson).`, "warn-text");
    } else if (target.pullSecretHasRegistry === false) {
      setText(els.pullStatus, `${target.pullSecretName} exists but has no credentials for ${target.registry} — it will still be used unchanged.`, "warn-text");
    } else {
      setText(els.pullStatus, `${target.pullSecretName} already exists in this namespace — it will be used unchanged.`, "warn-text");
    }
  } else {
    setText(els.pullStatus, `${target.pullSecretName} does not exist — it will be created (enter registry credentials below).`, "ok-text");
  }

  updateReleaseStatus();
  syncForm();
}

async function runPreflight() {
  const ns = els.ns.value.trim();
  const seq = ++preflightSeq;
  preflightAbort?.abort();
  preflightAbort = null;
  target = null;
  if (!ns || !NS_RE.test(ns) || ns.startsWith("kube-")) {
    setText(els.nsStatus, ns ? "Invalid namespace (lowercase letters, digits, '-'; not kube-*)." : "", ns ? "err-text" : "");
    renderTarget();
    return;
  }
  setText(els.nsStatus, "Checking cluster…");
  try {
    const pullSecret = els.pullSecret.value.trim() || "auth-releases";
    preflightAbort = new AbortController();
    const r = await fetch(`/api/provision/artifactory/preflight?${new URLSearchParams({ namespace: ns, pullSecret })}`, {
      signal: preflightAbort.signal,
    });
    const j = await r.json();
    if (seq !== preflightSeq) return;
    if (!r.ok) throw new Error(j.error || r.statusText);
    target = j;
    renderTarget();
  } catch (e) {
    if (seq !== preflightSeq) return;
    target = null;
    setText(els.nsStatus, String(e.message || e), "err-text");
    renderTarget();
  }
}

function schedulePreflight() {
  clearTimeout(preflightTimer);
  target = null;
  syncForm();
  preflightTimer = setTimeout(runPreflight, 400);
}

const ICONS = { pending: "○", running: "◔", done: "✓", exists: "✓", failed: "✗" };

function renderJob(job) {
  els.steps.hidden = false;
  els.log.hidden = false;
  els.steps.replaceChildren();
  for (const s of job.steps) {
    const li = document.createElement("li");
    li.className = `provision-step provision-step-${s.status}`;
    const icon = document.createElement("span");
    icon.className = "provision-step-icon";
    icon.textContent = ICONS[s.status] || "○";
    const label = document.createElement("span");
    label.className = "provision-step-label";
    label.textContent = s.label;
    li.append(icon, label);
    if (s.detail) {
      const d = document.createElement("span");
      d.className = "provision-step-detail muted";
      d.textContent = s.detail;
      li.append(d);
    }
    els.steps.appendChild(li);
  }
  els.log.textContent = job.log.join("\n");
  els.log.scrollTop = els.log.scrollHeight;
}

function stopPolling() {
  clearTimeout(pollTimer);
  pollTimer = null;
}

async function pollJob(id, namespace) {
  try {
    const r = await fetch(`/api/provision/jobs/${encodeURIComponent(id)}`);
    const job = await r.json();
    if (!r.ok) throw new Error(job.error || r.statusText);
    renderJob(job);
    if (job.status === "running") {
      pollTimer = setTimeout(() => pollJob(id, namespace), 1500);
      return;
    }
    running = false;
    if (job.status === "succeeded") {
      els.masterKey.value = "";
      els.joinKey.value = "";
      showError("");
      document.dispatchEvent(new CustomEvent("provision:done", { detail: { namespace } }));
      els.submit.textContent = "Provision";
      runPreflight();
    } else {
      showError(job.error || "Provisioning failed");
      els.submit.textContent = "Retry";
      runPreflight();
    }
  } catch (e) {
    // Transient network error: keep polling unless the dialog was closed.
    if (running && !els.backdrop.hidden) {
      pollTimer = setTimeout(() => pollJob(id, namespace), 3000);
    }
    showError(String(e.message || e));
  }
  syncForm();
}

const MAX_VALUES_BYTES = 256 * 1024;
/** File name shown in the job (set when a file is loaded; "values.yaml" for pasted text). */
let valuesName = "values.yaml";

function valuesTooBig() {
  return new Blob([els.valuesText.value]).size > MAX_VALUES_BYTES;
}

function syncValuesUi() {
  const has = els.valuesText.value.trim() !== "";
  els.valuesBadge.hidden = !has;
  els.valuesBadge.textContent = has ? `${valuesName} · ${els.valuesText.value.split("\n").length} lines` : "";
  els.valuesClear.disabled = running || !has;
  els.valuesText.disabled = running;
  els.valuesFile.disabled = running;
  const big = valuesTooBig();
  els.valuesError.hidden = !big;
  els.valuesError.textContent = big ? "Custom values file is larger than 256 KB." : "";
}

/** Registry credentials to send (empty when the pull secret already exists). */
function registryCreds() {
  if (!target || target.pullSecretExists) return { username: "", password: "" };
  const same = els.chartSource.value === "credentials" && els.regSame.checked;
  return same
    ? { username: els.chartUser.value.trim(), password: els.chartPass.value }
    : { username: els.regUser.value.trim(), password: els.regPass.value };
}

let regTestSeq = 0;
/** Ask the server to try the entered registry credentials against the registry (the same login the kubelet does). */
async function testRegistryLogin() {
  const { username, password } = registryCreds();
  if (!username || !password) return;
  const seq = ++regTestSeq;
  els.regTest.disabled = true;
  setText(els.regTestStatus, "Testing login…");
  try {
    const r = await fetch("/api/provision/registry-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const j = await r.json().catch(() => ({}));
    if (seq !== regTestSeq) return;
    if (!r.ok) throw new Error(j.error || r.statusText);
    const cls = j.result === "ok" ? "ok-text" : j.result === "invalid" || j.result === "forbidden" ? "err-text" : "warn-text";
    setText(els.regTestStatus, (j.result === "ok" ? "✓ " : j.result === "unreachable" || j.result === "unknown" ? "⚠ " : "✗ ") + j.message, cls);
  } catch (e) {
    if (seq === regTestSeq) setText(els.regTestStatus, String(e.message || e), "err-text");
  } finally {
    if (seq === regTestSeq) syncForm();
  }
}

async function submit(ev) {
  ev.preventDefault();
  if (els.submit.disabled) return;
  showError("");
  const namespace = els.ns.value.trim();
  const version = els.version.value.trim();
  running = true;
  syncForm();
  els.submit.disabled = true;

  try {
    const r = await fetch("/api/provision/artifactory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        namespace,
        version,
        masterKey: keyNeeded("master") ? els.masterKey.value.trim() : "",
        joinKey: keyNeeded("join") ? els.joinKey.value.trim() : "",
        pullSecretName: els.pullSecret.value.trim(),
        registryUsername: registryCreds().username,
        registryPassword: registryCreds().password,
        internalLb: els.internalLb.checked,
        dbMode: els.dbMode.value,
        dbVersion: els.dbMode.value === "dedicated" ? els.dbVersion.value.trim() : "",
        dbStorage: els.dbMode.value === "dedicated" ? els.dbStorage.value.trim() : "",
        dbPassword: els.dbMode.value === "dedicated" ? els.dbPassword.value : "",
        customValues: els.valuesText.value.trim() ? els.valuesText.value : "",
        customValuesName: valuesName,
        chartSource: els.chartSource.value,
        helmRepo: els.chartSource.value === "repo" ? els.helmRepo.value : "",
        chartUsername: els.chartSource.value === "credentials" ? els.chartUser.value.trim() : "",
        chartPassword: els.chartSource.value === "credentials" ? els.chartPass.value : "",
        tlsMode: els.tlsMode.value,
        tlsSecretName: els.tlsMode.value === "secret" ? els.tlsSecret.value.trim() : "",
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || r.statusText);
    els.chartPass.value = "";
    els.regPass.value = "";
    els.dbPassword.value = "";
    els.steps.hidden = false;
    els.log.hidden = false;
    els.log.textContent = "Started…";
    pollJob(j.id, namespace);
  } catch (e) {
    running = false;
    showError(String(e.message || e));
    syncForm();
  }
}

async function loadNamespaceSuggestions() {
  try {
    const r = await fetch("/api/namespaces");
    const j = await r.json();
    els.nsList.replaceChildren();
    for (const n of j.namespaces || []) {
      const o = document.createElement("option");
      o.value = n;
      els.nsList.appendChild(o);
    }
  } catch {
    /* suggestions are optional */
  }
}

function populateHelmRepos(cfg) {
  const repos = cfg.helmRepos || [];
  const prev = els.helmRepo.value;
  els.helmRepo.replaceChildren();
  for (const r of repos) {
    const o = document.createElement("option");
    o.value = r.name;
    o.textContent = `${r.name} — ${r.url}`;
    els.helmRepo.appendChild(o);
  }
  const repoOpt = [...els.chartSource.options].find((o) => o.value === "repo");
  if (repos.length) {
    repoOpt.disabled = false;
    els.helmRepo.value = repos.some((r) => r.name === prev) ? prev : cfg.defaultHelmRepo || repos[0].name;
    setText(els.chartHint, cfg.defaultHelmRepo ? `Default: ${cfg.defaultHelmRepo}` : "");
  } else {
    repoOpt.disabled = true;
    els.chartSource.value = "credentials";
    setText(els.chartHint, "No Helm repos are configured on the server — enter credentials.", "warn-text");
  }
  syncForm();
}

/** Fills the "Cluster context" line (and secret names); returns the config. */
async function loadConfig() {
  try {
    const r = await fetch("/api/provision/config");
    const j = await r.json();
    if (!j.enabled) {
      els.openBtn.disabled = true;
      els.openBtn.title = "Provisioning is disabled on the server (PROVISION_ENABLED=false)";
    }
    els.masterName.textContent = `(${j.masterKeySecretName})`;
    els.joinName.textContent = `(${j.joinKeySecretName})`;
    if (j.postgres) {
      els.dbVersionList.replaceChildren();
      for (const v of j.postgres.majors || []) {
        const o = document.createElement("option");
        o.value = v;
        els.dbVersionList.appendChild(o);
      }
      els.dbImage.textContent = j.postgres.image || "postgres";
      els.dbSql.textContent = j.postgres.initSqlPreview || "";
    }
    if (j.imageRegistry) els.registry.textContent = j.imageRegistry;
    if (j.defaultPullSecretName && !els.pullSecret.value) els.pullSecret.value = j.defaultPullSecretName;
    populateHelmRepos(j);
    if (!target) {
      if (j.errors?.length) setText(els.context, j.errors.join(" · "), "err-text");
      else setText(els.context, `Cluster context: ${j.context || "unknown"}${j.helmVersion ? ` · helm ${j.helmVersion}` : ""}`);
    }
    return j;
  } catch {
    return null;
  }
}

function openDialog() {
  running = false;
  stopPolling();
  target = null;
  els.form.reset();
  valuesName = "values.yaml";
  els.valuesDetails.open = false;
  showError("");
  els.steps.hidden = true;
  els.log.hidden = true;
  els.steps.replaceChildren();
  els.log.textContent = "";
  els.submit.textContent = "Provision";
  els.masterKey.type = "password";
  els.joinKey.type = "password";
  els.dbPassword.type = "password";
  setText(els.nsStatus, "");
  setText(els.context, "Cluster context: …");
  renderTarget();
  els.backdrop.hidden = false;
  loadNamespaceSuggestions();
  loadConfig();
  els.ns.focus();
}

function closeDialog() {
  stopPolling();
  els.backdrop.hidden = true;
}

els.openBtn?.addEventListener("click", openDialog);
els.closeBtn?.addEventListener("click", closeDialog);
els.closeX?.addEventListener("click", closeDialog);
els.backdrop?.addEventListener("click", (e) => {
  if (e.target === els.backdrop && !running) closeDialog();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !els.backdrop.hidden && !running) closeDialog();
});

els.ns?.addEventListener("input", () => {
  dbModeTouched = false; // a different namespace: go back to following the release's own database type
  schedulePreflight();
});
els.version?.addEventListener("input", syncForm);
els.tlsMode?.addEventListener("change", syncForm);
els.dbMode?.addEventListener("change", () => {
  dbModeTouched = true;
  syncForm();
});
els.dbVersion?.addEventListener("input", syncForm);
els.dbStorage?.addEventListener("input", syncForm);
els.dbPassword?.addEventListener("input", syncForm);
els.dbGen?.addEventListener("click", () => {
  els.dbPassword.value = randomHex(24);
  syncForm();
});
els.valuesText?.addEventListener("input", () => {
  if (!els.valuesText.value.trim()) valuesName = "values.yaml";
  syncForm();
});
els.valuesClear?.addEventListener("click", () => {
  els.valuesText.value = "";
  els.valuesFile.value = "";
  valuesName = "values.yaml";
  syncForm();
});
els.valuesFile?.addEventListener("change", async () => {
  const f = els.valuesFile.files?.[0];
  if (!f) return;
  if (f.size > MAX_VALUES_BYTES) {
    els.valuesText.value = "";
    els.valuesError.hidden = false;
    els.valuesError.textContent = `${f.name} is larger than 256 KB.`;
    els.valuesFile.value = "";
    return;
  }
  valuesName = f.name;
  els.valuesText.value = await f.text();
  els.valuesDetails.open = true;
  syncForm();
});
els.pullSecret?.addEventListener("input", () => {
  if (els.ns.value.trim()) schedulePreflight();
  else syncForm();
});
els.regTest?.addEventListener("click", testRegistryLogin);
for (const el of [els.regUser, els.regPass, els.regSame, els.chartUser, els.chartPass]) {
  el?.addEventListener("input", () => setText(els.regTestStatus, ""));
}
els.regSame?.addEventListener("change", syncForm);
els.regUser?.addEventListener("input", syncForm);
els.regPass?.addEventListener("input", syncForm);
els.chartSource?.addEventListener("change", syncForm);
els.helmRepo?.addEventListener("change", syncForm);
els.chartUser?.addEventListener("input", syncForm);
els.chartPass?.addEventListener("input", syncForm);
els.tlsSecret?.addEventListener("input", syncForm);
els.masterKey?.addEventListener("input", syncForm);
els.joinKey?.addEventListener("input", syncForm);
els.masterGen?.addEventListener("click", () => {
  els.masterKey.value = randomHex(32);
  syncForm();
});
els.joinGen?.addEventListener("click", () => {
  els.joinKey.value = randomHex(32);
  syncForm();
});
els.showKeys?.addEventListener("change", () => {
  const t = els.showKeys.checked ? "text" : "password";
  els.masterKey.type = t;
  els.joinKey.type = t;
  els.dbPassword.type = t;
});
els.form?.addEventListener("submit", submit);

loadConfig();
