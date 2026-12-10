/**
 * Dedicated PostgreSQL for Artifactory: validation, manifests and Helm values.
 *
 * "Dedicated" = a standalone PostgreSQL StatefulSet + Service (named `postgresql`) deployed in the
 * same namespace *before* Artifactory, using the official Docker Hub image `postgres:<version>`.
 * The Artifactory role/database are created by an init script (first start of an empty data dir):
 *
 *   CREATE USER artifactory WITH PASSWORD '<password>';
 *   CREATE DATABASE artifactory WITH OWNER=artifactory ENCODING='UTF8';
 *   GRANT ALL PRIVILEGES ON DATABASE artifactory TO artifactory;
 */

/** Image repository for the dedicated server (override to use a mirror / private registry). */
export const POSTGRES_IMAGE = process.env.POSTGRES_IMAGE || "postgres";

/** Name of the StatefulSet and Service. Also the host in the JDBC URL. */
export const POSTGRES_NAME = "postgresql";
/** Secret holding the (random) superuser password and the init SQL. */
export const POSTGRES_SECRET = "postgresql-credentials";

export const DB_NAME = "artifactory";
export const DB_USER = "artifactory";

export const DEFAULT_PG_VERSION = "16";
export const DEFAULT_PG_STORAGE = "50Gi";
/** Majors offered in the UI. 18+ changed the image's data directory layout, so it is not supported here. */
export const PG_MAJORS = ["17", "16", "15", "14", "13"];

const PG_VERSION_RE = /^(13|14|15|16|17)(\.\d{1,2})?$/;
const STORAGE_RE = /^[1-9]\d{0,4}Gi$/;

/** @returns {string|null} error message, or null if valid */
export function checkPgVersion(v) {
  return PG_VERSION_RE.test(String(v)) ? null : `Invalid PostgreSQL version (use ${PG_MAJORS.join(", ")}, optionally with a minor like 16.4)`;
}

export function checkPgStorage(v) {
  return STORAGE_RE.test(String(v)) ? null : "Invalid storage size (e.g. 50Gi)";
}

export function checkDbPassword(p) {
  const s = String(p ?? "");
  if (s.length < 8 || s.length > 128) return "Database password must be 8–128 characters";
  if (/[\r\n\0]/.test(s)) return "Database password must not contain line breaks";
  return null;
}

/** SQL string literal: double any single quote (standard_conforming_strings is on by default). */
function sqlLiteral(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

export function initSql(password) {
  return [
    `CREATE USER ${DB_USER} WITH PASSWORD ${sqlLiteral(password)};`,
    `CREATE DATABASE ${DB_NAME} WITH OWNER=${DB_USER} ENCODING='UTF8';`,
    `GRANT ALL PRIVILEGES ON DATABASE ${DB_NAME} TO ${DB_USER};`,
    "",
  ].join("\n");
}

/** Same SQL with the password masked, for display in the UI / logs. */
export const INIT_SQL_PREVIEW = initSql("********");

const LABELS = { app: POSTGRES_NAME, "app.kubernetes.io/managed-by": "gke-monitoring-ui" };

/**
 * `kind: List` of Secret + Service + StatefulSet, for `kubectl create -f -` (credentials stay off argv).
 * @param {string} ns
 * @param {{ version: string, storage: string, password: string, superuserPassword: string }} o
 */
export function postgresManifestList(ns, { version, storage, password, superuserPassword }) {
  const probe = { exec: { command: ["pg_isready", "-h", "127.0.0.1", "-U", "postgres"] } };
  return JSON.stringify({
    apiVersion: "v1",
    kind: "List",
    items: [
      {
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: POSTGRES_SECRET, namespace: ns, labels: LABELS },
        type: "Opaque",
        stringData: { "postgres-password": superuserPassword, "init-artifactory.sql": initSql(password) },
      },
      {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name: POSTGRES_NAME, namespace: ns, labels: LABELS },
        spec: {
          type: "ClusterIP",
          selector: { app: POSTGRES_NAME },
          ports: [{ name: "postgresql", port: 5432, targetPort: "postgresql" }],
        },
      },
      {
        apiVersion: "apps/v1",
        kind: "StatefulSet",
        metadata: { name: POSTGRES_NAME, namespace: ns, labels: LABELS },
        spec: {
          serviceName: POSTGRES_NAME,
          replicas: 1,
          selector: { matchLabels: { app: POSTGRES_NAME } },
          template: {
            metadata: { labels: { app: POSTGRES_NAME } },
            spec: {
              containers: [
                {
                  name: POSTGRES_NAME,
                  image: `${POSTGRES_IMAGE}:${version}`,
                  // Artifactory opens up to ~80 pooled connections; the image default (100) is tight.
                  args: ["-c", "max_connections=300"],
                  ports: [{ name: "postgresql", containerPort: 5432 }],
                  env: [
                    {
                      name: "POSTGRES_PASSWORD",
                      valueFrom: { secretKeyRef: { name: POSTGRES_SECRET, key: "postgres-password" } },
                    },
                    // Sub-directory avoids the `lost+found` problem on freshly formatted volumes.
                    { name: "PGDATA", value: "/var/lib/postgresql/data/pgdata" },
                  ],
                  volumeMounts: [
                    { name: "data", mountPath: "/var/lib/postgresql/data" },
                    { name: "initdb", mountPath: "/docker-entrypoint-initdb.d", readOnly: true },
                  ],
                  // TCP (127.0.0.1) on purpose: during first-time init the image runs a temporary
                  // server that only listens on the unix socket, so this turns ready only after init.
                  readinessProbe: { ...probe, initialDelaySeconds: 5, periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 12 },
                  livenessProbe: { ...probe, initialDelaySeconds: 60, periodSeconds: 10, timeoutSeconds: 5, failureThreshold: 6 },
                  resources: { requests: { cpu: "250m", memory: "512Mi" } },
                },
              ],
              volumes: [
                {
                  name: "initdb",
                  secret: { secretName: POSTGRES_SECRET, items: [{ key: "init-artifactory.sql", path: "10-artifactory.sql" }] },
                },
              ],
            },
          },
          volumeClaimTemplates: [
            {
              metadata: { name: "data" },
              spec: { accessModes: ["ReadWriteOnce"], resources: { requests: { storage } } },
            },
          ],
        },
      },
    ],
  });
}

/** JDBC URL for the dedicated server (same namespace → plain service name). */
export const JDBC_URL = `jdbc:postgresql://${POSTGRES_NAME}:5432/${DB_NAME}`;

/** Extra Helm values (YAML lines) that point Artifactory at the dedicated database. */
export function dedicatedDbValuesLines(password) {
  return [
    "postgresql:",
    "  enabled: false",
    "database:",
    "  allowNonPostgresql: false",
    "  type: postgresql",
    "  driver: org.postgresql.Driver",
    `  url: ${JSON.stringify(JDBC_URL)}`,
    `  user: ${DB_USER}`,
    `  password: ${JSON.stringify(password)}`, // JSON string == valid double-quoted YAML scalar
  ];
}
