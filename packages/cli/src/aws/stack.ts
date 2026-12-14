import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { LocalWorkspace, PulumiCommand, type PulumiFn, type Stack } from "@pulumi/pulumi/automation/index.js";
import { resourcePrefix, type Scope } from "../scope.js";
import { customEndpoint } from "./s3.js";
import type { State } from "./state.js";

const pulumiVersion: string = createRequire(import.meta.url)("@pulumi/pulumi/package.json").version;

/** Uses a private copy of Pulumi, so users never install it themselves. */
async function pulumiCommand(): Promise<PulumiCommand> {
  const options = { root: join(homedir(), ".dply", "pulumi", pulumiVersion) };
  return PulumiCommand.get(options).catch(() => PulumiCommand.install(options));
}

/** A throwaway place for a plan's record, for accounts that were never set up. */
export function temporaryState(): State {
  return { backendUrl: `file://${mkdtempSync(join(tmpdir(), "dply-plan-"))}`, passphrase: "plan-only" };
}

export async function openStack(input: {
  scope: Scope;
  /** Defaults to the app's own project. */
  project?: string;
  account: string;
  region: string;
  state: State;
  program: PulumiFn;
  config?: Record<string, string>;
}): Promise<Stack> {
  const { name, stage } = input.scope;
  const project = input.project ?? `dply-${name}`;
  const stack = await LocalWorkspace.createOrSelectStack(
    { stackName: stage, projectName: project, program: input.program },
    {
      pulumiCommand: await pulumiCommand(),
      envVars: { PULUMI_CONFIG_PASSPHRASE: input.state.passphrase, PULUMI_SKIP_UPDATE_CHECK: "true" },
      projectSettings: {
        name: project,
        runtime: "nodejs",
        backend: { url: input.state.backendUrl },
      },
    },
  );
  const config: Record<string, string> = {
    "aws:region": input.region,
    // Stops a plan for one account from ever being applied to another.
    "aws:allowedAccountIds": JSON.stringify([input.account]),
    "aws:defaultTags": JSON.stringify({ tags: { "dply:app": name, "dply:environment": stage } }),
    ...(customEndpoint ? { "aws:s3UsePathStyle": "true" } : {}),
    ...input.config,
  };
  await stack.setAllConfig(Object.fromEntries(Object.entries(config).map(([key, value]) => [key, { value }])));
  // Puts the app and environment first in every name, which permissions rely on.
  const pattern = `${resourcePrefix(input.scope)}-\${name}-\${hex(6)}`;
  await stack.setConfig("pulumi:autonaming.pattern", { value: pattern }, true);
  return stack;
}
