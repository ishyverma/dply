import { log, outro } from "@clack/prompts";
import { KEEP, ReleaseStore, releaseTime, type Release } from "../aws/releases.js";
import { openStack } from "../aws/stack.js";
import { findState, type State } from "../aws/state.js";
import { UserError } from "../errors.js";
import { kindOf } from "../scope.js";
import type { Target } from "./deploy.js";

export type Live = Awaited<ReturnType<typeof findLive>>;

/** Finds what is live now, without changing anything. */
export async function findLive({ app, scope, account, region }: Target) {
  const missing = () => new UserError(`No app named "${app.name}" is deployed in ${region}.`, "Check --name and --region.");
  const state: State | undefined = await findState(account, region, kindOf(scope));
  if (!state) throw missing();
  const stack = await openStack({ scope, account, region, state, program: async () => ({}) });
  const outputs = await stack.outputs();
  if (!outputs.release) throw missing();
  const live = outputs.release.value as string;
  const store = new ReleaseStore(outputs.bucket!.value, region);
  const saved = await store.list();
  return {
    state,
    live,
    store,
    saved,
    cdnDomain: outputs.cdnDomain!.value as string,
    /** The live release's saved build, needed to change settings without a rebuild. */
    release(): Release {
      const found = saved.find((r) => r.id === live);
      if (!found) throw new UserError("The live release wasn't saved.", "Run `dply deploy`, then try again.");
      return found;
    },
  };
}

export function formatReleases(releases: Release[], live: string): string {
  return releases
    .map((r) => `${r.id === live ? "live" : "    "}  ${r.id}  ${releaseTime(r.id).toLocaleString()}  ${r.note}`.trimEnd())
    .join("\n");
}

export async function releases(target: Target): Promise<void> {
  const { live, saved } = await findLive(target);
  log.info(saved.length ? formatReleases(saved, live) : "No saved releases.");
  outro(`The newest ${KEEP} are kept.`);
}
