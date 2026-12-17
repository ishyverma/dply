import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { expect, test } from "vitest";
import type { Build } from "../src/build.js";

test("custom domains use their certificate and modern encryption only", async () => {
  let distribution: Record<string, any> = {};
  await pulumi.runtime.setMocks({
    newResource: ({ type, name, inputs }) => {
      if (type.endsWith(":Distribution")) distribution = inputs;
      return { id: name, state: { ...inputs, arn: `arn:aws:x:::${name}`, bucket: "b", functionUrl: "https://f.example/", result: "s" } };
    },
    call: () => ({ accountId: "123456789012" }),
  });
  const dir = mkdtempSync(join(tmpdir(), "dply-domain-"));
  writeFileSync(join(dir, "a.txt"), "");
  const code = { zip: join(dir, "a.txt"), handler: "index.handler" };
  const build: Build = { kind: "nextjs", id: "b", folder: dir, server: code, image: code, revalidate: code, seed: code, copy: [{ from: dir, to: "_assets", cached: true }], behaviors: [] };
  const { site } = await import("../src/aws/site.js");
  const outputs = site({ name: "demo", stage: "production" }, "us-east-1", build, "", { domains: { names: ["shop.example"], certificate: "arn:cert" } });
  await new Promise((done) => setTimeout(done, 500));

  expect(outputs.url).toBe("https://shop.example");
  expect(distribution.aliases).toEqual(["shop.example"]);
  expect(distribution.viewerCertificate).toEqual({
    acmCertificateArn: "arn:cert",
    sslSupportMethod: "sni-only",
    minimumProtocolVersion: "TLSv1.2_2021",
  });
});
