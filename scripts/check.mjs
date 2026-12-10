#!/usr/bin/env node
// Shape check for the built package: the things a package manager, magpie, and a
// reviewer look at before anything talks to the upstream. No network.
import { readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const problems = []
const checks = []
const ok = (label, cond, detail = "") => (cond ? checks.push(label) : problems.push(`${label}${detail ? ` · ${detail}` : ""}`))

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
ok("package is ESM", pkg.type === "module")
ok("package names one entry", Boolean(pkg.main || pkg.exports))
ok("package is not private", pkg.private !== true)
ok("license set", typeof pkg.license === "string" && pkg.license.length > 0)
ok("maxConcurrency is 1 (free-pi allows one request per account)", pkg.magpie?.maxConcurrency === 1, String(pkg.magpie?.maxConcurrency))

const entry = pkg.exports?.["."] ?? pkg.exports ?? pkg.main
ok("entry file exists", Boolean(entry) && statSync(join(root, entry)).isFile(), String(entry))

const mod = await import(pathToFileURL(join(root, entry)).href)
ok("entry exports the plugin as default (or a named function)", typeof mod.default === "function" || Object.values(mod).some((v) => typeof v === "function"))
const pluginFns = [...new Set([mod.default, ...Object.values(mod)].filter((v) => typeof v === "function"))]
ok("entry exports exactly one plugin function", pluginFns.length === 1, `${pluginFns.length} distinct functions`)

const protocolSource = readFileSync(join(root, "lib/protocol.mjs"), "utf8")
ok("provider id is freepi", /export const PROVIDER = "freepi"/.test(protocolSource))
const version = /export const CLIENT_VERSION = "([0-9.]+)"/.exec(protocolSource)?.[1] ?? "0"
const [maj, min, pat] = version.split(".").map(Number)
ok("client version is at least 0.6.28 (the upstream min measured 2026-12-02)", maj > 0 || min > 6 || (min === 6 && pat >= 28), version)

const { configModels, fallbackEntries, contextWindowFor, supportsImage, providerModels } = await import(pathToFileURL(join(root, "lib/protocol.mjs")).href)
const configEntry = Object.values(configModels(fallbackEntries()))[0]
const entryModel = Object.values(providerModels(fallbackEntries(), "https://api.freepi.ai/v1"))[0]
ok("model entries set tool_call", entryModel.tool_call === true && configEntry.tool_call === true)
ok("model entries set cost 0", entryModel.cost?.input === 0 && entryModel.cost?.output === 0)
ok("capabilities are booleans", typeof entryModel.capabilities?.reasoning === "boolean" && typeof entryModel.capabilities?.toolcall === "boolean")
ok("context window is a positive number", contextWindowFor(entryModel.id) > 0)
ok("image support is a boolean", typeof supportsImage("deepseek-v4.1-flash") === "boolean")
ok("fallback catalog mirrors the live catalog (>= 30 models)", fallbackEntries().length >= 30, String(fallbackEntries().length))
const storeSource = readFileSync(join(root, "lib/session-store.mjs"), "utf8")
ok("session store persists ids, never credentials", !/authorization|Bearer|eyJ/u.test(storeSource))

const sources = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full)
    else if (/\.(mjs|js|json|md)$/.test(name)) sources.push(full)
  }
}
walk(root)

const localPath = /(?:\/root\/|\/tmp\/|[A-Za-z]:\\\\Users\\\\)/
const offenders = sources.filter((file) => localPath.test(readFileSync(file, "utf8")))
ok("no machine-local paths in the package", offenders.length === 0, offenders.map((f) => f.replace(root, ".")).join(", "))

const secrets = sources.filter((file) => /eyJ[A-Za-z0-9_-]{20,}\./.test(readFileSync(file, "utf8")))
ok("no baked-in bearer token", secrets.length === 0, secrets.map((f) => f.replace(root, ".")).join(", "))

for (const label of checks) console.log(`✓ ${label}`)
if (problems.length) {
  for (const p of problems) console.error(`✗ ${p}`)
  console.error(`\n${problems.length} problem(s)`)
  process.exit(1)
}
console.log(`\n✓ shape check passed (${checks.length} checks)`)
