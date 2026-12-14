import { expect, test } from "vitest";
import { isTestedNext, toAppName } from "../src/app.js";

test("app names are safe for AWS", () => {
  expect(toAppName("@acme/My Cool_App")).toBe("my-cool-app");
  expect(toAppName("a-very-long-application-name-here")).toBe("a-very-long-application");
  expect(() => toAppName("123")).toThrow("can't be used");
  expect(() => toAppName("")).toThrow("can't be used");
});

test("only tested Next.js versions pass", () => {
  expect(isTestedNext("16.5.1")).toBe(true);
  expect(isTestedNext("16.50.0")).toBe(false);
  expect(isTestedNext("17.0.0")).toBe(false);
});
