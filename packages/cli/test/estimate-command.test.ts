import { expect, test } from "vitest";
import { guessKind, profileOf, shapeOf, size } from "../src/commands/estimate.js";
import { monthlyCost, usage } from "../src/estimate.js";
import type { Measured } from "../src/measure.js";
import type { Prices } from "../src/aws/prices.js";

const measured = (over: Partial<Measured> = {}): Measured => ({
  url: "https://example.com/",
  bytes: 2 * 1024 * 1024,
  requests: 31,
  serverSeconds: 0.1234,
  largest: [],
  missed: 0,
  looksStatic: false,
  ...over,
});

test("shows sizes in the units people read bills in", () => {
  expect(size(512)).toBe("512 bytes");
  expect(size(2048)).toBe("2 KB");
  expect(size(3 * 1024 * 1024)).toBe("3.0 MB");
});

test("turns a measurement into what one view costs", () => {
  const profile = profileOf(measured());
  expect(profile).toEqual({ serverSeconds: 0.123, kilobytes: 2048, files: 30, logKilobytes: 1 });
  // A page with nothing else on it still counts as one request.
  expect(profileOf(measured({ requests: 1, bytes: 10 })).files).toBe(0);
  expect(profileOf(measured({ requests: 1, bytes: 10 })).kilobytes).toBe(1);
});

test("reads the kind from the site's own answer unless told", () => {
  expect(guessKind(measured({ looksStatic: true }))).toBe("static");
  expect(guessKind(measured({ looksStatic: false }))).toBe("nextjs");
  expect(shapeOf("static")).toEqual({ memoryMb: 1024, kind: "static" });
  expect(shapeOf("server")).toEqual({ memoryMb: 1024, kind: "server" });
  expect(shapeOf("nextjs")).toEqual({ memoryMb: 1024, kind: "nextjs" });
});

test("a measured page costs more than the standard guess", () => {
  const prices: Prices = {
    serverRequest: 2e-7,
    serverGbSecond: 0.0000133,
    storageGbMonth: 0.023,
    storageRead: 4e-7,
    tableRead: 1.25e-7,
    queueRequest: 5e-7,
    logGb: 0.5,
    trafficGb: 0.085,
    cdnRequest: 1e-6,
    cdnFunction: 1e-7,
  };
  const views = 1_000_000;
  const heavy = profileOf(measured());
  const asMeasured = monthlyCost(prices, usage(views, 0, shapeOf("nextjs"), heavy), false);
  const asAssumed = monthlyCost(prices, usage(views, 0, shapeOf("nextjs")), false);
  // 2 MB a view against the assumed 100 KB, so the bill has to be much larger.
  expect(asMeasured).toBeGreaterThan(asAssumed * 5);

  // A site of files pays for no server time at all.
  const staticCost = monthlyCost(prices, usage(views, 0, shapeOf("static"), heavy), false);
  expect(staticCost).toBeLessThan(asMeasured);
});
