export function stringifyJson(value: unknown): string {
  return JSON.stringify(value, (_, field) => typeof field === 'bigint' ? field.toString() : field);
}

const BIGINT_FIELDS = new Set([
  'amountInRaw', 'amountOutRaw', 'minAmountOutRaw', 'expectedOutRaw', 'filledInRaw', 'filledOutRaw',
  'usdtPerPeriodRaw', 'inventoryRaw', 'costBasisUsdtRaw',
]);

export function parseStateJson<T>(json: string): T {
  return JSON.parse(json, function (key, value) {
    // A monitor QuoteRecord carries the RPC's original decimal strings.
    if (typeof value === 'string' && BIGINT_FIELDS.has(key) && typeof this.sqrtPriceX96After !== 'string') {
      return BigInt(value);
    }
    return value;
  }) as T;
}
