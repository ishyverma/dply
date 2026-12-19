import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { BudgetsClient, DescribeBudgetsCommand } from "@aws-sdk/client-budgets";
import { log, outro, spinner } from "@clack/prompts";
import { checkCertificate, readDomains } from "../aws/domains.js";
import { listEnv } from "../aws/env.js";
import { findLogGroup, scanLogs } from "../aws/logs.js";
import { parseDomain, servesSite } from "../dns.js";
import {
  checkBudget,
  checkLogs,
  checkProject,
  checkTools,
  checkVariables,
  sortFindings,
  summarizeLogs,
  type Finding,
} from "../doctor.js";
import type { Kind } from "../app.js";
import { DEFAULT_MEMORY, DEFAULT_TIMEOUT } from "../config.js";
import { findEntry } from "../build-server.js";
import { UserError } from "../errors.js";
import type { Target } from "./deploy.js";
import { describeSiteRecord } from "./domain.js";
import { findLive, type Live } from "./releases.js";

/** Files Next.js reads during a production build. */
const ENV_FILES = [".env", ".env.production", ".env.local", ".env.production.local"];
const LOG_WINDOW = { label: "1d", ms: 86_400_000 };
/** Enough to judge a busy day without a long wait. */
const LOG_LIMIT = 20_000;

/** Checks this computer, the project, the AWS account and the live site. Changes nothing. */
export async function doctor(
  input: Omit<Target, "account"> & { account: string | UserError },
  json: boolean,
): Promise<void> {
  const progress = json ? undefined : spinner();
  progress?.start("Checking");
  const { account } = input;
  const local = [
    attempt("this computer", async () =>
      checkTools({ node: process.version, hasZip: hasTool("zip", "-v"), hasUnzip: hasTool("unzip", "-v"), go: input.app.kind === "go" ? hasGo() : undefined }),
    ),
    // Without the code, as when managing an app by --name, there is no project to check.
    attempt("the project", async () =>
      input.app.kind ? checkProject({ kind: input.app.kind, ...readProject(input.app.dir, input.app.kind) }) : [],
    ),
  ];
  const groups = await Promise.all(typeof account === "string" ? [...local, ...remote({ ...input, account })] : local);
  if (typeof account !== "string") groups.unshift([signedOut(account)]);
  const findings = sortFindings(groups.flat());
  progress?.stop("Checked");
  if (findings.some((finding) => finding.severity === "problem")) process.exitCode = 1;

  if (json) {
    const signedIn = typeof account === "string" ? account : null;
    console.log(JSON.stringify({ app: input.app.name, account: signedIn, region: input.region, findings }, null, 2));
    return;
  }
  for (const finding of findings) {
    const body = [finding.title, finding.why, `Fix: ${finding.fix}`, ...(finding.cost ? [`Cost: ${finding.cost}`] : [])].join("\n");
    if (finding.severity === "problem") log.error(body);
    else if (finding.severity === "warning") log.warn(body);
    else log.info(body);
  }
  outro(summarize(findings));
}

/** Checks of the AWS account and the live site. */
function remote(target: Target): Promise<Finding[]>[] {
  const found = findLive(target).catch((error: unknown) => {
    // Not deployed yet is normal. Anything else is reported once, by the live site check.
    if (error instanceof UserError) return undefined;
    return error instanceof Error ? error : new Error(String(error));
  });
  const deployed = async () => {
    const live = await found;
    return live instanceof Error ? undefined : live;
  };
  return [
    attempt("the budget alert", async () => checkBudget(await countBudgets(target.account))),
    attempt("the live site", async () => {
      const live = await found;
      if (live instanceof Error) throw live;
      return live ? [] : [notDeployed(target.region)];
    }),
    attempt("the variables", async () => variables(target, await deployed())),
    attempt("the releases", async () => {
      const live = await deployed();
      return live ? releases(live) : [];
    }),
    attempt("the domains", async () => {
      const live = await deployed();
      return live ? domains(target, live) : [];
    }),
    // A static site has no server, so nothing to read.
    attempt("the logs", async () => ((await deployed()) && target.app.kind !== "static" ? logs(target) : [])),
  ];
}

function signedOut(error: UserError): Finding {
  return {
    severity: "problem",
    title: "You aren't signed in to AWS",
    why: `${error.message.replace(/^Can't sign in to AWS: /, "AWS said: ")} So doctor only checked this computer and the project.`,
    fix: error.fix,
  };
}

export function summarize(findings: Finding[]): string {
  const count = (severity: Finding["severity"]) => findings.filter((f) => f.severity === severity).length;
  const [problems, warnings] = [count("problem"), count("warning")];
  if (problems + warnings === 0) return "No problems found.";
  const parts = [
    ...(problems ? [`${problems} ${problems === 1 ? "problem" : "problems"}`] : []),
    ...(warnings ? [`${warnings} ${warnings === 1 ? "warning" : "warnings"}`] : []),
  ];
  return `${parts.join(" and ")}.`;
}

