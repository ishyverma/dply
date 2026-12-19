import { Resolver } from "node:dns/promises";
import { domainToASCII } from "node:url";
import { parse } from "tldts";
import type { DnsRecord } from "./aws/domains.js";
import { UserError } from "./errors.js";

/** Names Amazon accepts in a CAA record. */
const AMAZON_CAS = ["amazon.com", "amazontrust.com", "awstrust.com", "amazonaws.com"];

export interface Domain {
  name: string;
  /** The part you register, such as example.com. */
  root: string;
}

export function parseDomain(input: string): Domain {
  const trimmed = input.trim().replace(/\.$/, "");
  // domainToASCII silently drops a path or port, which would hide a typing mistake.
  const name = /[/\\:@?#*\s]/.test(trimmed) ? "" : domainToASCII(trimmed);
  const found = parse(name, { allowPrivateDomains: false });
  if (!name || found.hostname !== name || found.isIp || !found.domain || !found.isIcann) {
    throw new UserError(`"${input}" isn't a domain name.`, "Use a name you own without https://, for example shop.example.com.");
  }
  return { name, root: found.domain };
}

/** DNS websites ask for the name without your domain on the end, and @ for the domain itself. */
export function shortName(name: string, root: string): string {
  const full = name.replace(/\.$/, "");
  return full === root ? "@" : full.replace(new RegExp(`\\.${root.replaceAll(".", "\\.")}$`), "");
}

export function formatRecord(record: DnsRecord, root: string): string {
  return `  Type   ${record.type}\n  Name   ${shortName(record.name, root)}\n  Value  ${record.value.replace(/\.$/, "")}`;
}

type Lookup = Pick<Resolver, "resolveCname" | "resolve4" | "resolve6" | "resolveCaa">;
const resolver: Lookup = new Resolver({ timeout: 5000, tries: 2 });

const orNone = <T>(answer: Promise<T[]>): Promise<T[]> =>
  answer.catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOTFOUND" || error.code === "ENODATA") return [];
    throw error;
  });

/** What the name points to now, for example ["CNAME old-host.example"]. */
export async function currentRecords(name: string, dns: Lookup = resolver): Promise<string[]> {
  const aliases = await orNone(dns.resolveCname(name));
  if (aliases.length > 0) return aliases.map((value) => `CNAME ${value}`);
  const [v4, v6] = await Promise.all([orNone(dns.resolve4(name)), orNone(dns.resolve6(name))]);
  return [...v4.map((value) => `A ${value}`), ...v6.map((value) => `AAAA ${value}`)];
}

/** Stops early if the domain's own rules forbid Amazon from issuing a certificate. */
export async function checkCaa({ name, root }: Domain, dns: Lookup = resolver): Promise<void> {
  // The closest name with any CAA record decides.
  for (let at = name; at.endsWith(root); at = at.slice(at.indexOf(".") + 1)) {
    const records = await orNone(dns.resolveCaa(at));
    if (records.length === 0) continue;
    const issuers = records.flatMap((record) => (record.issue === undefined ? [] : [record.issue.split(";")[0]!.trim()]));
    if (issuers.length > 0 && !issuers.some((issuer) => AMAZON_CAS.includes(issuer))) {
      throw new UserError(
        `${at} has a CAA record that stops AWS from making a certificate.`,
        `At your DNS provider, add this record and keep the others:\n  Type   CAA\n  Name   ${shortName(at, root)}\n  Value  0 issue "amazon.com"`,
      );
    }
    return;
  }
}

/**
 * True when the name shows this site over HTTPS, however its DNS is set up.
 *
 * Asks for "/", which every kind of app answers. Only Next.js writes a BUILD_ID,
 * so asking for that reported working domains as broken on Node.js, Go and
 * static sites.
 */
export async function servesSite(name: string, cdnDomain: string): Promise<boolean> {
  const probe = async (host: string) => {
    const response = await fetch(`https://${host}/`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return {
      // CloudFront names itself here, whatever the app answered.
      cdn: /cloudfront/i.test(response.headers.get("via") ?? ""),
      status: response.status,
      tag: response.headers.get("etag"),
    };
  };
  try {
    // A certificate a browser would refuse makes fetch throw, so this checks HTTPS too.
    const [here, there] = await Promise.all([probe(name), probe(cdnDomain)]);
    if (!here.cdn || here.status !== there.status) return false;
    // Both names reach the same site, so a strong validator has to match.
    return here.tag === null || there.tag === null || here.tag === there.tag;
  } catch {
    return false;
  }
}
