import {
  CloudWatchLogsClient,
  DescribeLogGroupsCommand,
  paginateFilterLogEvents,
  type FilteredLogEvent,
} from "@aws-sdk/client-cloudwatch-logs";
import { UserError } from "../errors.js";
import type { Scope } from "../scope.js";

export async function findLogGroup(scope: Scope, region: string): Promise<string> {
  const result = await new CloudWatchLogsClient({ region }).send(
    new DescribeLogGroupsCommand({ logGroupNamePrefix: `/dply/${scope.name}/${scope.stage}/server-` }),
  );
  const newest = (result.logGroups ?? []).sort((a, b) => b.creationTime! - a.creationTime!)[0];
  if (!newest) throw new UserError(`No app named "${scope.name}" is deployed in ${region}.`, "Check --name and --region.");
  return newest.logGroupName!;
}

/** Yields matching lines from `start` on. With `follow`, keeps going until stopped. */
export async function* readLogs(input: {
  group: string;
  region: string;
  start: number;
  search?: string;
  follow: boolean;
  pollMs?: number;
}): AsyncGenerator<FilteredLogEvent> {
  const client = new CloudWatchLogsClient({ region: input.region });
  // CloudWatch can deliver lines late, so each poll looks back and skips what was shown.
  const lookBack = 30_000;
  let seen = new Map<string, number>();
  let start = input.start;

  while (true) {
    const pages = paginateFilterLogEvents(
      { client },
      {
        logGroupName: input.group,
        startTime: start,
        // Quotes make CloudWatch match the text as written.
        filterPattern: input.search ? JSON.stringify(input.search) : undefined,
      },
    );
    for await (const page of pages) {
      for (const event of page.events ?? []) {
        if (seen.has(event.eventId!)) continue;
        seen.set(event.eventId!, event.timestamp!);
        yield event;
      }
    }
    if (!input.follow) return;
    start = Math.max(input.start, Date.now() - lookBack);
    seen = new Map([...seen].filter(([, time]) => time >= start));
    await new Promise((done) => setTimeout(done, input.pollMs ?? 2000));
  }
}

/** Returns up to `limit` lines from `start` on that match the pattern, oldest first. */
export async function scanLogs(input: {
  group: string;
  region: string;
  start: number;
  pattern: string;
  limit: number;
}): Promise<string[]> {
  const client = new CloudWatchLogsClient({ region: input.region });
  const pages = paginateFilterLogEvents(
    { client },
    { logGroupName: input.group, startTime: input.start, filterPattern: input.pattern },
  );
  const lines: string[] = [];
  for await (const page of pages) {
    for (const event of page.events ?? []) {
      lines.push(event.message!);
      if (lines.length >= input.limit) return lines;
    }
  }
  return lines;
}
