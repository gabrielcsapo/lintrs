// Oxlint replaces global WeakMap to track its reused SourceCode; these caches hold SDK objects.
export const IdentityMap = WeakMap;

// One proxy per node, whether it was reached as an SDK node (wrap) or as a
// compact declaration handle (wrapping.mjs). Keyed by (file path, node index):
// the SDK's own node id, "index.kind.path", is built as a new string on every
// read, and hashing it per lookup was ~100 ms per typed run. The kind in that
// id is determined by the index within a file, so (path, index) identifies
// the same node. Nodes without a path or integer index fall back to the id.
export class NodeProxies {
  constructor() {
    this.files = new Map();
    this.ids = new Map();
  }

  keyed(path, index) {
    return typeof path === "string" && Number.isInteger(index);
  }

  // Nodes the SDK synthesizes (getChildren()'s tokens and syntax lists) have
  // neither an index nor an id. They are not tracked here: each keeps the
  // proxy cached for its own object, which the SDK reuses.
  get(path, index, id) {
    if (this.keyed(path, index)) return this.files.get(path)?.get(index);
    const key = id();
    return key == null ? undefined : this.ids.get(key);
  }

  set(path, index, id, proxy) {
    if (!this.keyed(path, index)) {
      const key = id();
      if (key != null) this.ids.set(key, proxy);
      return;
    }
    let file = this.files.get(path);
    if (file === undefined) {
      file = new Map();
      this.files.set(path, file);
    }
    file.set(index, proxy);
  }
}

// TypeScript's `symbolName`: the name as written. `escapedName` puts one more
// underscore before a name starting with two, and mangles the private `#x` to
// `__#1@#x`.
export function symbolName(escapedName) {
  if (!escapedName.startsWith("__")) return escapedName;
  if (escapedName.startsWith("__#"))
    return escapedName.slice(escapedName.indexOf("@") + 1);
  return escapedName.startsWith("___") ? escapedName.slice(1) : escapedName;
}
