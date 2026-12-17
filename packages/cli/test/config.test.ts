import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { initialConfig } from "../src/commands/init.js";
import { jsonSchema, parseConfig, readConfig } from "../src/config.js";

test("accepts every setting", () => {
  const config = {
    $schema: "x",
    name: "shop",
    region: "ap-southeast-2",
    type: "node",
    build: "npm run build:server",
    start: "node dist/server.js",
    port: 3000,
    memory: 2048,
    timeout: 60,
    include: ["data/prices.json", "locales"],
  };
  expect(parseConfig(config)).toEqual(config);
  expect(parseConfig({})).toEqual({});
});

test("explains mistakes", () => {
  expect(() => parseConfig({ memroy: 2048 })).toThrow(/mistake[\s\S]*memroy/);
  expect(() => parseConfig({ memory: 64 })).toThrow("mistake");
  expect(() => parseConfig({ timeout: 900 })).toThrow("mistake");
  expect(() => parseConfig({ region: "Sydney" })).toThrow("Use an AWS region");
  expect(() => parseConfig({ type: "python" })).toThrow("mistake");
  expect(() => parseConfig({ include: ["../secrets"] })).toThrow("outside the app's folder");
  expect(() => parseConfig({ include: ["/etc/passwd"] })).toThrow("outside the app's folder");
  expect(() => parseConfig({ type: "nextjs", start: "node x.js", port: 3000 })).toThrow("start, port don't apply to a Next.js app");
});

test("reads dply.json, or nothing when there is none", () => {
  const dir = mkdtempSync(join(tmpdir(), "dply-config-"));
  try {
    expect(readConfig(dir)).toEqual({});
    writeFileSync(join(dir, "dply.json"), '{ "memory": 512, }');
    expect(() => readConfig(dir)).toThrow("isn't valid JSON");
    writeFileSync(join(dir, "dply.json"), '{ "memory": 512 }');
    expect(readConfig(dir)).toEqual({ memory: 512 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("dply init writes the settings dply would use anyway", () => {
  const dir = mkdtempSync(join(tmpdir(), "dply-init-"));
  try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "api", main: "server.js" }));
    writeFileSync(join(dir, "server.js"), "");
    const config = initialConfig({ dir, name: "api", kind: "node" });
    expect(config).toMatchObject({ name: "api", type: "node", start: "node server.js", memory: 1024, timeout: 30 });
    // It passes its own checks.
    expect(parseConfig(config)).toEqual(config);
    expect(initialConfig({ dir, name: "web", kind: "go" })).not.toHaveProperty("start");
    const site = initialConfig({ dir, name: "site", kind: "static" });
    expect(site).toEqual({ $schema: expect.any(String), name: "site", type: "static" });
    expect(parseConfig(site)).toEqual(site);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the published schema matches the rules", () => {
  const file = JSON.parse(readFileSync(join(import.meta.dirname, "../../../dply.schema.json"), "utf8"));
  expect(file, "Run `pnpm --filter dply-cli schema` to update it.").toEqual(jsonSchema());
});

test("checks redirects", () => {
  const ok = [
    { from: "/old", to: "/new" },
    { from: "/blog/*", to: "https://blog.example.com/*", permanent: false },
    { host: "www.example.com", to: "https://example.com/*" },
    { from: "/*", to: "/maintenance" },
  ];
  expect(parseConfig({ redirects: ok }).redirects).toEqual(ok);
  const bad = (rule: object) => () => parseConfig({ redirects: [rule] });
  expect(bad({ to: "/new" })).toThrow("Give from, host or both");
  expect(bad({ from: "old", to: "/new" })).toThrow("Use a path");
  expect(bad({ from: "/a*b", to: "/new" })).toThrow("Use a path");
  expect(bad({ from: "/old", to: "new" })).toThrow("Use a path such as /new");
  expect(bad({ from: "/old", to: "/new/*" })).toThrow("needs a * at the end of from");
  expect(bad({ host: "https://www.example.com", to: "/" })).toThrow("without https://");
});

test("checks headers", () => {
  const headers = { "X-Frame-Options": "DENY", "Permissions-Policy": "camera=()" };
  expect(parseConfig({ headers }).headers).toEqual(headers);
  expect(() => parseConfig({ headers: { "Bad Name": "x" } })).toThrow("only letters, numbers and dashes");
  expect(() => parseConfig({ headers: { "X-A": "1", "x-a": "2" } })).toThrow("only once");
  const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`X-H${i}`, "1"]));
  expect(() => parseConfig({ headers: eleven })).toThrow("at most 10");
  expect(() => parseConfig({ headers: { "X-Empty": "" } })).toThrow("mistake");
});

test("checks scheduled jobs", () => {
  const crons = [{ path: "/api/cleanup", schedule: "0 3 * * *" }, { path: "/api/report", schedule: "@weekly", timezone: "Asia/Kolkata" }];
  expect(parseConfig({ crons }).crons).toEqual(crons);
  expect(() => parseConfig({ crons: [{ path: "api/x", schedule: "@daily" }] })).toThrow("Use a path on your app");
  expect(() => parseConfig({ crons: [{ path: "/x", schedule: "every day" }] })).toThrow("isn't a schedule dply can use");
  expect(() => parseConfig({ crons: [{ path: "/x", schedule: "@daily", timezone: "Mars/Base" }] })).toThrow("isn't a time zone");
});

test("checks static site settings", () => {
  expect(parseConfig({ type: "static", output: "dist", spa: true })).toEqual({ type: "static", output: "dist", spa: true });
  expect(() => parseConfig({ type: "static", memory: 512, crons: [] })).toThrow("memory, crons don't apply to a static site");
  expect(() => parseConfig({ type: "node", output: "dist" })).toThrow("only for static sites");
  expect(() => parseConfig({ output: "../elsewhere" })).toThrow("outside the app's folder");
});
