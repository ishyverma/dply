import { isTestedNext } from "./app.js";

/**
 * Fixed rules for `dply doctor`. Each takes facts that were already gathered and
 * changes nothing, so the same facts always give the same advice.
 */

/** problem: something is broken or will break. warning: likely to cause trouble. note: worth knowing. */
export type Severity = "problem" | "warning" | "note";

export interface Finding {
  severity: Severity;
  /** What happened. */
  title: string;
  why: string;
  /** What to do, ideally one command. */
  fix: string;
  /** What the fix costs, when it isn't obvious. */
  cost?: string;
}

const SLOW_START_MS = 2000;

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** `go` is whether Go is installed, or undefined when the app doesn't need it. */
export function checkTools(input: { node: string; hasZip: boolean; hasUnzip?: boolean; go?: boolean }): Finding[] {
  const found: Finding[] = [];
  const major = Number(input.node.replace(/^v/, "").split(".")[0]);
  if (major < 22) {
    found.push({
      severity: "problem",
      title: `Node.js ${input.node} is too old`,
      why: "dply and the apps it builds need Node.js 22 or later.",
      fix: "Install Node.js 22 or later from https://nodejs.org, then run doctor again.",
    });
  }
  if (!input.hasZip) {
    found.push({
      severity: "problem",
      title: "The zip command isn't installed",
      why: "dply uses it to save each release, so you can roll back.",
      fix: "Install zip with your system's package manager, for example `sudo apt install zip`.",
    });
  }
  // Separate from zip: many systems package the two apart, and rollback needs this one.
  if (input.hasUnzip === false) {
    found.push({
      severity: "problem",
      title: "The unzip command isn't installed",
      why: "`dply rollback` uses it to open a saved release. Without it, rollback fails at the moment you need it.",
      fix: "Install unzip with your system's package manager, for example `sudo apt install unzip`.",
    });
  }
  if (input.go === false) {
    found.push({
      severity: "problem",
      title: "Go isn't installed",
      why: "This is a Go app, and dply compiles it on this computer before deploying.",
      fix: "Install Go from https://go.dev/dl, then run doctor again.",
    });
  }
  return found;
}

