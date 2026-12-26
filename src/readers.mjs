/**
 * Readers: the only way verify-stellar.mjs talks to the outside world.
 *  - createRpcReader: Soroban RPC (getTransaction, getLedgerEntries). Read-only.
 *  - createRecordedReader: replays recorded getTransaction responses (demo/tests).
 */
import { xdr, Address } from "@stellar/stellar-sdk";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const PUBNET_RPC_URL = "https://soroban-rpc.mainnet.stellar.org";

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function createRpcReader({
  url = TESTNET_RPC_URL,
  fetchImpl = globalThis.fetch,
  timeoutMs = 9000,
} = {}) {
  async function call(method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) throw codedError(`RPC HTTP ${response.status}`, "lookup_failed");
      const body = await response.json();
      if (body.error) throw codedError(body.error.message ?? "RPC error", "lookup_failed");
      return body.result;
    } catch (error) {
      if (error?.name === "AbortError" || error?.name === "TimeoutError") {
        throw codedError("RPC timeout", "timeout");
      }
      if (error?.code === "lookup_failed" || error?.code === "timeout") throw error;
      throw codedError(error?.message ?? "RPC lookup failed", "lookup_failed");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /** Returns the getTransaction result (status SUCCESS / FAILED / NOT_FOUND) or null. */
    async getTransaction(txHash) {
      const result = await call("getTransaction", { hash: txHash });
      if (!result || result.status === "NOT_FOUND") return result ?? null;
      return result;
    },

    /**
     * Classify a contract: "stellarAsset" for a Stellar Asset Contract,
     * "wasm" for a custom contract, null when unknown.
     */
    async getContractExecutable(contractId) {
      try {
        const contract = new Address(contractId).toScAddress();
        const key = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
          contract,
          key: xdr.ScVal.scvLedgerKeyContractInstance(),
          durability: xdr.ContractDataDurability.persistent,
        }));
        const result = await call("getLedgerEntries", { keys: [key.toXdr("base64")] });
        const entry = result?.entries?.[0];
        if (!entry) return null;
        const data = xdr.LedgerEntryData.fromXDR(entry.xdr, "base64");
        const value = data.contractData?.val;
        if (value?.type !== "scvContractInstance") return null;
        const executableType = value.instance?.executable?.type;
        if (executableType === "contractExecutableStellarAsset") return "stellarAsset";
        if (executableType === "contractExecutableWasm") return "wasm";
        return null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Replays recorded getTransaction responses keyed by lowercase tx hash.
 * A hash that maps to null behaves like NOT_FOUND (pending_or_unknown).
 */
export function createRecordedReader({ transactions = {}, executables = {} } = {}) {
  const table = new Map(Object.entries(transactions).map(([hash, value]) => [hash.toLowerCase(), value]));
  return {
    async getTransaction(txHash) {
      const key = String(txHash).toLowerCase();
      return table.has(key) ? table.get(key) : null;
    },
    async getContractExecutable(contractId) {
      return executables[contractId] ?? null;
    },
  };
}
