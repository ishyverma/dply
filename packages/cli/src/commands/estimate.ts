import { intro, log, outro, spinner } from "@clack/prompts";
import { fetchPrices } from "../aws/prices.js";
import { describeEstimate, type PerView, type Shape } from "../estimate.js";
import { UserError } from "../errors.js";
import { measureSite, type Measured } from "../measure.js";

/** Lambda's smallest useful size, and what `dply init` writes. */
const MEMORY = 1024;

export type Guess = "nextjs" | "server" | "static";

/** How many bytes to show, in the units people read bills in. */
export function size(bytes: number): string {
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

/**
 * What one view of the measured page costs. The log allowance is dply's own
 * assumption, since a visitor can't see how much a site writes to its logs.
 */
export function profileOf(measured: Measured): PerView {
  return {
    serverSeconds: Number(measured.serverSeconds.toFixed(3)),
    kilobytes: Math.max(1, Math.round(measured.bytes / 1024)),
    files: Math.max(0, measured.requests - 1),
    logKilobytes: 1,
  };
}

export function shapeOf(kind: Guess): Shape {
  return kind === "static" ? { memoryMb: MEMORY, kind: "static" } : { memoryMb: MEMORY, kind: kind === "server" ? "server" : "nextjs" };
}

/** What the measurements say the site probably is, when the user doesn't say. */
export function guessKind(measured: Measured): Guess {
  return measured.looksStatic ? "static" : "nextjs";
}

export function describeMeasurements(measured: Measured, kind: Guess, told: boolean): string {
  const lines = [
    "Measured",
    `  Page and files   ${size(measured.bytes)} in ${measured.requests} ${measured.requests === 1 ? "request" : "requests"}`,
    `  Answered in      ${measured.serverSeconds.toFixed(2)} s`,
    `  Treated as       ${kind === "static" ? "a site of files, with no server" : kind === "server" ? "a Node.js or Go server" : "a server-rendered app"}${told ? "" : ", from its answer"}`,
  ];
  if (measured.largest.length > 0) {
    lines.push("", "Heaviest files");
    for (const asset of measured.largest) lines.push(`  ${size(asset.bytes).padEnd(9)} ${short(asset.url)}`);
  }
  if (measured.missed > 0) {
    lines.push("", `${measured.missed} ${measured.missed === 1 ? "file" : "files"} on the page couldn't be read, so the real weight is higher.`);
  }
  return lines.join("\n");
}

function short(url: string): string {
  const { pathname, hostname } = new URL(url);
  const path = pathname.length > 48 ? `…${pathname.slice(-47)}` : pathname;
  return `${hostname}${path}`;
}

export async function estimate(input: string | undefined, region: string, told?: Guess): Promise<void> {
  if (!input) {
    throw new UserError("`dply estimate` needs the address of a site.", "For example: dply estimate https://example.com");
  }
  intro(`Estimating what ${input} would cost on AWS`);

  const progress = spinner();
  progress.start("Measuring the page");
  let measured: Measured;
  try {
    measured = await measureSite(input);
  } catch (error) {
    progress.stop("Couldn't measure the page");
    throw error;
  }
  progress.stop(`Measured ${size(measured.bytes)} in ${measured.requests} requests`);

  const kind = told ?? guessKind(measured);
  log.message(describeMeasurements(measured, kind, told !== undefined));

  progress.start("Reading AWS's prices");
  const prices = await fetchPrices(region);
  progress.stop("Read AWS's prices");

  // Nothing is deployed, so the only stored bytes are the page and its files.
  log.message(describeEstimate(prices, measured.bytes, region, shapeOf(kind), profileOf(measured)));
  log.info(
    [
      "Counts every file on the page, as a first visit does. Returning visitors",
      "reuse what their browser kept, so a real bill is lower than this.",
      "",
      "This is what AWS would charge to serve the same traffic. It is not a",
      "comparison with what the site costs today, which only its owner can see.",
      told === undefined ? "If this is a Node.js or Go API, add --type server for a closer estimate." : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  outro("Deploy it with `dply deploy`, after `dply plan` shows the same numbers for your own build.");
}
