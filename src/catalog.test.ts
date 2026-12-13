import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ZELDOC_COMPAT,
  applyAllowlist,
  buildThinkingLevelMap,
  catalogToModels,
  isChatCatalogEntry,
  parseCatalogPayload,
} from "./catalog.ts";

const CATALOG_FIXTURE = {
  data: [
    {
      id: "zdev",
      mode: "chat",
      limits: { context: 983_040, output: 262_144 },
      pricing: { input: "0", output: "0", cache_read: "0", cache_write: null },
      capabilities: {
        tool_calls: true,
        reasoning: true,
        vision: true,
        pdf_input: false,
        prompt_caching: true,
        reasoning_efforts: ["none", "low", "high", "max"],
      },
    },
    {
      id: "anthropic/claude-opus-5.5",
      mode: "chat",
      limits: { context: 1_000_000, output: 128_000 },
      pricing: {
        input: "5.25",
        output: "26.25",
        cache_read: "0.525",
        cache_write: "6.5625",
      },
      capabilities: {
        tool_calls: true,
        reasoning: true,
        vision: true,
        pdf_input: true,
        prompt_caching: true,
        reasoning_efforts: ["low", "medium", "high", "max"],
      },
    },
    {
      id: "zeldoc/auto",
      mode: "chat",
      limits: { context: 1_000_000, output: 16_384 },
      pricing: {
        input: null,
        output: null,
        cache_read: null,
        cache_write: null,
      },
      capabilities: {
        tool_calls: true,
        reasoning: true,
        vision: true,
        pdf_input: false,
        prompt_caching: false,
        reasoning_efforts: [],
      },
    },
    {
      id: "vendor/image-chat-pro",
      mode: "chat",
      limits: { context: 128_000, output: 8_192 },
      pricing: { input: "1", output: "2", cache_read: null, cache_write: null },
      capabilities: {
        tool_calls: true,
        reasoning: false,
        vision: true,
        pdf_input: false,
        prompt_caching: false,
        reasoning_efforts: [],
      },
    },
    {
      id: "zeldoc/qwen3-embedding-4b",
      mode: "embedding",
      limits: { context: 40_960, output: null },
      pricing: { input: "0", output: "0", cache_read: null, cache_write: null },
      capabilities: {
        tool_calls: false,
        reasoning: false,
        vision: false,
        pdf_input: false,
        prompt_caching: false,
        reasoning_efforts: [],
      },
    },
    {
      id: "untyped-chat-model",
      mode: null,
      limits: { context: null, output: null },
      pricing: {
        input: "not-a-number",
        output: "-5",
        cache_read: null,
        cache_write: null,
      },
      capabilities: {},
    },
    {
      id: "untyped-whisper-v3",
      mode: null,
      limits: { context: null, output: null },
      pricing: {},
      capabilities: {},
    },
    { id: "" },
    null,
  ],
};

describe("parseCatalogPayload & catalogToModels", () => {
  it("parses valid entries and skips malformed rows", () => {
    const entries = parseCatalogPayload(CATALOG_FIXTURE);
    assert.equal(entries.length, 7);
    assert.deepEqual(
      entries.map((e) => e.id),
      [
        "zdev",
        "anthropic/claude-opus-5.5",
        "zeldoc/auto",
        "vendor/image-chat-pro",
        "zeldoc/qwen3-embedding-4b",
        "untyped-chat-model",
        "untyped-whisper-v3",
      ],
    );
  });

  it("filters by explicit mode and only falls back to name heuristics when mode is null", () => {
    const entries = parseCatalogPayload(CATALOG_FIXTURE);
    const chat = entries.filter(isChatCatalogEntry);
    assert.deepEqual(
      chat.map((e) => e.id),
      [
        "zdev",
        "anthropic/claude-opus-5.5",
        "zeldoc/auto",
        "vendor/image-chat-pro",
        "untyped-chat-model",
      ],
    );
    // applyAllowlist without allowlist preserves explicit chat models even with "image" in id.
    assert.deepEqual(
      applyAllowlist(
        chat.map((e) => e.id),
        undefined,
      ),
      [
        "zdev",
        "anthropic/claude-opus-5.5",
        "zeldoc/auto",
        "vendor/image-chat-pro",
        "untyped-chat-model",
      ],
    );
    assert.deepEqual(
      applyAllowlist(
        chat.map((e) => e.id),
        ["zdev", "claude"],
      ),
      ["zdev", "anthropic/claude-opus-5.5"],
    );
  });

  it("maps limits, pricing, vision, thinkingLevelMap, and gateway compat", () => {
    const entries =
      parseCatalogPayload(CATALOG_FIXTURE).filter(isChatCatalogEntry);
    const models = new Map(catalogToModels(entries).map((m) => [m.id, m]));

    const zdev = models.get("zdev");
    assert.ok(zdev);
    assert.equal(zdev.contextWindow, 983_040);
    assert.equal(zdev.maxTokens, 262_144);
    assert.equal(zdev.reasoning, true);
    assert.deepEqual(zdev.input, ["text", "image"]);
    assert.deepEqual(zdev.cost, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    assert.deepEqual(zdev.thinkingLevelMap, {
      off: "none",
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
      xhigh: null,
      max: "max",
    });
    assert.deepEqual(zdev.compat, ZELDOC_COMPAT);

    const claude = models.get("anthropic/claude-opus-5.5");
    assert.ok(claude);
    assert.deepEqual(claude.cost, {
      input: 5.25,
      output: 26.25,
      cacheRead: 0.525,
      cacheWrite: 6.5625,
    });
    assert.equal(claude.thinkingLevelMap?.off, null);
    assert.equal(claude.thinkingLevelMap?.medium, "medium");

    // Empty reasoning_efforts with reasoning: true hides all picker levels instead of falling back to defaults.
    const auto = models.get("zeldoc/auto");
    assert.ok(auto);
    assert.equal(auto.reasoning, true);
    assert.deepEqual(auto.thinkingLevelMap, {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: null,
      xhigh: null,
      max: null,
    });

    // Missing limits & invalid prices fall back cleanly.
    const untyped = models.get("untyped-chat-model");
    assert.ok(untyped);
    assert.equal(untyped.contextWindow, 200_000);
    assert.equal(untyped.maxTokens, 16_384);
    assert.equal(untyped.reasoning, false);
    assert.equal(untyped.thinkingLevelMap, undefined);
    assert.deepEqual(untyped.input, ["text"]);
    assert.deepEqual(untyped.cost, {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it("maps 'off' directly when 'none' is absent", () => {
    assert.equal(buildThinkingLevelMap(["off", "low"]).off, "off");
  });
});
