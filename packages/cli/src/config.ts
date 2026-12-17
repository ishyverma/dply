import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { z } from "zod";
import { awsCron } from "./cron.js";
import { UserError } from "./errors.js";

export const CONFIG_FILE = "dply.json";
/** Lets editors suggest and check every setting. */
export const SCHEMA_URL = "https://raw.githubusercontent.com/ishyverma/dply/main/dply.schema.json";

export const DEFAULT_MEMORY = 1024;
export const DEFAULT_TIMEOUT = 30;

/** A path, or a path ending in /* that matches everything below it. */
const PATH = /^\/(?:\*|[^\s*?#]*?(?:\/\*)?)$/;

export const redirectSchema = z
  .strictObject({
    host: z
      .string()
      .regex(/^[a-z0-9.-]+$/, "Use a host name such as www.example.com, without https://.")
      .optional()
      .describe("Only redirect visitors who came to this host name, such as www.example.com."),
    from: z
      .string()
      .regex(PATH, "Use a path such as /old, or /blog/* for everything below /blog.")
      .optional()
      .describe("The path to redirect, such as /old, or /blog/* for everything below it. Default with host: every path."),
    to: z
      .string()
      .min(1)
      .regex(/^(\/|https?:\/\/)/, "Use a path such as /new, or a full address such as https://example.com.")
      .describe("Where to send visitors. A * at the end is replaced by what the * in from matched."),
    permanent: z
      .boolean()
      .optional()
      .describe("Whether browsers and search engines should remember it. Default: true."),
  })
  .refine((rule) => rule.from !== undefined || rule.host !== undefined, "Give from, host or both.")
  .refine(
    (rule) => !rule.to.endsWith("*") || (rule.from ?? "/*").endsWith("*"),
    "A * at the end of to needs a * at the end of from.",
  );

export type Redirect = z.infer<typeof redirectSchema>;

export const cronSchema = z.strictObject({
  path: z
    .string()
    .regex(/^\/[^\s#]*$/, "Use a path on your app, such as /api/cleanup.")
    .describe("The path dply calls with GET, such as /api/cleanup."),
  schedule: z
    .string()
    .min(1)
    .describe('When to call it, in cron format: minute hour day month weekday. "0 3 * * *" is 03:00 every day.'),
  timezone: z
    .string()
    .optional()
    .describe("The time zone the schedule is in, such as Asia/Kolkata. Default: UTC."),
});

export type Cron = z.infer<typeof cronSchema>;

export const configSchema = z
  .strictObject({
    $schema: z.string().optional(),
    name: z.string().optional().describe("The app's name in AWS. Default: the name in package.json or go.mod."),
    region: z
      .string()
      .regex(/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/, "Use an AWS region, such as us-east-1 or ap-southeast-2.")
      .optional()
      .describe("The AWS region to deploy to. Default: AWS_REGION, or us-east-1."),
    type: z
      .enum(["nextjs", "node", "go", "static"])
      .optional()
      .describe("What kind of app this is. Default: worked out from package.json and go.mod."),
    build: z
      .string()
      .min(1)
      .optional()
      .describe("Command that builds the app, run in its folder. Node.js: replaces the build script. Go: runs before go build."),
    start: z
      .string()
      .min(1)
      .optional()
      .describe("Node.js: the command that starts the server, such as \"node dist/server.js\". Go: the package to deploy, such as \"./cmd/api\"."),
    port: z
      .number()
      .int()
      .min(1024)
      .max(65535)
      .optional()
      .describe("The port the server listens on, if it can't read the PORT variable. Default: 8080."),
    memory: z
      .number()
      .int()
      .min(128)
      .max(10240)
      .optional()
      .describe(`The server's memory in MB. More memory also gives it more CPU, and costs more per second. Default: ${DEFAULT_MEMORY}.`),
    timeout: z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .describe(`Seconds a request may take before it is stopped. Default: ${DEFAULT_TIMEOUT}.`),
    include: z
      .array(z.string().min(1))
      .optional()
      .describe("Files or folders the server reads while running, copied next to it. public, static, views, templates and assets are always copied."),
    redirects: z
      .array(redirectSchema)
      .max(50)
      .optional()
      .describe("Send visitors from one address to another, such as from www.example.com to example.com. Checked in order."),
    headers: z
      .record(z.string(), z.string().min(1).max(1783))
      // Checked here rather than on the key, so the message reaches the user.
      .refine(
        (headers) => Object.keys(headers).every((name) => /^[A-Za-z0-9-]+$/.test(name)),
        "A header name has only letters, numbers and dashes.",
      )
      .refine((headers) => Object.keys(headers).length <= 10, "Use at most 10 headers.")
      .refine(
        (headers) => new Set(Object.keys(headers).map((name) => name.toLowerCase())).size === Object.keys(headers).length,
        "Each header can appear only once, whatever its capitals.",
      )
      .optional()
      .describe("Headers added to every response, such as Content-Security-Policy or X-Frame-Options. They replace the app's own."),
    output: z
      .string()
      .min(1)
      .optional()
      .describe("Static sites: the folder the build writes, such as dist. Default: the first of dist, build, out and public."),
    spa: z
      .boolean()
      .optional()
      .describe("Static sites: answer every unknown path with index.html, for apps that route in the browser. Default: true for Vite and Create React App."),
    crons: z
      .array(cronSchema)
      .max(20)
      .optional()
      .describe("Paths dply calls on a schedule, for jobs such as sending emails or cleaning up."),
  })
  .describe("Settings for deploying this app with dply.");

export type Config = z.infer<typeof configSchema>;

/** Reads dply.json, or returns no settings when there is none. */
export function readConfig(dir: string): Config {
  const path = join(dir, CONFIG_FILE);
  if (!existsSync(path)) return {};
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new UserError(`${CONFIG_FILE} isn't valid JSON: ${error instanceof Error ? error.message : error}`, "Fix the file, then try again.");
  }
  return parseConfig(json);
}

export function parseConfig(json: unknown): Config {
  const parsed = configSchema.safeParse(json);
  if (!parsed.success) {
    throw new UserError(`${CONFIG_FILE} has a mistake:\n${z.prettifyError(parsed.error)}`, "Fix it, then try again. `dply init` shows a working example.");
  }
  const config = parsed.data;
  if (config.type === "static") {
    const unused = (["start", "port", "memory", "timeout", "include", "crons"] as const).filter((key) => config[key] !== undefined);
    if (unused.length > 0) {
      throw new UserError(
        `${unused.join(", ")} ${unused.length === 1 ? "doesn't" : "don't"} apply to a static site, which has no server.`,
        `Remove ${unused.length === 1 ? "it" : "them"} from ${CONFIG_FILE}.`,
      );
    }
  } else if (config.output !== undefined || config.spa !== undefined) {
    if (config.type !== undefined) {
      throw new UserError("output and spa are only for static sites.", `Remove them from ${CONFIG_FILE}, or set "type": "static".`);
    }
  }
  if (config.output !== undefined && (isAbsolute(config.output) || normalize(config.output).startsWith(".."))) {
    throw new UserError(`output "${config.output}" is outside the app's folder.`, 'Use a folder inside it, such as "dist".');
  }
  if (config.type === "nextjs") {
    const unused = (["build", "start", "port", "include"] as const).filter((key) => config[key] !== undefined);
    if (unused.length > 0) {
      throw new UserError(
        `${unused.join(", ")} ${unused.length === 1 ? "doesn't" : "don't"} apply to a Next.js app.`,
        `Remove ${unused.length === 1 ? "it" : "them"} from ${CONFIG_FILE}. Next.js apps build with their build script and start on their own.`,
      );
    }
  }
  for (const cron of config.crons ?? []) {
    awsCron(cron.schedule);
    if (cron.timezone !== undefined && !isTimeZone(cron.timezone)) {
      throw new UserError(`"${cron.timezone}" in crons isn't a time zone.`, "Use a name such as UTC, Europe/London or Asia/Kolkata.");
    }
  }
  for (const item of config.include ?? []) {
    const clean = normalize(item);
    if (isAbsolute(item) || clean === ".." || clean.startsWith(`..${sep}`)) {
      throw new UserError(`"${item}" in include is outside the app's folder.`, "List files and folders inside it, such as \"data/prices.json\".");
    }
  }
  return config;
}

function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The JSON Schema editors use, from the same rules dply checks. */
export function jsonSchema(): object {
  return z.toJSONSchema(configSchema);
}
