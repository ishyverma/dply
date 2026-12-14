import { log, outro } from "@clack/prompts";
import { KEEP, ReleaseStore, releaseTime, type Release } from "../aws/releases.js";
import { openStack } from "../aws/stack.js";
import { findState, type State } from "../aws/state.js";
import { UserError } from "../errors.js";
import type { Target } from "./deploy.js";

/** Finds what is live now, without changing anything. */
export async function findLive({ app, account, region }: Target) {
  const missing = () => new UserError(`No app named "${app.name}" is deployed in ${region}.`, "Check --name and --region.");
  const state: State | undefined = await findState(account, region);
  if (!state) throw missing();
  const stack = await openStack({ name: app.name, account, region, state, program: async () => ({}) });
  const outputs = await stack.outputs();
  if (!outputs.release) throw missing();
  return {
    state,
    live: outputs.release.value as string,
    store: new ReleaseStore(outputs.bucket!.value, region),
  };
}

export function formatReleases(releases: Release[], live: string): string {
  return releases
    .map((r) => `${r.id === live ? "live" : "    "}  ${r.id}  ${releaseTime(r.id).toLocaleString()}  ${r.note}`.trimEnd())
    .join("\n");
}

export async function releases(target: Target): Promise<void> {
  const { live, store } = await findLive(target);
  const saved = await store.list();
  log.info(saved.length ? formatReleases(saved, live) : "No saved releases.");
  outro(`The newest ${KEEP} are kept.`);
}
