import { createHash } from "node:crypto";

/**
 * Deterministic JSON: object keys sorted, arrays kept in order, BigInt rendered
 * as a decimal string, undefined object members dropped.
 * The same value always produces the same bytes, which is what lets an
 * evidence bundle be hashed and re-checked by anyone.
 */
export function canonicalJson(value) {
  if (value === null) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) {
    return "[" + value.map(item => (item === undefined ? "null" : canonicalJson(item))).join(",") + "]";
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  const keys = Object.keys(value).filter(key => value[key] !== undefined).sort();
  return "{" + keys.map(key => JSON.stringify(key) + ":" + canonicalJson(value[key])).join(",") + "}";
}

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}
