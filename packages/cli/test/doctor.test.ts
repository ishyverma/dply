import { expect, test } from "vitest";
import { summarize } from "../src/commands/doctor.js";
import {
  checkBudget,
  checkLogs,
  checkProject,
  checkTools,
  checkVariables,
  envFileNames,
  parsePinned,
  sortFindings,
  summarizeLogs,
  type Finding,
} from "../src/doctor.js";

const titles = (findings: Finding[]) => findings.map((f) => `${f.severity}: ${f.title}`);

test("checks Node.js and zip", () => {
  expect(checkTools({ node: "v24.1.0", hasZip: true })).toEqual([]);
  expect(titles(checkTools({ node: "v20.11.0", hasZip: false, hasUnzip: true }))).toEqual([
    "problem: Node.js v20.11.0 is too old",
    "problem: The zip command isn't installed",
  ]);
});

test("reads the names in a .env file", () => {
  expect(envFileNames("# note\nA=1\nexport B = 2\n  C=\nnot a line\n=bad")).toEqual(["A", "B", "C"]);
});

test("flags missing or untested Next.js", () => {
  expect(titles(checkProject({ envFiles: [] }))).toEqual(["warning: Next.js isn't installed in this project"]);
  expect(titles(checkProject({ nextVersion: "17.0.0", envFiles: [] }))).toEqual([
    "warning: Next.js 17.0.0 hasn't been tested with dply",
  ]);
  expect(checkProject({ nextVersion: "16.5.2", envFiles: [] })).toEqual([]);
});

test("flags .env files only when they hold more than public values", () => {
  const publicOnly = { file: ".env", text: "NEXT_PUBLIC_SITE=https://example.com\n" };
  const secret = { file: ".env.local", text: "DATABASE_URL=postgres://x\n" };
  expect(checkProject({ nextVersion: "16.5.0", envFiles: [publicOnly] })).toEqual([]);
  expect(titles(checkProject({ nextVersion: "16.5.0", envFiles: [publicOnly, secret] }))).toEqual([
    "warning: .env.local is packaged with the server",
  ]);
});

test("reads pinned variables", () => {
  expect(parsePinned("")).toEqual(new Map());
  expect(parsePinned("A:3,DATABASE_URL:12")).toEqual(new Map([["A", 3], ["DATABASE_URL", 12]]));
});

test("flags public variables that look secret", () => {
  const current = [
    { name: "NEXT_PUBLIC_STRIPE_SECRET", version: 1 },
    { name: "NEXT_PUBLIC_SITE_URL", version: 1 },
    { name: "API_KEY", version: 1 },
  ];
  expect(titles(checkVariables({ current }))).toEqual(["warning: NEXT_PUBLIC_STRIPE_SECRET can be read by visitors"]);
});

test("compares variables with the live release", () => {
  expect(checkVariables({ current: [{ name: "A", version: 2 }], pinned: "A:2" })).toEqual([]);
  expect(titles(checkVariables({ current: [{ name: "A", version: 3 }, { name: "B", version: 1 }], pinned: "A:2" }))).toEqual([
    "note: 2 variables changed since the live release",
  ]);
  const removed = checkVariables({ current: [], pinned: "API_KEY:4" });
  expect(titles(removed)).toEqual(["problem: The live site uses API_KEY, which was removed"]);
  expect(removed[0]!.fix).toContain("dply env set API_KEY");
});

const report = (used: number, init?: number, extra = "") =>
  `REPORT RequestId: 1\tDuration: 120.00 ms\tBilled Duration: 120 ms\tMemory Size: 1024 MB\tMax Memory Used: ${used} MB${
    init ? `\tInit Duration: ${init} ms` : ""
  }${extra}\t\n`;

test("summarizes Lambda's log lines", () => {
  const summary = summarizeLogs([
    report(200),
    report(500, 2500.5),
    report(1024, undefined, "\tStatus: error\tError Type: Runtime.OutOfMemory"),
    "2026-12-14T03:35:03.000Z abc-123 Task timed out after 30.03 seconds\n",
    "2026-12-14T03:35:03.000Z\tabc-123\tERROR\tbroken\n",
    "2026-12-14T03:35:03.000Z\tabc-123\tINFO\tan ERROR in plain text\n",
  ]);
  expect(summary).toEqual({
    requests: 3,
    timeouts: 1,
    outOfMemory: 1,
    errors: 1,
    peakMemory: 1,
    memoryMb: 1024,
    slowStarts: 1,
  });
});

