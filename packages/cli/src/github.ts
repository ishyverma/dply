import { execFileSync } from "node:child_process";
import { UserError } from "./errors.js";
import type { Kind } from "./scope.js";

const ACTION = "ishyverma/dply";

export interface Repository {
  /** owner/name */
  name: string;
  branch: string;
  /** What GitHub's identity tokens say for a push to the main branch and for a pull request. */
  subjects: Record<Kind, string>;
}

function gh(args: string[], cwd: string): string {
  try {
    return execFileSync("gh", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    const detail = missing ? "" : ` ${String((error as { stderr?: string }).stderr ?? "").trim()}`;
    throw new UserError(
      missing ? "GitHub's command-line tool isn't installed." : `Can't read this project from GitHub.${detail}`,
      missing ? "Install it from https://cli.github.com, then run `gh auth login`." : "Run `gh auth login`, and check that the project is on GitHub.",
    );
  }
}

/**
 * Newer repositories have permanent ID numbers in their identity and older ones
 * don't, so this asks GitHub instead of guessing.
 */
export function identity(name: string, settings: { use_default?: boolean; sub_claim_prefix?: string }, branch: string): Record<Kind, string> {
  if (settings.use_default === false) {
    throw new UserError(
      `${name} uses a custom identity format for GitHub Actions.`,
      "Switch it back to the default in the repository's Actions OIDC settings, then try again.",
    );
  }
  const prefix = settings.sub_claim_prefix ?? `repo:${name}`;
  if (!/^repo:[^:*?]+$/.test(prefix) || /[*?]/.test(branch)) {
    throw new UserError(`GitHub gave an identity dply doesn't recognise: ${prefix}`, "Please report this as a bug.");
  }
  return { production: `${prefix}:ref:refs/heads/${branch.replaceAll(":", "%3A")}`, preview: `${prefix}:pull_request` };
}

export function readRepository(dir: string, wanted?: string): Repository {
  if (wanted !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(wanted)) {
    throw new UserError(`"${wanted}" isn't a GitHub repository.`, "Use owner/name, for example --repo octocat/shop.");
  }
  const name = wanted ?? gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], dir);
  const branch = gh(["api", `repos/${name}`, "--jq", ".default_branch"], dir);
  const settings = JSON.parse(gh(["api", `repos/${name}/actions/oidc/customization/sub`], dir));
  return { name, branch, subjects: identity(name, settings, branch) };
}

/** The exact version to run, so a later change to dply can't reach a user's account unnoticed. */
export function latestAction(dir: string): string {
  return `${ACTION}@${gh(["api", `repos/${ACTION}/commits/main`, "--jq", ".sha"], dir)}`;
}

export function workflow(input: {
  action: string;
  branch: string;
  roles: Record<Kind, string>;
  region: string;
  app: string;
  /** From the top of the repository, or "." */
  folder: string;
}): string {
  // JSON strings are valid YAML, so unusual names can't change the file's structure.
  const text = JSON.stringify;
  return `# Written by \`dply github setup\`. Run it again to update this file.
name: dply

on:
  push:
    branches: [${text(input.branch)}]
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  id-token: write # Signs in to AWS without a stored key
  pull-requests: write # Comments with the preview link

concurrency:
  group: dply-\${{ github.event.pull_request.number || 'production' }}
  cancel-in-progress: false

jobs:
  deploy:
    # Pull requests from forks are skipped, because their code isn't trusted.
    if: github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: ${input.action}
        with:
          production-role: ${text(input.roles.production)}
          preview-role: ${text(input.roles.preview)}
          region: ${text(input.region)}
          name: ${text(input.app)}
          dir: ${text(input.folder)}
`;
}
