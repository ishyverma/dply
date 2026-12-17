import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { spinner } from "@clack/prompts";
import { withoutCredentials } from "./build.js";
import { STATIC_TOOLS } from "./app.js";
import { UserError } from "./errors.js";

/** A GitHub repository, and where the app sits in it. */
export interface Repo {
  owner: string;
  name: string;
  /** Folder names after /tree/ in a link GitHub shows: a branch or tag, then the app's folder. */
  tree: string[];
}

/**
 * Reads links such as https://github.com/acme/shop, or a folder's link copied from
 * GitHub, such as https://github.com/acme/shop/tree/main/apps/web.
 */
export function parseRepo(input: string): Repo {
  const match = input
    .trim()
    .match(/^(?:https:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(\/tree\/[^?#]+)?\/?$/);
  const [, owner, name, tree] = match ?? [];
  if (!owner || !name || name === "." || name === "..") {
    throw new UserError(
      `"${input}" isn't a GitHub repository link.`,
      "Use a link such as https://github.com/you/app. To deploy a folder on this computer, use --dir instead.",
    );
  }
  const parts = tree ? tree.slice("/tree/".length).split("/").filter(Boolean).map(decodeURIComponent) : [];
  if (parts.some((part) => part === "." || part === ".." || part.startsWith("-"))) {
    throw new UserError(`"${input}" isn't a GitHub repository link.`, "Copy the link from GitHub again.");
  }
  return { owner, name, tree: parts };
}

/** Branch names can contain slashes, so the longest branch or tag that starts the path wins. */
export function splitTree(tree: string[], refs: string[]): { ref?: string; path: string[] } {
  for (let length = tree.length; length > 0; length--) {
    const ref = tree.slice(0, length).join("/");
    if (refs.includes(ref)) return { ref, path: tree.slice(length) };
  }
  if (tree.length > 0) {
    throw new UserError(`There is no branch or tag called "${tree[0]}" in that repository.`, "Copy the link from GitHub again.");
  }
  return { path: [] };
}

interface Installer {
  tool: string;
  args: string[];
  /** Where to run it: the folder holding the lock file. */
  dir: string;
}

/** The same order as OpenNext and action/install-app.sh, so all three pick the same tool. */
const LOCK_FILES: [string, string, string[]][] = [
  ["bun.lockb", "bun", ["install", "--frozen-lockfile"]],
  ["bun.lock", "bun", ["install", "--frozen-lockfile"]],
  ["package-lock.json", "npm", ["ci"]],
  ["yarn.lock", "yarn", ["install", "--frozen-lockfile"]],
  ["pnpm-lock.yaml", "pnpm", ["install", "--frozen-lockfile"]],
];

/** Finds the nearest lock file between the app and `top`, such as the top of the repository. */
export function findInstaller(appDir: string, top: string, exists: (path: string) => boolean = existsSync): Installer {
  const inside = top.endsWith(sep) ? top : top + sep;
  for (let dir = appDir; ; dir = dirname(dir)) {
    for (const [file, tool, args] of LOCK_FILES) {
      if (!exists(join(dir, file))) continue;
      // Yarn 2 and later keep their settings in this file, and renamed the option.
      if (tool === "yarn" && exists(join(dir, ".yarnrc.yml"))) return { tool, args: ["install", "--immutable"], dir };
      return { tool, args, dir };
    }
    if (dir === top || !dir.startsWith(inside) || dirname(dir) === dir) break;
  }
  return { tool: "npm", args: ["install"], dir: appDir };
}

export interface Download {
  /** The app's folder inside the download. */
  dir: string;
  label: string;
  remove(): void;
}

/** Downloads a repository and installs its dependencies, in a temporary folder. */
export function download(repo: Repo, subfolder: string): Download {
  const url = `https://github.com/${repo.owner}/${repo.name}.git`;
  const label = `${repo.owner}/${repo.name}`;
  const top = mkdtempSync(join(tmpdir(), "dply-repo-"));
  const remove = () => rmSync(top, { recursive: true, force: true });
  try {
    const progress = spinner();
    progress.start(`Downloading ${label}`);
    const git = (args: string[]) =>
      spawnSync("git", args, { encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, maxBuffer: 64 << 20 });
    const failed = (detail: string) => {
      progress.stop("Download failed");
      return new UserError(
        `Couldn't download ${label}: ${detail.trim().split("\n").at(-1)}`,
        "Check the link. For a private repository, sign in to GitHub on this computer, for example with `gh auth login` and `gh auth setup-git`.",
      );
    };

    let ref: string | undefined;
    let path: string[] = [];
    if (repo.tree.length > 0) {
      const listed = git(["ls-remote", "--heads", "--tags", url]);
      if (listed.status !== 0) throw failed(listed.stderr);
      const refs = listed.stdout
        .split("\n")
        .map((line) => line.split("\t")[1]?.replace(/^refs\/(heads|tags)\//, "").replace(/\^\{\}$/, ""))
        .filter((name): name is string => Boolean(name));
      try {
        ({ ref, path } = splitTree(repo.tree, refs));
      } catch (error) {
        progress.stop("Download failed");
        throw error;
      }
    }
    const cloned = git(["clone", "--quiet", "--depth", "1", ...(ref ? ["--branch", ref] : []), "--", url, top]);
    if (cloned.status !== 0) throw failed(cloned.stderr);
    progress.stop(`Downloaded ${label}${ref ? ` (${ref})` : ""}`);

    const dir = resolve(top, ...path, subfolder);
    if (dir !== top && !dir.startsWith(top + sep)) {
      throw new UserError(`--dir ${subfolder} is outside the repository.`, "Give a folder inside it, for example --dir apps/web.");
    }
    if (!isApp(dir)) {
      const where = relative(top, dir) || "its top folder";
      const found = findApps(top);
      const branch = ref ?? git(["-C", top, "rev-parse", "--abbrev-ref", "HEAD"]).stdout.trim();
      throw new UserError(
        `${label} has no app dply can deploy in ${where}.`,
        found.length > 0
          ? `Found one in ${found.join(", ")}. Deploy it with:\n  dply deploy https://github.com/${label}/tree/${branch}/${found[0]}`
          : "dply deploys Next.js, Node.js servers with a start script, Go servers and static sites. If the app is in a folder, open that folder on GitHub and copy its link.",
      );
    }
    // A Go app downloads its own modules when it builds, and a plain site has nothing to install.
    if (existsSync(join(dir, "package.json"))) install(findInstaller(dir, top));
    return { dir, label, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

/**
 * True for a Next.js app, a Go module, a Node.js package that starts a server, or a
 * static site. A workspace's top package.json usually has none of these, so it
 * doesn't count.
 */
export function isApp(dir: string): boolean {
  if (existsSync(join(dir, "go.mod"))) return true;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, Record<string, string>>;
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return Boolean(deps.next ?? pkg.scripts?.start ?? STATIC_TOOLS.some((tool) => deps[tool]));
  } catch {
    return existsSync(join(dir, "index.html"));
  }
}

/** Folders up to three levels down that hold an app, as paths inside the repository. */
export function findApps(top: string, depth = 3): string[] {
  const found: string[] = [];
  const visit = (dir: string, level: number) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = join(dir, entry.name);
      if (isApp(child)) found.push(relative(top, child).split(sep).join("/"));
      else if (level < depth) visit(child, level + 1);
    }
  };
  visit(top, 1);
  return found.sort();
}

function install({ tool, args, dir }: Installer): void {
  const progress = spinner();
  progress.start(`Installing dependencies with ${tool}`);
  // The repository's install scripts never see AWS or GitHub credentials.
  const result = spawnSync(tool, args, { cwd: dir, encoding: "utf8", env: withoutCredentials(process.env), maxBuffer: 64 << 20 });
  if (result.error && "code" in result.error && result.error.code === "ENOENT") {
    progress.stop("Install failed");
    throw new UserError(
      `This repository uses ${tool}, which isn't installed.`,
      tool === "npm" ? "Install Node.js from https://nodejs.org." : `Install ${tool}, for example with \`npm install -g ${tool}\`.`,
    );
  }
  if (result.status !== 0) {
    progress.stop("Install failed");
    console.error(`${result.stdout ?? ""}${result.stderr ?? ""}`.trim().split("\n").slice(-30).join("\n"));
    throw new UserError(`\`${tool} ${args.join(" ")}\` failed.`, "Read the output above. The app may need to install cleanly on its own first.");
  }
  progress.stop("Dependencies installed");
}
