/**
 * Zeldoc.ai model catalog loader.
 *
 * Fetches `GET /v1/zeldoc/models` — the Zeldoc.ai public model catalog — which
 * returns every model the API key may call along with its resolved limits,
 * organization pricing (USD per 1M tokens), and capabilities (reasoning,
 * reasoning efforts, vision, tool calling). Aliases such as `zdev` are already
 * resolved server-side, so model upgrades behind an alias propagate to Pi
 * automatically with no hardcoded overrides.
 */

import type {
  OpenAICompletionsCompat,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";

/** Zeldoc.ai API base URL. */
export const ZELDOC_BASE_URL = "https://api.zeldoc.ai/v1";

/** Environment variable holding the Zeldoc.ai API key. */
export const ZELDOC_API_KEY_ENV = "ZELDOC_API_KEY";

/** Network and response-size limits. */
export const FETCH_TIMEOUT_MS = 15_000;
const MAX_ZELDOC_RESPONSE_BYTES = 1_000_000;

/** Fallback limits when a catalog entry omits them. */
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 16_384;

/**
 * Fallback non-chat substrings used only when a catalog entry has `mode: null`
 * (for example a deployment without metadata). Entries with an explicit `mode`
 * are filtered directly by `mode === "chat"`.
 */
const NON_CHAT_PATTERNS = [
  "image",
  "whisper",
  "transcribe",
  "realtime",
  "translate",
  "embedding",
] as const;

/** Pi thinking levels, in cycle order. */
const PI_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Gateway-level compatibility settings for `https://api.zeldoc.ai/v1`.
 *
 * These describe Zeldoc.ai's LiteLLM gateway behavior (OpenAI-compatible
 * `/v1/chat/completions` with `drop_params: true`), not any individual model:
 * - `thinkingFormat: "openai"` forwards `reasoning_effort` (including `"none"`
 *   when mapped for `off`), whereas `"deepseek"` sends `thinking.type` which
 *   LiteLLM drops on self-hosted `hosted_vllm/` deployments.
 * - `supportsStore` and `supportsLongCacheRetention` avoid OpenAI-only fields
 *   that the gateway drops.
 * - `supportsStrictMode: false` matches LiteLLM stripping `tools[].function.strict`
 *   on `hosted_vllm/`.
 */
export const ZELDOC_COMPAT: OpenAICompletionsCompat = {
  thinkingFormat: "openai",
  supportsReasoningEffort: true,
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsLongCacheRetention: false,
  maxTokensField: "max_tokens",
  supportsStrictMode: false,
};

/** One entry from `GET /v1/zeldoc/models`. */
export interface ZeldocCatalogEntry {
  id: string;
  mode: string | null;
  limits: {
    context: number | null;
    output: number | null;
  };
  pricing: {
    input: string | null;
    output: string | null;
    cache_read: string | null;
    cache_write: string | null;
  };
  capabilities: {
    tool_calls: boolean;
    reasoning: boolean;
    vision: boolean;
    pdf_input: boolean;
    prompt_caching: boolean;
    reasoning_efforts: string[];
  };
}

/** A Zeldoc.ai chat model ready for `pi.registerProvider`. */
export interface ZeldocModel {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  input: ("text" | "image")[];
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
  compat: OpenAICompletionsCompat;
}

/**
 * Offline placeholder registered synchronously before the first network refresh
 * completes, so `pi --model zeldoc/zdev` resolves immediately on a fresh install.
 * Replaced by live `/v1/zeldoc/models` metadata on refresh.
 */
export function seedModels(): ZeldocModel[] {
  return [
    {
      id: "zdev",
      name: "zdev",
      reasoning: true,
      thinkingLevelMap: buildThinkingLevelMap(["none", "low", "high", "max"]),
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 983_040,
      maxTokens: 262_144,
      compat: ZELDOC_COMPAT,
    },
  ];
}

/**
 * Keep only ids matching the user's `zeldoc.models` allowlist (substring match,
 * case-sensitive). When no allowlist is configured, returns all ids unchanged.
 */
export function applyAllowlist(
  ids: string[],
  allowlist: string[] | undefined,
): string[] {
  if (!allowlist) return ids;
  return ids.filter((id) => allowlist.some((p) => id.includes(p)));
}

/**
 * Filter Zeldoc.ai model ids when `mode` metadata is unavailable (e.g. stored
 * snapshots or seeds). Applies the allowlist if set, otherwise excludes
 * obvious non-chat ids.
 */
export function filterModelIds(
  ids: string[],
  allowlist: string[] | undefined,
): string[] {
  if (allowlist) return applyAllowlist(ids, allowlist);
  return ids.filter(
    (id) => !NON_CHAT_PATTERNS.some((p) => id.toLowerCase().includes(p)),
  );
}

