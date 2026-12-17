import { join } from "node:path";
import { expect, test } from "vitest";
import { findInstaller, parseRepo, splitTree } from "../src/source.js";

test("reads GitHub links", () => {
  expect(parseRepo("https://github.com/acme/shop")).toEqual({ owner: "acme", name: "shop", tree: [] });
  expect(parseRepo("github.com/acme/shop.git")).toEqual({ owner: "acme", name: "shop", tree: [] });
  expect(parseRepo("https://github.com/acme/my.site/")).toEqual({ owner: "acme", name: "my.site", tree: [] });
  expect(parseRepo("https://github.com/acme/shop/tree/main/apps/web")).toEqual({
    owner: "acme",
    name: "shop",
    tree: ["main", "apps", "web"],
  });
});

test("refuses anything else", () => {
  for (const bad of [
    "./app",
    "acme/shop",
    "https://gitlab.com/acme/shop",
    "http://github.com/acme/shop",
    "https://github.com/acme",
    "https://github.com/acme/shop/blob/main/x",
    "https://github.com/acme/shop;rm -rf",
    "https://github.com/acme/..",
  ]) {
    expect(() => parseRepo(bad), bad).toThrow("isn't a GitHub repository link");
  }
  expect(() => parseRepo("https://github.com/acme/shop/tree/main/../../etc")).toThrow("isn't a GitHub");
  expect(() => parseRepo("https://github.com/acme/shop/tree/--upload-pack=x")).toThrow("isn't a GitHub");
});

test("splits a branch from the app's folder", () => {
  expect(splitTree([], ["main"])).toEqual({ path: [] });
  expect(splitTree(["main", "apps", "web"], ["main"])).toEqual({ ref: "main", path: ["apps", "web"] });
  expect(splitTree(["feature", "new", "apps"], ["feature", "feature/new"])).toEqual({ ref: "feature/new", path: ["apps"] });
  expect(() => splitTree(["gone", "apps"], ["main"])).toThrow('no branch or tag called "gone"');
});

test("installs with the tool whose lock file is nearest", () => {
  const top = "/r";
  const app = join(top, "examples", "web");
  const has = (...files: string[]) => (path: string) => files.includes(path);
  expect(findInstaller(app, top, has(join(top, "pnpm-lock.yaml")))).toEqual({
    tool: "pnpm",
    args: ["install", "--frozen-lockfile"],
    dir: top,
  });
  expect(findInstaller(app, top, has(join(app, "package-lock.json"), join(top, "yarn.lock"))).tool).toBe("npm");
  expect(findInstaller(app, top, has())).toEqual({ tool: "npm", args: ["install"], dir: app });
  // Never looks above the download.
  expect(findInstaller(app, top, has("/pnpm-lock.yaml")).args).toEqual(["install"]);
});

test("finds apps in a repository", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { findApps, isApp } = await import("../src/source.js");
  const top = mkdtempSync(join(tmpdir(), "dply-source-test-"));
  try {
    const write = (folder: string, pkg: object) => {
      mkdirSync(join(top, folder), { recursive: true });
      writeFileSync(join(top, folder, "package.json"), JSON.stringify(pkg));
    };
    write(".", { name: "root", devDependencies: { typescript: "6" } });
    write("examples/nextjs", { dependencies: { next: "16.5.0" } });
    write("apps/web", { devDependencies: { next: "16.5.0" } });
    write("packages/cli", { dependencies: { zod: "4" } });
    write("sites/docs", { devDependencies: { vitepress: "2" } });
    mkdirSync(join(top, "sites/plain"), { recursive: true });
    writeFileSync(join(top, "sites/plain/index.html"), "hi");
    write("node_modules/next-app", { dependencies: { next: "16.5.0" } });
    expect(isApp(top)).toBe(false);
    expect(findApps(top)).toEqual(["apps/web", "examples/nextjs", "sites/docs", "sites/plain"]);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
