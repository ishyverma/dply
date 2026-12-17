import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { loadBuild, type StaticBuild } from "./build.js";
import { runAppBuild } from "./build-server.js";
import { UserError } from "./errors.js";

/** Where build tools put a site, in the order dply looks. */
export const OUTPUT_FOLDERS = ["dist", "build", "out", "public"];
/** Tools whose sites route in the browser, so unknown paths need index.html. */
const SPA_TOOLS = ["vite", "react-scripts"];
/** Never published from a plain folder of files. */
const PRIVATE = /^(\..*|node_modules|dply\.json|package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;

export interface StaticOptions {
  build?: string;
  output?: string;
  spa?: boolean;
}

export function buildStatic(dir: string, env: Record<string, string>, log: (line: string) => void, options: StaticOptions = {}): StaticBuild {
  const packagePath = join(dir, "package.json");
  const pkg = existsSync(packagePath)
    ? (JSON.parse(readFileSync(packagePath, "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> })
    : undefined;
  runAppBuild(dir, options.build, env, log);

  // A plain folder of files is the site itself, unless it keeps them in public.
  const output =
    options.output ?? OUTPUT_FOLDERS.find((name) => existsSync(join(dir, name, "index.html"))) ?? (pkg ? undefined : ".");
  if (output === undefined || !existsSync(join(dir, output, "index.html"))) {
    throw new UserError(
      output === undefined ? "dply couldn't find the built site." : `There is no index.html in ${output}.`,
      'Check that the build writes the site, then set "output" in dply.json to its folder, such as "dist".',
    );
  }

  const folder = mkdtempSync(join(tmpdir(), "dply-static-"));
  const source = join(dir, output);
  cpSync(source, join(folder, "files"), {
    recursive: true,
    filter: (path) => output !== "." || path === source || !PRIVATE.test(basename(relative(source, path).split("/")[0]!)),
  });
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const saved: Omit<StaticBuild, "folder"> = {
    kind: "static",
    id: randomBytes(8).toString("hex"),
    files: "files",
    spa: options.spa ?? SPA_TOOLS.some((tool) => deps[tool]),
    notFound: existsSync(join(source, "404.html")),
  };
  writeFileSync(join(folder, "build.json"), JSON.stringify(saved));
  return loadBuild(folder) as StaticBuild;
}
