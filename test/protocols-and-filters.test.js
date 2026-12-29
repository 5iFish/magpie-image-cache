import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_OPTIONS,
  matchesAgent,
  matchesModel,
  matchesProtocol,
  normalizeOptions,
} from "../src/config.js";
import { createOnRequest, onRequest, resetCacheRegistry } from "../src/hooks.js";
import { formatDataUrl, parseDataUrl } from "../src/protocols.js";
import { makeLargePng, makeSmallPng, withTempDir } from "./fixtures.js";

afterEach(() => {
  resetCacheRegistry();
});

describe("config normalization and matching", () => {
  test("package.json magpie.options matches DEFAULT_OPTIONS and every option has optionDocs", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.magpie.hooks).toBe("./src/hooks.js");
    expect(pkg.magpie.options).toEqual(DEFAULT_OPTIONS);
    expect(pkg.magpie.options.gatewayTimeoutMs).toBe(15000);
    for (const key of Object.keys(DEFAULT_OPTIONS)) {
      expect(typeof pkg.magpie.optionDocs[key]).toBe("string");
      expect(pkg.magpie.optionDocs[key].trim().length).toBeGreaterThan(0);
    }
  });

  test("package.json magpie.summary is bilingual (single-line, <= 300 UTF-8 bytes) and magpie.icon is valid base64 SVG", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.magpie.summary).toBeObject();
    for (const lang of ["en", "zh"]) {
      const value = pkg.magpie.summary[lang];
      expect(typeof value).toBe("string");
      expect(value.trim().length).toBeGreaterThan(0);
      expect(value).not.toMatch(/[\r\n]/);
      expect(Buffer.byteLength(value, "utf8")).toBeLessThanOrEqual(300);
    }

    const prefix = "data:image/svg+xml;base64,";
    expect(typeof pkg.magpie.icon).toBe("string");
    expect(pkg.magpie.icon.startsWith(prefix)).toBe(true);
    const b64 = pkg.magpie.icon.slice(prefix.length);
    expect(b64.length).toBeGreaterThan(0);
    expect(b64).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const decodedBuf = Buffer.from(b64, "base64");
    expect(decodedBuf.toString("base64")).toBe(b64);
    const svg = decodedBuf.toString("utf8");
    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(decodedBuf.length).toBeLessThan(2048);
  });

  test("normalizes invalid values safely back to defaults", () => {
    const opts = normalizeOptions({
      enabled: "not-a-bool",
      protocols: "RESPONSES, Chat , anthropic",
      agents: "Codex, Claude",
      models: ["gpt-*", "claude-3.5-sonnet"],
      minBytes: -100,
      minSavingsPercent: 250,
      maxEdge: -5,
      outputFormat: "bmp",
      quality: 999,
      alphaBg: "javascript:alert(1)",
      diskCacheEviction: "random",
      concurrency: 999,
      selfTimeoutMs: 5,
      gatewayTimeoutMs: 10,
    });

    expect(opts.enabled).toBe(true);
    expect(opts.protocols).toEqual(["responses", "chat", "anthropic"]);
    expect(opts.agents).toEqual(["codex", "claude"]);
    expect(opts.models).toEqual(["gpt-*", "claude-3.5-sonnet"]);
    expect(opts.minBytes).toBe(0);
    expect(opts.minSavingsPercent).toBe(99);
    expect(opts.maxEdge).toBe(0);
    expect(opts.outputFormat).toBe("jpeg");
    expect(opts.quality).toBe(100);
    expect(opts.alphaBg).toBe(DEFAULT_OPTIONS.alphaBg);
    expect(opts.diskCacheEviction).toBe("lru");
    expect(opts.concurrency).toBe(16);
    expect(opts.selfTimeoutMs).toBe(50);
    expect(opts.gatewayTimeoutMs).toBe(1000);
  });

  test("matches protocol, agent, and model filters accurately", () => {
    expect(matchesProtocol("RESPONSES", ["responses"])).toBe(true);
    expect(matchesProtocol("gemini", ["*"])).toBe(true);
    expect(matchesProtocol("chat", ["responses"])).toBe(false);

    expect(matchesAgent("codex", [])).toBe(true);
    expect(matchesAgent("Codex", ["codex", "claude"])).toBe(true);
    expect(matchesAgent("other", ["codex"])).toBe(false);

    expect(matchesModel("gpt-5.2", [])).toBe(true);
    expect(matchesModel("gpt-5.2-codex", ["gpt-*"])).toBe(true);
    expect(matchesModel("claude-sonnet-4", ["gpt-*", "claude-*"])).toBe(true);
    expect(matchesModel("gemini-2.5-pro", ["gpt-*"])).toBe(false);
  });
});

