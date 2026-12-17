import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { buildGo, buildNode, choosePackage, findEntry } from "../src/build-server.js";

const temp: string[] = [];
const folder = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temp.push(dir);
  return dir;
};
const write = (dir: string, file: string, text: string) => {
  mkdirSync(join(dir, file, ".."), { recursive: true });
  writeFileSync(join(dir, file), text);
};
afterAll(() => temp.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

test("finds the file a server starts from", () => {
  const none = () => false;
  expect(findEntry({ scripts: { start: "node dist/server.js" } }, none)).toBe("dist/server.js");
  expect(findEntry({ scripts: { start: "NODE_ENV=production node --enable-source-maps ./build/index.mjs" } }, none)).toBe(
    "build/index.mjs",
  );
  expect(findEntry({ scripts: { start: "tsx src/main.ts" } }, none)).toBe("src/main.ts");
  expect(findEntry({ scripts: { start: "npm run build && node out/app.cjs" } }, none)).toBe("out/app.cjs");
  expect(findEntry({ main: "lib/index.js" }, (file) => file === "lib/index.js")).toBe("lib/index.js");
  expect(findEntry({ scripts: { start: "next start" } }, (file) => file === "server.js")).toBe("server.js");
  expect(findEntry({}, (file) => file === "src/index.ts")).toBe("src/index.ts");
  expect(findEntry({}, none)).toBeUndefined();
});

test("chooses which Go program to deploy", () => {
  expect(choosePackage(["./cmd/api"], "shop")).toBe("./cmd/api");
  expect(choosePackage([".", "./cmd/tool"], "shop")).toBe(".");
  expect(choosePackage(["./cmd/api", "./cmd/shop"], "shop")).toBe("./cmd/shop");
  expect(() => choosePackage(["./cmd/a", "./cmd/b"], "shop")).toThrow("several programs");
  expect(() => choosePackage([], "shop")).toThrow("no main package");
});

test("points a site tool with a start script at the static type", async () => {
  const dir = folder("dply-static-");
  write(dir, "package.json", JSON.stringify({ scripts: { start: "vite preview" }, devDependencies: { vite: "7" } }));
  await expect(buildNode(dir, {}, () => {})).rejects.toThrow("looks like a vite site");
});

/** Starts the bridge in its own process, as Lambda would, and sends it the events. */
function runBridge(code: string, events: object[], env: Record<string, string> = {}) {
  const runner = join(code, "run.mjs");
  writeFileSync(
    runner,
    `import { handler } from "./dply-bridge.mjs";
const results = [];
for (const event of JSON.parse(process.argv[2])) results.push(await handler(event));
console.log(JSON.stringify(results));
process.exit(0);`,
  );
  const result = spawnSync(process.execPath, [runner, JSON.stringify(events)], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, DPLY_ORIGIN_SECRET: "s3cret", PORT: "18734", ...env },
    timeout: 30_000,
  });
  return { ...result, results: result.status === 0 ? (JSON.parse(result.stdout.trim().split("\n").at(-1)!) as any[]) : [] };
}

const event = (overrides: object = {}) => ({
  rawPath: "/hello",
  rawQueryString: "a=1&b=2",
  headers: { "x-dply-origin": "s3cret", host: "abc.lambda-url.example", "x-forwarded-host": "shop.example.com" },
  cookies: ["session=xyz", "theme=dark"],
  requestContext: { http: { method: "GET" } },
  ...overrides,
});

