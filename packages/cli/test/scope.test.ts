import { expect, test } from "vitest";
import { toAppName } from "../src/app.js";
import { envPath } from "../src/aws/env.js";
import { stateBucket } from "../src/aws/state.js";
import { previewStage, resourcePrefix } from "../src/scope.js";

test("previews never share variables or state with production", () => {
  expect(envPath({ name: "shop", stage: "production" })).toBe("/dply/shop/production/env/");
  expect(envPath({ name: "shop", stage: "pr12" })).toBe("/dply/shop/preview/env/");
  expect(stateBucket("1", "eu-west-1", "preview")).not.toBe(stateBucket("1", "eu-west-1", "production"));
});

test("preview names come only from pull request numbers", () => {
  expect(resourcePrefix({ name: "shop", stage: previewStage("12") })).toBe("shop-pr12");
  for (const bad of ["0", "-1", "1a", "", "12345678", "1 2", "../1"]) expect(() => previewStage(bad)).toThrow("pull request");
});

test("no app can be named like another app's preview", () => {
  for (const bad of ["shop-pr12", "shop-pr", "shop-pr-x", "pr"]) expect(() => toAppName(bad), bad).toThrow("can't be used");
  for (const good of ["shop-products", "print", "shop"]) expect(toAppName(good)).toBe(good);
});
