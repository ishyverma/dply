import { isCancel, log, outro, spinner, text } from "@clack/prompts";
import { deleteCertificate, readDomains, saveDomains } from "../aws/domains.js";
import { listEnv, removeEnv } from "../aws/env.js";
import { openStack } from "../aws/stack.js";
import { findState, stateBucket } from "../aws/state.js";
import { UserError } from "../errors.js";
import { kindOf, PRODUCTION, resourcePrefix } from "../scope.js";
import type { Target } from "./deploy.js";

export async function destroy({ scope, account, region, yes }: Target): Promise<void> {
  const { name } = scope;
  const label = resourcePrefix(scope);
  const state = await findState(account, region, kindOf(scope));
  // A pull request can close before its first deploy finishes.
  const nothing = () => outro("There is no preview to remove.");
  if (!state && scope.stage !== PRODUCTION) return nothing();
  if (!state) throw new UserError(`Nothing is deployed in ${region}.`, "Check --region and your AWS account.");
  const stack = await openStack({ scope, account, region, state, program: async () => ({}) });
  const resources = (await stack.exportStack()).deployment.resources?.length ?? 0;
  if (resources === 0 && scope.stage !== PRODUCTION) return nothing();
  if (resources === 0) {
    throw new UserError(`No app named "${name}" is deployed in ${region}.`, "Check --name and --region.");
  }
  if (!yes) {
    const typed = await text({ message: `This removes ${resources} resources and their data. Type ${label} to confirm` });
    if (isCancel(typed) || typed !== label) return outro("Nothing was removed.");
  }
  const removing = spinner();
  removing.start("Removing. CloudFront can take several minutes");
  await stack.destroy({ remove: true }).catch((error: unknown) => {
    removing.stop("Remove failed");
    throw error;
  });
  if (scope.stage !== PRODUCTION) {
    removing.stop("Removed");
    return outro("Variables for previews were kept.");
  }
  const variables = await listEnv(scope, region);
  await removeEnv(scope, region, variables.map((v) => v.name));
  const { certificate, pending } = await readDomains(name, region);
  const kept: string[] = [];
  for (const arn of [certificate, pending?.certificate]) {
    if (arn && !(await deleteCertificate(arn))) kept.push(arn);
  }
  await saveDomains(name, region, { names: [] });
  removing.stop("Removed");
  if (kept.length > 0) {
    log.warn(`CloudFront was still using this certificate, so it was kept. It is free, and you can delete it later:\n${kept.join("\n")}`);
  }
  outro(`The state bucket ${stateBucket(account, region, "production")} was kept for your other apps.`);
}
