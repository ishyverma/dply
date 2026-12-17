import { mkdtempSync, writeFileSync } from "node:fs";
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
const find = (type: string, name: string) => made.find((r) => r.type === type && r.name === name)?.inputs;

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
          domainName: "d123.cloudfront.net",
          result: "secret",
        },
      };
    },
    call: () => ({ accountId: "123456789012" }),
  });
  const dir = mkdtempSync(join(tmpdir(), "dply-service-"));
  writeFileSync(join(dir, "server.zip"), "");
  const build: Build = {
    kind: "server",
    language: "go",
    id: "b1",
    folder: dir,
    server: { zip: join(dir, "server.zip"), handler: "dply-bridge.handler" },
    redirects: [{ host: "www.api.example.com", to: "https://api.example.com/*" }],
    headers: { "X-Frame-Options": "DENY", "X-Robots-Tag": "noindex" },
    crons: [{ path: "/api/cleanup?full=1", schedule: "0 3 * * 1-5", timezone: "Asia/Kolkata" }],
  };
  const { site } = await import("../src/aws/site.js");
  site({ name: "api", stage: "production" }, "us-east-1", build, pinEnv([{ name: "API_KEY", value: "top-secret", version: 2 }]), {
    domains: { names: ["api.example.com"], certificate: "arn:cert" },
  });
  await new Promise((done) => setTimeout(done, 500));
});

test("a server app gets one function behind CloudFront, and nothing Next.js needs", () => {
  const functions = made.filter((r) => r.type === "aws:lambda/function:Function");
  expect(functions.map((f) => f.name)).toEqual(["server"]);
  const server = functions[0]!.inputs;
  expect(server).toMatchObject({ handler: "dply-bridge.handler", runtime: "nodejs24.x", architectures: ["arm64"], timeout: 30 });
  expect(server.environment.variables).toMatchObject({ PORT: "8080", DPLY_ENV: "API_KEY:2", DPLY_ORIGIN_SECRET: "secret" });
  expect(JSON.stringify(server.environment.variables)).not.toContain("top-secret");
  expect(made.some((r) => r.type.startsWith("aws:dynamodb") || r.type.startsWith("aws:sqs"))).toBe(false);
});

test("its role can only read its own variables and write its logs", () => {
  const [policy] = made.filter((r) => r.type === "aws:iam/rolePolicy:RolePolicy");
  const statements = JSON.parse(policy!.inputs.policy).Statement;
  expect(statements.flatMap((s: { Action: string[] }) => s.Action)).toEqual([
    "logs:CreateLogStream",
    "logs:PutLogEvents",
    "ssm:GetParameters",
  ]);
  expect(statements[1].Resource[0]).toBe("arn:aws:ssm:us-east-1:123456789012:parameter/dply/api/production/env/*");
});

test("CloudFront sends everything to the server, uncached, with the secret and the real host", () => {
  const cdn = find("aws:cloudfront/distribution:Distribution", "cdn")!;
  expect(cdn.origins).toHaveLength(1);
  expect(cdn.origins[0].customHeaders).toEqual([{ name: "x-dply-origin", value: "secret" }]);
  expect(cdn.defaultCacheBehavior).toMatchObject({
    cachePolicyId: "4135ea2d-6df8-44a3-9df3-4b5a84be39ad",
    allowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
    viewerProtocolPolicy: "redirect-to-https",
  });
  expect(cdn.orderedCacheBehaviors ?? []).toEqual([]);
  expect(cdn.aliases).toEqual(["api.example.com"]);
  expect(cdn.viewerCertificate.acmCertificateArn).toBe("arn:cert");
  const viewer = find("aws:cloudfront/function:Function", "viewer-request")!.code;
  expect(viewer).toContain("x-forwarded-host");
  expect(viewer).toContain('"host":"www.api.example.com"');
});

test("the headers from dply.json go on every response", () => {
  const policy = find("aws:cloudfront/responseHeadersPolicy:ResponseHeadersPolicy", "headers")!;
  expect(policy.securityHeadersConfig.frameOptions).toEqual({ frameOption: "DENY", override: true });
  expect(policy.customHeadersConfig.items).toEqual([{ header: "X-Robots-Tag", value: "noindex", override: true }]);
  expect(find("aws:cloudfront/distribution:Distribution", "cdn")!.defaultCacheBehavior.responseHeadersPolicyId).toBe("headers-id");
});

test("the release bucket is private", () => {
  expect(find("aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock", "files")).toMatchObject({
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });
  expect(made.some((r) => r.type === "aws:s3/bucketPolicy:BucketPolicy")).toBe(false);
});

test("each scheduled job calls the server through a role that can do nothing else", () => {
  const schedule = find("aws:scheduler/schedule:Schedule", "cron-0")!;
  expect(schedule).toMatchObject({
    scheduleExpression: "cron(0 3 ? * 2-6 *)",
    scheduleExpressionTimezone: "Asia/Kolkata",
    flexibleTimeWindow: { mode: "OFF" },
  });
  const call = JSON.parse(schedule.target.input);
  expect(call).toMatchObject({ rawPath: "/api/cleanup", rawQueryString: "full=1", requestContext: { http: { method: "GET" } } });
  expect(call.headers).toMatchObject({ host: "api.example.com", "x-dply-origin": "secret", "x-dply-cron": "secret" });
  const role = find("aws:iam/role:Role", "scheduler")!;
  const trust = typeof role.assumeRolePolicy === "string" ? JSON.parse(role.assumeRolePolicy) : role.assumeRolePolicy;
  expect(trust.Statement[0].Principal.Service).toBe("scheduler.amazonaws.com");
  const [statement] = JSON.parse(find("aws:iam/rolePolicy:RolePolicy", "scheduler")!.policy).Statement;
  expect(statement.Action).toEqual(["lambda:InvokeFunction"]);
  expect(statement.Resource).toEqual(["arn:aws:test:::aws:lambda/function:Function/server"]);
});
