import type { Prices } from "./aws/prices.js";

/** What one page view is assumed to use. Shown to the user with the estimate. */
export const PER_VIEW = { serverSeconds: 0.2, kilobytes: 100, files: 5, logKilobytes: 1 };

/** Memory of the server function, in GB. */
export const SERVER_GB = 1;

/** AWS's monthly allowances that don't expire. Every app in the account shares them. */
const FREE: Partial<Usage> = {
  serverRequest: 1_000_000,
  serverGbSecond: 400_000,
  queueRequest: 1_000_000,
  logGb: 5,
  trafficGb: 1024,
  cdnRequest: 10_000_000,
  cdnFunction: 2_000_000,
};

/**
 * Lambda checks the refresh queue all month, even with no visitors: about five
 * checks at a time, each waiting 20 seconds.
 */
const QUEUE_CHECKS = (5 * 730 * 3600) / 20;

type Usage = Record<keyof Prices, number>;

export function usage(views: number, storedBytes: number): Usage {
  const gigabytes = (kilobytes: number) => (views * kilobytes) / 1024 ** 2;
  return {
    serverRequest: views,
    serverGbSecond: views * PER_VIEW.serverSeconds * SERVER_GB,
    storageGbMonth: storedBytes / 1024 ** 3,
    storageRead: views,
    tableRead: views,
    queueRequest: QUEUE_CHECKS,
    logGb: gigabytes(PER_VIEW.logKilobytes),
    trafficGb: gigabytes(PER_VIEW.kilobytes),
    cdnRequest: views * (1 + PER_VIEW.files),
    cdnFunction: views,
  };
}

export function monthlyCost(prices: Prices, used: Usage, free: boolean): number {
  return (Object.keys(prices) as (keyof Prices)[]).reduce((total, item) => {
    const paid = Math.max(0, used[item] - (free ? (FREE[item] ?? 0) : 0));
    return total + paid * prices[item];
  }, 0);
}

export function dollars(amount: number): string {
  if (amount < 0.01) return "under $0.01";
  return `$${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function describeEstimate(prices: Prices, storedBytes: number, region: string): string {
  const rows = [
    ["No visitors", 0],
    ["100,000 page views", 100_000],
    ["1 million page views", 1_000_000],
    ["10 million page views", 10_000_000],
  ] as const;
  const cell = (views: number, free: boolean) => dollars(monthlyCost(prices, usage(views, storedBytes), free));
  return [
    `Estimated AWS cost per month in ${region}`,
    "",
    `${"".padEnd(24)}${"With free use".padEnd(16)}Without`,
    ...rows.map(([label, views]) => `${label.padEnd(24)}${cell(views, true).padEnd(16)}${cell(views, false)}`),
    "",
    "Free use is AWS's monthly allowance, shared by everything in your account.",
    `Assumes each view runs the server for ${PER_VIEW.serverSeconds} seconds and sends ${PER_VIEW.kilobytes} KB in ${PER_VIEW.files + 1} requests.`,
    "Not included: your database, other services, image resizing and tax.",
    "This is an estimate. Set an AWS budget alert to catch surprises.",
  ].join("\n");
}
