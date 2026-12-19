import { UserError } from "./errors.js";

const SHORTCUTS: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const bad = (schedule: string, why: string) =>
  new UserError(`"${schedule}" isn't a schedule dply can use: ${why}`, 'Use five parts, minute hour day month weekday, such as "0 3 * * *" for 03:00 every day.');

/**
 * Turns the usual five-part cron schedule into AWS's. AWS counts weekdays from 1
 * for Sunday instead of 0, and needs a ? in either the day or the weekday.
 */
export function awsCron(schedule: string): string {
  const parts = (SHORTCUTS[schedule.trim()] ?? schedule).trim().split(/\s+/);
  if (parts.length !== 5) throw bad(schedule, `it has ${parts.length} ${parts.length === 1 ? "part" : "parts"}, not 5.`);
  if (parts.some((part) => !/^[0-9*,/A-Za-z-]+$/.test(part))) throw bad(schedule, "it has characters cron doesn't use.");
  let [minute, hour, day, month, weekday] = parts as [string, string, string, string, string];

  if (weekday !== "*" && day !== "*") throw bad(schedule, "AWS can't limit both the day of the month and the weekday.");
  if (weekday.includes("/")) throw bad(schedule, "AWS doesn't allow steps such as */2 in the weekday.");
  // Sunday is 0 or 7 in cron, and 1 in AWS.
  weekday = weekday === "*" ? "?" : weekday.replace(/\d+/g, (n) => String((Number(n) % 7) + 1)).toUpperCase();
  if (weekday !== "?") day = "?";
  return `cron(${minute} ${hour} ${day} ${month} ${weekday} *)`;
}

/** Lists the jobs for the plan, such as "GET /api/cleanup  0 3 * * *  (UTC)". */
export function describeCrons(crons: { path: string; schedule: string; timezone?: string }[] = []): string | undefined {
  if (crons.length === 0) return undefined;
  const width = Math.max(...crons.map((cron) => cron.path.length));
  return [
    "Scheduled jobs",
    ...crons.map((cron) => `  GET ${cron.path.padEnd(width)}  ${cron.schedule}  (${cron.timezone ?? "UTC"})`),
  ].join("\n");
}
