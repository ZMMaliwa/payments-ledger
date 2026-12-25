const rand = new Intl.NumberFormat("en-ZA", { style: "currency", currency: "ZAR" });
export const money = (cents: number) => rand.format(cents / 100);

/** Reads "1 250,50" or "1250.5" as cents without floating point. Null if it isn't an amount. */
export function readMoney(text: string): number | null {
  const match = /^(\d{1,9})(?:[.,](\d{1,2}))?$/.exec(text.replace(/[\sR]/g, ""));
  if (!match) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents > 0 ? cents : null;
}