test("bundles a TypeScript server and runs it behind the bridge", async () => {
  const dir = folder("dply-node-");
  write(dir, "package.json", JSON.stringify({ name: "api", type: "module", scripts: { start: "tsx src/server.ts" } }));
  // A CommonJS package, which the ES module bundle must still be able to require.
  write(dir, "node_modules/greet/package.json", JSON.stringify({ name: "greet", main: "index.js" }));
  write(dir, "node_modules/greet/index.js", 'const path = require("node:path");\nmodule.exports = (name) => `hello ${name} ${path.sep}`;');
  write(dir, "public/hi.txt", "hi");
  write(
    dir,
    "src/server.ts",
    `import { createServer } from "node:http";
import { existsSync } from "node:fs";
import greet from "greet";
const port: number = Number(process.env.PORT);
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  res.setHeader("set-cookie", ["a=1", "b=2"]);
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({
    greeting: greet("dply"),
    method: req.method,
    url: req.url,
    host: req.headers.host,
    cookie: req.headers.cookie,
    body: Buffer.concat(chunks).toString(),
    secret: process.env.DPLY_ORIGIN_SECRET ?? null,
    publicFolder: existsSync("public/hi.txt"),
  }));
}).listen(port);
`,
  );

  const build = await buildNode(dir, {}, () => {});
  expect(build).toMatchObject({ kind: "server", language: "node", server: { handler: "dply-bridge.handler" } });
  expect(existsSync(join(build.folder, "code"))).toBe(false);
  const code = join(build.folder, "unzipped");
  execFileSync("unzip", ["-q", build.server.zip, "-d", code]);
  expect(JSON.parse(readFileSync(join(code, "dply-start.json"), "utf8"))).toEqual({ command: ["node", "src/server.mjs"] });

  const run = runBridge(code, [
    event(),
    event({ headers: { "x-dply-origin": "wrong" } }),
    event({
      rawPath: "/items",
      rawQueryString: "",
      cookies: undefined,
      body: Buffer.from("name=tea").toString("base64"),
      isBase64Encoded: true,
      requestContext: { http: { method: "POST" } },
    }),
  ]);
  expect(run.stderr).toBe("");
  const [get, forbidden, post] = run.results;
  const read = (response: any) => JSON.parse(Buffer.from(response.body, "base64").toString());

  expect(get.statusCode).toBe(200);
  expect(get.cookies).toEqual(["a=1", "b=2"]);
  expect(get.headers["content-type"]).toBe("application/json");
  expect(read(get)).toEqual({
    greeting: "hello dply /",
    method: "GET",
    url: "/hello?a=1&b=2",
    host: "shop.example.com",
    cookie: "session=xyz; theme=dark",
    body: "",
    secret: null,
    publicFolder: true,
  });
  expect(forbidden).toEqual({ statusCode: 403, body: "Forbidden" });
  expect(read(post)).toMatchObject({ method: "POST", url: "/items", body: "name=tea" });
}, 60_000);

test("explains an app that never listens on PORT", async () => {
  const dir = folder("dply-quiet-");
  write(dir, "package.json", JSON.stringify({ name: "quiet", scripts: { start: "node index.js" } }));
  write(dir, "index.js", 'console.log("started"); process.exit(3);');
  const build = await buildNode(dir, {}, () => {});
  const code = join(build.folder, "unzipped");
  execFileSync("unzip", ["-q", build.server.zip, "-d", code]);
  const run = runBridge(code, [event()]);
  expect(run.status).not.toBe(0);
  expect(run.stderr).toContain("The app stopped (exit code 3)");
}, 60_000);

const hasGo = spawnSync("go", ["version"]).status === 0;

test.skipIf(!hasGo)("compiles a Go server for Lambda", () => {
  const dir = folder("dply-go-");
  write(dir, "go.mod", "module github.com/acme/shop\n\ngo 1.22\n");
  write(
    dir,
    "main.go",
    `package main

import (
	"net/http"
	"os"
)

func main() {
	http.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("hi")) })
	http.ListenAndServe(":"+os.Getenv("PORT"), nil)
}
`,
  );
  write(dir, "templates/page.html", "<p>hi</p>");
  const build = buildGo(dir, "shop", {}, () => {});
  expect(build).toMatchObject({ kind: "server", language: "go" });
  const code = join(build.folder, "unzipped");
  execFileSync("unzip", ["-q", build.server.zip, "-d", code]);
  expect(JSON.parse(readFileSync(join(code, "dply-start.json"), "utf8"))).toEqual({ command: ["server"], executable: true });
  expect(execFileSync("file", [join(code, "server")], { encoding: "utf8" })).toMatch(/ELF 64-bit.*aarch64|ARM aarch64/);
  expect(existsSync(join(code, "app", "templates", "page.html"))).toBe(true);
}, 120_000);

test("starts a compiled program even when its app folder is missing", async () => {
  const dir = folder("dply-bin-");
  write(dir, "package.json", JSON.stringify({ name: "bin", scripts: { start: "node index.js" } }));
  write(dir, "index.js", "");
  const build = await buildNode(dir, {}, () => {});
  const code = join(build.folder, "unzipped");
  execFileSync("unzip", ["-q", build.server.zip, "-d", code]);
  rmSync(join(code, "app"), { recursive: true });
  // Stands in for a compiled program: a script that serves one answer.
  write(code, "server", `#!${process.execPath}\nrequire("node:http").createServer((q, s) => s.end("compiled")).listen(process.env.PORT);\n`);
  writeFileSync(join(code, "dply-start.json"), JSON.stringify({ command: ["server"], executable: true }));
  const run = runBridge(code, [event()]);
  expect(run.stderr).toBe("");
  expect(Buffer.from(run.results[0].body, "base64").toString()).toBe("compiled");
}, 60_000);

