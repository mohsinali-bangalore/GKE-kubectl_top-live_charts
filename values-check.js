// Detect keys of a user-supplied values.yaml that are already set in the currently deployed Helm release.
//
// Comparison is by exact key path ("leaf"): `nginx.service.annotations` clashes with a deployed
// `nginx.service.annotations`, but `nginx.replicaCount` does not, even though both live under `nginx:`.
// Arrays and scalars are leaves; `null` is a leaf too (in Helm, `key: null` means "delete this key").
//
// Only key paths are ever returned or logged — never values (release values can contain passwords).
import YAML from "yaml";

const isMap = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Parse values YAML into an object. Throws a short, value-free Error when it is not a YAML mapping. */
export function parseValues(text) {
  let doc;
  try {
    // uniqueKeys:false  → same leniency as Helm (last duplicate wins); merge:true → honour `<<:` merge keys
    doc = YAML.parse(text, { uniqueKeys: false, merge: true });
  } catch (e) {
    const where = e?.linePos?.[0] ? ` (line ${e.linePos[0].line})` : "";
    throw new Error(`Custom values file is not valid YAML${where}: ${String(e?.code || "parse error")}`);
  }
  if (doc == null) return {};
  if (!isMap(doc)) throw new Error("Custom values file must be a YAML mapping (key: value pairs) at the top level");
  return doc;
}

/** All leaf key paths of an object, as arrays of segments. An empty map counts as a leaf. */
export function leafPaths(obj, prefix = []) {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const p = [...prefix, String(k)];
    if (isMap(v) && Object.keys(v).length > 0) out.push(...leafPaths(v, p));
    else out.push(p);
  }
  return out;
}

/** `a.b.c`; a dot inside a segment (e.g. an annotation key) is escaped as `\.` like in `helm --set`. */
export function formatPath(path) {
  return path.map((s) => s.replace(/\./g, "\\.")).join(".");
}

/**
 * Key paths set by the custom values that are already present in the deployed release's user-supplied values.
 * A path also clashes when a *prefix* of it is already a non-map value (e.g. deployed `a: 1`, custom `a.b: 2`).
 * @param {object} custom    parsed custom values
 * @param {object|null} deployed  result of `helm get values -o json` (null when the release has no user values)
 * @returns {string[]} formatted clashing paths, in file order, de-duplicated
 */
export function existingKeys(custom, deployed) {
  if (!isMap(deployed)) return [];
  const clashes = [];
  for (const path of leafPaths(custom)) {
    let node = deployed;
    for (let i = 0; i < path.length; i++) {
      if (!isMap(node) || !Object.prototype.hasOwnProperty.call(node, path[i])) {
        node = undefined;
        break;
      }
      node = node[path[i]];
      // deployed value at this prefix is a scalar/array but the custom file goes deeper → still a clash on the prefix
      if (i < path.length - 1 && !isMap(node)) {
        clashes.push(formatPath(path.slice(0, i + 1)));
        node = undefined;
        break;
      }
      if (i === path.length - 1) clashes.push(formatPath(path));
    }
  }
  return [...new Set(clashes)];
}
