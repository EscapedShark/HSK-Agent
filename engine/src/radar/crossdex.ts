// Pure functions over a VenueSnapshot: venue mids and deviations, and for each order size the best
// two-venue round trip (buy WHSK with X USDT on venue A, sell exactly that WHSK on venue B) after gas.
// Nothing here touches the network; exact second-leg quotes come from readSellLegs in venues.ts.
import { USDT } from "../config.ts";
import { MAIN_VENUE_ID, WHSK, fromRaw } from "./venues.ts";
import type { SellLegQuote, SellLegRequest, SizingSource, VenueId, VenueReading, VenueSnapshot } from "./venues.ts";

export const DEFAULT_GAS_UNITS_PER_SWAP = 150_000;
export const DEFAULT_GAS_PRICE_GWEI = 500;
export const ROUND_TRIP_SWAPS = 2;
export const NOT_EXECUTABLE_REASON =
  "Nunchi's AgentExecutor only swaps on owner-whitelisted HSKSwap V3 pools, one pool per call through the V3 swap " +
  "callback. It cannot call DODO, Solidly or V2 pairs, or chain a buy and a sell across venues, so these routes are " +
  "measurements only.";

export interface GasCostParams {
  /** HSK (gas token) price in USDT. */
  hskPriceUsdt: number;
  gasPriceGwei?: number;
  gasUnitsPerSwap?: number;
  swaps?: number;
}

export interface GasCost {
  swaps: number;
  gasUnitsPerSwap: number;
  gasPriceGwei: number;
  gasHsk: number;
  hskPriceUsdt: number;
  gasUsdt: number;
}

export interface RoundTrip {
  sizeUsdt: number;
  buyVenue: VenueId;
  sellVenue: VenueId;
  usdtInRaw: string;
  whskBoughtRaw: string;
  usdtOutRaw: string;
  usdtIn: number;
  whskBought: number;
  usdtOut: number;
  grossUsdt: number;
  grossBps: number;
  gasUsdt: number;
  netUsdt: number;
  netBps: number;
  /** False when the sell leg was scaled from the venue's reference-sized sell quote instead of quoted exactly. */
  exact: boolean;
}

export interface SizeRoutes {
  sizeUsdt: number;
  /** Highest-net route for this size, profitable or not; null when no route could be evaluated. */
  best: RoundTrip | null;
  /** True only when `best` clears gas (netUsdt > 0). */
  profitable: boolean;
  /** Every evaluated route, highest net first. */
  routes: RoundTrip[];
  errors: string[];
}

export interface CrossDexVenue extends VenueReading {
  /** (mid / HSKSwap main-pool mid - 1) in bps. */
  vsMainPoolBps: number | null;
  /** (mid / exchange reference - 1) in bps. */
  vsReferenceBps: number | null;
}

export interface CrossDexOptions {
  /** Exact second-leg quotes from readSellLegs. Missing legs are estimated and flagged exact: false. */
  legs?: readonly SellLegQuote[];
  gasPriceGwei?: number;
  gasUnitsPerSwap?: number;
  /** Defaults to the snapshot's reference price, then its sizing price (the HSKSwap mid). */
  hskPriceUsdt?: number | null;
}

export interface CrossDexReport {
  block: number;
  referencePrice: number | null;
  sizingPrice: number;
  sizingSource: SizingSource;
  mainPoolMid: number | null;
  venues: CrossDexVenue[];
  sizes: SizeRoutes[];
  /** Highest-net route across all sizes. */
  best: RoundTrip | null;
  anyProfitable: boolean;
  gas: GasCost;
  executableByNunchi: false;
  executableReason: string;
  errors: string[];
}

