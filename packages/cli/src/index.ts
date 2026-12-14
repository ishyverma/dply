#!/usr/bin/env node
import { parseArgs } from "node:util";
import { CloudFrontClient, CreateInvalidationCommand } from "@aws-sdk/client-cloudfront";
import { confirm, intro, isCancel, log, outro, spinner, text } from "@clack/prompts";
import { loadApp } from "./app.js";
import { site } from "./aws/site.js";
import { openStack, temporaryState } from "./aws/stack.js";
import { listEnv, pinEnv, removeEnv } from "./aws/env.js";
import { createState, findState, getAccount } from "./aws/state.js";
import { buildApp } from "./build.js";
import { env as envCommand } from "./commands/env.js";
import { logs } from "./commands/logs.js";
import { UserError } from "./errors.js";

const HELP = `Deploy Next.js to your own AWS account.

Usage: dply <command> [options]

Commands
  plan       Show what would change. Creates nothing in AWS.
  deploy     Build and deploy, after you approve the plan
  destroy    Remove the app, its data and its variables
  env        Manage environment variables:
               env set NAME, env list, env remove NAME
  logs       Show what your app printed

Options
  --dir <folder>      Project folder (default: the current folder)
  --name <name>       App name (default: the name in package.json)
  --region <region>   AWS region (default: AWS_REGION or us-east-1)
  --yes               Skip the approval question
  --allow-untested    Allow a Next.js version we haven't tested
  --since <time>      Logs from the last 30m, 2h or 1d (default: 1h)
  --search <text>     Only logs containing this text
  --follow            Keep showing new logs. Press Ctrl+C to stop
  --help              Show this help`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "." },
      name: { type: "string" },
      region: { type: "string" },
      yes: { type: "boolean", default: false },
      "allow-untested": { type: "boolean", default: false },
      since: { type: "string", default: "1h" },
      search: { type: "string" },
      follow: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(HELP);
  if (!["plan", "deploy", "destroy", "env", "logs"].includes(command)) {
    throw new UserError(`Unknown command "${command}".`, "Run `dply --help` to see the commands.");
  }
  if (command !== "env" && rest.length > 0) {
    throw new UserError(`Unexpected "${rest[0]}".`, "To choose a project folder, use --dir.");
  }
  if (!values.yes && (command === "deploy" || command === "destroy") && !process.stdin.isTTY) {
    throw new UserError("This command needs your approval.", "Run it in a terminal, or pass --yes.");
  }

  const region = values.region ?? process.env.AWS_REGION ?? "us-east-1";
  const app = loadApp({
    dir: values.dir,
    name: values.name,
    allowUntested: values["allow-untested"] || !["plan", "deploy"].includes(command),
  });
  const account = await getAccount(region);
  // No banner, so logs can be piped to other tools.
  if (command === "logs") {
    return logs(app.name, region, { since: values.since, search: values.search, follow: values.follow });
  }
  intro(`${app.name} → AWS account ${account}, ${region}`);

  if (command === "env") return envCommand(app.name, region, rest);
  if (command === "destroy") return destroy(app.name, account, region, values.yes);

  const env = await listEnv(app.name, region);
  const building = spinner();
  building.start("Building the app");
  let output = "";
  let build: ReturnType<typeof buildApp>;
  try {
    build = buildApp(app.dir, Object.fromEntries(env.map((v) => [v.name, v.value])), (line) => (output = line));
  } catch (error) {
    building.stop("Build failed");
    console.error(output);
    throw error;
  }
  building.stop("App built");

  const program = async () => site(app.name, region, build, pinEnv(env));
  const saved = await findState(account, region);
  const target = { name: app.name, account, region, program };

  const planning = spinner();
  planning.start("Planning");
  const planStack = await openStack({ ...target, state: saved ?? temporaryState() });
  const plan = await planStack.preview();
  planning.stop("Plan ready");
  const count = (kind: string) => plan.changeSummary[kind as keyof typeof plan.changeSummary] ?? 0;
  log.info(
    `Create ${count("create")}, change ${count("update")}, replace ${count("replace")}, remove ${count("delete")}\n` +
      "Idle cost: no hourly charges. Storage, logs and traffic are billed by AWS.",
  );
  if (command === "plan") return outro("Nothing was changed.");

  if (!values.yes && !(await approve(`Deploy to AWS account ${account}?`))) return outro("Nothing was changed.");

  const stack = saved ? planStack : await openStack({ ...target, state: await createState(account, region) });
  const deploying = spinner();
  deploying.start("Deploying. The first time takes several minutes");
  const result = await stack.up().catch((error: unknown) => {
    deploying.stop("Deploy failed");
    throw error;
  });
  await new CloudFrontClient({ region }).send(
    new CreateInvalidationCommand({
      DistributionId: result.outputs.distributionId!.value,
      InvalidationBatch: { CallerReference: `${build.id}-${Date.now()}`, Paths: { Quantity: 1, Items: ["/*"] } },
    }),
  );
  deploying.stop("Deployed");
  outro(result.outputs.url!.value);
}

async function destroy(name: string, account: string, region: string, yes: boolean) {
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
  removing.stop("Removed");
  outro(`The state bucket dply-state-${account}-${region} was kept for your other apps.`);
}

async function approve(message: string): Promise<boolean> {
  const answer = await confirm({ message, initialValue: false });
  return !isCancel(answer) && answer;
}

main().catch((error: unknown) => {
  if (error instanceof UserError) {
    log.error(`${error.message}\n${error.fix}`);
  } else {
    log.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = 1;
});
