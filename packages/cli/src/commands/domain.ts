import { log, outro } from "@clack/prompts";
import {
  checkCertificate,
  deleteCertificate,
  readDomains,
  requestCertificate,
  saveDomains,
  waitForRecords,
  type DnsRecord,
  type Domains,
} from "../aws/domains.js";
import { checkCaa, currentRecords, formatRecord, parseDomain, servesSite, type Domain } from "../dns.js";
import { UserError } from "../errors.js";
import { applySaved, approve, type Target } from "./deploy.js";
import { findLive } from "./releases.js";

const USAGE = "Use `dply domain`, `dply domain add NAME` or `dply domain remove NAME`.";

export async function domain(target: Target, [action, input, ...extra]: string[]): Promise<void> {
  if (action === undefined) return status(target);
  if (!input || extra.length > 0 || (action !== "add" && action !== "remove")) {
    throw new UserError("That isn't a complete domain command.", USAGE);
  }
  return action === "add" ? add(target, parseDomain(input)) : remove(target, parseDomain(input));
}

async function status(target: Target): Promise<void> {
  const domains = await readDomains(target.app.name, target.region);
  if (domains.names.length === 0 && !domains.pending) return outro("No domains yet. Add one with `dply domain add NAME`.");
  const { cdnDomain } = await findLive(target);
  for (const name of domains.names) {
    if (await servesSite(name, cdnDomain)) log.success(`${name} is working`);
    else log.warn(`${name} doesn't show this site yet\n${await describeSiteRecord(parseDomain(name), cdnDomain)}`);
  }
  const waiting = domains.pending?.names.filter((name) => !domains.names.includes(name)) ?? [];
  if (waiting.length > 0) log.info(`Not connected yet: ${waiting.join(", ")}`);
  outro(waiting.length > 0 ? `Continue with \`dply domain add ${waiting[0]}\`` : "DNS changes can take a few hours to reach everyone.");
}

async function add(target: Target, wanted: Domain): Promise<void> {
  const { app, region } = target;
  const live = await findLive(target);
  const domains = await readDomains(app.name, region);
  if (domains.names.includes(wanted.name)) return status(target);

  let pending = domains.pending;
  if (!pending?.names.includes(wanted.name)) {
    await checkCaa(wanted);
    // A site has one certificate, so the new one covers every name.
    const names = [...new Set([...domains.names, ...(pending?.names ?? []), wanted.name])];
    const replaced = pending?.certificate;
    pending = { names, certificate: await requestCertificate(app.name, names) };
    await saveDomains(app.name, region, { ...domains, pending });
    if (replaced) await deleteCertificate(replaced);
  }

  const certificate = await waitForRecords(pending.certificate, pending.names.length);
  if (certificate.state === "failed") {
    await saveDomains(app.name, region, { ...domains, pending: undefined });
    await deleteCertificate(pending.certificate);
    throw new UserError(
      `AWS couldn't make a certificate${certificate.reason ? ` (${certificate.reason})` : ""}.`,
      "Check that you own the domain, then run the same command again.",
    );
  }
  if (certificate.state === "waiting") {
    log.step("Step 1 of 2: prove you own the domain");
    log.info(`Add this at your DNS provider, and keep it there so the certificate can renew.\n\n${describeRecords(certificate.records)}`);
    return outro(`Then run \`dply domain add ${wanted.name}\` again. AWS usually notices within 30 minutes.`);
  }

  if (!target.yes && !(await approve(`Connect ${pending.names.join(", ")} to the live site?`))) {
    return outro("Nothing was changed.");
  }
  const next: Domains = { names: pending.names, certificate: pending.certificate };
  await applySaved(target, live, live.release(), next, "Connecting. CloudFront can take several minutes", "Connected").catch(
    (error: unknown) => {
      if (String(error).includes("CNAMEAlreadyExists")) {
        throw new UserError(
          `${wanted.name} is already connected to another CloudFront site.`,
          "Remove it from that site first, or choose another name. Then run this command again.",
        );
      }
      throw error;
    },
  );
  await saveDomains(app.name, region, next);
  if (domains.certificate) await deleteCertificate(domains.certificate);

  log.step("Step 2 of 2: send visitors to your site");
  if (await servesSite(wanted.name, live.cdnDomain)) return outro(`https://${wanted.name} is working`);
  log.info(await describeSiteRecord(wanted, live.cdnDomain));
  outro("Run `dply domain` to check it. DNS changes can take a few hours to reach everyone.");
}

async function remove(target: Target, { name }: Domain): Promise<void> {
  const { app, region } = target;
  const domains = await readDomains(app.name, region);
  const isLive = domains.names.includes(name);
  if (!isLive && !domains.pending?.names.includes(name)) {
    throw new UserError(`${name} isn't connected to this app.`, "Run `dply domain` to see the names that are.");
  }
  if (!target.yes && !(await approve(`Disconnect ${name}? Visitors using it will see an error.`))) {
    return outro("Nothing was changed.");
  }

  const names = domains.names.filter((other) => other !== name);
  const next: Domains = { names, certificate: names.length > 0 ? domains.certificate : undefined };
  if (isLive) {
    const live = await findLive(target);
    await applySaved(target, live, live.release(), next, "Disconnecting. CloudFront can take several minutes", "Disconnected");
  }
  await saveDomains(app.name, region, next);
  if (domains.pending) await deleteCertificate(domains.pending.certificate);
  if (domains.certificate && !next.certificate && !(await deleteCertificate(domains.certificate))) {
    log.warn(`CloudFront was still using the certificate, so it was kept. It is free, and you can delete it later:\n${domains.certificate}`);
  }
  outro(`${name} is disconnected. You can delete its records at your DNS provider.`);
}

function describeRecords(records: DnsRecord[]): string {
  return records
    .map((record) => `In the DNS settings of ${rootOf(record.name)}:\n${formatRecord(record, rootOf(record.name))}`)
    .join("\n\n");
}

/** Certificate records start with a code that isn't a valid host name, so look at the rest. */
function rootOf(record: string): string {
  return parseDomain(record.replace(/^_[^.]+\./, "")).root;
}

export async function describeSiteRecord({ name, root }: Domain, cdnDomain: string): Promise<string> {
  const existing = await currentRecords(name).catch(() => []);
  const record = formatRecord({ type: "CNAME", name, value: cdnDomain }, root);
  return [
    existing.length > 0 ? "Replace the current record at your DNS provider:" : "Add this at your DNS provider:",
    ...(existing.length > 0 ? ["", "Now", ...existing.map((value) => `  ${value}`), "", "Change to"] : [""]),
    record,
    ...(name === root
      ? [
          "",
          `${root} is a root domain, so your provider may call this ALIAS, ANAME or a flattened CNAME.`,
          `If it has none of these, connect www.${root} instead.`,
        ]
      : []),
  ].join("\n");
}
