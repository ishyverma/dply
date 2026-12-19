import { expect, test } from "vitest";
import { awsCron } from "../src/cron.js";

test("turns cron schedules into AWS's", () => {
  expect(awsCron("0 3 * * *")).toBe("cron(0 3 * * ? *)");
  expect(awsCron("*/15 * * * *")).toBe("cron(*/15 * * * ? *)");
  expect(awsCron("30 9 1 * *")).toBe("cron(30 9 1 * ? *)");
  expect(awsCron("@daily")).toBe("cron(0 0 * * ? *)");
  expect(awsCron("@hourly")).toBe("cron(0 * * * ? *)");
});

test("counts weekdays from 1 for Sunday", () => {
  expect(awsCron("0 9 * * 1-5")).toBe("cron(0 9 ? * 2-6 *)");
  expect(awsCron("0 9 * * 0")).toBe("cron(0 9 ? * 1 *)");
  expect(awsCron("0 9 * * 7")).toBe("cron(0 9 ? * 1 *)");
  expect(awsCron("0 9 * * 6,0")).toBe("cron(0 9 ? * 7,1 *)");
  expect(awsCron("@weekly")).toBe("cron(0 0 ? * 1 *)");
  expect(awsCron("0 9 * * mon-fri")).toBe("cron(0 9 ? * MON-FRI *)");
});

test("explains schedules AWS can't run", () => {
  expect(() => awsCron("0 3 * *")).toThrow("4 parts, not 5");
  expect(() => awsCron("0 3 1 * 1")).toThrow("both the day of the month and the weekday");
  expect(() => awsCron("0 3 * * */2")).toThrow("steps");
  expect(() => awsCron("0 3 * * $")).toThrow("characters");
});

test("lists the jobs for the plan", async () => {
  const { describeCrons } = await import("../src/cron.js");
  expect(describeCrons([])).toBeUndefined();
  expect(describeCrons([{ path: "/api/cleanup", schedule: "0 3 * * *" }, { path: "/api/x", schedule: "@weekly", timezone: "Asia/Kolkata" }])).toBe(
    "Scheduled jobs\n  GET /api/cleanup  0 3 * * *  (UTC)\n  GET /api/x        @weekly  (Asia/Kolkata)",
  );
});

test("counts the parts of a schedule in words that read correctly", () => {
  // "@reboot" is not a schedule AWS has, and splits into a single part.
  expect(() => awsCron("@reboot")).toThrow("it has 1 part, not 5.");
  expect(() => awsCron("0 3 * *")).toThrow("it has 4 parts, not 5.");
});
