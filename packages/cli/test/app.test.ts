import { expect, test } from "vitest";
import { isTestedNext, toAppName } from "../src/app.js";

test("app names are safe for AWS", () => {
  expect(toAppName("@acme/My Cool_App")).toBe("my-cool-app");
  expect(toAppName("a-very-long-application-name-here")).toBe("a-very-long-application");
  expect(() => toAppName("123")).toThrow("can't be used");
  expect(() => toAppName("")).toThrow("can't be used");
});

test("only tested Next.js versions pass", () => {
  expect(isTestedNext("16.5.1")).toBe(true);
  expect(isTestedNext("16.50.0")).toBe(false);
  expect(isTestedNext("17.0.0")).toBe(false);
});

test("an app can be named without its code, except to build it", async () => {
  const { loadApp } = await import("../src/app.js");
  const empty = (await import("node:os")).tmpdir();
  expect(loadApp({ dir: empty, name: "Shop", building: false })).toEqual({ dir: empty, name: "shop", config: {} });
  expect(() => loadApp({ dir: empty, name: "shop", building: true })).toThrow("No package.json");
  expect(() => loadApp({ dir: empty, building: false })).toThrow("No package.json");
});

test("tells Next.js, Go and Node.js apps apart", async () => {
  const { detectKind, goModuleName } = await import("../src/app.js");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join((await import("node:os")).tmpdir(), "dply-kind-"));
  try {
    expect(detectKind(dir)).toBeUndefined();
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { tailwindcss: "4" } }));
    expect(detectKind(dir)).toBe("node");
    writeFileSync(join(dir, "go.mod"), "module github.com/acme/shop/v2\n");
    expect(detectKind(dir)).toBe("go");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ dependencies: { next: "16.5.0" } }));
    expect(detectKind(dir)).toBe("nextjs");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(goModuleName("// comment\nmodule github.com/acme/shop/v2\n\ngo 1.24\n")).toBe("shop");
  expect(goModuleName("module api\n")).toBe("api");
  expect(goModuleName("")).toBeUndefined();
});

test("recognises static sites", async () => {
  const { detectKind, loadApp } = await import("../src/app.js");
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join, basename } = await import("node:path");
  const dir = mkdtempSync(join((await import("node:os")).tmpdir(), "dply-static-kind-"));
  try {
    writeFileSync(join(dir, "index.html"), "hi");
    expect(detectKind(dir)).toBe("static");
    // Named after its folder, since a plain site has no package.json.
    expect(loadApp({ dir, building: true })).toMatchObject({ kind: "static", name: basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24).replace(/-+$/, "") });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ devDependencies: { vite: "7" } }));
    expect(detectKind(dir)).toBe("static");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { start: "node server.js" }, devDependencies: { vite: "7" } }));
    expect(detectKind(dir)).toBe("node");
    rmSync(join(dir, "package.json"));
    rmSync(join(dir, "index.html"));
    mkdirSync(join(dir, "public"));
    writeFileSync(join(dir, "public", "index.html"), "hi");
    expect(detectKind(dir)).toBe("static");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
