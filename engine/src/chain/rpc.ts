import { RPC_CONFIG } from "../config.ts";

export type BlockTag = `0x${string}`;
export type RpcCall =
  | { method: "eth_blockNumber"; params?: readonly [] }
  | { method: "eth_call"; params: readonly [{ to: string; data: string }, BlockTag] };

export type RpcTransport = (url: string, init: RequestInit) => Promise<Response>;
export type RpcResult = { ok: true; result: unknown } | { ok: false; error: RpcError };
type RpcErrorKind = "aborted" | "timeout" | "transport" | "http" | "protocol" | "rpc";

export class RpcError extends Error {
  readonly kind: RpcErrorKind;
  readonly code: number | undefined;
  readonly retryable: boolean;

  constructor(kind: RpcErrorKind, message: string, code?: number, retryable = false) {
    super(message);
    this.name = "RpcError";
    this.kind = kind;
    this.code = code;
    this.retryable = retryable;
  }
}

interface RpcOptions {
  url?: string;
  batchSize?: number;
  timeoutMs?: number;
  retries?: number;
  retryBaseMs?: number;
  transport?: RpcTransport;
}

type Request = RpcCall & { id: number; jsonrpc: "2.0" };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function responseError(value: unknown): RpcError | null {
  if (!isObject(value) || !isObject(value.error)) return null;
  const { code, message } = value.error;
  if (!Number.isInteger(code) || typeof code !== "number" || typeof message !== "string") return null;
  return new RpcError("rpc", `RPC ${code}: ${message}`, code, code === -32005 || code === -32603);
}

function parseResponse(value: unknown, id: number): RpcResult {
  if (!isObject(value) || value.jsonrpc !== "2.0" || value.id !== id) {
    return { ok: false, error: new RpcError("protocol", `Invalid RPC response for id ${id}`) };
  }
  const error = responseError(value);
  if (error) return { ok: false, error };
  if ("result" in value && !("error" in value)) return { ok: true, result: value.result };
  return { ok: false, error: new RpcError("protocol", `Missing RPC result for id ${id}`) };
}

function retryDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RpcError("aborted", "RPC request aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      reject(new RpcError("aborted", "RPC request aborted"));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function ethCall(to: string, data: string, block: BlockTag): RpcCall {
  return { method: "eth_call", params: [{ to, data }, block] };
}

export class RpcClient {
  readonly #options: Required<RpcOptions>;
  #nextId = 1;

  constructor(options: RpcOptions = {}) {
    this.#options = { ...RPC_CONFIG, transport: fetch, ...options };
    const { batchSize, timeoutMs, retries, retryBaseMs } = this.#options;
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > RPC_CONFIG.batchSize) {
      throw new RangeError(`RPC batch size must be between 1 and ${RPC_CONFIG.batchSize}`);
    }
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || !Number.isInteger(retries) || retries < 0 ||
        !Number.isFinite(retryBaseMs) || retryBaseMs < 0) {
      throw new RangeError("Invalid RPC timeout or retry settings");
    }
  }

  async getBlockNumber(signal?: AbortSignal): Promise<BlockTag> {
    const result = await this.call({ method: "eth_blockNumber" }, signal);
    if (typeof result !== "string" || !/^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(result)) {
      throw new RpcError("protocol", "RPC returned an invalid block number");
    }
    return result as BlockTag;
  }

  async call(call: RpcCall, signal?: AbortSignal): Promise<unknown> {
    const request = this.#request(call);
    return this.#retry(async () => {
      const result = parseResponse(await this.#post(request, signal), request.id);
      if (!result.ok) throw result.error;
      return result.result;
    }, signal);
  }

  async batch(calls: readonly RpcCall[], signal?: AbortSignal): Promise<RpcResult[]> {
    const requests = calls.map((call) => this.#request(call));
    const chunks: Promise<RpcResult[]>[] = [];
    for (let index = 0; index < requests.length; index += this.#options.batchSize) {
      chunks.push(this.#batchChunk(requests.slice(index, index + this.#options.batchSize), signal));
    }
    return (await Promise.all(chunks)).flat();
  }

  #request(call: RpcCall): Request {
    const id = this.#nextId++;
    if (call.method === "eth_blockNumber") return { jsonrpc: "2.0", id, method: "eth_blockNumber" };
    if (call.method === "eth_call") {
      const [{ to, data }, block] = call.params;
      return { jsonrpc: "2.0", id, method: "eth_call", params: [{ to, data }, block] };
    }
    throw new RpcError("protocol", "RPC method is outside the read-only allowlist");
  }

  async #batchChunk(requests: Request[], signal?: AbortSignal): Promise<RpcResult[]> {
    const results = new Map<number, RpcResult>();
    let pending = requests;
    for (let attempt = 0; pending.length !== 0; attempt++) {
      const responses = await this.#batchAttempt(pending, signal);
      pending = pending.filter(({ id }, index) => {
        const response = responses[index];
        results.set(id, response);
        return !response.ok && response.error.retryable && attempt < this.#options.retries;
      });
      if (pending.length === 0) break;
      try {
        await retryDelay(this.#options.retryBaseMs * 2 ** attempt, signal);
      } catch (error) {
        if (!(error instanceof RpcError)) throw error;
        for (const { id } of pending) results.set(id, { ok: false, error });
        break;
      }
    }
    return requests.map(({ id }) => results.get(id)!);
  }

  async #batchAttempt(requests: Request[], signal?: AbortSignal): Promise<RpcResult[]> {
    try {
      const body = await this.#post(requests, signal);
      if (!Array.isArray(body)) {
        throw responseError(body) ?? new RpcError("protocol", "Expected an RPC batch array");
      }
      const byId = new Map<number, unknown>();
      for (const value of body as unknown[]) {
        if (isObject(value) && typeof value.id === "number") {
          byId.set(value.id, byId.has(value.id) ? null : value);
        }
      }
      return requests.map(({ id }) => parseResponse(byId.get(id), id));
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return requests.map(() => ({ ok: false, error }));
    }
  }

  async #retry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof RpcError) || !error.retryable || attempt >= this.#options.retries) throw error;
        await retryDelay(this.#options.retryBaseMs * 2 ** attempt, signal);
      }
    }
  }

  async #post(payload: Request | Request[], signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new RpcError("aborted", "RPC request aborted");
    const timeout = AbortSignal.timeout(this.#options.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.#options.transport(this.#options.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: requestSignal,
      });
      if (!response.ok) {
        const code = response.status;
        throw new RpcError("http", `RPC HTTP ${code}`, code, code === 408 || code === 429 || code >= 500);
      }
      return await response.json() as unknown;
    } catch (error) {
      if (signal?.aborted) throw new RpcError("aborted", "RPC request aborted");
      if (timeout.aborted) throw new RpcError("timeout", "RPC request timed out", undefined, true);
      if (error instanceof RpcError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof SyntaxError) throw new RpcError("protocol", `Invalid RPC JSON: ${message}`);
      const cause = error instanceof Error ? error.cause : null;
      const causeCode = isObject(cause) && typeof cause.code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(cause.code)
        ? ` (${cause.code})`
        : "";
      throw new RpcError("transport", `RPC transport failed: ${message}${causeCode}`, undefined, true);
    }
  }
}
