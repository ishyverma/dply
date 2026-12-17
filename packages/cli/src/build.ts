import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import type { Cron, Redirect } from "./config.js";
import { UserError } from "./errors.js";

const fn = z.object({ handler: z.string(), bundle: z.string() });

const outputSchema = z.object({
  edgeFunctions: z.record(z.string(), z.unknown()),
  origins: z.looseObject({
    s3: z.object({
      copy: z.array(z.object({ from: z.string(), to: z.string(), cached: z.boolean() })),
    }),
    default: fn.extend({ streaming: z.boolean() }),
    imageOptimizer: fn,
  }),
  behaviors: z.array(z.object({ pattern: z.string(), origin: z.string().optional() })),
  additionalProps: z.object({ initializationFunction: fn, revalidationFunction: fn }),
});

export type Origin = "s3" | "default" | "imageOptimizer";

/** Path to a zip and the handler inside it. */
export interface Code {
  zip: string;
  handler: string;
}

export type Build = NextBuild | ServerBuild | StaticBuild;

/** Saved with each build, so a rollback also returns to that release's settings. */
export interface Settings {
  /** The server's memory in MB. */
  memory?: number;
  /** Seconds a request may take. */
  timeout?: number;
  redirects?: Redirect[];
  /** Added to every response. */
  headers?: Record<string, string>;
  /** Paths called on a schedule. */
  crons?: Cron[];
}

export interface NextBuild extends Settings {
  kind: "nextjs";
  id: string;
  /** The folder that holds every file below. */
  folder: string;
  server: Code;
  image: { zip: string; handler: string };
  revalidate: { zip: string; handler: string };
  seed: { zip: string; handler: string };
  copy: { from: string; to: string; cached: boolean }[];
  behaviors: { pattern: string; origin: Origin }[];
}

/** Files only, served from S3 through CloudFront. */
export interface StaticBuild extends Settings {
  kind: "static";
  id: string;
  folder: string;
  /** The folder holding the site's files. */
  files: string;
  /** Whether unknown paths get index.html, for apps that route in the browser. */
  spa: boolean;
  /** Whether the site has its own 404.html. */
  notFound: boolean;
}

/** Any other web server, such as a Node.js or Go app, run on Lambda by bridge.ts. */
export interface ServerBuild extends Settings {
  kind: "server";
  language: "node" | "go";
  id: string;
  folder: string;
  server: Code;
}

const KNOWN_ORIGINS = ["s3", "default", "imageOptimizer"];
/** AWS default quota per distribution. */
const MAX_BEHAVIORS = 75;

export function parseOutput(json: unknown) {
  const parsed = outputSchema.safeParse(json);
  if (!parsed.success) {
    throw new UserError(
      "The OpenNext build has a layout dply doesn't support yet.",
      `Remove custom settings from open-next.config.ts. Details: ${z.prettifyError(parsed.error)}`,
    );
  }
  const output = parsed.data;
  const extraOrigin = Object.keys(output.origins).find((name) => !KNOWN_ORIGINS.includes(name));
  if (Object.keys(output.edgeFunctions).length > 0 || extraOrigin) {
    throw new UserError(
      "Edge functions and split servers aren't supported yet.",
      "Remove them from open-next.config.ts so the app builds as one server.",
    );
  }
  if (output.origins.default.streaming) {
    throw new UserError(
      "Streaming responses aren't supported yet.",
      "Remove the streaming wrapper from open-next.config.ts.",
    );
  }

  const behaviors = output.behaviors
    .filter((b) => b.pattern !== "*")
    .map((b) => ({ pattern: b.pattern, origin: (b.origin ?? "default") as Origin }));
  if (behaviors.length >= MAX_BEHAVIORS) {
    throw new UserError(
      `The public folder has too many top-level files for one CloudFront distribution (${behaviors.length}).`,
      "Move files in public/ into a subfolder. A folder counts as one rule.",
    );
  }
  return { ...output, behaviors };
}

/**
 * Fetches the exact variable versions a release was deployed with, into
 * process.env. Needs createRequire from node:module in scope.
 */
export const ENV_LOADER = `const pinned = process.env.DPLY_ENV ? process.env.DPLY_ENV.split(",") : [];
if (pinned.length > 0) {
  // Included in the Lambda runtime.
  const { SSMClient, GetParametersCommand } = createRequire(import.meta.url)("@aws-sdk/client-ssm");
  const client = new SSMClient({});
  const path = process.env.DPLY_ENV_PATH;
  const batches = [];
  for (let i = 0; i < pinned.length; i += 10) batches.push(pinned.slice(i, i + 10));
  await Promise.all(
    batches.map(async (batch) => {
      const found = await client.send(
        new GetParametersCommand({ Names: batch.map((name) => path + name), WithDecryption: true }),
      );
      for (const { Name, Value } of found.Parameters) process.env[Name.slice(path.length)] = Value;
      for (const name of found.InvalidParameters) console.warn(\`dply: variable \${name.slice(path.length)} no longer exists\`);
    }),
  );
}`;

