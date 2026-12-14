import { rmSync } from "node:fs";
import { log, outro, spinner } from "@clack/prompts";
import { readDomains } from "../aws/domains.js";
import { chooseRelease, releaseTime, type Release } from "../aws/releases.js";
import { openStack } from "../aws/stack.js";
import { apply, approve, program, type Target } from "./deploy.js";
import { findLive } from "./releases.js";

/** Names of variables whose value will differ after switching releases. */
export function changedVariables(from: string, to: string): string[] {
  const parse = (env: string) => new Map(env ? env.split(",").map((v) => v.split(":") as [string, string]) : []);
  const [a, b] = [parse(from), parse(to)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name)).sort();
}

export async function rollback(target: Target, wanted?: string): Promise<void> {
  const { app, account, region, yes } = target;
  const { state, live, store } = await findLive(target);
  const saved = await store.list();
  const release: Release = chooseRelease(saved, live, wanted);
  const current = saved.find((r) => r.id === live);

  const variables = current ? changedVariables(current.env, release.env) : [];
  log.info(
    [
      `From ${live}  ${current?.note ?? ""}`.trimEnd(),
      `To   ${release.id}  ${releaseTime(release.id).toLocaleString()}  ${release.note}`.trimEnd(),
      ...(variables.length > 0 ? [`These variables also return to their old values: ${variables.join(", ")}`] : []),
      "Your database is not changed.",
    ].join("\n"),
  );
  if (!yes && !(await approve(`Switch to release ${release.id}?`))) return outro("Nothing was changed.");

  const loading = spinner();
  loading.start("Getting the saved build");
  const build = await store.load(release.id).finally(() => loading.stop("Saved build ready"));
  try {
    const stack = await openStack({
      name: app.name,
      account,
      region,
      state,
      program: program(app.name, region, build, release, await readDomains(app.name, region)),
    });
    const outputs = await apply(stack, region, "Switching releases", `Release ${release.id} is live`);
    outro(outputs.url!.value);
  } finally {
    rmSync(build.folder, { recursive: true, force: true });
  }
}
