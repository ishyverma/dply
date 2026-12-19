import { UserError } from "./errors.js";

/** Enough files to weigh a page fairly, without hammering someone's site. */
const MAX_FILES = 40;
/** How many to ask for at once. */
const AT_ONCE = 8;
/** Asked for the page this many times, to leave out the connection's own cost. */
const PAGE_TRIES = 3;
const TIMEOUT = 15_000;

/** Nothing about the user is sent: no cookies, no referrer, no name. */
const HEADERS = { "user-agent": "dply/estimate", accept: "*/*" };

export interface Asset {
  url: string;
  bytes: number;
}

export interface Measured {
  url: string;
  /** The page and the files it loads, in bytes. */
  bytes: number;
  /** Requests one view makes, counting the page itself. */
  requests: number;
  /**
   * The fastest of several answers, which leaves out finding the name and
   * setting up the connection, so what is left is mostly the site's own work.
   */
  serverSeconds: number;
  /** The heaviest files, for the report. */
  largest: Asset[];
  /** How many of the files it found could not be weighed. */
  missed: number;
  /** True when nothing about the answer suggested a server behind it. */
  looksStatic: boolean;
}

export function readUrl(input: string): URL {
  const refuse = () => new UserError(`"${input}" isn't a web address.`, "Use an address such as https://example.com.");
  const trimmed = input.trim();
  // Only "scheme://" counts, so "localhost:3000" is still read as a host and port.
  const scheme = trimmed.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase();
  if (scheme !== undefined && scheme !== "http" && scheme !== "https") throw refuse();
  let url: URL;
  try {
    url = new URL(scheme === undefined ? `https://${trimmed}` : trimmed);
  } catch {
    throw refuse();
  }
  if (!url.hostname) throw refuse();
  return url;
}

/**
 * The files a page loads. Read with a regular expression rather than a DOM, which
 * is enough for weighing a page: anything missed is reported, never guessed at.
 */
export function findAssets(html: string, base: URL): string[] {
  const found = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const value = raw.trim();
    // Inline data and script templates have nothing to download.
    if (!value || value.startsWith("data:") || value.startsWith("#") || value.startsWith("{{")) return;
    try {
      const url = new URL(value, base);
      if (url.protocol === "https:" || url.protocol === "http:") found.add(url.toString());
    } catch {
      // A value that isn't an address tells us nothing. Leave it out.
    }
  };

  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) add(attribute(match[1] ?? "", "src"));
  for (const match of html.matchAll(/<img\b([^>]*)>/gi)) add(attribute(match[1] ?? "", "src"));
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attributes = match[1] ?? "";
    const rel = (attribute(attributes, "rel") ?? "").toLowerCase();
    // Only what the browser fetches to show the page.
    if (/\b(stylesheet|preload|modulepreload|icon)\b/.test(rel)) add(attribute(attributes, "href"));
  }
  return [...found].slice(0, MAX_FILES);
}

function attribute(attributes: string, name: string): string | undefined {
  const match = attributes.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s">]+))`, "i"));
  return match?.[2] ?? match?.[3] ?? match?.[4];
}

/** Nothing here proves there is a server, but each of these means there probably is. */
function dynamic(headers: Headers): boolean {
  const cache = (headers.get("cache-control") ?? "").toLowerCase();
  return headers.has("set-cookie") || /no-store|private/.test(cache);
}

async function weigh(url: string, fetchImpl: typeof fetch): Promise<number | undefined> {
  try {
    const response = await fetchImpl(url, { headers: HEADERS, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) return undefined;
    // Measure what crossed the wire, which is what CloudFront would charge for.
    const body = await response.arrayBuffer();
    return body.byteLength;
  } catch {
    return undefined;
  }
}

/** Downloads a page and the files it loads, and reports what one view costs. */
export async function measureSite(input: string, fetchImpl: typeof fetch = fetch, now = () => Date.now()): Promise<Measured> {
  const url = readUrl(input);
  let page: Response | undefined;
  let serverSeconds = Infinity;
  // The first answer pays for finding the name and setting up TLS, which AWS
  // would not charge for. Asking a few times and keeping the fastest leaves
  // the site's own work, which is what a function would be billed for.
  for (let attempt = 0; attempt < PAGE_TRIES; attempt++) {
    const began = now();
    try {
      const answer = await fetchImpl(url.toString(), { headers: HEADERS, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT) });
      serverSeconds = Math.min(serverSeconds, Math.max(0, (now() - began) / 1000));
      page?.body?.cancel().catch(() => {});
      page = answer;
    } catch (error) {
      if (page === undefined && attempt === PAGE_TRIES - 1) {
        throw new UserError(
          `dply couldn't reach ${url.hostname}: ${error instanceof Error ? error.message : String(error)}`,
          "Check the address and that the site is up.",
        );
      }
    }
  }
  if (page === undefined || serverSeconds === Infinity) {
    throw new UserError(`dply couldn't reach ${url.hostname}.`, "Check the address and that the site is up.");
  }
  if (!page.ok) {
    throw new UserError(`${url.hostname} answered ${page.status}.`, "Use an address that loads in a browser, such as the site's home page.");
  }
  const html = await page.text();
  const pageBytes = Buffer.byteLength(html);

  const assets = findAssets(html, new URL(page.url || url.toString()));
  const weighed: Asset[] = [];
  let missed = 0;
  for (let i = 0; i < assets.length; i += AT_ONCE) {
    const batch = await Promise.all(assets.slice(i, i + AT_ONCE).map(async (href) => ({ url: href, bytes: await weigh(href, fetchImpl) })));
    for (const { url: href, bytes } of batch) {
      if (bytes === undefined) missed += 1;
      else weighed.push({ url: href, bytes });
    }
  }

  return {
    url: page.url || url.toString(),
    bytes: pageBytes + weighed.reduce((total, asset) => total + asset.bytes, 0),
    requests: 1 + weighed.length,
    serverSeconds,
    largest: [...weighed].sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    missed,
    looksStatic: !dynamic(page.headers),
  };
}
