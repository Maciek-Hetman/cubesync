/** Parses a base-10 signed 64-bit integer with an optional sign, or returns null. */
export function parseInt64(value: string): bigint | null {
  if (!/^[+-]?\d+$/.test(value)) return null;
  const parsed = BigInt(value);
  return BigInt.asIntN(64, parsed) === parsed ? parsed : null;
}
