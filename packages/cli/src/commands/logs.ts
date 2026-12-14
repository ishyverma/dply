import { stripVTControlCharacters } from "node:util";
import { findLogGroup, readLogs } from "../aws/logs.js";
import { UserError } from "../errors.js";
import type { Scope } from "../scope.js";

const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

export function parseSince(text: string): number {
  const [, amount, unit] = text.match(/^(\d{1,4})([mhd])$/) ?? [];
  if (!amount || !unit) {
    throw new UserError(`"${text}" isn't a length of time.`, "Use minutes, hours or days, for example 30m, 2h or 1d.");
  }
  return Number(amount) * UNITS[unit as keyof typeof UNITS];
}

/** Returns a readable line, or undefined for Lambda's own start and stop messages. */
export function formatLine(timestamp: number, message: string): string | undefined {
  // Log text can come from visitors, so drop anything that could control the terminal.
  let body = stripVTControlCharacters(message)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    .trimEnd();
  if (/^(INIT_START|START RequestId|END RequestId|REPORT RequestId)/.test(body)) return undefined;
  // Lambda puts its own time and request ID before each line the app prints.
  body = body.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\t\S+\t/, "").replace(/^INFO\t/, "").replace(/^([A-Z]+)\t/, "$1 ");
  const time = new Date(timestamp);
  const two = (value: number) => String(value).padStart(2, "0");
  const day = `${time.getFullYear()}-${two(time.getMonth() + 1)}-${two(time.getDate())}`;
  return `${day} ${two(time.getHours())}:${two(time.getMinutes())}:${two(time.getSeconds())}  ${body}`;
}

export async function logs(
  scope: Scope,
  region: string,
  options: { since: string; search?: string; follow: boolean },
): Promise<void> {
  const start = Date.now() - parseSince(options.since);
  const group = await findLogGroup(scope, region);
  let shown = 0;
  for await (const event of readLogs({ group, region, start, search: options.search, follow: options.follow })) {
    const line = formatLine(event.timestamp!, event.message!);
    if (line === undefined) continue;
    console.log(line);
    shown++;
  }
  // Kept out of the normal output so piped logs stay clean.
  if (shown === 0) console.error(`No matching logs in the last ${options.since}. Try a longer --since, for example 1d.`);
}
