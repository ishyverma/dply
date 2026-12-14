import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { VIEWER_REQUEST } from "../src/aws/site.js";

type Values = Record<string, { value: string }>;

/** Runs the code CloudFront runs, with the event layout from AWS's documentation. */
function run(uri: string, headers: Record<string, string> = {}, cookies: Values = {}): Values {
  const wrapped = Object.fromEntries(Object.entries({ host: "shop.example", ...headers }).map(([k, value]) => [k, { value }]));
  const event = { version: "1.0", viewer: { ip: "1.2.3.4" }, request: { method: "GET", uri, querystring: {}, headers: wrapped, cookies } };
  const context = { event, require: createRequire(import.meta.url), result: undefined as unknown };
  runInNewContext(`${VIEWER_REQUEST}\nresult = handler(event);`, context);
  return (context.result as { headers: Values }).headers;
}
const key = (...args: Parameters<typeof run>) => run(...args)["x-open-next-cache-key"]!.value;

test("passes on the address the visitor used", () => {
  expect(run("/")["x-forwarded-host"]!.value).toBe("shop.example");
  expect(run("/", { "x-forwarded-host": "evil.example" })["x-forwarded-host"]!.value).toBe("shop.example");
});

test("keeps full pages, navigation data and previews apart in the cache", () => {
  const page = key("/");
  expect(key("/", { "user-agent": "other" })).toBe(page);
  expect(key("/", { rsc: "1" })).not.toBe(page);
  expect(key("/", { rsc: "1", "next-router-prefetch": "1" })).not.toBe(key("/", { rsc: "1" }));
  expect(key("/", {}, { __prerender_bypass: { value: "token" } })).not.toBe(page);
  expect(key("/", { "x-open-next-cache-key": page, rsc: "1" })).not.toBe(page);
});

test("images vary only by the formats a browser accepts", () => {
  expect(key("/_next/image", { accept: "image/avif" })).not.toBe(key("/_next/image", { accept: "image/png" }));
  expect(key("/_next/image", { accept: "image/png", rsc: "1" })).toBe(key("/_next/image", { accept: "image/png" }));
});
