import type { Prices } from "./aws/prices.js";

/** What one page view costs the app. `dply estimate` measures these from a live site. */
export interface PerView {
  serverSeconds: number;
  kilobytes: number;
  /** Files loaded besides the page itself. */
  files: number;
  logKilobytes: number;
}

/** What one page view is assumed to use. Shown to the user with the estimate. */
export const PER_VIEW: PerView = { serverSeconds: 0.2, kilobytes: 100, files: 5, logKilobytes: 1 };

/**
 * What is deployed. Next.js uses a server, a refresh queue, a cache table and stored
 * files. Other servers use only the server, and static sites only stored files.
 */
export interface Shape {
  memoryMb: number;
  kind: "nextjs" | "server" | "static";
}
const NEXTJS: Shape = { memoryMb: 1024, kind: "nextjs" };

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

export function usage(views: number, storedBytes: number, shape: Shape = NEXTJS, perView: PerView = PER_VIEW): Usage {
  const gigabytes = (kilobytes: number) => (views * kilobytes) / 1024 ** 2;
  const nextjs = shape.kind === "nextjs";
  const server = shape.kind !== "static";
  const requests = views * (shape.kind === "server" ? 1 : 1 + perView.files);
  return {
    serverRequest: server ? views : 0,
    serverGbSecond: server ? views * perView.serverSeconds * (shape.memoryMb / 1024) : 0,
    storageGbMonth: storedBytes / 1024 ** 3,
    storageRead: shape.kind === "server" ? 0 : views,
    tableRead: nextjs ? views : 0,
    queueRequest: nextjs ? QUEUE_CHECKS : 0,
    logGb: server ? gigabytes(perView.logKilobytes) : 0,
    trafficGb: gigabytes(perView.kilobytes),
    cdnRequest: requests,
    // The function runs for pages, not for built files.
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

export function describeEstimate(prices: Prices, storedBytes: number, region: string, shape: Shape = NEXTJS, perView: PerView = PER_VIEW): string {
  const unit = shape.kind === "server" ? "requests" : "page views";
  const rows = [
    ["No visitors", 0],
    [`100,000 ${unit}`, 100_000],
    [`1 million ${unit}`, 1_000_000],
    [`10 million ${unit}`, 10_000_000],
  ] as const;
  const cell = (views: number, free: boolean) => dollars(monthlyCost(prices, usage(views, storedBytes, shape, perView), free));
  return [
    `Estimated AWS cost per month in ${region}`,
    "",
    `${"".padEnd(24)}${"With free use".padEnd(16)}Without`,
    ...rows.map(([label, views]) => `${label.padEnd(24)}${cell(views, true).padEnd(16)}${cell(views, false)}`),
    "",
    "Free use is AWS's monthly allowance, shared by everything in your account.",
    shape.kind === "nextjs"
      ? `Assumes each view runs the server for ${perView.serverSeconds} seconds and sends ${perView.kilobytes} KB in ${perView.files + 1} requests.`
      : shape.kind === "server"
        ? `Assumes each request runs the server for ${perView.serverSeconds} seconds with ${shape.memoryMb} MB, and sends ${perView.kilobytes} KB.`
        : `Assumes each view sends ${perView.kilobytes} KB in ${perView.files + 1} requests. There is no server to pay for.`,
    "Not included: your database, other services, image resizing and tax.",
    "This is an estimate. Set an AWS budget alert to catch surprises.",
  ].join("\n");
}
