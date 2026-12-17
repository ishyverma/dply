import { expect, test } from "vitest";
import { findPrice, type Prices } from "../src/aws/prices.js";
import { describeEstimate, dollars, monthlyCost, usage } from "../src/estimate.js";

const list = (items: Record<string, [from: string, usd: string][]>) => ({
  products: Object.fromEntries(Object.keys(items).map((name) => [name, { attributes: { usagetype: name } }])),
  terms: {
    OnDemand: Object.fromEntries(
      Object.entries(items).map(([name, tiers]) => [
        name,
        { term: { priceDimensions: Object.fromEntries(tiers.map(([beginRange, USD], i) => [i, { beginRange, pricePerUnit: { USD } }])) } },
      ]),
    ),
  },
});

test("finds a price with or without a region code", () => {
  expect(findPrice(list({ Reads: [["0", "0.5"]] }), "Reads")).toBe(0.5);
  expect(findPrice(list({ "APS3-Reads": [["0", "0.6"]] }), "Reads")).toBe(0.6);
});

test("ignores similar products and free tiers", () => {
  const prices = list({
    "IA-Reads": [["0", "9"]],
    "Global-Reads": [["0", "9"]],
    "Tables-Reads": [["0", "9"]],
    "EU-Reads": [["100", "0.4"], ["10", "0.5"], ["0", "0"]],
  });
  expect(findPrice(prices, "Reads")).toBe(0.5);
  expect(() => findPrice(prices, "Writes")).toThrow("no entry");
});

// us-east-1, 14 December 2026
const prices: Prices = {
  serverRequest: 0.0000002,
  serverGbSecond: 0.0000133334,
  storageGbMonth: 0.023,
  storageRead: 0.0000004,
  tableRead: 0.000000125,
  queueRequest: 0.0000005,
  logGb: 0.5,
  trafficGb: 0.085,
  cdnRequest: 0.0000012,
  cdnFunction: 0.0000001,
};

test("adds up a month by hand-checked numbers", () => {
  // 0.20 requests + 2.67 server time + 0.40 file reads + 0.125 table reads + 0.33 queue
  // + 0.48 logs + 8.11 traffic + 7.20 CDN requests + 0.10 CDN functions
  expect(monthlyCost(prices, usage(1_000_000, 0), false)).toBeCloseTo(19.6, 1);
  // Only the reads have no free allowance.
  expect(monthlyCost(prices, usage(1_000_000, 0), true)).toBeCloseTo(0.525, 3);
});

test("an idle app costs only its storage within the free allowance", () => {
  expect(monthlyCost(prices, usage(0, 1024 ** 3), true)).toBeCloseTo(0.023, 5);
});

test("never shows a small cost as free", () => {
  expect(dollars(0.004)).toBe("under $0.01");
  expect(dollars(1234.5)).toBe("$1,234.50");
  expect(describeEstimate(prices, 1, "us-east-1")).toMatch(/No visitors +under \$0\.01 +\$0\.33/);
});

test("a static site costs nothing for a server, and an API nothing for files", async () => {
  const { usage } = await import("../src/estimate.js");
  const site = usage(1_000_000, 0, { memoryMb: 1024, kind: "static" });
  expect(site).toMatchObject({ serverRequest: 0, serverGbSecond: 0, queueRequest: 0, logGb: 0, cdnRequest: 6_000_000, cdnFunction: 1_000_000 });
  const api = usage(1_000_000, 0, { memoryMb: 512, kind: "server" });
  expect(api).toMatchObject({ serverRequest: 1_000_000, serverGbSecond: 100_000, storageRead: 0, tableRead: 0, cdnRequest: 1_000_000 });
});