test("turns a log summary into findings", () => {
  expect(checkLogs(summarizeLogs([report(100)]), "1d")).toEqual([]);
  expect(titles(checkLogs(summarizeLogs([report(950)]), "1d"))).toEqual([
    "warning: The server used 93% of its memory in the last 1d",
  ]);
  const bad = checkLogs({ requests: 9, timeouts: 2, outOfMemory: 1, errors: 1, peakMemory: 1, memoryMb: 1024, slowStarts: 3 }, "1d");
  expect(titles(bad)).toEqual([
    "problem: 2 requests in the last 1d took over 30 seconds and were stopped",
    "problem: The server ran out of memory in the last 1d",
    "warning: The app logged 1 error in the last 1d",
    "note: 3 visitors waited over 2 seconds for the server to start",
  ]);
  expect(bad[0]!.fix).toContain('dply logs --since 1d --search "Task timed out"');
});

test("asks for a budget alert only when there is none", () => {
  expect(checkBudget(undefined)).toEqual([]);
  expect(checkBudget(1)).toEqual([]);
  expect(titles(checkBudget(0))).toEqual(["warning: This AWS account has no budget alert"]);
});

test("puts problems first and counts them", () => {
  const note: Finding = { severity: "note", title: "n", why: "", fix: "" };
  const problem: Finding = { severity: "problem", title: "p", why: "", fix: "" };
  const warning: Finding = { severity: "warning", title: "w", why: "", fix: "" };
  expect(sortFindings([note, warning, problem]).map((f) => f.title)).toEqual(["p", "w", "n"]);
  expect(summarize([note])).toBe("No problems found.");
  expect(summarize([problem, warning, warning])).toBe("1 problem and 2 warnings.");
});

test("checks what each kind of app needs", () => {
  expect(titles(checkTools({ node: "v24.1.0", hasZip: true, go: false }))).toEqual(["problem: Go isn't installed"]);
  expect(checkTools({ node: "v24.1.0", hasZip: true, go: true })).toEqual([]);
  // Next.js checks don't apply to Go or Node.js servers.
  const secret = [{ file: ".env", text: "DATABASE_URL=x" }];
  expect(checkProject({ kind: "go", envFiles: secret })).toEqual([]);
  expect(checkProject({ kind: "node", entry: "src/server.ts", envFiles: secret })).toEqual([]);
  expect(titles(checkProject({ kind: "node", envFiles: [] }))).toEqual(["problem: dply can't find the file that starts your server"]);
});

test("points at the setting in dply.json that fixes it", () => {
  const summary = { requests: 5, timeouts: 1, outOfMemory: 1, errors: 0, peakMemory: 1, memoryMb: 512, slowStarts: 0 };
  const [timeout, memory] = checkLogs(summary, "1d", { memory: 512, timeout: 20 });
  expect(timeout!.title).toContain("took over 20 seconds");
  expect(timeout!.fix).toContain('set "timeout" in dply.json, up to 60');
  expect(memory!.fix).toContain('Set "memory": 1024 in dply.json');
  // Nothing to raise past the limits.
  expect(checkLogs(summary, "1d", { memory: 10240, timeout: 60 })[0]!.fix).not.toContain("timeout");
});

test("asks for unzip as well as zip, since rollback needs it", () => {
  // Debian, Alpine and the Amazon Linux images package the two apart, so a
  // machine that can save a release often cannot open one.
  expect(titles(checkTools({ node: "v24.1.0", hasZip: true, hasUnzip: false }))).toEqual([
    "problem: The unzip command isn't installed",
  ]);
  expect(checkTools({ node: "v24.1.0", hasZip: true, hasUnzip: true })).toEqual([]);
  // Callers that don't probe for it say nothing about it.
  expect(checkTools({ node: "v24.1.0", hasZip: true })).toEqual([]);
});
