#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { checkReceiptAnchor } from "../src/receipt-anchor.mjs";
import { createRpcReader } from "../src/readers.mjs";

const file = new URL("../fixtures/real/testnet-rgtest-anchor.json", import.meta.url);
const record = JSON.parse(readFileSync(file, "utf8"));
try {
  const live = process.argv[2] === "--live";
  if (process.argv.length !== (live ? 3 : 2)) throw Error("Usage: node scripts/verify-anchor.mjs [--live]");
  const verdict = await checkReceiptAnchor(record, live ? createRpcReader() : null);
  console.log(JSON.stringify(verdict, null, 2));
} catch (err) {
  console.error("Anchor verification did not complete:", err.message);
  process.exitCode = 1;
}
