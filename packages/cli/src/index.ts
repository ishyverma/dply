#!/usr/bin/env node
import { parseArgs } from "node:util";
import { intro, log } from "@clack/prompts";
import { loadApp } from "./app.js";
import { getAccount } from "./aws/state.js";
import { deploy } from "./commands/deploy.js";
import { destroy } from "./commands/destroy.js";
import { doctor } from "./commands/doctor.js";
import { domain } from "./commands/domain.js";
import { env } from "./commands/env.js";
import { estimate, type Guess } from "./commands/estimate.js";
import { github } from "./commands/github.js";
import { init } from "./commands/init.js";
import { logs } from "./commands/logs.js";
import { releases } from "./commands/releases.js";
import { rollback } from "./commands/rollback.js";
import { UserError } from "./errors.js";
import { previewStage, PRODUCTION, type Scope } from "./scope.js";
import { download, parseRepo, type Download } from "./source.js";

const HELP = `Deploy Next.js, Node.js and Go web apps to your own AWS account.

Usage: dply <command> [options]
       dply deploy <GitHub link>   Deploy straight from a GitHub repository
       dply estimate <web address> What a live site would cost on AWS

Commands
  init       Write a dply.json with this app's settings, to change them
  plan       Show what would change. Creates nothing in AWS:
               plan [GitHub link]
  deploy     Build and deploy, after you approve the plan:
               deploy [GitHub link]
  destroy    Remove the app, its data and its variables
  doctor     Check this computer, the project, the AWS account and the
             live site, and explain how to fix each problem
  env        Manage environment variables:
               env set NAME, env list, env remove NAME
  rollback   Return to the previous release, or to one you name:
               rollback [release]
  releases   List saved releases
  domain     Use your own domain name:
               domain, domain add NAME, domain remove NAME
  github     Deploy on every push, with a preview for each pull request:
               github setup, github remove
  logs       Show what your app printed
  estimate   Measure any live site and show what the same traffic would
             cost on AWS. Needs no AWS account:
               estimate <web address>

Options
  --dir <folder>      Project folder (default: the current folder). With a
                      GitHub link, a folder inside the repository
  --name <name>       App name (default: the name in package.json or go.mod)
  --pr <number>       Use the preview for this pull request
  --preview           With env: the variables that all previews share
  --repo <owner/name> With github: the repository (default: this project's)
  --region <region>   AWS region (default: AWS_REGION or us-east-1)
  --yes               Skip the approval question
  --allow-untested    Allow a Next.js version we haven't tested
  --since <time>      Logs from the last 30m, 2h or 1d (default: 1h)
  --search <text>     Only logs containing this text
  --follow            Keep showing new logs. Press Ctrl+C to stop
  --type <kind>       With estimate: nextjs, server or static (default:
                      worked out from the site's answer)
  --json              With doctor: print the results as JSON
  --help              Show this help`;

