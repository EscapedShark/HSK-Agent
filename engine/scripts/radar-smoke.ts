// One live, read-only radar scan against HSK Chain mainnet, printed as a compact summary.
// Reads only: eth_blockNumber/eth_call through the allowlisted RpcClient, Blockscout GETs and public
// exchange tickers. It never signs or sends a transaction and never loads a private key.
//
//   node scripts/radar-smoke.ts [--sizes 20,50,100] [--cache <file>] [--gas-gwei 500] [--json]
import { parseArgs } from "node:util";
import { ASSETS } from "../src/config.ts";
import type { Asset } from "../src/config.ts";
import { RpcClient } from "../src/chain/rpc.ts";
import { createFeedClient } from "../src/feeds/index.ts";
import { computeReference } from "../src/reference.ts";
import { createRadar } from "../src/radar/index.ts";
import type { RadarPrices, RadarScan, RankedPool, RoundTrip } from "../src/radar/index.ts";

// Approximate exchange prices on 2026-11-27 (HSK 0.0800, ETH ~1,743, BTC ~61,790 USDT), used only for an
// asset whose live exchange reference cannot be formed (fewer than two fresh tickers).
const FALLBACK_PRICES: Record<Asset, number> = { WHSK: 0.08, WETH: 1740, WBTC: 61_800 };

const priceSources: Partial<Record<Asset, string>> = {};

async function exchangePrices(): Promise<RadarPrices> {
  const samples = await createFeedClient().poll();
  const nowMs = Date.now();
  const prices: RadarPrices = {};
  for (const asset of ASSETS) {
    const tickers = samples.filter(({ config }) => config.asset === asset).map(({ ticker }) => ticker);
    const { mid } = computeReference(tickers, nowMs);
    prices[asset] = mid ?? FALLBACK_PRICES[asset];
    priceSources[asset] = mid === null ? "hardcoded fallback" : `exchange median, ${tickers.filter(Boolean).length} tickers received`;
  }
  return prices;
}

const usd = (value: number | null | undefined, digits = 2) =>
  value == null ? "-" : `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const signed = (value: number | null | undefined, digits = 1) =>
  value == null ? "-" : `${value >= 0 ? "+" : ""}${value.toFixed(digits)}`;
const pad = (value: string, width: number) => value.padEnd(width);
const padStart = (value: string, width: number) => value.padStart(width);

function routeLine(route: RoundTrip): string {
  return `${route.buyVenue} -> ${route.sellVenue}: ${route.usdtIn} USDT -> ${route.whskBought.toFixed(4)} WHSK -> ` +
    `${route.usdtOut.toFixed(6)} USDT | gross ${signed(route.grossUsdt, 6)} (${signed(route.grossBps)} bps) | ` +
    `net ${signed(route.netUsdt, 6)} USDT (${signed(route.netBps)} bps)${route.exact ? "" : " [estimated leg]"}`;
}

function poolLine(pool: RankedPool, rank: number): string {
  const age = pool.ageHours === null ? "age ?" : pool.ageHours < 48 ? `${pool.ageHours.toFixed(1)} h old` : `${(pool.ageHours / 24).toFixed(0)} d old`;
  const flags = [pool.isMainPool ? "main" : null, pool.isNew ? "NEW" : null,
    pool.unpricedTokens.length ? `unpriced: ${pool.unpricedTokens.map(({ symbol, address }) => symbol ?? address).join(", ")}` : null]
    .filter(Boolean).join("; ");
  return `  ${padStart(String(rank), 2)}. ${pad(pool.label, 26)} ${padStart(usd(pool.depthUsd, 0), 12)}  ${pool.address}  ${age}${flags ? `  [${flags}]` : ""}`;
}

function printSummary(scan: RadarScan, elapsedMs: number) {
  console.log(`Radar scan: block ${scan.block ?? "?"} at ${new Date(scan.updatedAtMs).toISOString()} (${(elapsedMs / 1000).toFixed(1)} s)`);
  console.log(`Prices (USDT): ${ASSETS.map((asset) => `${asset} ${scan.prices[asset] ?? "-"} (${priceSources[asset] ?? "none"})`).join(", ")}`);
  const cross = scan.crossDex;
  if (cross) {
    console.log(`\nWHSK/USDT venues (sell sizes at ${cross.sizingPrice} from ${cross.sizingSource}):`);
    console.log(`  ${pad("venue", 15)} ${padStart("mid", 10)} ${padStart("vs HSKSwap", 11)} ${padStart("vs ref", 9)} ${padStart("depth", 12)} ${padStart("fee", 7)}`);
    for (const venue of cross.venues) {
      console.log(`  ${pad(venue.name, 15)} ${padStart(venue.mid?.toFixed(6) ?? "-", 10)} ${padStart(`${signed(venue.vsMainPoolBps)} bps`, 11)} ` +
        `${padStart(`${signed(venue.vsReferenceBps)} bps`, 9)} ${padStart(usd(venue.depthUsd), 12)} ${padStart(`${venue.feeBps} bps`, 7)}` +
        `${venue.verified ? "" : "  [not verified]"}`);
    }
    console.log(`\nRound trips (gas ${cross.gas.gasHsk} HSK = ${usd(cross.gas.gasUsdt, 4)} per 2-swap trip at ${cross.gas.gasPriceGwei} gwei):`);
    for (const size of cross.sizes) {
      const best = size.best;
      console.log(`  ${padStart(String(size.sizeUsdt), 5)} USDT  ${best ? routeLine(best) : "no route"}  ${size.profitable ? "PROFITABLE" : "no profitable route"}`);
    }
    console.log(`  executable by Nunchi: ${cross.executableByNunchi} (${cross.executableReason})`);
  } else {
    console.log("\nCross-venue section unavailable (see errors).");
  }
  console.log(`\nHSKSwap V3 pools: ${scan.poolCount} total; top ${Math.min(5, scan.pools.length)} by depth:`);
  scan.pools.slice(0, 5).forEach((pool, index) => console.log(poolLine(pool, index + 1)));
  console.log(`New pools (last 24 h): ${scan.newPools.length === 0 ? "none" : ""}`);
  scan.newPools.forEach((pool, index) => console.log(poolLine(pool, index + 1)));
  console.log(`\nErrors: ${scan.errors.length === 0 ? "none" : ""}`);
  for (const { source, message } of scan.errors) console.log(`  [${source}] ${message}`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      sizes: { type: "string" },
      cache: { type: "string" },
      "gas-gwei": { type: "string" },
      json: { type: "boolean", default: false },
    },
  });
  const sizesUsdt = values.sizes?.split(",").map(Number);
  const gasPriceGwei = values["gas-gwei"] === undefined ? undefined : Number(values["gas-gwei"]);
  const radar = createRadar({
    rpc: new RpcClient({ timeoutMs: 10_000 }),
    fetch,
    now: Date.now,
    getPrices: exchangePrices,
    cachePath: values.cache,
    sizesUsdt,
    gasPriceGwei,
  });
  const started = Date.now();
  const scan = await radar.scan();
  if (values.json) console.log(JSON.stringify(scan, null, 2));
  else printSummary(scan, Date.now() - started);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
