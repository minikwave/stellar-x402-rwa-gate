/**
 * ReceiptGate local server (Node http, no framework).
 *
 *   node server.mjs            → lookup mode: verifies against Soroban testnet RPC (read-only),
 *                                release step is SIMULATED (no transaction is submitted)
 *   node server.mjs --demo     → demo mode: replays the recorded real testnet fixture, no network
 *
 * Endpoints
 *   GET  /          demo page
 *   GET  /health    readiness
 *   POST /verify    { txHash, network?, expected:{ assetContract, payTo, amountStroops, payer? } }
 *   POST /gate      { orderId, txHash, network?, expected:{ ... } }   (verify → claim → simulated TBL release)
 */
import http from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifySettlement, RULES_VERSION } from "./src/verify-stellar.mjs";
import { releaseGate, createSimulatedRwaReleaser } from "./src/release-gate.mjs";
import { createClaimLedger } from "./src/claim-ledger.mjs";
import { createRpcReader, createRecordedReader, TESTNET_RPC_URL } from "./src/readers.mjs";
import { REASONS, httpStatusFor } from "./src/reasons.mjs";
import { REAL_FIXTURES, USDC_TESTNET_SAC, loadFixture } from "./fixtures/index.mjs";

const html = readFileSync(new URL("./public/index.html", import.meta.url));
const commitSha = process.env.RAILWAY_GIT_COMMIT_SHA || "";
const MAX_BODY_BYTES = 16384;

function demoWiring() {
  const fixture = loadFixture(REAL_FIXTURES.x402Settlement);
  const reader = createRecordedReader({
    transactions: { [fixture.expected.txHash]: fixture.response },
    executables: { [USDC_TESTNET_SAC]: "stellarAsset" },
  });
  return { reader, ledger: createClaimLedger(), releaser: createSimulatedRwaReleaser() };
}

function lookupWiring() {
  return {
    reader: createRpcReader({ url: process.env.SOROBAN_RPC_URL || TESTNET_RPC_URL }),
    ledger: createClaimLedger({ file: process.env.CLAIM_LEDGER_FILE || "data/claim-ledger.json" }),
    releaser: createSimulatedRwaReleaser(),
  };
}

export function createServer(overrides = {}) {
  const demo = overrides.demo ?? false;
  const wiring = demo ? demoWiring() : lookupWiring();
  const { reader, ledger, releaser } = { ...wiring, ...overrides };

  return http.createServer(async (req, res) => {
    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    if (req.method === "GET" && url.pathname === "/health") {
      return json(200, {
        status: "ok",
        mode: demo ? "demo" : "lookup",
        network: "stellar:testnet",
        rules: RULES_VERSION,
        release: "simulated",
        commit: /^[a-f0-9]{40}$/i.test(commitSha) ? commitSha : null,
      });
    }
    if (req.method !== "POST" || (url.pathname !== "/verify" && url.pathname !== "/gate")) {
      return json(404, { reason: "not_found" });
    }

    const invalid = { verified: false, reason: REASONS.INVALID_REQUEST };
    let input;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return json(413, invalid);
        chunks.push(chunk);
      }
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json(400, invalid);
    }

    try {
      if (url.pathname === "/verify") {
        const result = await verifySettlement(input, reader);
        return json(httpStatusFor(result.reason), result);
      }
      const result = await releaseGate(input, { reader, releaser, ledger });
      return json(httpStatusFor(result.reason), result);
    } catch {
      return json(503, { verified: false, reason: REASONS.INCONCLUSIVE });
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const demo = process.argv.includes("--demo");
  createServer({ demo }).listen(port, () => {
    console.log(`stellar-receiptgate listening on ${port} (${demo ? "demo, no network" : "lookup mode, Soroban testnet RPC read-only"})`);
  });
}
