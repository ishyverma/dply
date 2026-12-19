import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { readConfig, type Config } from "./config.js";
import { UserError } from "./errors.js";

/** Next.js minor versions we have built and checked with the pinned OpenNext. */
const TESTED_NEXT = ["16.5"];

export type Kind = "nextjs" | "node" | "go" | "static";

/** Tools that build sites of files, with no server. */
export const STATIC_TOOLS = ["vite", "astro", "react-scripts", "parcel", "gatsby", "@11ty/eleventy", "vitepress", "@docusaurus/core"];

export interface App {
  dir: string;
  name: string;
  /** Unknown when only the name was given, to manage an app without its code. */
  kind?: Kind;
  /** Settings from dply.json. */
  config: Config;
}

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8")) as PackageJson;

/**
 * Next.js first, since a Next.js app's package.json also makes it look like Node.js.
 * Then Go, which may keep a package.json for styling tools. A package with a start
 * script runs a server; one built by a site tool, or a folder with index.html, is
 * a static site.
 */
export function detectKind(dir: string): Kind | undefined {
  const packagePath = join(dir, "package.json");
  const pkg = existsSync(packagePath) ? readJson(packagePath) : undefined;
  if (pkg?.dependencies?.next ?? pkg?.devDependencies?.next) return "nextjs";
  if (existsSync(join(dir, "go.mod"))) return "go";
  if (pkg) {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return !pkg.scripts?.start && STATIC_TOOLS.some((tool) => deps[tool]) ? "static" : "node";
  }
  return existsSync(join(dir, "index.html")) || existsSync(join(dir, "public", "index.html")) ? "static" : undefined;
}

/** The last part of a Go module path: "shop" for github.com/acme/shop. */
export function goModuleName(goMod: string): string | undefined {
  const path = goMod.match(/^module\s+(\S+)/m)?.[1];
  return path?.replace(/\/v\d+$/, "").split("/").at(-1);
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
  const config = readConfig(dir);
  const kind = config.type ?? detectKind(dir);
  if (!kind) {
    // Managing a deployed app, such as one deployed from a GitHub link, needs only its name.
    if (input.name !== undefined && !input.building) return { dir, name: toAppName(input.name), config };
    throw new UserError(
      `No package.json, go.mod or index.html in ${dir}.`,
      "Run this inside a Next.js, Node.js, Go or static site project, or pass its folder with --dir.",
    );
  }

  // The folder's name is the last resort: a package.json or go.mod need not name the app.
  const defaultName =
    (kind === "go"
      ? existsSync(join(dir, "go.mod")) ? goModuleName(readFileSync(join(dir, "go.mod"), "utf8")) : undefined
      : existsSync(packagePath) ? readJson(packagePath).name : undefined) ?? basename(dir);
  const app: App = { dir, kind, config, name: toAppName(input.name ?? config.name ?? defaultName ?? "") };
  // Other commands work before the dependencies are installed, and other kinds have no version list.
  if (!input.building || kind !== "nextjs") return app;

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
