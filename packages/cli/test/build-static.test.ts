import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { buildStatic } from "../src/build-static.js";

const temp: string[] = [];
const project = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "dply-site-"));
  temp.push(dir);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
};
afterAll(() => temp.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("runs the build and finds what it wrote", () => {
  const dir = project({
    "package.json": JSON.stringify({ devDependencies: { vite: "7" }, scripts: { build: "mkdir -p dist/assets && echo hi > dist/index.html && echo x > dist/assets/a.js" } }),
  });
  const build = buildStatic(dir, {}, () => {});
  expect(build).toMatchObject({ kind: "static", spa: true, notFound: false });
  expect(existsSync(join(build.files, "assets/a.js"))).toBe(true);
});

test("a plain folder of files is the site, without private files", () => {
  const dir = project({ "index.html": "home", "404.html": "lost", "about/index.html": "about", ".env": "SECRET=1", "dply.json": "{}" });
  const build = buildStatic(dir, {}, () => {});
  expect(build).toMatchObject({ spa: false, notFound: true });
  expect(existsSync(join(build.files, "about/index.html"))).toBe(true);
  expect(existsSync(join(build.files, ".env"))).toBe(false);
  expect(existsSync(join(build.files, "dply.json"))).toBe(false);
});

test("follows output and spa from the settings", () => {
  const dir = project({ "package.json": "{}", "site/index.html": "hi" });
  expect(buildStatic(dir, {}, () => {}, { output: "site", spa: true })).toMatchObject({ spa: true });
  expect(() => buildStatic(dir, {}, () => {})).toThrow("couldn't find the built site");
  expect(() => buildStatic(dir, {}, () => {}, { output: "dist" })).toThrow("There is no index.html in dist");
});
