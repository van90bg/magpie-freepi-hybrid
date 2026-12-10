// Session lease persistence.
//
// free-pi accounts the free allowance against the `x-session-id` a client presents,
// so the id has to outlive the host process: a restart that minted a fresh one looked
// like a second concurrent client and could trip the "belongs to another free-pi
// account" check. Entries are keyed by `${origin}:${tokenHash}` — never by the token
// itself — so this file cannot leak a credential.
//
// Every failure degrades to the in-memory behaviour: a read-only or missing state
// directory must never break chat.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_ENTRIES = 128;

export function stateDir(env = process.env) {
  const raw = typeof env?.MAGPIE_FREEPI_DIR === "string" ? env.MAGPIE_FREEPI_DIR.trim() : "";
  return raw || join(homedir(), ".magpie-freepi");
}

function storeFile(dir) {
  return join(dir, "sessions.json");
}

function readMap(dir) {
  try {
    const parsed = JSON.parse(readFileSync(storeFile(dir), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function readSessionId(key, env = process.env) {
  if (!key) return "";
  const value = readMap(stateDir(env))[key];
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function writeSessionId(key, sessionId, env = process.env) {
  if (!key || !sessionId) return false;
  try {
    const dir = stateDir(env);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const map = readMap(dir);
    map[key] = sessionId;
    const keys = Object.keys(map);
    if (keys.length > MAX_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[stale];
    }
    writeFileSync(storeFile(dir), `${JSON.stringify(map)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function forgetSessionId(key, env = process.env) {
  if (!key) return false;
  try {
    const dir = stateDir(env);
    const map = readMap(dir);
    if (!Object.prototype.hasOwnProperty.call(map, key)) return false;
    delete map[key];
    writeFileSync(storeFile(dir), `${JSON.stringify(map)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
