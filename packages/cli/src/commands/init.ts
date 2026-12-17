import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, outro } from "@clack/prompts";
import type { App } from "../app.js";
import { findEntry } from "../build-server.js";
import { CONFIG_FILE, DEFAULT_MEMORY, DEFAULT_TIMEOUT, SCHEMA_URL, type Config } from "../config.js";
import { UserError } from "../errors.js";

/** The settings dply would use anyway, written out so they are easy to change. */
export function initialConfig(app: Required<Pick<App, "dir" | "name" | "kind">>): Config {
  const config: Config = { $schema: SCHEMA_URL, name: app.name, type: app.kind };
  if (app.kind === "node") {
    const pkg = JSON.parse(readFileSync(join(app.dir, "package.json"), "utf8"));
    // Only needed when there's no start script to read it from.
    const entry = pkg.scripts?.start ? undefined : findEntry(pkg, (file) => existsSync(join(app.dir, file)));
    if (entry) config.start = `node ${entry}`;
  }
  // A static site has no server to size.
  if (app.kind === "static") return config;
  return { ...config, memory: DEFAULT_MEMORY, timeout: DEFAULT_TIMEOUT };
}

export function init(app: App): void {
  const file = join(app.dir, CONFIG_FILE);
  if (existsSync(file)) {
    throw new UserError(`This app already has a ${CONFIG_FILE}.`, "Edit it, or delete it and run `dply init` again.");
  }
  if (!app.kind) throw new UserError("dply can't tell what kind of app this is.", "Run it in a folder with package.json or go.mod.");
  const text = `${JSON.stringify(initialConfig({ dir: app.dir, name: app.name, kind: app.kind }), null, 2)}\n`;
  writeFileSync(file, text);
  log.success(`Wrote ${CONFIG_FILE}:\n\n${text}`);
  outro("Your editor suggests the other settings as you type. Then run `dply deploy`.");
}
