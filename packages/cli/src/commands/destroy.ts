import { isCancel, log, outro, spinner, text } from "@clack/prompts";
import { deleteCertificate, readDomains, saveDomains } from "../aws/domains.js";
import { listEnv, removeEnv } from "../aws/env.js";
import { openStack } from "../aws/stack.js";
import { findState } from "../aws/state.js";
import { UserError } from "../errors.js";
import type { Target } from "./deploy.js";

export async function destroy({ app: { name }, account, region, yes }: Target): Promise<void> {
  const state = await findState(account, region);
  if (!state) throw new UserError(`Nothing is deployed in ${region}.`, "Check --region and your AWS account.");
  const stack = await openStack({ name, account, region, state, program: async () => ({}) });
  const resources = (await stack.exportStack()).deployment.resources?.length ?? 0;
  if (resources === 0) {
    throw new UserError(`No app named "${name}" is deployed in ${region}.`, "Check --name and --region.");
  }
  if (!yes) {
    const typed = await text({ message: `This removes ${resources} resources and their data. Type ${name} to confirm` });
    if (isCancel(typed) || typed !== name) return outro("Nothing was removed.");
  }
  const removing = spinner();
  removing.start("Removing. CloudFront can take several minutes");
  await stack.destroy({ remove: true }).catch((error: unknown) => {
    removing.stop("Remove failed");
    throw error;
  });
  const variables = await listEnv(name, region);
  await removeEnv(name, region, variables.map((v) => v.name));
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
  outro(`The state bucket dply-state-${account}-${region} was kept for your other apps.`);
}
