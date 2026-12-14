import { expect, test } from "vitest";
import { formatLine, parseSince } from "../src/commands/logs.js";

const at = new Date(2026, 11, 14, 9, 5, 3).getTime();

test("reads lengths of time", () => {
  expect(parseSince("30m")).toBe(1_800_000);
  expect(parseSince("2h")).toBe(7_200_000);
  for (const bad of ["", "2", "h", "-1h", "1w", "1h30m"]) expect(() => parseSince(bad)).toThrow("length of time");
});

test("shows what the app printed without Lambda's extra text", () => {
  expect(formatLine(at, "2026-12-14T03:35:03.000Z\tabc-123\tINFO\thello\n")).toBe("2026-12-14 09:05:03  hello");
  expect(formatLine(at, "2026-12-14T03:35:03.000Z\tabc-123\tERROR\tbroken\n")).toBe("2026-12-14 09:05:03  ERROR broken");
  expect(formatLine(at, "plain")).toBe("2026-12-14 09:05:03  plain");
});

test("hides Lambda's own messages", () => {
  for (const line of ["START RequestId: 1 Version: $LATEST", "END RequestId: 1", "REPORT RequestId: 1", "INIT_START Runtime"]) {
    expect(formatLine(at, line)).toBeUndefined();
  }
});

test("log text can't control the terminal", () => {
  expect(formatLine(at, "a\u001b[2Jb\u001b]0;title\u0007c\rd")).toBe("2026-12-14 09:05:03  abcd");
});

test("keeps line breaks in stack traces", () => {
  expect(formatLine(at, "Error: x\n\tat y")).toContain("Error: x\n\tat y");
});
