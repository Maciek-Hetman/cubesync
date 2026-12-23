export const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
export const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

const CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPACT = /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;

/**
 * Parses a UUID in any case (iOS sends uppercase) to canonical lowercase text.
 * Also accepts the urn:uuid:, braced, and undashed spellings.
 */
export function parseUUID(value: string): string | null {
  let text = value.toLowerCase();
  if (text.length === 45 && text.startsWith("urn:uuid:")) text = text.slice(9);
  else if (text.length === 38 && text.startsWith("{") && text.endsWith("}")) text = text.slice(1, -1);
  if (CANONICAL.test(text)) return text;
  const compact = COMPACT.exec(text);
  return compact ? compact.slice(1).join("-") : null;
}