/** Parse a JSON response while enforcing an uncompressed size limit. */
async function readJsonResponse(
  res: Response,
  maxBytes: number,
): Promise<unknown> {
  const contentLength = Number(res.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`response too large (${contentLength} bytes)`);
  }
  if (!res.body) throw new Error("response body is empty");

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(`response too large (more than ${maxBytes} bytes)`);
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseEntry(raw: unknown): ZeldocCatalogEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;

  const limits = isRecord(raw.limits) ? raw.limits : {};
  const pricing = isRecord(raw.pricing) ? raw.pricing : {};
  const capabilities = isRecord(raw.capabilities) ? raw.capabilities : {};
  const efforts = Array.isArray(capabilities.reasoning_efforts)
    ? capabilities.reasoning_efforts.filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      )
    : [];

  return {
    id: raw.id.trim(),
    mode: typeof raw.mode === "string" ? raw.mode : null,
    limits: {
      context: isPositiveSafeInteger(limits.context) ? limits.context : null,
      output: isPositiveSafeInteger(limits.output) ? limits.output : null,
    },
    pricing: {
      input: optionalString(pricing.input),
      output: optionalString(pricing.output),
      cache_read: optionalString(pricing.cache_read),
      cache_write: optionalString(pricing.cache_write),
    },
    capabilities: {
      tool_calls: capabilities.tool_calls === true,
      reasoning: capabilities.reasoning === true,
      vision: capabilities.vision === true,
      pdf_input: capabilities.pdf_input === true,
      prompt_caching: capabilities.prompt_caching === true,
      reasoning_efforts: efforts,
    },
  };
}

/** Parse and validate the raw JSON body of `GET /v1/zeldoc/models`. */
export function parseCatalogPayload(json: unknown): ZeldocCatalogEntry[] {
  if (!isRecord(json) || !Array.isArray(json.data)) return [];

  const entries: ZeldocCatalogEntry[] = [];
  for (const item of json.data) {
    const entry = parseEntry(item);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Fetch and validate the Zeldoc.ai model catalog from `/v1/zeldoc/models`. */
export async function fetchZeldocCatalog(
  apiKey: string,
  signal?: AbortSignal,
): Promise<ZeldocCatalogEntry[]> {
  const res = await fetch(`${ZELDOC_BASE_URL}/zeldoc/models`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal,
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const json = await readJsonResponse(res, MAX_ZELDOC_RESPONSE_BYTES);
  return parseCatalogPayload(json);
}

/** True when a catalog entry is a chat model usable by Pi. */
export function isChatCatalogEntry(entry: ZeldocCatalogEntry): boolean {
  if (entry.mode !== null) return entry.mode === "chat";
  return !NON_CHAT_PATTERNS.some((p) => entry.id.toLowerCase().includes(p));
}

/**
 * Build a Pi `thinkingLevelMap` from `/v1/zeldoc/models` `reasoning_efforts`.
 *
 * Zeldoc.ai uses `"none"` for thinking off; Pi uses `"off"`. Unsupported Pi
 * levels map to `null` (hidden from `/thinking`).
 */
export function buildThinkingLevelMap(efforts: string[]): ThinkingLevelMap {
  const set = new Set(efforts);
  const map: ThinkingLevelMap = {};
  map.off = set.has("none") ? "none" : set.has("off") ? "off" : null;
  for (const level of PI_LEVELS) {
    map[level] = set.has(level) ? level : null;
  }
  return map;
}

function parsePrice(value: string | null): number {
  if (value === null) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

/** Convert `/v1/zeldoc/models` chat entries into Pi `ZeldocModel` definitions. */
export function catalogToModels(entries: ZeldocCatalogEntry[]): ZeldocModel[] {
  return entries.map((entry): ZeldocModel => {
    const { reasoning, vision, reasoning_efforts } = entry.capabilities;
    // Always attach thinkingLevelMap when reasoning is true — including when
    // reasoning_efforts is [] (e.g. zeldoc/auto, where the router picks the
    // tier and an empty list intentionally hides the effort picker).
    const thinkingLevelMap = reasoning
      ? buildThinkingLevelMap(reasoning_efforts)
      : undefined;

    return {
      id: entry.id,
      name: entry.id,
      reasoning,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: vision ? ["text", "image"] : ["text"],
      cost: {
        input: parsePrice(entry.pricing.input),
        output: parsePrice(entry.pricing.output),
        cacheRead: parsePrice(entry.pricing.cache_read),
        cacheWrite: parsePrice(entry.pricing.cache_write),
      },
      contextWindow: entry.limits.context ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: entry.limits.output ?? DEFAULT_MAX_TOKENS,
      compat: ZELDOC_COMPAT,
    };
  });
}
