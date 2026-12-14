import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { log, outro, spinner } from "@clack/prompts";
import { ensureGithubProvider, githubAccess, saveBoundary } from "../aws/access.js";
import { openStack } from "../aws/stack.js";
import { createState, findState, type State } from "../aws/state.js";
import { UserError } from "../errors.js";
import { latestAction, readRepository, workflow } from "../github.js";
import { approve, type Target } from "./deploy.js";

export async function github(target: Target, [action, ...extra]: string[], repo?: string): Promise<void> {
  if (extra.length > 0 || (action !== "setup" && action !== "remove")) {
    throw new UserError("That isn't a complete github command.", "Use `dply github setup` or `dply github remove`.");
  }
  return action === "setup" ? setup(target, repo) : remove(target);
}

async function setup(target: Target, repo?: string): Promise<void> {
  const { app, account, region, yes } = target;
  const repository = readRepository(app.dir, repo);
  const action = latestAction(app.dir);
  const root = gitRoot(app.dir);
  const file = join(root, ".github/workflows/dply.yml");

  log.info(
    [
      `GitHub repository: ${repository.name}`,
      "",
      `A push to ${repository.branch} will deploy the live site.`,
      "A pull request will get its own preview, removed when it closes.",
      "Pull requests from forks are ignored.",
      "",
      `This creates two AWS roles that only ${repository.name} can use. No keys are stored.`,
      `It also writes ${relative(root, file)}.`,
    ].join("\n"),
  );
  if (!yes && !(await approve("Set this up?"))) return outro("Nothing was changed.");

  const working = spinner();
  working.start("Setting up access");
  try {
    const state = await createState(account, region, "production");
    const previews = await createState(account, region, "preview");
    // Pulumi writes a settings file the first time it uses a bucket. GitHub's role may not.
    const empty = await openAccess(target, previews, async () => ({}));
    await empty.workspace.removeStack(empty.name);
    const providerArn = await ensureGithubProvider(account, region);
    const stack = await openAccess(target, state, async () =>
      githubAccess({ app: app.name, account, region, providerArn, subjects: repository.subjects }),
    );
    const { outputs } = await stack.up();
    await saveBoundary(app.name, "production", region, outputs.productionLimit!.value);
    await saveBoundary(app.name, "preview", region, outputs.previewLimit!.value);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      workflow({
        action,
        branch: repository.branch,
        roles: { production: outputs.productionRole!.value, preview: outputs.previewRole!.value },
        region,
        app: app.name,
        folder: relative(root, app.dir).split("\\").join("/") || ".",
      }),
    );
  } catch (error) {
    working.stop("Setup failed");
    throw error;
  }
  working.stop("Access is ready");
  outro(`Commit ${relative(root, file)} and push it to start the first deploy.`);
}

async function remove(target: Target): Promise<void> {
  const { app, account, region, yes } = target;
  const state = await findState(account, region, "production");
  const stack = state && (await openAccess(target, state, async () => ({})));
  if (!stack || ((await stack.exportStack()).deployment.resources?.length ?? 0) === 0) {
    throw new UserError(`GitHub can't deploy ${app.name}.`, "There is nothing to remove. Check --name and --region.");
  }
  if (!yes && !(await approve(`Stop GitHub from deploying ${app.name}?`))) return outro("Nothing was changed.");
  await stack.destroy({ remove: true });
  outro("GitHub can no longer deploy. Your site is still running. Delete .github/workflows/dply.yml too.");
}

/** Kept in its own project, which the GitHub roles themselves can't read or change. */
const openAccess = ({ app, account, region }: Target, state: State, program: () => Promise<Record<string, unknown>>) =>
  openStack({ scope: { name: app.name, stage: "github" }, project: `access-${app.name}`, account, region, state, program });

function gitRoot(dir: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new UserError("This project isn't in a Git repository.", "Push it to GitHub first, then run this again.");
  }
}