describe("all 4 protocols scanning, replacement, error skipping & protected fields", () => {
  test("responses protocol: history + tool output + string/object image_url + skip errors + protected fields", async () => {
    const img1 = await makeLargePng(11);
    const img2 = await makeLargePng(12);
    const imgErr = await makeLargePng(13);
    const imgSmall = await makeSmallPng(14);
    expect(img1.buf.length).toBeGreaterThan(524288);

    await withTempDir(async (cacheDir) => {
      const protectedTools = [{ type: "function", name: "lookup", parameters: { type: "object" } }];
      const body = {
        model: "gpt-5",
        stream: true,
        tools: structuredClone(protectedTools),
        tool_choice: "auto",
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: "turn 1" },
              {
                type: "input_image",
                image_url: formatDataUrl(img1.mime, img1.b64),
                detail: "high",
              },
              {
                type: "input_image",
                image_url: "https://example.com/remote.png",
              },
            ],
          },
          {
            type: "function_call_output",
            call_id: "call_ok",
            output: [
              {
                type: "input_image",
                image_url: {
                  url: formatDataUrl(img2.mime, img2.b64),
                  detail: "low",
                },
              },
            ],
          },
          {
            type: "function_call_output",
            call_id: "call_err_flag",
            is_error: true,
            output: [
              {
                type: "input_image",
                image_url: formatDataUrl(imgErr.mime, imgErr.b64),
              },
            ],
          },
          {
            type: "custom_tool_call_output",
            call_id: "call_err_status",
            status: "failed",
            output: [
              {
                type: "input_image",
                image_url: formatDataUrl(imgErr.mime, imgErr.b64),
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "input_image",
                image_url: formatDataUrl(imgSmall.mime, imgSmall.b64),
              },
            ],
          },
        ],
      };

      const reports = [];
      const res = await onRequest(body, {
        protocol: "responses",
        agent: "codex",
        options: { cacheDir, protocols: ["responses"] },
        report: (code, count) => reports.push({ code, count }),
      });

      expect(res).toBe(body);
      expect(reports).toEqual([{ code: "ready", count: 2 }]);

      // String image_url stays string, detail preserved
      const part0 = body.input[0].content[1];
      expect(typeof part0.image_url).toBe("string");
      expect(part0.image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(part0.detail).toBe("high");

      // Remote URL untouched
      expect(body.input[0].content[2].image_url).toBe("https://example.com/remote.png");

      // Object image_url stays object, detail preserved
      const toolPart = body.input[1].output[0];
      expect(typeof toolPart.image_url).toBe("object");
      expect(toolPart.image_url.url.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(toolPart.image_url.detail).toBe("low");

      // Error results skipped
      expect(body.input[2].output[0].image_url).toBe(formatDataUrl(imgErr.mime, imgErr.b64));
      expect(body.input[3].output[0].image_url).toBe(formatDataUrl(imgErr.mime, imgErr.b64));

      // Small image skipped
      expect(body.input[4].content[0].image_url).toBe(formatDataUrl(imgSmall.mime, imgSmall.b64));

      // Protected fields untouched
      expect(body.model).toBe("gpt-5");
      expect(body.stream).toBe(true);
      expect(body.tools).toEqual(protectedTools);
      expect(body.tool_choice).toBe("auto");
    });
  });

  test("chat protocol: object & string image_url, skips error tool msg, preserves protected fields", async () => {
    const img1 = await makeLargePng(21);
    const img2 = await makeLargePng(22);

    await withTempDir(async (cacheDir) => {
      const body = {
        model: "gpt-4o",
        stream: false,
        functions: [{ name: "fn1" }],
        function_call: "auto",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image_url",
                image_url: {
                  url: formatDataUrl(img1.mime, img1.b64),
                  detail: "high",
                },
              },
              {
                type: "image_url",
                image_url: formatDataUrl(img1.mime, img1.b64),
              },
            ],
          },
          {
            role: "tool",
            is_error: true,
            content: [
              {
                type: "image_url",
                image_url: { url: formatDataUrl(img2.mime, img2.b64) },
              },
            ],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "chat",
        options: { cacheDir, protocols: ["chat"] },
      });

      expect(res).toBe(body);
      const p0 = body.messages[0].content[0];
      const p1 = body.messages[0].content[1];
      expect(p0.image_url.url.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(p0.image_url.detail).toBe("high");
      expect(typeof p1.image_url).toBe("string");
      expect(p1.image_url).toBe(p0.image_url.url); // deduped identical output
      // Error tool msg untouched
      expect(body.messages[1].content[0].image_url.url).toBe(formatDataUrl(img2.mime, img2.b64));
      expect(body.functions).toEqual([{ name: "fn1" }]);
      expect(body.function_call).toBe("auto");
    });
  });

  test("anthropic protocol: direct image + tool_result nested image + cache_control preserved + error skipped", async () => {
    const img1 = await makeLargePng(31);
    const img2 = await makeLargePng(32);
    const imgErr = await makeLargePng(33);

    await withTempDir(async (cacheDir) => {
      const body = {
        model: "claude-sonnet-4-20250514",
        stream: true,
        tools: [{ name: "screenshot", input_schema: { type: "object" } }],
        tool_choice: { type: "auto" },
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                cache_control: { type: "ephemeral" },
                source: {
                  type: "base64",
                  media_type: img1.mime,
                  data: img1.b64,
                },
              },
              {
                type: "image",
                source: {
                  type: "url",
                  url: "https://example.com/a.png",
                },
              },
            ],
          },
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "tu_1",
                content: [
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: img2.mime,
                      data: img2.b64,
                    },
                  },
                ],
              },
              {
                type: "tool_result",
                tool_use_id: "tu_err",
                is_error: true,
                content: [
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: imgErr.mime,
                      data: imgErr.b64,
                    },
                  },
                ],
              },
            ],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "anthropic",
        options: { cacheDir, protocols: ["*"] },
      });

      expect(res).toBe(body);
      const directImg = body.messages[0].content[0];
      expect(directImg.source.media_type).toBe("image/jpeg");
      expect(directImg.source.data.length).toBeLessThan(img1.b64.length);
      expect(directImg.cache_control).toEqual({ type: "ephemeral" });

      // URL image untouched
      expect(body.messages[0].content[1].source.url).toBe("https://example.com/a.png");

      // tool_result image compressed
      const trImg = body.messages[1].content[0].content[0];
      expect(trImg.source.media_type).toBe("image/jpeg");
      expect(trImg.source.data.length).toBeLessThan(img2.b64.length);

      // is_error tool_result untouched
      const trErrImg = body.messages[1].content[1].content[0];
      expect(trErrImg.source.media_type).toBe("image/png");
      expect(trErrImg.source.data).toBe(imgErr.b64);
    });
  });

  test("gemini protocol: inlineData + inline_data + functionResponse/function_response parts + protected config", async () => {
    const img1 = await makeLargePng(41);
    const img2 = await makeLargePng(42);
    const img3 = await makeLargePng(43);

    await withTempDir(async (cacheDir) => {
      const body = {
        model: "gemini-2.5-pro",
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        config: {
          tools: [{ functionDeclarations: [{ name: "snap" }] }],
          toolConfig: { mode: "ANY" },
        },
        contents: [
          {
            role: "user",
            parts: [
              {
                inlineData: {
                  mimeType: img1.mime,
                  data: img1.b64,
                },
              },
              {
                inline_data: {
                  mime_type: img2.mime,
                  data: img2.b64,
                },
              },
            ],
          },
          {
            role: "function",
            parts: [
              {
                functionResponse: {
                  name: "snap",
                  response: { ok: true },
                  parts: [
                    {
                      inlineData: {
                        mimeType: img3.mime,
                        data: img3.b64,
                      },
                    },
                  ],
                },
              },
              {
                function_response: {
                  name: "snap_snake",
                  response: { ok: true },
                  parts: [
                    {
                      inline_data: {
                        mime_type: img3.mime,
                        data: img3.b64,
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "gemini",
        options: { cacheDir, protocols: ["gemini"] },
      });

      expect(res).toBe(body);

      // CamelCase preserved
      expect(body.contents[0].parts[0].inlineData.mimeType).toBe("image/jpeg");
      expect(body.contents[0].parts[0].inlineData.data.length).toBeLessThan(img1.b64.length);
      expect(body.contents[0].parts[0].inline_data).toBeUndefined();

      // Snake_case preserved
      expect(body.contents[0].parts[1].inline_data.mime_type).toBe("image/jpeg");
      expect(body.contents[0].parts[1].inline_data.data.length).toBeLessThan(img2.b64.length);
      expect(body.contents[0].parts[1].inlineData).toBeUndefined();

      // Nested functionResponse & function_response parts replaced identically
      const frCamel = body.contents[1].parts[0].functionResponse.parts[0].inlineData;
      const frSnake = body.contents[1].parts[1].function_response.parts[0].inline_data;
      expect(frCamel.mimeType).toBe("image/jpeg");
      expect(frSnake.mime_type).toBe("image/jpeg");
      expect(frCamel.data).toBe(frSnake.data);

      // Protected fields untouched
      expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } });
      expect(body.config.tools).toEqual([{ functionDeclarations: [{ name: "snap" }] }]);
      expect(body.config.toolConfig).toEqual({ mode: "ANY" });
    });
  });
});

describe("filtering, includeHistory: false, dedup, and zero-rewrite fast path", () => {
  test("includeHistory: false only compresses the last message", async () => {
    const imgOld = await makeLargePng(51);
    const imgNew = await makeLargePng(52);

    await withTempDir(async (cacheDir) => {
      const body = {
        input: [
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(imgOld.mime, imgOld.b64) }],
          },
          {
            role: "user",
            content: [{ type: "input_image", image_url: formatDataUrl(imgNew.mime, imgNew.b64) }],
          },
        ],
      };

      const res = await onRequest(body, {
        protocol: "responses",
        options: { cacheDir, includeHistory: false },
      });

      expect(res).toBe(body);
      expect(body.input[0].content[0].image_url).toBe(formatDataUrl(imgOld.mime, imgOld.b64));
      expect(body.input[1].content[0].image_url.startsWith("data:image/jpeg;base64,")).toBe(true);
    });
  });

  test("returns undefined when disabled, protocol/agent/model mismatch, or no images replaced", async () => {
    const img = await makeLargePng(53);
    const small = await makeSmallPng(54);

    await withTempDir(async (cacheDir) => {
      const makeBody = (i) => ({
        model: "gpt-5",
        input: [{ role: "user", content: [{ type: "input_image", image_url: formatDataUrl(i.mime, i.b64) }] }],
      });

      expect(
        await onRequest(makeBody(img), {
          protocol: "responses",
          options: { cacheDir, enabled: false },
        })
      ).toBeUndefined();

      expect(
        await onRequest(makeBody(img), {
          protocol: "chat",
          options: { cacheDir, protocols: ["responses"] },
        })
      ).toBeUndefined();

      expect(
        await onRequest(makeBody(img), {
          protocol: "responses",
          agent: "claude",
          options: { cacheDir, agents: ["codex"] },
        })
      ).toBeUndefined();

      expect(
        await onRequest(makeBody(img), {
          protocol: "responses",
          options: { cacheDir, models: ["claude-*"] },
        })
      ).toBeUndefined();

      expect(
        await onRequest(makeBody(small), {
          protocol: "responses",
          options: { cacheDir },
        })
      ).toBeUndefined();
    });
  });

  test("in-request deduplication encodes duplicate image only once", async () => {
    const img = await makeLargePng(55);
    let encodeCount = 0;

    const { compressImage } = await import("../src/compress.js");
    const hook = createOnRequest({
      compressImage: async (...args) => {
        encodeCount++;
        return compressImage(...args);
      },
    });

    await withTempDir(async (cacheDir) => {
      const url = formatDataUrl(img.mime, img.b64);
      const body = {
        input: [
          { role: "user", content: [{ type: "input_image", image_url: url }] },
          { role: "user", content: [{ type: "input_image", image_url: url }] },
          { type: "function_call_output", output: [{ type: "input_image", image_url: url }] },
        ],
      };

      const res = await hook(body, {
        protocol: "responses",
        options: { cacheDir },
      });

      expect(res).toBe(body);
      expect(encodeCount).toBe(1);
      const u0 = body.input[0].content[0].image_url;
      const u1 = body.input[1].content[0].image_url;
      const u2 = body.input[2].output[0].image_url;
      expect(parseDataUrl(u0).mime).toBe("image/jpeg");
      expect(u0).toBe(u1);
      expect(u1).toBe(u2);
    });
  });
});