/** A repository downloaded for this run, removed when the run ends. */
let downloaded: Download | undefined;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      dir: { type: "string", default: "." },
      name: { type: "string" },
      pr: { type: "string" },
      repo: { type: "string" },
      preview: { type: "boolean", default: false },
      region: { type: "string" },
      yes: { type: "boolean", default: false },
      "allow-untested": { type: "boolean", default: false },
      since: { type: "string", default: "1h" },
      search: { type: "string" },
      follow: { type: "boolean", default: false },
      type: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) return console.log(HELP);
  if (!["init", "plan", "deploy", "destroy", "doctor", "env", "logs", "releases", "rollback", "domain", "github", "estimate"].includes(command)) {
    throw new UserError(`Unknown command "${command}".`, "Run `dply --help` to see the commands.");
  }
  if (command === "estimate") {
    const told = values.type;
    if (told !== undefined && !["nextjs", "server", "static"].includes(told)) {
      throw new UserError(`"${told}" isn't a kind of app.`, "Use --type nextjs, --type server or --type static.");
    }
    if (rest.length > 1) throw new UserError(`Unexpected "${rest[1]}".`, "Give one web address, for example https://example.com.");
    // No project and no sign-in: AWS publishes its prices to everyone.
    return estimate(rest[0], values.region ?? process.env.AWS_REGION ?? "us-east-1", told as Guess | undefined);
  }
  if (values.type !== undefined) throw new UserError("--type only works with `dply estimate`.", "Set \"type\" in dply.json instead.");

  const building = ["plan", "deploy"].includes(command);
  const extra = ["env", "domain", "github"].includes(command) ? undefined : rest[command === "rollback" || building ? 1 : 0];
  if (extra !== undefined) {
    throw new UserError(`Unexpected "${extra}".`, "To choose a project folder, use --dir.");
  }
  const changes = ["deploy", "destroy", "rollback"].includes(command) || ["domain", "github"].includes(command) && rest.length > 0;
  if (!values.yes && changes && !process.stdin.isTTY) {
    throw new UserError("This command needs your approval.", "Run it in a terminal, or pass --yes.");
  }

  if (building && rest[0] !== undefined) {
    const repo = parseRepo(rest[0]);
    intro(`From GitHub: ${repo.owner}/${repo.name}`);
    downloaded = download(repo, values.dir);
  }
  const app = loadApp({
    dir: downloaded?.dir ?? values.dir,
    name: values.name,
    allowUntested: values["allow-untested"],
    building,
  });
  if (command === "init") {
    intro(app.name);
    return init(app);
  }
  const region = values.region ?? app.config.region ?? process.env.AWS_REGION ?? "us-east-1";
  if (values.pr !== undefined && !["plan", "deploy", "destroy", "logs"].includes(command)) {
    throw new UserError(`\`dply ${command}\` doesn't work on one preview.`, command === "env" ? "Use --preview. All previews share variables." : "Leave out --pr.");
  }
  if (values.preview && command !== "env") {
    throw new UserError("--preview only works with `dply env`.", "For one pull request's preview, use --pr and its number.");
  }
  if (values.json && command !== "doctor") {
    throw new UserError("--json only works with `dply doctor` so far.", "Leave out --json.");
  }
  const stage = values.pr !== undefined ? previewStage(values.pr) : values.preview ? "preview" : PRODUCTION;
  const scope: Scope = { name: app.name, stage };
  if (command === "doctor") {
    // A failed sign-in is one of the things doctor explains, so it doesn't stop here.
    const signedIn = await getAccount(region).catch((error: UserError) => error);
    if (!values.json) intro(`${app.name} → ${typeof signedIn === "string" ? `AWS account ${signedIn}` : "not signed in"}, ${region}`);
    return doctor({ app, scope, account: signedIn, region, yes: values.yes }, values.json);
  }
  const account = await getAccount(region);
  // No banner, so logs can be piped to other tools.
  if (command === "logs") {
    if (app.kind === "static") {
      throw new UserError("A static site has no server, so it has no logs.", "Visits to its files show in CloudFront's reports in the AWS console.");
    }
    return logs(scope, region, { since: values.since, search: values.search, follow: values.follow });
  }
  const heading = `${stage === PRODUCTION ? app.name : `${app.name} (${stage})`} → AWS account ${account}, ${region}`;
  // A download already opened the output with its own heading.
  if (downloaded) log.step(heading);
  else intro(heading);

  const target = { app, scope, account, region, yes: values.yes };
  if (command === "env") return env(scope, region, rest);
  if (command === "github") return github(target, rest, values.repo);
  if (command === "domain") return domain(target, rest);
  if (command === "releases") return releases(target);
  if (command === "rollback") return rollback(target, rest[0]);
  if (command === "destroy") return destroy(target);
  return deploy(target, command === "plan");
}

main()
  .catch((error: unknown) => {
    if (error instanceof UserError) {
      log.error(`${error.message}\n${error.fix}`);
    } else {
      log.error(error instanceof Error ? error.message : String(error));
    }
    process.exitCode = 1;
    // A progress spinner that was running keeps Node alive. The wait lets the message print.
    setTimeout(() => process.exit(), 200).unref();
  })
  .finally(() => downloaded?.remove());