function isPositive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function nonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be a non-negative number`);
  return value;
}

/** Gas for `swaps` swaps: swaps × gasUnitsPerSwap × gasPriceGwei × 1e-9 HSK, valued at hskPriceUsdt. */
export function gasCost(params: GasCostParams): GasCost {
  const swaps = nonNegative("swaps", params.swaps ?? ROUND_TRIP_SWAPS);
  const gasUnitsPerSwap = nonNegative("gasUnitsPerSwap", params.gasUnitsPerSwap ?? DEFAULT_GAS_UNITS_PER_SWAP);
  const gasPriceGwei = nonNegative("gasPriceGwei", params.gasPriceGwei ?? DEFAULT_GAS_PRICE_GWEI);
  if (!isPositive(params.hskPriceUsdt)) throw new RangeError("hskPriceUsdt must be positive");
  const gasHsk = swaps * gasUnitsPerSwap * gasPriceGwei / 1e9;
  return { swaps, gasUnitsPerSwap, gasPriceGwei, gasHsk, hskPriceUsdt: params.hskPriceUsdt, gasUsdt: gasHsk * params.hskPriceUsdt };
}

export function deviationBps(price: number | null, base: number | null): number | null {
  return price !== null && base !== null && Number.isFinite(price) && isPositive(base) ? (price / base - 1) * 10_000 : null;
}

function mainPoolMid(snapshot: VenueSnapshot): number | null {
  const main = snapshot.venues.find(({ id }) => id === MAIN_VENUE_ID);
  return main?.verified ? main.mid : null;
}

export function venueDeviations(snapshot: VenueSnapshot): CrossDexVenue[] {
  const mainMid = mainPoolMid(snapshot);
  return snapshot.venues.map((venue) => ({
    ...venue,
    vsMainPoolBps: deviationBps(venue.mid, mainMid),
    vsReferenceBps: deviationBps(venue.mid, snapshot.referencePrice),
  }));
}

export function legKey(venue: VenueId, whskInRaw: string): string {
  return `${venue}:${whskInRaw}`;
}

/** The exact sells needed to evaluate every A → B route: each buy's WHSK output, sold on every other venue. */
export function legRequests(snapshot: VenueSnapshot): SellLegRequest[] {
  const requests = new Map<string, SellLegRequest>();
  const venues = snapshot.venues.filter(({ verified }) => verified);
  snapshot.sizesUsdt.forEach((_, index) => {
    for (const buyVenue of venues) {
      const buy = buyVenue.quotes[index]?.buy;
      if (!buy || BigInt(buy.amountOutRaw) === 0n) continue;
      for (const sellVenue of venues) {
        if (sellVenue.id === buyVenue.id) continue;
        requests.set(legKey(sellVenue.id, buy.amountOutRaw), { venue: sellVenue.id, whskInRaw: buy.amountOutRaw });
      }
    }
  });
  return [...requests.values()];
}

type LegOutput = { usdtOutRaw: bigint; exact: boolean } | { error: string };

function sellLegOutput(
  sellVenue: VenueReading,
  index: number,
  whskInRaw: string,
  legs: ReadonlyMap<string, SellLegQuote>,
): LegOutput {
  const leg = legs.get(legKey(sellVenue.id, whskInRaw));
  if (leg?.usdtOutRaw != null) return { usdtOutRaw: BigInt(leg.usdtOutRaw), exact: true };
  const sell = sellVenue.quotes[index]?.sell;
  const sellIn = sell ? BigInt(sell.amountInRaw) : 0n;
  if (sell && sellIn > 0n) {
    // Linear scaling of a concave curve: slightly optimistic when whskInRaw exceeds the quoted amount.
    return { usdtOutRaw: BigInt(sell.amountOutRaw) * BigInt(whskInRaw) / sellIn, exact: false };
  }
  return { error: leg?.error ?? sellVenue.quotes[index]?.sellError ?? "no sell quote" };
}

function whskText(raw: string): string {
  return /^\d+$/.test(raw) ? `${fromRaw(BigInt(raw), WHSK.decimals).toFixed(4)} WHSK` : `${raw} raw WHSK`;
}

function byNetDescending(a: RoundTrip, b: RoundTrip): number {
  return b.netUsdt - a.netUsdt || b.grossUsdt - a.grossUsdt;
}

function evaluateSize(
  snapshot: VenueSnapshot,
  index: number,
  legs: ReadonlyMap<string, SellLegQuote>,
  gasUsdt: number,
): SizeRoutes {
  const sizeUsdt = snapshot.sizesUsdt[index];
  const routes: RoundTrip[] = [];
  const errors: string[] = [];
  const venues = snapshot.venues.filter(({ verified }) => verified);
  for (const buyVenue of venues) {
    const buy = buyVenue.quotes[index]?.buy;
    if (!buy) continue;
    for (const sellVenue of venues) {
      if (sellVenue.id === buyVenue.id) continue;
      const output = sellLegOutput(sellVenue, index, buy.amountOutRaw, legs);
      if ("error" in output) {
        errors.push(`${buyVenue.id} → ${sellVenue.id} at ${sizeUsdt} USDT: ${output.error}`);
        continue;
      }
      const usdtInRaw = BigInt(buy.amountInRaw);
      const grossUsdt = fromRaw(output.usdtOutRaw - usdtInRaw, USDT.decimals);
      const usdtIn = fromRaw(usdtInRaw, USDT.decimals);
      const netUsdt = grossUsdt - gasUsdt;
      routes.push({
        sizeUsdt,
        buyVenue: buyVenue.id,
        sellVenue: sellVenue.id,
        usdtInRaw: buy.amountInRaw,
        whskBoughtRaw: buy.amountOutRaw,
        usdtOutRaw: output.usdtOutRaw.toString(),
        usdtIn,
        whskBought: fromRaw(BigInt(buy.amountOutRaw), WHSK.decimals),
        usdtOut: fromRaw(output.usdtOutRaw, USDT.decimals),
        grossUsdt,
        grossBps: grossUsdt / usdtIn * 10_000,
        gasUsdt,
        netUsdt,
        netBps: netUsdt / usdtIn * 10_000,
        exact: output.exact,
      });
    }
  }
  routes.sort(byNetDescending);
  const best = routes[0] ?? null;
  return { sizeUsdt, best, profitable: best !== null && best.netUsdt > 0, routes, errors };
}

/** Venue mids, deviations and the best round trip per size. Gas is 2 swaps unless overridden. */
export function evaluateCrossDex(snapshot: VenueSnapshot, options: CrossDexOptions = {}): CrossDexReport {
  const hskPriceUsdt = isPositive(options.hskPriceUsdt)
    ? options.hskPriceUsdt
    : snapshot.referencePrice ?? snapshot.sizingPrice;
  const gas = gasCost({ hskPriceUsdt, gasPriceGwei: options.gasPriceGwei, gasUnitsPerSwap: options.gasUnitsPerSwap });
  const legList = options.legs ?? [];
  const legs = new Map(legList.map((leg) => [legKey(leg.venue, leg.whskInRaw), leg]));
  const sizes = snapshot.sizesUsdt.map((_, index) => evaluateSize(snapshot, index, legs, gas.gasUsdt));
  const best = sizes.flatMap(({ best }) => best ? [best] : []).sort(byNetDescending)[0] ?? null;
  const legErrors = legList.flatMap(({ venue, whskInRaw, error }) => error === null
    ? []
    : [`exact sell of ${whskText(whskInRaw)} on ${venue}: ${error}`]);
  return {
    block: snapshot.block,
    referencePrice: snapshot.referencePrice,
    sizingPrice: snapshot.sizingPrice,
    sizingSource: snapshot.sizingSource,
    mainPoolMid: mainPoolMid(snapshot),
    venues: venueDeviations(snapshot),
    sizes,
    best,
    anyProfitable: sizes.some(({ profitable }) => profitable),
    gas,
    executableByNunchi: false,
    executableReason: NOT_EXECUTABLE_REASON,
    errors: [...legErrors, ...sizes.flatMap(({ errors }) => errors)],
  };
}
