import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const script = join(import.meta.dirname, "../../../action/install-app.sh");

/** Runs the real script with stand-ins that print how they were called. */
function install(files: string[], app = "apps/shop") {
  const root = mkdtempSync(join(tmpdir(), "dply-action-"));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(join(repo, "apps/shop"), { recursive: true });
  mkdirSync(bin);
  for (const file of files) writeFileSync(join(root, file), "");
  for (const tool of ["npm", "pnpm", "yarn", "bun", "corepack"]) {
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "\${PWD##*/}: ${tool} $* \${ACTIONS_ID_TOKEN_REQUEST_TOKEN}"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  const { status, stdout } = spawnSync("bash", [script, join(repo, app), repo], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "secret-token" },
  });
  expect(stdout).not.toContain("secret-token");
  return { status, lines: stdout.trim().split("\n").map((line) => line.trim()) };
}

test("uses the package manager that made the lockfile", () => {
  const last = (file: string[]) => install(file).lines.at(-1);
  expect(last(["repo/apps/shop/package-lock.json"])).toBe("shop: npm ci");
  expect(last(["repo/apps/shop/bun.lock"])).toBe("shop: bun install --frozen-lockfile");
  expect(last(["repo/apps/shop/yarn.lock"])).toBe("shop: yarn install --frozen-lockfile");
  expect(last(["repo/apps/shop/yarn.lock", "repo/apps/shop/.yarnrc.yml"])).toBe("shop: yarn install --immutable");
});

test("finds the lockfile at the top of a monorepo, and prefers the nearest one", () => {
  expect(install(["repo/pnpm-lock.yaml"]).lines).toEqual(["repo: pnpm install --frozen-lockfile"]);
  expect(install(["repo/pnpm-lock.yaml", "repo/apps/shop/package-lock.json"]).lines).toEqual(["shop: npm ci"]);
});

test("never looks outside the repository", () => {
  const missing = install(["package-lock.json"]);
  expect(missing.status).toBe(1);
  expect(missing.lines[0]).toContain("No lockfile found");
  const outside = install(["package-lock.json"], "..");
  expect(outside.status).toBe(1);
  expect(outside.lines[0]).toContain("inside the repository");
});

test("says which folder is missing when the app's folder doesn't exist", () => {
  const typo = install([], "aps/shop");
  expect(typo.status).toBe(1);
  expect(typo.lines).toHaveLength(1);
  expect(typo.lines[0]).toMatch(/^::error::There is no folder called ".*\/aps\/shop" in the repository\. Check the dir input\.$/);
});

test("installs nothing first for a Go app", () => {
  const go = install(["repo/apps/shop/go.mod"]);
  expect(go.status).toBe(0);
  expect(go.lines).toEqual(["A Go app, so there are no packages to install first."]);
  // A Go app with styling tools in package.json still installs them.
  expect(install(["repo/apps/shop/go.mod", "repo/apps/shop/package.json", "repo/apps/shop/package-lock.json"]).lines.at(-1)).toBe(
    "shop: npm ci",
  );
});

test("installs nothing for a site of plain files", () => {
  const site = install(["repo/apps/shop/index.html"]);
  expect(site.status).toBe(0);
  expect(site.lines).toEqual(["A site of plain files, so there is nothing to install."]);
});
