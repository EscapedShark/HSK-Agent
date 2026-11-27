import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { dictionaries, getLanguage, onLanguageChange, setLanguage, t } from "../../web/i18n.js";

const web = new URL("../../web/", import.meta.url);
const markers = /\bdata-i18n(?:-placeholder|-title|-aria-label)?\s*=\s*["']([^"']+)["']/g;

function checkKeys(source: string, pattern: RegExp, filename: string) {
  for (const [, key] of source.matchAll(pattern)) {
    assert.ok(Object.hasOwn(dictionaries.en, key), `${filename} uses unknown translation key ${key}`);
  }
}

test("both dashboard languages define the same keys and placeholder names", () => {
  const englishKeys = Object.keys(dictionaries.en).sort();
  const chineseKeys = Object.keys(dictionaries["zh-CN"]).sort();
  assert.deepEqual(englishKeys, chineseKeys);
  const placeholders = (message: string) => [...message.matchAll(/\{(\w+)\}/g)].map(([, name]) => name).sort();
  for (const key of englishKeys) {
    assert.deepEqual(placeholders(dictionaries.en[key]), placeholders(dictionaries["zh-CN"][key]), key);
  }
});

test("dashboard HTML uses defined translation keys", () => {
  checkKeys(readFileSync(new URL("index.html", web), "utf8"), markers, "index.html");
});

test("dashboard JavaScript uses defined translation keys", () => {
  for (const filename of readdirSync(web).filter(name => name.endsWith(".js"))) {
    const source = readFileSync(new URL(filename, web), "utf8");
    checkKeys(source, /\bt\(\s*["']([^"']+)["']/g, filename);
    checkKeys(source, markers, filename);
  }
});

test("translations fill named placeholders and preserve the supplied values", (context) => {
  const original = getLanguage();
  context.after(() => setLanguage(original));
  const params = { edge: "+50.5 bps", amount: "0 USDT" };
  const rawServerError = "余额不足 {code} $&";

  setLanguage("en");
  assert.equal(t("scoreboard.totals", params), "Total vs exchange · +50.5 bps · 0 USDT");
  assert.equal(t("order.failed", { error: rawServerError }), `Action failed · ${rawServerError}`);

  setLanguage("zh-CN");
  assert.equal(t("scoreboard.totals", params), "相对交易所合计 · +50.5 bps · 0 USDT");
  assert.equal(t("market.sources", { count: 0 }), "报价来源 0 个");
});

test("language changes notify listeners after updating the active language", (context) => {
  const original = getLanguage();
  setLanguage("en");
  const calls: string[] = [];
  const unsubscribe = onLanguageChange((language: string) => {
    assert.equal(getLanguage(), language);
    calls.push(t("chat.title"));
  });
  context.after(() => {
    unsubscribe();
    setLanguage(original);
  });

  setLanguage("zh-CN");
  setLanguage("zh-CN");
  setLanguage("en");
  assert.deepEqual(calls, ["对话", "Chat"]);
});
