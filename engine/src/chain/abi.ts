export const SELECTORS = {
  slot0: "0x3850c7bd",
  liquidity: "0x1a686502",
  quoteExactInputSingle: "0xc6a5026a",
  latestRoundData: "0xfeaf968c",
  decimals: "0x313ce567",
} as const;

const WORD_HEX_LENGTH = 64;
const WORD_BITS = 256;

function validateWidth(bits: number): void {
  if (!Number.isInteger(bits) || bits < 8 || bits > WORD_BITS || bits % 8 !== 0) {
    throw new RangeError("ABI integer width must be a multiple of eight between 8 and 256");
  }
}

export function encodeAddress(address: string): string {
  if (!/^0x[0-9a-f]{40}$/i.test(address)) throw new RangeError(`Invalid ABI address: ${address}`);
  return address.slice(2).toLowerCase().padStart(WORD_HEX_LENGTH, "0");
}

export function encodeUint(value: bigint, bits = WORD_BITS): string {
  return decodeUint(value, bits).toString(16).padStart(WORD_HEX_LENGTH, "0");
}

export function encodeInt(value: bigint, bits = WORD_BITS): string {
  validateWidth(bits);
  if (BigInt.asIntN(bits, value) !== value) throw new RangeError(`Value is outside int${bits}`);
  return encodeUint(BigInt.asUintN(WORD_BITS, value));
}

export function decodeWords(data: unknown, count: number): bigint[] {
  if (typeof data !== "string" || data.length !== 2 + count * WORD_HEX_LENGTH || !/^0x[0-9a-f]+$/i.test(data)) {
    throw new TypeError(`Expected ${count} ABI words`);
  }
  return Array.from({ length: count }, (_, index) => {
    const start = 2 + index * WORD_HEX_LENGTH;
    return BigInt(`0x${data.slice(start, start + WORD_HEX_LENGTH)}`);
  });
}

export function decodeUint(word: bigint, bits = WORD_BITS): bigint {
  validateWidth(bits);
  if (BigInt.asUintN(bits, word) !== word) throw new RangeError(`Word is outside uint${bits}`);
  return word;
}

export function decodeInt(word: bigint, bits = WORD_BITS): bigint {
  validateWidth(bits);
  const value = BigInt.asIntN(bits, word);
  if (BigInt.asUintN(WORD_BITS, value) !== word) throw new RangeError(`Word is outside int${bits}`);
  return value;
}

export function decodeAddress(word: bigint): string {
  return `0x${decodeUint(word, 160).toString(16).padStart(40, "0")}`;
}