/** Names Next.js would read from one .env file. */
export function envFileNames(text: string): string[] {
  return [...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((match) => match[1]!);
}

export function checkProject(input: {
  kind?: "nextjs" | "node" | "go" | "static";
  nextVersion?: string;
  envFiles: { file: string; text: string }[];
  /** For a Node.js app: the file its server starts from, if dply found one. */
  entry?: string;
}): Finding[] {
  const found: Finding[] = [];
  if (input.kind === "node" && input.entry === undefined) {
    found.push({
      severity: "problem",
      title: "dply can't find the file that starts your server",
      why: "dply bundles the server from the file your start script runs, or from main in package.json.",
      fix: 'Add a start script that runs it, for example "start": "node dist/server.js".',
    });
  }
  // The rest are about Next.js: other kinds are bundled or compiled without .env files.
  if (input.kind !== undefined && input.kind !== "nextjs") return found;
  if (input.nextVersion === undefined) {
    found.push({
      severity: "warning",
      title: "Next.js isn't installed in this project",
      why: "`dply deploy` builds the app on this computer, so it needs the dependencies.",
      fix: "Install the dependencies, for example `pnpm install`.",
    });
  } else if (!isTestedNext(input.nextVersion)) {
    found.push({
      severity: "warning",
      title: `Next.js ${input.nextVersion} hasn't been tested with dply`,
      why: "OpenNext, which dply uses to run Next.js on Lambda, can trail new Next.js versions.",
      fix: "Use Next.js 16.5, or deploy with --allow-untested and check the site carefully.",
    });
  }
  // NEXT_PUBLIC_ values end up in visitors' browsers anyway, so only the others matter here.
  const risky = input.envFiles.filter(({ text }) => envFileNames(text).some((name) => !name.startsWith("NEXT_PUBLIC_")));
  if (risky.length > 0) {
    const files = risky.map(({ file }) => file).join(", ");
    found.push({
      severity: "warning",
      title: `${files} ${risky.length === 1 ? "is" : "are"} packaged with the server`,
      why: "Next.js copies .env files into the build, so their values are stored with your Lambda code.",
      fix: "Move secrets to `dply env set NAME`, and keep only NEXT_PUBLIC_ values in .env files.",
      cost: "No added cost.",
    });
  }
  return found;
}

const SECRET_NAME = /SECRET|PASSWORD|PRIVATE|TOKEN|CREDENTIAL|(^|_)KEY$|API_KEY/;

/** Turns pinEnv's "NAME:version,..." back into a map. */
export function parsePinned(pinned: string): Map<string, number> {
  return new Map(
    pinned
      .split(",")
      .filter(Boolean)
      .map((entry) => {
        const at = entry.lastIndexOf(":");
        return [entry.slice(0, at), Number(entry.slice(at + 1))] as const;
      }),
  );
}

/** `pinned` is the live release's variables, or undefined when nothing is deployed. */
export function checkVariables(input: { current: { name: string; version: number }[]; pinned?: string }): Finding[] {
  const found: Finding[] = [];
  const exposed = input.current.filter(({ name }) => name.startsWith("NEXT_PUBLIC_") && SECRET_NAME.test(name));
  if (exposed.length > 0) {
    found.push({
      severity: "warning",
      title: `${exposed.map(({ name }) => name).join(", ")} can be read by visitors`,
      why: "Next.js puts every variable starting with NEXT_PUBLIC_ into code that browsers download, and this name looks like a secret.",
      fix: "If it is a secret, rename it without NEXT_PUBLIC_ and read it only in server code. Then run `dply deploy`.",
    });
  }
  if (input.pinned === undefined) return found;

  const pinned = parsePinned(input.pinned);
  const current = new Map(input.current.map(({ name, version }) => [name, version]));
  const removed = [...pinned.keys()].filter((name) => !current.has(name));
  if (removed.length > 0) {
    found.push({
      severity: "problem",
      title: `The live site uses ${removed.join(", ")}, which ${removed.length === 1 ? "was" : "were"} removed`,
      why: "Removing a variable takes it away from the running app straight away, so new copies of the server start without it.",
      fix: `Set it again with \`dply env set ${removed[0]}\` and run \`dply deploy\`. If you meant to remove it, just run \`dply deploy\`.`,
    });
  }
  const changed = [...current].filter(([name, version]) => pinned.has(name) && pinned.get(name) !== version);
  const added = [...current.keys()].filter((name) => !pinned.has(name));
  if (changed.length + added.length > 0) {
    found.push({
      severity: "note",
      title: `${plural(changed.length + added.length, "variable")} changed since the live release`,
      why: "Each release keeps the values that were saved when it was deployed.",
      fix: "Run `dply deploy` to use the new values.",
    });
  }
  return found;
}

export interface LogSummary {
  requests: number;
  timeouts: number;
  outOfMemory: number;
  errors: number;
  /** The highest share of memory any request used, from 0 to 1. */
  peakMemory: number;
  memoryMb?: number;
  slowStarts: number;
}

/** Reads the server's log lines: Lambda's REPORT lines, timeouts and errors. */
export function summarizeLogs(messages: string[]): LogSummary {
  const summary: LogSummary = { requests: 0, timeouts: 0, outOfMemory: 0, errors: 0, peakMemory: 0, slowStarts: 0 };
  for (const message of messages) {
    if (message.startsWith("REPORT RequestId")) {
      summary.requests++;
      const size = Number(message.match(/Memory Size: (\d+) MB/)?.[1]);
      const used = Number(message.match(/Max Memory Used: (\d+) MB/)?.[1]);
      if (size > 0 && used >= 0) {
        summary.memoryMb = size;
        summary.peakMemory = Math.max(summary.peakMemory, used / size);
      }
      const init = Number(message.match(/Init Duration: ([\d.]+) ms/)?.[1] ?? 0);
      if (init > SLOW_START_MS) summary.slowStarts++;
      if (message.includes("Runtime.OutOfMemory")) summary.outOfMemory++;
    } else if (message.includes("Task timed out after")) {
      summary.timeouts++;
    } else if (/^\S+\t\S+\tERROR\t/.test(message)) {
      summary.errors++;
    }
  }
  return summary;
}

/** `settings` are the app's memory in MB and timeout in seconds, from dply.json or the defaults. */
export function checkLogs(summary: LogSummary, since: string, settings = { memory: 1024, timeout: 30 }): Finding[] {
  const bigger = Math.min(10240, settings.memory * 2);
  const found: Finding[] = [];
  if (summary.timeouts > 0) {
    found.push({
      severity: "problem",
      title: `${plural(summary.timeouts, "request")} in the last ${since} took over ${settings.timeout} seconds and ${summary.timeouts === 1 ? "was" : "were"} stopped`,
      why: `The server stops any request after ${settings.timeout} seconds. A slow database query or outside API is the usual cause.`,
      fix: `Run \`dply logs --since ${since} --search "Task timed out"\` and look at what the app printed just before.${
        settings.timeout < 60 ? ` If the work really needs longer, set "timeout" in dply.json, up to 60, and run \`dply deploy\`.` : ""
      }`,
    });
  }
  const memory = summary.memoryMb ? `${summary.memoryMb} MB` : "its memory";
  if (summary.outOfMemory > 0 || summary.peakMemory >= 1) {
    found.push({
      severity: "problem",
      title: `The server ran out of memory in the last ${since}`,
      why: `Each copy of the server has ${memory}. A request that goes over is stopped and the visitor sees an error.`,
      fix: `Set "memory": ${bigger} in dply.json and run \`dply deploy\`. If it keeps growing, look for pages that load large files or long lists at once.`,
      cost: "Double the memory costs double per second of server time, though more CPU often makes requests faster.",
    });
  } else if (summary.peakMemory >= 0.9) {
    found.push({
      severity: "warning",
      title: `The server used ${Math.round(summary.peakMemory * 100)}% of its memory in the last ${since}`,
      why: `Each copy has ${memory}. Going over stops the request.`,
      fix: `Set "memory": ${bigger} in dply.json and run \`dply deploy\`, or load large files and lists in parts.`,
      cost: "Double the memory costs double per second of server time.",
    });
  }
  if (summary.errors > 0) {
    found.push({
      severity: "warning",
      title: `The app logged ${plural(summary.errors, "error")} in the last ${since}`,
      why: "Errors your code prints, or that Next.js prints for it, usually mean a page failed for someone.",
      fix: `Run \`dply logs --since ${since} --search ERROR\` to read them.`,
    });
  }
  if (summary.slowStarts > 0) {
    found.push({
      severity: "note",
      title: `${plural(summary.slowStarts, "visitor")} waited over ${SLOW_START_MS / 1000} seconds for the server to start`,
      why: "A new copy of the server loads all its code first. This happens after a quiet spell or when traffic grows.",
      fix: 'Import large packages only where they are needed. More "memory" in dply.json also gives more CPU, which shortens starts.',
    });
  }
  return found;
}

export function checkBudget(budgets: number | undefined): Finding[] {
  if (budgets === undefined || budgets > 0) return [];
  return [
    {
      severity: "warning",
      title: "This AWS account has no budget alert",
      why: "AWS bills you directly, and nothing warns you if the bill grows.",
      fix: "Create a monthly budget with an email alert: https://console.aws.amazon.com/costmanagement/home#/budgets/create",
      cost: "The first two budgets are free. An alert warns you, but doesn't stop spending.",
    },
  ];
}

const ORDER: Severity[] = ["problem", "warning", "note"];

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
}
