import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as pulumi from "@pulumi/pulumi";
import { beforeAll, expect, test } from "vitest";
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
      return { id: `${name}-id`, state: { ...inputs, arn: `arn:aws:test:::${type}/${name}`, bucket: "bucket", domainName: "d1.cloudfront.net" } };
    },
    call: () => ({}),
  });
  const folder = mkdtempSync(join(tmpdir(), "dply-static-site-"));
  mkdirSync(join(folder, "files/assets"), { recursive: true });
  writeFileSync(join(folder, "files/index.html"), "");
  writeFileSync(join(folder, "files/assets/index-Bx81kP2a.js"), "");
  writeFileSync(join(folder, "files/robots.txt"), "");
  const build: Build = { kind: "static", id: "s1", folder, files: join(folder, "files"), spa: true, notFound: false };
  const { site } = await import("../src/aws/site.js");
  site({ name: "web", stage: "production" }, "us-east-1", build, "");
  await new Promise((done) => setTimeout(done, 500));
});

test("a static site has no functions or roles at all", () => {
  expect(made.filter((r) => r.type.startsWith("aws:lambda") || r.type.startsWith("aws:iam"))).toEqual([]);
});

test("only CloudFront can read the files", () => {
  expect(find("aws:s3/bucketPublicAccessBlock:BucketPublicAccessBlock", "files")).toMatchObject({ restrictPublicBuckets: true });
  const [statement] = JSON.parse(find("aws:s3/bucketPolicy:BucketPolicy", "files")!.policy).Statement;
  expect(statement.Resource).toMatch(/\/_assets\/\*$/);
  expect(statement.Condition.StringEquals["AWS:SourceArn"]).toContain("Distribution/cdn");
});

test("files with a hash in their name are kept for a year, others are checked each time", () => {
  expect(find("aws:s3/bucketObjectv2:BucketObjectv2", "_assets/assets/index-Bx81kP2a.js")).toMatchObject({
    key: "_assets/assets/index-Bx81kP2a.js",
    contentType: "text/javascript",
    cacheControl: "public,max-age=31536000,immutable",
  });
  expect(find("aws:s3/bucketObjectv2:BucketObjectv2", "_assets/index.html")!.cacheControl).toContain("max-age=0");
});

test("an app that routes in the browser gets index.html for unknown paths", () => {
  const cdn = find("aws:cloudfront/distribution:Distribution", "cdn")!;
  expect(cdn.defaultRootObject).toBe("index.html");
  expect(cdn.customErrorResponses).toEqual([
    { errorCode: 403, responseCode: 200, responsePagePath: "/index.html", errorCachingMinTtl: 0 },
    { errorCode: 404, responseCode: 200, responsePagePath: "/index.html", errorCachingMinTtl: 0 },
  ]);
});

test("pretty paths find their index.html", async () => {
  const { STATIC_VIEWER_REQUEST } = await import("../src/aws/site.js");
  const handler = runInNewContext(`${STATIC_VIEWER_REQUEST}; handler`);
  const uri = (path: string) => handler({ request: { uri: path, headers: {} } }).uri;
  expect(uri("/")).toBe("/index.html");
  expect(uri("/about")).toBe("/about/index.html");
  expect(uri("/about/")).toBe("/about/index.html");
  expect(uri("/assets/app.js")).toBe("/assets/app.js");
});

test("built files skip the function, which only pages need", () => {
  const cdn = find("aws:cloudfront/distribution:Distribution", "cdn")!;
  expect(cdn.orderedCacheBehaviors).toHaveLength(1);
  expect(cdn.orderedCacheBehaviors[0]).toMatchObject({ pathPattern: "assets/*", cachePolicyId: "658327ea-f89d-4fab-a63d-7e88639e58f6" });
  expect(cdn.orderedCacheBehaviors[0].functionAssociations).toBeUndefined();
  expect(cdn.defaultCacheBehavior.functionAssociations).toHaveLength(1);
});