/** Runs one group of checks. A check that fails becomes a note, so the others still run. */
async function attempt(what: string, work: () => Promise<Finding[]>): Promise<Finding[]> {
  try {
    return await work();
  } catch (error) {
    return [
      {
        severity: "note",
        title: `Couldn't check ${what}`,
        why: error instanceof Error ? error.message : String(error),
        fix:
          error instanceof UserError
            ? error.fix
            : "Check that your AWS sign-in can read it, then run `dply doctor` again.",
      },
    ];
  }
}

function hasGo(): boolean {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function hasTool(name: string, flag: string): boolean {
  try {
    execFileSync(name, [flag], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function readProject(dir: string, kind: Kind) {
  if (kind === "go" || kind === "static") return { envFiles: [] };
  if (kind === "node") {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    return { envFiles: [], entry: findEntry(pkg, (file) => existsSync(join(dir, file))) };
  }
  let nextVersion: string | undefined;
  try {
    nextVersion = createRequire(join(dir, "package.json"))("next/package.json").version;
  } catch {
    nextVersion = undefined;
  }
  const envFiles = ENV_FILES.filter((file) => existsSync(join(dir, file))).map((file) => ({
    file,
    text: readFileSync(join(dir, file), "utf8"),
  }));
  return { nextVersion, envFiles };
}

/** undefined when AWS doesn't say, for example on a local copy of AWS. */
async function countBudgets(account: string): Promise<number | undefined> {
  try {
    const result = await new BudgetsClient({ region: "us-east-1" }).send(
      new DescribeBudgetsCommand({ AccountId: account, MaxResults: 1 }),
    );
    return result.Budgets?.length ?? 0;
  } catch (error) {
    if (error instanceof Error && error.name === "NotFoundException") return 0;
    throw error;
  }
}

function notDeployed(region: string): Finding {
  return {
    severity: "note",
    title: `This app isn't deployed in ${region} yet`,
    why: "So doctor only checked this computer, the project and the AWS account.",
    fix: "Run `dply deploy`, or pass --region if it lives in another region.",
  };
}

async function variables(target: Target, live: Live | undefined): Promise<Finding[]> {
  const current = await listEnv(target.scope, target.region);
  const saved = live?.saved.find((release) => release.id === live.live);
  return checkVariables({ current, pinned: saved?.env });
}

function releases(live: Live): Finding[] {
  if (live.saved.some((release) => release.id === live.live)) return [];
  return [
    {
      severity: "warning",
      title: "The live release isn't saved",
      why: "Without it, `dply rollback` can't return to this version, and doctor can't compare its variables.",
      fix: "Run `dply deploy` to save a new release.",
    },
  ];
}

async function domains(target: Target, live: Live): Promise<Finding[]> {
  const found: Finding[] = [];
  const saved = await readDomains(target.app.name, target.region);
  if (saved.certificate) {
    const certificate = await checkCertificate(saved.certificate);
    if (certificate.state !== "issued") {
      found.push({
        severity: "problem",
        title: "The site's HTTPS certificate isn't valid",
        why: `AWS reports it as ${certificate.state}${certificate.reason ? ` (${certificate.reason})` : ""}. It renews only while the DNS record that proves you own the domain is still there.`,
        fix: `Check that record at your DNS provider, then run \`dply domain add ${saved.names[0]}\`.`,
      });
    }
  }
  for (const name of saved.names) {
    if (await servesSite(name, live.cdnDomain)) continue;
    found.push({
      severity: "warning",
      title: `${name} doesn't show this site`,
      why: "Its DNS record doesn't point to the site yet, or the change hasn't reached everyone. That can take a few hours.",
      fix: await describeSiteRecord(parseDomain(name), live.cdnDomain),
    });
  }
  const waiting = saved.pending?.names.filter((name) => !saved.names.includes(name)) ?? [];
  if (waiting.length > 0) {
    found.push({
      severity: "note",
      title: `${waiting.join(", ")} ${waiting.length === 1 ? "isn't" : "aren't"} connected yet`,
      why: "AWS is waiting for the DNS record that proves you own the domain.",
      fix: `Run \`dply domain add ${waiting[0]}\` to see the record and continue.`,
    });
  }
  return found;
}

async function logs(target: Target): Promise<Finding[]> {
  const group = await findLogGroup(target.scope, target.region);
  const lines = await scanLogs({
    group,
    region: target.region,
    start: Date.now() - LOG_WINDOW.ms,
    pattern: '?REPORT ?"Task timed out" ?ERROR',
    limit: LOG_LIMIT,
  });
  const { memory = DEFAULT_MEMORY, timeout = DEFAULT_TIMEOUT } = target.app.config;
  return checkLogs(summarizeLogs(lines), LOG_WINDOW.label, { memory, timeout });
}
