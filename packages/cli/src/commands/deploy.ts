import { execFileSync } from "node:child_process";
import { appendFileSync, rmSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { confirm, isCancel, log, outro, spinner } from "@clack/prompts";
import type { OutputMap, Stack } from "@pulumi/pulumi/automation/index.js";
import type { App } from "../app.js";
import { findBoundary } from "../aws/access.js";
import { readDomains, type Domains } from "../aws/domains.js";
import { listEnv, pinEnv } from "../aws/env.js";
import { fetchPrices } from "../aws/prices.js";
import { KEEP, newReleaseId, ReleaseStore, type Release } from "../aws/releases.js";
import { site, type SiteOptions } from "../aws/site.js";
import { openStack, temporaryState } from "../aws/stack.js";
import { createState, findState } from "../aws/state.js";
import { sizeOf, type Build } from "../build.js";
import { buildFor } from "../build-server.js";
import { kindOf, PRODUCTION, type Scope } from "../scope.js";
import type { Live } from "./releases.js";
import { describeEstimate } from "../estimate.js";
import { describeCrons } from "../cron.js";
import { DEFAULT_MEMORY } from "../config.js";

export interface Target {
  app: App;
  scope: Scope;
  account: string;
  region: string;
  yes: boolean;
}

export async function deploy({ app, scope, account, region, yes }: Target, planOnly: boolean): Promise<void> {
  const env = await listEnv(scope, region);
  const building = spinner();
  building.start("Building the app");
  let output = "";
  let build: Build;
  try {
    build = await buildFor(app, Object.fromEntries(env.map((v) => [v.name, v.value])), (line) => (output = line));
  } catch (error) {
    building.stop("Build failed");
    console.error(output);
    throw error;
  }
  building.stop("App built");

  const release: Release = { format: 1, id: newReleaseId(), env: pinEnv(env), note: describeCommit(app.dir) };
  const domains = scope.stage === PRODUCTION ? await readDomains(app.name, region) : { names: [] };
  const boundaryArn = await findBoundary(scope, region);
  const saved = await findState(account, region, kindOf(scope));
  const target = { scope, account, region, program: program(scope, region, build, release, { domains, boundaryArn }) };

  const planning = spinner();
  planning.start("Planning");
  // A missing estimate shouldn't stop a deploy.
  const prices = fetchPrices(region).catch(() => undefined);
  const planStack = await openStack({ ...target, state: saved ?? temporaryState() });
  const plan = await planStack.preview();
  const found = await prices;
  planning.stop("Plan ready");
  const count = (kind: string) => plan.changeSummary[kind as keyof typeof plan.changeSummary] ?? 0;
  log.info(
    `Create ${count("create")}, change ${count("update")}, replace ${count("replace")}, remove ${count("delete")}`,
  );
  if (found) {
    // The live copy plus every release kept for rollback.
    const stored = sizeOf(build.folder) * (scope.stage === PRODUCTION ? KEEP + 1 : 1);
    log.info(describeEstimate(found, stored, region, { memoryMb: build.memory ?? DEFAULT_MEMORY, nextjs: build.kind === "nextjs" }));
  } else {
    log.warn("AWS's prices couldn't be loaded, so there is no cost estimate this time.");
  }
  const jobs = describeCrons(build.crons);
  if (jobs) log.info(jobs);
  if (planOnly) return outro("Nothing was changed.");
  if (!yes && !(await approve(`Deploy to AWS account ${account}?`))) return outro("Nothing was changed.");

  const stack = saved ? planStack : await openStack({ ...target, state: await createState(account, region, kindOf(scope)) });
  const outputs = await apply(stack, region, "Deploying. The first time takes several minutes", "Deployed");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `url=${outputs.url!.value}\n`);
  // A preview is replaced by the next push, so there is nothing to roll back to.
  if (scope.stage !== PRODUCTION) return outro(outputs.url!.value);
  try {
    const store = new ReleaseStore(outputs.bucket!.value, region);
    await store.save(release, build);
    await store.removeExpired(release.id);
  } catch (error) {
    log.warn(`The app is live, but this release couldn't be saved for rollback: ${error instanceof Error ? error.message : error}`);
  }
  outro(outputs.url!.value);
}

export function program(scope: Scope, region: string, build: Build, release: Release, options: SiteOptions) {
  return async () => ({ ...site(scope, region, build, release.env, options), release: release.id });
}

/** Deploys a saved build again, for a rollback or a settings change. */
export async function applySaved(
  { scope, account, region }: Target,
  { state, store }: Pick<Live, "state" | "store">,
  release: Release,
  domains: Domains,
  doing: string,
  done: string,
): Promise<OutputMap> {
  const loading = spinner();
  loading.start("Getting the saved build");
  const build = await store.load(release.id).finally(() => loading.stop("Saved build ready"));
  try {
    const stack = await openStack({
      scope,
      account,
      region,
      state,
      program: program(scope, region, build, release, { domains, boundaryArn: await findBoundary(scope, region) }),
    });
    return await apply(stack, region, doing, done);
  } finally {
    rmSync(build.folder, { recursive: true, force: true });
  }
}

/** Makes the changes in AWS, then clears CloudFront's copies of the old pages. */
export async function apply(stack: Stack, region: string, doing: string, done: string): Promise<OutputMap> {
  const progress = spinner();
  progress.start(doing);
  const { outputs } = await stack.up().catch((error: unknown) => {
    progress.stop("Failed");
    throw error;
  });
  await new CloudFrontClient({ region }).send(
    new CreateInvalidationCommand({
      DistributionId: outputs.distributionId!.value,
      InvalidationBatch: { CallerReference: String(Date.now()), Paths: { Quantity: 1, Items: ["/*"] } },
    }),
  );
  progress.stop(done);
  return outputs;
}

export async function approve(message: string): Promise<boolean> {
  const answer = await confirm({ message, initialValue: false });
  return !isCancel(answer) && answer;
}

/** The latest commit's message, or nothing outside a Git project. */
export function describeCommit(dir: string): string {
  try {
    const subject = execFileSync("git", ["log", "-1", "--format=%h %s"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return stripVTControlCharacters(subject).replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 80);
  } catch {
    return "";
  }
}
