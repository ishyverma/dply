import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, expect, test } from "vitest";
import { pinEnv } from "../src/aws/env.js";
import type { Build } from "../src/build.js";

interface Made {
  type: string;
  name: string;
  inputs: Record<string, any>;
}
const made: Made[] = [];
const find = (type: string, name: string) => made.find((r) => r.type === type && r.name === name)!.inputs;

beforeAll(async () => {
  await pulumi.runtime.setMocks({
    newResource: ({ type, name, inputs }) => {
      made.push({ type, name, inputs });
      return {
        id: `${name}-id`,
        state: {
          ...inputs,
          arn: `arn:aws:test:::${type}/${name}`,
          bucket: inputs.bucket ?? "bucket",
          functionUrl: `https://${name}.lambda-url.example/`,
          result: "secret",
        },
      };
    },
    call: () => ({ accountId: "123456789012" }),
  });

  const dir = mkdtempSync(join(tmpdir(), "dply-site-"));
  mkdirSync(join(dir, "_next/static"), { recursive: true });
  writeFileSync(join(dir, "_next/static/app.js"), "");
  writeFileSync(join(dir, "hello.txt"), "");
  const code = { zip: join(dir, "hello.txt"), handler: "index.handler" };
  const build: Build = {
    kind: "nextjs",
    id: "build-1",
    folder: dir,
    server: code,
    image: code,
    revalidate: code,
    seed: code,
    copy: [{ from: dir, to: "_assets", cached: true }],
    behaviors: [{ pattern: "_next/*", origin: "s3" }],
    headers: { "Content-Security-Policy": "default-src 'self'" },
    crons: [{ path: "/api/revalidate", schedule: "*/30 * * * *" }],
  };
  const { site } = await import("../src/aws/site.js");
  site({ name: "demo", stage: "production" }, "us-east-1", build, pinEnv([{ name: "API_KEY", value: "top-secret", version: 3 }]));
  await new Promise((done) => setTimeout(done, 500));
});

test("the bucket is private and only this distribution can read public files", () => {
  expect(find("aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock", "files")).toMatchObject({
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });
  const [statement] = JSON.parse(find("aws:s3/bucketPolicy:BucketPolicy", "files").policy).Statement;
  expect(statement.Resource).toMatch(/\/_assets\/\*$/);
  expect(statement.Condition.StringEquals["AWS:SourceArn"]).toContain("Distribution/cdn");
});

test("no role has wildcard permissions", () => {
  const policies = made.filter((r) => r.type === "aws:iam/rolePolicy:RolePolicy");
  // Four functions, and the scheduler.
  expect(policies).toHaveLength(5);
  for (const { inputs } of policies) {
    for (const { Action, Resource } of JSON.parse(inputs.policy).Statement) {
      for (const action of Action) expect(action).not.toContain("*");
      for (const resource of Resource) expect(resource).toMatch(/^arn:/);
    }
  }
});

test("the server gets variable names and versions, never values", () => {
  const { variables } = find("aws:lambda/function:Function", "server").environment;
  expect(variables).toMatchObject({ DPLY_ENV: "API_KEY:3", DPLY_ENV_PATH: "/dply/demo/production/env/" });
  expect(JSON.stringify(made)).not.toContain("top-secret");
});

test("only the guarded server URL is open", () => {
  expect(find("aws:lambda/functionUrl:FunctionUrl", "image").authorizationType).toBe("AWS_IAM");
  const open = made.filter((r) => r.type === "aws:lambda/permission:Permission" && r.inputs.principal === "*");
  expect(open.map((r) => r.name).sort()).toEqual(["server-invoke", "server-url"]);
});

test("hashed files are cached for a year and other files are rechecked", () => {
  const type = "aws:s3/bucketObjectv2:BucketObjectv2";
  expect(find(type, "_assets/_next/static/app.js").cacheControl).toContain("immutable");
  expect(find(type, "_assets/hello.txt").cacheControl).toContain("max-age=0");
});

test("nothing with an hourly charge is created", () => {
  const hourly = /natGateway|loadBalancer|vpc|eip|ecs|rds/i;
  expect(made.filter((r) => hourly.test(r.type))).toEqual([]);
});

test("the headers from dply.json go on pages and files alike", () => {
  const policy = find("aws:cloudfront/responseHeadersPolicy:ResponseHeadersPolicy", "headers");
  expect(policy.securityHeadersConfig.contentSecurityPolicy.contentSecurityPolicy).toBe("default-src 'self'");
  const cdn = find("aws:cloudfront/distribution:Distribution", "cdn");
  for (const behavior of [cdn.defaultCacheBehavior, ...cdn.orderedCacheBehaviors]) {
    expect(behavior.responseHeadersPolicyId).toBe("headers-id");
  }
});

test("scheduled jobs call the Next.js server", () => {
  const schedule = find("aws:scheduler/schedule:Schedule", "cron-0");
  expect(schedule.scheduleExpression).toBe("cron(*/30 * * * ? *)");
  expect(schedule.target.arn).toBe("arn:aws:test:::aws:lambda/function:Function/server");
  expect(JSON.parse(schedule.target.input)).toMatchObject({ rawPath: "/api/revalidate", headers: { "x-dply-cron": "secret" } });
});
