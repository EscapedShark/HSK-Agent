import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_OPENAI_MODEL, loadOpenAIConfig, parseDotEnv, readDotEnv } from "../../src/agent/env.ts";

test("dotenv parses unquoted, single- and double-quoted values, escapes and comments", () => {
  const values = parseDotEnv([
    "\ufeff# comment",
    " export OPENAI_MODEL = tool-model # trailing note ",
    "OPENAI_API_KEY = 'fixture#key' # trailing note",
    String.raw`OTHER="a\"b\\c\n#inside" # trailing note`,
    "EMPTY = # set, but empty",
    "BAD='unterminated",
    "INVALID LINE",
  ].join("\r\n"));
  assert.deepEqual({ ...values }, {
    OPENAI_MODEL: "tool-model", OPENAI_API_KEY: "fixture#key", OTHER: 'a"b\\c\n#inside', EMPTY: "",
  });
});

test("configuration prefers the project .env over process variables and tolerates a missing dotenv file", t => {
  const dir = mkdtempSync(join(tmpdir(), "hsk-agent-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, ".env");
  assert.deepEqual({ ...readDotEnv(path) }, {});
  assert.throws(() => loadOpenAIConfig({}, path), /设置 OPENAI_API_KEY/);
  // Without a .env file, the process environment is used.
  assert.deepEqual(loadOpenAIConfig({ OPENAI_API_KEY: "fixture-key" }, path), {
    apiKey: "fixture-key", model: DEFAULT_OPENAI_MODEL, endpoint: "https://api.openai.com/v1/chat/completions",
  });

  // A non-empty value in the project's .env wins, so a stale machine-wide key cannot override it.
  const original = "OPENAI_API_KEY='file-only-key'\nOPENAI_MODEL=file-model\nOPENAI_BASE_URL='http://127.0.0.1:8020/v1/'\n";
  writeFileSync(path, original, "utf8");
  assert.deepEqual(loadOpenAIConfig({ OPENAI_API_KEY: "stale-env-key", OPENAI_MODEL: "env-model" }, path), {
    apiKey: "file-only-key", model: "file-model", endpoint: "http://127.0.0.1:8020/v1/chat/completions",
  });
  assert.equal(loadOpenAIConfig({}, path).apiKey, "file-only-key");

  // An empty value in .env falls back to the process environment.
  writeFileSync(path, "OPENAI_API_KEY=\n", "utf8");
  assert.equal(loadOpenAIConfig({ OPENAI_API_KEY: "env-key" }, path).apiKey, "env-key");
  assert.throws(() => loadOpenAIConfig({ OPENAI_API_KEY: "" }, path), /设置 OPENAI_API_KEY/);
});

test("invalid base URL errors do not contain the configured key or raw URL", () => {
  const key = "private-fixture-value";
  const baseUrl = `https://${key}@api.example.test/v1`;
  assert.throws(() => loadOpenAIConfig({ OPENAI_API_KEY: key, OPENAI_BASE_URL: baseUrl, OPENAI_MODEL: "fixture" }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /OPENAI_BASE_URL/);
    assert.equal(error.stack?.includes(key), false);
    assert.equal(error.cause, undefined);
    return true;
  });
});
