import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";

const engine = resolve(import.meta.dirname, "../..");
const env = { ...process.env, NUNCHI_DATA_DIR: resolve(engine, "../research/data") };
function report(entry: string, args: string[]) {
  return execFileSync(process.execPath, [entry, ...args], { cwd: engine, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// Captured by running both public CLIs against the original Nov 11–26 CSVs before changing the loader.
test("the 15-day smart orders, stop events and auto-gap totals match the original CLI reports", () => {
  const smart = report("src/replay/run.ts", ["--asset", "all", "--side", "both"]);
  for (const row of [
    "| WHSK | buy | 83 | 57 | 65.06% | 45.37 | 51.07 | -43.27 | -41.38 | 11.89 | 10.83 |",
    "| WHSK | sell | 83 | 72 | 69.88% | 61.53 | 57.91 | -21.08 | -18.40 | 2.94 | 5.50 |",
    "| WETH | buy | 83 | 73 | 80.72% | 71.42 | 61.16 | -68.13 | -47.15 | 187.52 | 4.17 |",
    "| WETH | sell | 83 | 80 | 86.75% | 72.73 | 68.00 | -36.95 | -13.69 | 62.06 | 3.25 |",
    "| WBTC | buy | 83 | 58 | 60.24% | 113.05 | 113.61 | -40.09 | -25.50 | 181.94 | 0.00 |",
    "| WBTC | sell | 83 | 60 | 62.65% | 91.50 | 82.64 | -60.47 | -35.06 | 29.41 | 0.17 |",
    "| WHSK | 6 | 241.53 | 148.87 | 0.00 |",
    "| WETH | 18 | 97.91 | -53.82 | 0.00 |",
    "| WBTC | 13 | 125.23 | -32.29 | 0.00 |",
  ]) assert.ok(smart.includes(row), row);
  const auto = report("src/autogap/replay.ts", ["--asset", "all"]);
  for (const row of [
    "| WHSK | 8 | 6 | -1.54 | 0.40 | -1.14 | -114.12 |",
    "| WETH | 21 | 20 | 9.57 | 2.83 | 12.41 | 1240.52 |",
    "| WBTC | 9 | 7 | 4.21 | 2.17 | 6.38 | 637.58 |",
  ]) assert.ok(auto.includes(row), row);
});
