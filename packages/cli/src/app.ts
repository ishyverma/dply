import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { UserError } from "./errors.js";

/** Next.js minor versions we have built and checked with the pinned OpenNext. */
const TESTED_NEXT = ["16.5"];

export interface App {
  dir: string;
  name: string;
}

/** Short enough that generated AWS names stay inside the 63-character bucket limit. */
export function toAppName(raw: string): string {
  const name = raw
    .toLowerCase()
    .replace(/^@[^/]+\//, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 24)
    .replace(/^-+|-+$/g, "");
  // Permissions match names by how they start, so "shop-production" as an app
  // would fall under the permissions of an app called "shop".
  if (!/^[a-z]/.test(name) || /-(pull[^-]*|production|github)(-|$)/.test(name)) {
    throw new UserError(
      `"${raw}" can't be used as an app name.`,
      "Pass a name that starts with a letter and doesn't contain -production, -pull or -github, for example --name my-app.",
    );
  }
  return name;
}

export function isTestedNext(version: string): boolean {
  return TESTED_NEXT.includes(version.split(".").slice(0, 2).join("."));
}

export function loadApp(input: { dir: string; name?: string; allowUntested?: boolean; building: boolean }): App {
  const dir = resolve(input.dir);
  const packagePath = join(dir, "package.json");
  if (!existsSync(packagePath)) {
    // Managing a deployed app, such as one deployed from a GitHub link, needs only its name.
    if (input.name !== undefined && !input.building) return { dir, name: toAppName(input.name) };
    throw new UserError(`No package.json in ${dir}.`, "Run this inside a Next.js project, or pass its folder.");
  }

  const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as { name?: string };
  const app = { dir, name: toAppName(input.name ?? pkg.name ?? "") };
  // Other commands work before the dependencies are installed.
  if (!input.building) return app;

  let nextVersion: string;
  try {
    nextVersion = createRequire(packagePath)("next/package.json").version;
  } catch {
    throw new UserError("Next.js isn't installed in this project.", "Install the dependencies, then try again.");
  }
  if (!isTestedNext(nextVersion) && !input.allowUntested) {
    throw new UserError(
      `Next.js ${nextVersion} hasn't been tested with this version of dply.`,
      `Use Next.js ${TESTED_NEXT.join(" or ")}, or pass --allow-untested to try anyway.`,
    );
  }

  return app;
}
