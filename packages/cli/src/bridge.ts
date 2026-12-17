import { ENV_LOADER } from "./build.js";

/** The file in a server build that says how to start the app. */
export const START_FILE = "dply-start.json";

export interface Start {
  /** The program and its arguments. "node" means the Lambda runtime's own Node.js. */
  command: string[];
  /** A compiled program that needs copying somewhere it can be run, since the code folder is read-only. */
  executable?: boolean;
  /** Set when the app can't read PORT and listens on a fixed port. */
  port?: number;
}

/**
 * Runs an ordinary web server, such as an Express or Go app, inside Lambda. On a
 * cold start it loads the release's variables, starts the app as a separate
 * process on PORT, and waits until it answers. Each request from CloudFront is
 * then passed to the app over HTTP, and its answer passed back.
 */
export const BRIDGE = `import { spawn } from "node:child_process";
import { copyFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { createHash, timingSafeEqual } from "node:crypto";
import { Agent, request } from "node:http";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

${ENV_LOADER}

const digest = (value) => createHash("sha256").update(value).digest();
const secret = process.env.DPLY_ORIGIN_SECRET;
if (!secret) throw new Error("DPLY_ORIGIN_SECRET is not set");
const expected = digest(secret);

const here = fileURLToPath(new URL(".", import.meta.url));
const start = JSON.parse(readFileSync(here + "${START_FILE}", "utf8"));
const port = start.port ?? Number(process.env.PORT || 8080);
let [program, ...args] = start.command;
if (program === "node") program = process.execPath;
if (start.executable) {
  // The code folder is read-only, and its files may have lost their permission to run.
  copyFileSync(here + program, "/tmp/dply-app");
  chmodSync("/tmp/dply-app", 0o755);
  program = "/tmp/dply-app";
}
const env = { ...process.env, PORT: String(port) };
for (const name of Object.keys(env)) if (name.startsWith("DPLY_")) delete env[name];
// Zip tools can drop an empty app folder, as when a Go app has no files to read.
const cwd = existsSync(here + "app") ? here + "app" : here;
const app = spawn(program, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] });
let stopped;
app.on("exit", (code, signal) => {
  stopped = \`The app stopped (\${signal ?? \`exit code \${code}\`}).\`;
  console.error("dply: " + stopped);
});
app.on("error", (error) => {
  stopped = \`The app couldn't start: \${error.message}\`;
  console.error("dply: " + stopped);
});
process.on("exit", () => app.kill());

/** Apps may listen on IPv4 or IPv6, so try both until one answers. */
const reachable = (host) =>
  new Promise((done) => {
    const socket = connect({ host, port });
    socket.once("connect", () => { socket.destroy(); done(true); });
    socket.once("error", () => { socket.destroy(); done(false); });
  });
let host;
for (const began = Date.now(); !host; ) {
  if (stopped) throw new Error(stopped);
  if (Date.now() - began > 20000) {
    throw new Error(\`The app didn't start listening on port \${port} within 20 seconds. Make it listen on the PORT environment variable.\`);
  }
  if (await reachable("127.0.0.1")) host = "127.0.0.1";
  else if (await reachable("::1")) host = "::1";
  else await new Promise((done) => setTimeout(done, 20));
}

const agent = new Agent({ keepAlive: true });
/** Lambda adds or controls these itself. */
const SKIP = new Set(["connection", "keep-alive", "transfer-encoding"]);

export const handler = async (event) => {
  const given = event.headers?.["x-dply-origin"] ?? "";
  if (!timingSafeEqual(digest(given), expected)) {
    return { statusCode: 403, body: "Forbidden" };
  }
  if (stopped) process.exit(1);
  const headers = { ...event.headers };
  delete headers["x-dply-origin"];
  // A scheduled call carries the secret here. Visitors can't fake the "1" the app sees.
  if (headers["x-dply-cron"] !== undefined) {
    if (timingSafeEqual(digest(headers["x-dply-cron"]), expected)) headers["x-dply-cron"] = "1";
    else delete headers["x-dply-cron"];
  }
  // CloudFront passes the visitor's host name here, because the function URL needs its own.
  if (headers["x-forwarded-host"]) headers.host = headers["x-forwarded-host"];
  headers["x-forwarded-proto"] ??= "https";
  if (event.cookies?.length) headers.cookie = event.cookies.join("; ");
  const body = event.body ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8") : undefined;
  if (body) headers["content-length"] = String(body.length);
  const path = (event.rawPath || "/") + (event.rawQueryString ? "?" + event.rawQueryString : "");

  return new Promise((resolve, reject) => {
    const outgoing = request({ host, port, agent, method: event.requestContext?.http?.method ?? "GET", path, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => {
        const out = {};
        const cookies = [];
        for (const [name, value] of Object.entries(response.headers)) {
          if (name === "set-cookie") cookies.push(...value);
          else if (!SKIP.has(name)) out[name] = Array.isArray(value) ? value.join(", ") : value;
        }
        resolve({
          statusCode: response.statusCode,
          headers: out,
          cookies,
          body: Buffer.concat(chunks).toString("base64"),
          isBase64Encoded: true,
        });
      });
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
};
`;
