import { expect, test } from "vitest";
import { readMoney } from "./money.ts";
test("reads money exactly, and refuses what isn't an amount", () => {
  expect(["19.99", "0,07", "R 1 250.5", "8"].map(readMoney)).toEqual([1999, 7, 125050, 800]);
  expect(["", "0", "-5", "1.234", "1e5", "abc"].map(readMoney)).toEqual([null, null, null, null, null, null]);
});
