import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { build as esbuild } from "esbuild";
import { BRIDGE, START_FILE, type Start } from "./bridge.js";
import { STATIC_TOOLS, type App } from "./app.js";
import { buildApp, loadBuild, withoutCredentials, type Build, type ServerBuild, type Settings } from "./build.js";
import type { Config } from "./config.js";
import { buildStatic } from "./build-static.js";
import { UserError } from "./errors.js";
import { findInstaller } from "./source.js";

/** Folders that servers commonly read from disk at run time, copied next to the code. */
const ASSET_FOLDERS = ["public", "static", "views", "templates", "assets"];

interface PackageJson {
  type?: string;
  main?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/** Tools that run a file, as they appear in a start script. */
const RUNNERS = /^(?:node|tsx|ts-node|ts-node-esm|bun|nodemon)$/;
const COMMON_ENTRIES = [
  "src/index.ts", "src/server.ts", "src/main.ts", "src/app.ts",
  "index.ts", "server.ts", "main.ts", "app.ts",
  "src/index.js", "src/server.js", "index.js", "server.js", "app.js", "main.js",
];

/** The file the server starts from: the one the start script runs, then main, then a common name. */
export function findEntry(pkg: PackageJson, exists: (file: string) => boolean): string | undefined {
  const words = pkg.scripts?.start?.split("&&").at(-1)?.trim().split(/\s+/) ?? [];
  // Skips settings before the command, as in "NODE_ENV=production node server.js" or "cross-env A=1 node server.js".
  const start = words.filter((word, i) => !(/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || (i === 0 && /^(cross-env|env)$/.test(word))));
  if (start[0] && RUNNERS.test(basename(start[0]))) {
    const file = start.slice(1).find((word) => !word.startsWith("-") && /\.[cm]?[jt]sx?$/.test(word));
    if (file) return file.replace(/^\.\//, "");
  }
  if (pkg.main && exists(pkg.main)) return pkg.main.replace(/^\.\//, "");
  return COMMON_ENTRIES.find(exists);
}


/** Runs the build command from dply.json in the app's folder. */
function runBuildCommand(dir: string, command: string, env: Record<string, string>, log: (line: string) => void) {
  const result = spawnSync("sh", ["-c", command], {
    cwd: dir,
    env: { ...withoutCredentials(process.env), ...env },
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  log(`${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (result.status !== 0) {
    throw new UserError(`The build command \`${command}\` failed.`, "Read the build output above, fix the error and try again.");
  }
}

/** Runs the build command from dply.json, or else the package's build script if it has one. */
export function runAppBuild(dir: string, command: string | undefined, env: Record<string, string>, log: (line: string) => void) {
  const production = { ...env, NODE_ENV: "production" };
  if (command) return runBuildCommand(dir, command, production, log);
  const packagePath = join(dir, "package.json");
  if (!existsSync(packagePath) || !(JSON.parse(readFileSync(packagePath, "utf8")) as PackageJson).scripts?.build) return;
  const { tool } = findInstaller(dir, "/");
  const result = spawnSync(tool, ["run", "build"], {
    cwd: dir,
    env: { ...withoutCredentials(process.env), ...production },
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  log(`${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (result.status !== 0) {
    throw new UserError("The build failed.", "Read the build output above, fix the error and try again.");
  }
}

export async function buildNode(
  dir: string,
  env: Record<string, string>,
  log: (line: string) => void,
  config: Config = {},
): Promise<ServerBuild> {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  runAppBuild(dir, config.build, env, log);

  const exists = (file: string) => existsSync(join(dir, file));
  if (config.start) {
    const file = findEntry({ scripts: { start: config.start } }, () => false);
    if (!file) {
      throw new UserError(
        `dply couldn't find a file in start: "${config.start}".`,
        'Use a command that runs one file, such as "node dist/server.js".',
      );
    }
    if (!exists(file)) {
      throw new UserError(`${file}, from start in dply.json, doesn't exist after the build.`, "Check the path, or the build command that makes it.");
    }
  }
  const entry = config.start ? findEntry({ scripts: { start: config.start } }, () => false) : findEntry(pkg, exists);
  if (!entry) {
    const tool = STATIC_TOOLS.find((name) => deps[name]);
    throw new UserError(
      tool ? `This looks like a ${tool} site, but it has a start script, so dply treated it as a server.` : "dply couldn't find the file that starts your server.",
      tool
        ? 'To deploy the built files as a static site, set "type": "static" in dply.json.'
        : 'Add a start script that runs it, for example "start": "node dist/server.js".',
    );
  }

  const { folder, app } = newBuildFolder();
  // Keeps the entry's place in the project, so paths built from __dirname still find public/ and the rest.
  const esm = pkg.type === "module" || /\.m[jt]s$/.test(entry);
  const output = join(dirname(entry), `${basename(entry, extname(entry))}.${esm ? "mjs" : "cjs"}`);
  try {
    await esbuild({
      absWorkingDir: dir,
      entryPoints: [entry],
      outfile: join(app, output),
      bundle: true,
      platform: "node",
      target: "node24",
      format: esm ? "esm" : "cjs",
      // Lets packages that use require() work inside an ES module bundle.
      banner: esm ? { js: 'import { createRequire as __dplyRequire } from "node:module"; const require = __dplyRequire(import.meta.url);' } : undefined,
      minifyWhitespace: true,
      sourcemap: "inline",
      logLevel: "silent",
      define: { "process.env.NODE_ENV": '"production"' },
    });
  } catch (error) {
    const messages: { text: string }[] = (error as { errors?: { text: string }[] }).errors ?? [];
    const native = messages.find((m) => m.text.includes('".node"'));
    throw new UserError(
      native
        ? "The app uses a package with native code, which dply can't bundle yet."
        : `dply couldn't bundle the server from ${entry}: ${messages[0]?.text ?? String(error)}`,
      native ? "Use a JavaScript version of the package if there is one, for example bcryptjs instead of bcrypt." : "Check that the app runs with `node` after its build, then try again.",
    );
  }
  copyAssets(dir, app, config.include);
  return finish(folder, "node", { command: ["node", output.split(sep).join("/")], port: config.port });
}

export function buildGo(
  dir: string,
  appName: string,
  env: Record<string, string>,
  log: (line: string) => void,
  config: Config = {},
): ServerBuild {
  const go = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync("go", args, {
      cwd: dir,
      env: { ...withoutCredentials(process.env), ...env, ...extra },
      encoding: "utf8",
      maxBuffer: 64 << 20,
    });

  const listed = go(["list", "-f", "{{.Name}} {{.ImportPath}} {{.Dir}}", "./..."]);
  if (listed.error && "code" in listed.error && listed.error.code === "ENOENT") {
    throw new UserError("Go isn't installed on this computer.", "Install it from https://go.dev/dl, then try again.");
  }
  if (listed.status !== 0) {
    log(listed.stderr);
    throw new UserError("Go couldn't read this project.", "Read the output above. `go build ./...` should work first.");
  }
  const programs = listed.stdout
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([name]) => name === "main")
    // Go reports real paths, and on macOS the temporary folder is a link to another one.
    .map(([, , path]) => `./${relative(realpathSync(dir), path!).split(sep).join("/")}`.replace(/^\.\/$/, "."));
  if (config.start && !programs.includes(config.start)) {
    throw new UserError(
      `start in dply.json is "${config.start}", which isn't a Go program in this module.`,
      `Use one of: ${programs.join(", ") || "none found"}.`,
    );
  }
  const target = config.start ?? choosePackage(programs, appName);
  if (config.build) runBuildCommand(dir, config.build, env, log);

  const { folder, app } = newBuildFolder();
  const built = go(
    ["build", "-trimpath", "-ldflags", "-s -w", "-o", join(folder, "code", "server"), target],
    { GOOS: "linux", GOARCH: "arm64", CGO_ENABLED: "0" },
  );
  log(`${built.stdout}${built.stderr}`);
  if (built.status !== 0) {
    throw new UserError("The Go build failed.", "Read the build output above, fix the error and try again.");
  }
  copyAssets(dir, app, config.include);
  return finish(folder, "go", { command: ["server"], executable: true, port: config.port });
}

/** The program to deploy: the only one, the one at the top, or the one named like the app. */
export function choosePackage(programs: string[], appName: string): string {
  if (programs.length === 0) {
    throw new UserError("This Go project has no main package.", "dply deploys a Go program that starts a web server.");
  }
  if (programs.length === 1) return programs[0]!;
  if (programs.includes(".")) return ".";
  const named = programs.find((path) => basename(path) === appName);
  if (named) return named;
  throw new UserError(
    `This project has several programs: ${programs.join(", ")}.`,
    `dply deploys the one named like the app. Pass its name, for example --name ${basename(programs[0]!)}.`,
  );
}

function newBuildFolder() {
  const folder = mkdtempSync(join(tmpdir(), "dply-server-"));
  const app = join(folder, "code", "app");
  mkdirSync(app, { recursive: true });
  return { folder, app };
}

function copyAssets(dir: string, app: string, include: string[] = []) {
  for (const name of ASSET_FOLDERS) {
    if (existsSync(join(dir, name))) cpSync(join(dir, name), join(app, name), { recursive: true });
  }
  for (const item of include) {
    if (!existsSync(join(dir, item))) {
      throw new UserError(`"${item}", from include in dply.json, doesn't exist.`, "Check the path. It is relative to the app's folder.");
    }
    cpSync(join(dir, item), join(app, item), { recursive: true });
  }
}

/** Adds the bridge, zips the code and records the build, like packageBuild does for Next.js. */
function finish(folder: string, language: ServerBuild["language"], start: Start): ServerBuild {
  const code = join(folder, "code");
  writeFileSync(join(code, "dply-bridge.mjs"), BRIDGE);
  writeFileSync(join(code, START_FILE), JSON.stringify(start));
  execFileSync("zip", ["-qryX", join(folder, "server.zip"), "."], { cwd: code });
  rmSync(code, { recursive: true, force: true });
  const saved: Omit<ServerBuild, "folder"> = {
    kind: "server",
    language,
    id: randomBytes(8).toString("hex"),
    server: { zip: "server.zip", handler: "dply-bridge.handler" },
  };
  writeFileSync(join(folder, "build.json"), JSON.stringify(saved));
  return loadBuild(folder) as ServerBuild;
}

/** Builds any kind of app dply deploys, with the settings from dply.json. */
export async function buildFor(app: App, env: Record<string, string>, log: (line: string) => void): Promise<Build> {
  const { config } = app;
  const build =
    app.kind === "go"
      ? buildGo(app.dir, app.name, env, log, config)
      : app.kind === "node"
        ? await buildNode(app.dir, env, log, config)
        : app.kind === "static"
          ? buildStatic(app.dir, env, log, { build: config.build, output: config.output, spa: config.spa })
          : buildApp(app.dir, env, log);
  const { memory, timeout, redirects, headers, crons } = app.config;
  return saveSettings(build, { memory, timeout, redirects, headers, crons });
}

/** Records the settings in build.json, which every saved release keeps. */
export function saveSettings<T extends Build>(build: T, settings: Settings): T {
  const file = join(build.folder, "build.json");
  const saved = { ...JSON.parse(readFileSync(file, "utf8")), ...settings };
  writeFileSync(file, JSON.stringify(saved));
  return { ...build, ...settings };
}
