import { expect, test } from "vitest";
import { chooseRelease, expired, newReleaseId, releaseTime, type Release } from "../src/aws/releases.js";
import { formatReleases } from "../src/commands/releases.js";
import { changedVariables } from "../src/commands/rollback.js";

const release = (id: string, note = ""): Release => ({ format: 1, id, env: "", note });
const saved = [release("20261203000000"), release("20261202000000"), release("20261201000000")];

test("release IDs sort by time and can be read back", () => {
  const time = new Date("2026-12-14T09:05:03.456Z");
  expect(newReleaseId(time)).toBe("20261214090503");
  expect(releaseTime("20261214090503").toISOString()).toBe("2026-12-14T09:05:03.000Z");
});

test("keeps ten releases and never deletes the live one", () => {
  const ids = Array.from({ length: 13 }, (_, i) => String(100 + i));
  expect(expired(ids, "112")).toEqual(["102", "101", "100"]);
  expect(expired(ids, "100")).toEqual(["102", "101"]);
  expect(expired(ids.slice(0, 10), "109")).toEqual([]);
});

test("goes back one release unless told otherwise", () => {
  expect(chooseRelease(saved, "20261203000000").id).toBe("20261202000000");
  expect(chooseRelease(saved, "20261202000000").id).toBe("20261201000000");
  expect(chooseRelease(saved, "20261201000000", "20261203000000").id).toBe("20261203000000");
});

test("explains when there is nothing to return to", () => {
  expect(() => chooseRelease(saved, "20261201000000")).toThrow("no earlier release");
  expect(() => chooseRelease(saved, "20261203000000", "20261203000000")).toThrow("already live");
  expect(() => chooseRelease(saved, "20261203000000", "nope")).toThrow("no saved release");
});

test("names the variables a rollback would change", () => {
  expect(changedVariables("A:1,B:2,C:1", "A:1,B:1,D:1")).toEqual(["B", "C", "D"]);
  expect(changedVariables("A:1", "A:1")).toEqual([]);
  expect(changedVariables("", "")).toEqual([]);
});

test("marks the live release", () => {
  const [first, second] = formatReleases([release("20261203000000", "abc Fix"), release("20261202000000")], "20261202000000").split("\n");
  expect(first).toMatch(/^ {6}20261203000000 .*abc Fix$/);
  expect(second).toMatch(/^live {2}20261202000000/);
});
