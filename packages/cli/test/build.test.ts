import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, test } from "vitest";
import { GUARD, openNextPath, parseOutput, withoutCredentials } from "../src/build.js";

const fn = { handler: "index.handler", bundle: ".open-next/x" };
const valid = () => ({
  edgeFunctions: {},
  origins: {
    s3: { copy: [{ from: ".open-next/assets", to: "_assets", cached: true }] },
    default: { ...fn, streaming: false },
    imageOptimizer: fn,
  },
  behaviors: [
    { pattern: "_next/image*", origin: "imageOptimizer" },
    { pattern: "*", origin: "default" },
    { pattern: "_next/*", origin: "s3" },
  ],
  additionalProps: { initializationFunction: fn, revalidationFunction: fn },
});

test("builds can't see cloud credentials", () => {
  const env = { PATH: "/bin", AWS_REGION: "us-east-1", AWS_SECRET_ACCESS_KEY: "x", AWS_SESSION_TOKEN: "x", GITHUB_TOKEN: "x", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x" };
  expect(withoutCredentials(env)).toEqual({ PATH: "/bin", AWS_REGION: "us-east-1" });
});

test("the OpenNext command can be found", () => {
  expect(existsSync(openNextPath())).toBe(true);
});

describe("parseOutput", () => {
  test("keeps rule order and leaves out the catch-all", () => {
    expect(parseOutput(valid()).behaviors.map((b) => b.pattern)).toEqual(["_next/image*", "_next/*"]);
  });

  test("rejects layouts we can't deploy", () => {
    expect(() => parseOutput({})).toThrow("layout");
    expect(() => parseOutput({ ...valid(), edgeFunctions: { middleware: {} } })).toThrow("Edge functions");
    const split = valid();
    Object.assign(split.origins, { admin: fn });
    expect(() => parseOutput(split)).toThrow("split servers");
    const many = valid();
    many.behaviors = Array.from({ length: 80 }, (_, i) => ({ pattern: `${i}.txt`, origin: "s3" }));
    expect(() => parseOutput(many)).toThrow("too many");
  });
});

describe("server guard", () => {
  let handler: (event: { headers?: Record<string, string> }) => Promise<{ statusCode: number; body: string }>;

  beforeAll(async () => {
    process.env.DPLY_ORIGIN_SECRET = "correct";
    const dir = mkdtempSync(join(tmpdir(), "dply-guard-"));
    writeFileSync(
      join(dir, "index.mjs"),
      "export const handler = async (e) => ({ statusCode: 200, body: JSON.stringify(e.headers) });",
    );
    writeFileSync(join(dir, "guard.mjs"), GUARD);
    ({ handler } = await import(pathToFileURL(join(dir, "guard.mjs")).href));
  });

  test("turns away requests that skip CloudFront", async () => {
    expect((await handler({})).statusCode).toBe(403);
    expect((await handler({ headers: {} })).statusCode).toBe(403);
    expect((await handler({ headers: { "x-dply-origin": "wrong" } })).statusCode).toBe(403);
  });

  test("passes real requests on without leaking the secret to the app", async () => {
    const response = await handler({ headers: { "x-dply-origin": "correct", accept: "text/html" } });
    expect(response).toEqual({ statusCode: 200, body: '{"accept":"text/html"}' });
  });
});
