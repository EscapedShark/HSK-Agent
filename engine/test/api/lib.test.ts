import assert from "node:assert/strict";
import test from "node:test";
import { getLanguage, setLanguage } from "../../web/i18n.js";
import { buildSvgPath, chainName, formatBps, formatNumber } from "../../web/lib.js";

test("market number and basis-point formatting preserve zero and show unavailable values", () => {
  assert.equal(formatNumber(12345.67891), "12,345.6789");
  assert.equal(formatNumber(12.345, 2), "12.35");
  assert.equal(formatNumber(0), "0");
  assert.equal(formatNumber(null), "—");
  assert.equal(formatNumber(Infinity), "—");
  assert.equal(formatBps(12.34), "+12.3 bps");
  assert.equal(formatBps(-12.34), "−12.3 bps");
  assert.equal(formatBps(0), "0 bps");
  assert.equal(formatBps(NaN), "—");
});

test("chart path draws gaps without connecting missing readings", () => {
  const start = Date.parse("2026-11-26T00:00:00.000Z");
  const x = (time: number) => (time - start) / 1000;
  const y = (gap: number) => 20 - gap;
  assert.equal(buildSvgPath([], x, y), "");
  assert.equal(buildSvgPath([
    { t: new Date(start).toISOString(), gapBps: 10 },
    { t: new Date(start + 10_000).toISOString(), gapBps: 0 },
    { t: new Date(start + 20_000).toISOString(), gapBps: null },
    { t: new Date(start + 30_000).toISOString(), gapBps: -10 },
    { t: "invalid", gapBps: 40 },
    { t: new Date(start + 40_000).toISOString(), gapBps: 20 },
  ], x, y), "M 0 10 L 10 20 M 30 30 M 40 0");
});

test("chain IDs map to both HSK networks and localize unknown networks", (context) => {
  const original = getLanguage();
  context.after(() => setLanguage(original));
  for (const [language, unknownNetwork] of [["en", "Unknown network"], ["zh-CN", "未知网络"]]) {
    setLanguage(language);
    assert.equal(chainName("0xb1"), "HSKChain");
    assert.equal(chainName(177), "HSKChain");
    assert.equal(chainName("0x85"), "HSKChain Testnet");
    assert.equal(chainName("133"), "HSKChain Testnet");
    assert.equal(chainName("0x1"), unknownNetwork);
    assert.equal(chainName(undefined), unknownNetwork);
  }
});
