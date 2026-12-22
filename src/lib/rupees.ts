/** "1500" / "1500.7" / "1500.75" → paisa string; null when invalid. */
export function rupeesToPaisaString(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return null;
  const [whole, fraction = ""] = trimmed.split(".");
  const paisa = BigInt(whole!) * BigInt(100) + BigInt((fraction + "00").slice(0, 2));
  return paisa.toString();
}