test("follows dply.json: build command, start, a fixed port and extra files", async () => {
  const dir = folder("dply-configured-");
  write(dir, "package.json", JSON.stringify({ name: "configured" }));
  write(dir, "data/prices.json", '{"tea":3}');
  // Made by the build command, and listens on a port of its own instead of PORT.
  write(
    dir,
    "make.sh",
    `mkdir -p out && cat > out/app.js <<'JS'
const { readFileSync } = require("node:fs");
require("node:http").createServer((q, s) => s.end(readFileSync("data/prices.json"))).listen(18555);
JS`,
  );
  const config = { build: "sh make.sh", start: "node out/app.js", port: 18555, include: ["data"] };
  const build = await buildNode(dir, {}, () => {}, config);
  const code = join(build.folder, "unzipped");
  execFileSync("unzip", ["-q", build.server.zip, "-d", code]);
  expect(JSON.parse(readFileSync(join(code, "dply-start.json"), "utf8"))).toEqual({ command: ["node", "out/app.cjs"], port: 18555 });
  const run = runBridge(code, [event()]);
  expect(run.stderr).toBe("");
  expect(Buffer.from(run.results[0].body, "base64").toString()).toBe('{"tea":3}');

  await expect(buildNode(dir, {}, () => {}, { ...config, start: "node missing.js" })).rejects.toThrow("doesn't exist after the build");
  await expect(buildNode(dir, {}, () => {}, { ...config, include: ["nope"] })).rejects.toThrow('"nope", from include');
  await expect(buildNode(dir, {}, () => {}, { ...config, build: "exit 4" })).rejects.toThrow("The build command `exit 4` failed");
}, 60_000);

test.skipIf(!hasGo)("deploys the Go program named in start", () => {
  const dir = folder("dply-go-start-");
  write(dir, "go.mod", "module example.com/multi\n\ngo 1.22\n");
  for (const name of ["api", "worker"]) write(dir, `cmd/${name}/main.go`, "package main\n\nfunc main() {}\n");
  expect(() => buildGo(dir, "multi", {}, () => {})).toThrow("several programs");
  expect(buildGo(dir, "multi", {}, () => {}, { start: "./cmd/worker" })).toMatchObject({ language: "go" });
  expect(() => buildGo(dir, "multi", {}, () => {}, { start: "./cmd/web" })).toThrow("isn't a Go program in this module");
}, 120_000);

test("every setting is saved with the build, so a rollback brings them back", async () => {
  const { saveSettings } = await import("../src/build-server.js");
  const { loadBuild } = await import("../src/build.js");
  const dir = folder("dply-settings-");
  write(dir, "package.json", JSON.stringify({ name: "s", main: "index.js" }));
  write(dir, "index.js", "");
  const settings = {
    memory: 2048,
    timeout: 45,
    redirects: [{ from: "/old", to: "/new" }],
    headers: { "X-Frame-Options": "DENY" },
    crons: [{ path: "/api/cleanup", schedule: "@daily" }],
  };
  const build = saveSettings(await buildNode(dir, {}, () => {}), settings);
  expect(build).toMatchObject(settings);
  expect(loadBuild(build.folder)).toMatchObject({ kind: "server", ...settings });
  // Unset settings stay out, so the defaults apply.
  expect(loadBuild(saveSettings(await buildNode(dir, {}, () => {}), {}).folder)).not.toHaveProperty("memory");
}, 60_000);

test("a scheduled call is marked, and visitors can't fake the mark", async () => {
  const dir = folder("dply-cron-");
  write(dir, "package.json", JSON.stringify({ name: "cron", main: "index.js" }));
  write(dir, "index.js", 'require("node:http").createServer((q, s) => s.end(String(q.headers["x-dply-cron"]))).listen(process.env.PORT);');
  const build = await buildNode(dir, {}, () => {});
  const code = join(build.folder, "unzipped");
  execFileSync("unzip", ["-q", build.server.zip, "-d", code]);
  const headers = (extra: object) => ({ headers: { "x-dply-origin": "s3cret", ...extra } });
  const run = runBridge(code, [event(headers({ "x-dply-cron": "s3cret" })), event(headers({ "x-dply-cron": "1" })), event(headers({}))]);
  expect(run.results.map((r) => Buffer.from(r.body, "base64").toString())).toEqual(["1", "undefined", "undefined"]);
}, 60_000);

test("the Next.js guard marks scheduled calls the same way", async () => {
  const { GUARD } = await import("../src/build.js");
  const dir = folder("dply-guard-");
  write(dir, "index.mjs", "export const handler = async (event) => event.headers['x-dply-cron'] ?? 'none';");
  write(dir, "guard.mjs", GUARD);
  write(dir, "run.mjs", `import { handler } from "./guard.mjs";
const out = [];
for (const value of ["s3cret", "1"]) out.push(await handler({ headers: { "x-dply-origin": "s3cret", "x-dply-cron": value } }, {}));
console.log(JSON.stringify(out));`);
  const result = spawnSync(process.execPath, [join(dir, "run.mjs")], { encoding: "utf8", env: { PATH: process.env.PATH, DPLY_ORIGIN_SECRET: "s3cret" } });
  expect(JSON.parse(result.stdout)).toEqual(["1", "none"]);
});
