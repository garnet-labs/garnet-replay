import { isDeepStrictEqual } from "node:util"
import { run } from "./gh.mjs"

const PACKAGE_PATH = /^(?:[a-zA-Z0-9_@.-]+\/)*(?:package\.json|package-lock\.json|npm-shrinkwrap\.json)$/
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "overrides", "resolutions"]

function isPackagePath(path) {
  return typeof path === "string" && PACKAGE_PATH.test(path) && !path.split("/").some((part) => part.startsWith("."))
}

function isManifest(path) {
  return path.split("/").at(-1) === "package.json"
}

/** Project npm manifest dependency fields onto the original package metadata. */
export function projectDependencies(baseText, headText) {
  const base = JSON.parse(baseText)
  const head = JSON.parse(headText)
  if ([base, head].some((manifest) => manifest === null || typeof manifest !== "object" || Array.isArray(manifest))) {
    throw new Error("dependency-only replay requires package.json to be a JSON object")
  }
  if (DEPENDENCY_FIELDS.every((field) => isDeepStrictEqual(base[field], head[field]))) return null
  for (const field of DEPENDENCY_FIELDS) {
    if (Object.hasOwn(head, field)) base[field] = head[field]
    else delete base[field]
  }
  const indent = /^[ \t]+(?=")/m.exec(baseText)?.[0] ?? ""
  return JSON.stringify(base, null, indent) + (baseText.endsWith("\n") ? "\n" : "")
}

/** Keep only npm dependency inputs and read the exact manifest revisions to project. */
export function dependencyOnlyChange(upstream, pr, { exec = run } = {}) {
  const changes = []
  const manifests = {}
  for (const change of pr.changes) {
    if (!isPackagePath(change.path) && !isPackagePath(change.previous)) continue
    if (change.previous !== null || !["added", "modified", "removed"].includes(change.status)) {
      throw new Error("dependency-only replay does not support moved dependency files")
    }
    if (isManifest(change.path)) {
      if (change.status !== "modified") throw new Error("dependency-only replay cannot add or remove a package.json")
      const path = change.path.split("/").map(encodeURIComponent).join("/")
      const read = (sha) => exec("gh", ["api", `repos/${upstream}/contents/${path}?ref=${sha}`, "-H", "Accept: application/vnd.github.raw"], { encoding: "utf8" })
      const content = projectDependencies(read(pr.baseSha), read(pr.headSha))
      if (content === null) continue
      manifests[change.path] = content
    }
    changes.push(change)
  }
  if (changes.length === 0) throw new Error("dependency-only replay found no npm dependency changes")
  return { changes, paths: changes.map((change) => change.path), manifests }
}
