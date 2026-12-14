import { expect, test } from "vitest";
import { checkEnvName, checkEnvValue } from "../src/aws/env.js";
import { env } from "../src/commands/env.js";

test("accepts normal names and refuses ones that would break the app", () => {
  for (const name of ["API_KEY", "DATABASE_URL", "NEXT_PUBLIC_SITE"]) expect(() => checkEnvName(name)).not.toThrow();
  for (const name of ["1KEY", "A-B", "A B", ""]) expect(() => checkEnvName(name)).toThrow("valid");
  for (const name of ["AWS_REGION", "CACHE_BUCKET_NAME", "DPLY_ORIGIN_SECRET", "NODE_OPTIONS"]) {
    expect(() => checkEnvName(name)).toThrow("used by");
  }
});

test("refuses empty and oversized values", () => {
  expect(() => checkEnvValue("")).toThrow("empty");
  expect(() => checkEnvValue("é".repeat(2049))).toThrow("larger");
  expect(() => checkEnvValue("x".repeat(4096))).not.toThrow();
});

test("refuses secrets typed into the command", async () => {
  await expect(env({ name: "app", stage: "production" }, "us-east-1", ["set", "KEY=secret"])).rejects.toThrow("Don't put the value");
  await expect(env({ name: "app", stage: "production" }, "us-east-1", ["set", "KEY", "secret"])).rejects.toThrow("Don't put the value");
  await expect(env({ name: "app", stage: "production" }, "us-east-1", ["oops"])).rejects.toThrow("complete");
});
