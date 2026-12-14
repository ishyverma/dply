import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { LocalWorkspace, PulumiCommand, type PulumiFn, type Stack } from "@pulumi/pulumi/automation/index.js";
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
  name: string;
  account: string;
  region: string;
  state: State;
  program: PulumiFn;
  config?: Record<string, string>;
}): Promise<Stack> {
  const stack = await LocalWorkspace.createOrSelectStack(
    { stackName: "production", projectName: `dply-${input.name}`, program: input.program },
    {
      pulumiCommand: await pulumiCommand(),
      envVars: { PULUMI_CONFIG_PASSPHRASE: input.state.passphrase, PULUMI_SKIP_UPDATE_CHECK: "true" },
      projectSettings: {
        name: `dply-${input.name}`,
        runtime: "nodejs",
        backend: { url: input.state.backendUrl },
      },
    },
  );
  const config: Record<string, string> = {
    "aws:region": input.region,
    // Stops a plan for one account from ever being applied to another.
    "aws:allowedAccountIds": JSON.stringify([input.account]),
    "aws:defaultTags": JSON.stringify({ tags: { "dply:app": input.name, "dply:environment": "production" } }),
    ...(customEndpoint ? { "aws:s3UsePathStyle": "true" } : {}),
    ...input.config,
  };
  await stack.setAllConfig(Object.fromEntries(Object.entries(config).map(([key, value]) => [key, { value }])));
  return stack;
}