/**
 * Wraps the server in two steps. Before the app loads, it fetches the exact
 * variable versions this release was deployed with. Then, because the function
 * URL is reachable from the internet, it turns away any request that did not
 * come through our CloudFront distribution.
 */
export const GUARD = `import { createHash, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";

${ENV_LOADER}
const { handler: app } = await import("./index.mjs");

const digest = (value) => createHash("sha256").update(value).digest();
const secret = process.env.DPLY_ORIGIN_SECRET;
if (!secret) throw new Error("DPLY_ORIGIN_SECRET is not set");
const expected = digest(secret);

export const handler = async (event, context) => {
  const given = event.headers?.["x-dply-origin"] ?? "";
  if (!timingSafeEqual(digest(given), expected)) {
    return { statusCode: 403, body: "Forbidden" };
  }
  delete event.headers["x-dply-origin"];
  // A scheduled call carries the secret here. Visitors can't fake the "1" the app sees.
  const cron = event.headers["x-dply-cron"];
  if (cron !== undefined) {
    if (timingSafeEqual(digest(cron), expected)) event.headers["x-dply-cron"] = "1";
    else delete event.headers["x-dply-cron"];
  }
  return app(event, context);
};
`;

/** The package maps every import into its dist folder, so this is its command-line entry. */
export const openNextPath = () => createRequire(import.meta.url).resolve("@opennextjs/aws/index.js");

/** A build runs code from every dependency, and none of it needs to reach AWS or GitHub. */
export function withoutCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const secret = /^(AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE)|ACTIONS_ID_TOKEN_REQUEST_(URL|TOKEN)|GITHUB_TOKEN|GH_TOKEN)$/;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secret.test(name)));
}

export function buildApp(dir: string, env: Record<string, string>, log: (line: string) => void): NextBuild {
  const result = spawnSync(process.execPath, [openNextPath(), "build"], {
    cwd: dir,
    env: { ...withoutCredentials(process.env), ...env },
    encoding: "utf8",
    maxBuffer: 64 << 20,
  });
  log(`${result.stdout}${result.stderr}`);
  if (result.status !== 0) {
    throw new UserError("The build failed.", "Read the build output above, fix the error and try again.");
  }
  return packageBuild(dir);
}

/** Collects everything a deploy needs in one folder, so it can be saved and deployed again later. */
export function packageBuild(dir: string): NextBuild {
  const root = join(dir, ".open-next");
  const output = parseOutput(JSON.parse(readFileSync(join(root, "open-next.output.json"), "utf8")));
  const target = join(root, "dply");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });

  writeFileSync(join(dir, output.origins.default.bundle, "dply-guard.mjs"), GUARD);

  const zip = (name: string, source: { bundle: string; handler: string }) => {
    // -y keeps symlinks, which pnpm's node_modules layout depends on.
    execFileSync("zip", ["-qryX", join(target, `${name}.zip`), "."], { cwd: join(dir, source.bundle) });
    return { zip: `${name}.zip`, handler: source.handler };
  };
  const saved: Omit<NextBuild, "folder"> = {
    kind: "nextjs",
    id: readFileSync(join(root, "assets/BUILD_ID"), "utf8").trim(),
    server: { ...zip("server", output.origins.default), handler: "dply-guard.handler" },
    image: zip("image", output.origins.imageOptimizer),
    revalidate: zip("revalidate", output.additionalProps.revalidationFunction),
    seed: zip("seed", output.additionalProps.initializationFunction),
    copy: output.origins.s3.copy.map((c) => {
      cpSync(join(dir, c.from), join(target, "files", c.to), { recursive: true });
      return { ...c, from: `files/${c.to}` };
    }),
    behaviors: output.behaviors,
  };
  writeFileSync(join(target, "build.json"), JSON.stringify(saved));
  return loadBuild(target) as NextBuild;
}

export function sizeOf(folder: string): number {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((total, entry) => total + statSync(join(entry.parentPath, entry.name)).size, 0);
}

/** Reads a folder made by packageBuild. */
export function loadBuild(folder: string): Build {
  // Builds saved before other kinds of app existed have no kind.
  const saved = { kind: "nextjs", ...JSON.parse(readFileSync(join(folder, "build.json"), "utf8")) } as
    | Omit<NextBuild, "folder">
    | Omit<ServerBuild, "folder">
    | Omit<StaticBuild, "folder">;
  const code = (c: Code) => ({ ...c, zip: join(folder, c.zip) });
  if (saved.kind === "server") return { ...saved, folder, server: code(saved.server) };
  if (saved.kind === "static") return { ...saved, folder, files: join(folder, saved.files) };
  return {
    ...saved,
    folder,
    server: code(saved.server),
    image: code(saved.image),
    revalidate: code(saved.revalidate),
    seed: code(saved.seed),
    copy: saved.copy.map((c) => ({ ...c, from: join(folder, c.from) })),
  };
}
