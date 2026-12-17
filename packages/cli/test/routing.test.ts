import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { SERVER_VIEWER_REQUEST } from "../src/aws/site.js";
import { withRedirects } from "../src/aws/routing.js";
import type { Redirect } from "../src/config.js";

/** Runs the function as CloudFront would, on one request. */
function visit(redirects: Redirect[], host: string, uri: string, querystring: Record<string, unknown> = {}) {
  const handler = runInNewContext(`${withRedirects(SERVER_VIEWER_REQUEST, redirects)}; handler`);
  return handler({ request: { uri, querystring, headers: { host: { value: host } } } });
}
const location = (result: any) => (result.statusCode ? `${result.statusCode} ${result.headers.location.value}` : "passed on");

test("without redirects, the function is unchanged", () => {
  expect(withRedirects(SERVER_VIEWER_REQUEST, [])).toBe(SERVER_VIEWER_REQUEST);
});

test("redirects paths, wildcards and hosts", () => {
  const rules: Redirect[] = [
    { host: "www.example.com", to: "https://example.com/*" },
    { from: "/old", to: "/new" },
    { from: "/blog/*", to: "https://blog.example.com/*", permanent: false },
  ];
  expect(location(visit(rules, "www.example.com", "/shop/tea"))).toBe("308 https://example.com/shop/tea");
  expect(location(visit(rules, "example.com", "/old"))).toBe("308 /new");
  expect(location(visit(rules, "example.com", "/old/more"))).toBe("passed on");
  expect(location(visit(rules, "example.com", "/blog/hello"))).toBe("307 https://blog.example.com/hello");
  expect(location(visit(rules, "example.com", "/blog"))).toBe("passed on");
  expect(location(visit(rules, "example.com", "/shop"))).toBe("passed on");
});

test("keeps the query string", () => {
  const rules: Redirect[] = [{ from: "/old", to: "/new" }, { from: "/go", to: "/search?q=tea" }];
  const qs = { page: { value: "2" }, tag: { value: "a", multiValue: [{ value: "a" }, { value: "b" }] }, flag: { value: "" } };
  expect(location(visit(rules, "example.com", "/old", qs))).toBe("308 /new?page=2&tag=a&tag=b&flag");
  expect(location(visit(rules, "example.com", "/go", { page: { value: "2" } }))).toBe("308 /search?q=tea&page=2");
});

test("passes other requests to the function's own work", () => {
  const result = visit([{ from: "/old", to: "/new" }], "example.com", "/shop");
  expect(result.headers["x-forwarded-host"]).toEqual({ value: "example.com" });
});

test("refuses more than CloudFront can hold", () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ from: `/a-very-long-old-address-number-${i}-${"x".repeat(150)}`, to: "/new" }));
  expect(() => withRedirects(SERVER_VIEWER_REQUEST, many)).toThrow("too long for CloudFront");
});

test("works with the Next.js function too", async () => {
  const { createRequire } = await import("node:module");
  const { VIEWER_REQUEST } = await import("../src/aws/site.js");
  const code = withRedirects(VIEWER_REQUEST, [{ host: "www.example.com", to: "https://example.com/*" }]);
  const handler = runInNewContext(`${code}; handler`, { require: createRequire(import.meta.url) });
  const request = (host: string) => ({ request: { uri: "/menu", querystring: {}, cookies: {}, headers: { host: { value: host } } } });
  expect(location(handler(request("www.example.com")))).toBe("308 https://example.com/menu");
  // Other hosts get Next.js's own cache key, as before.
  expect(handler(request("example.com")).headers["x-open-next-cache-key"].value).toMatch(/^[0-9a-f]{32}$/);
});

test("sorts headers into CloudFront's security and custom headers", async () => {
  const { responseHeaders } = await import("../src/aws/routing.js");
  expect(
    responseHeaders({
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
      "X-Frame-Options": "sameorigin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Content-Security-Policy": "default-src 'self'",
      "X-XSS-Protection": "1; mode=block",
      "Permissions-Policy": "camera=()",
    }),
  ).toEqual({
    securityHeadersConfig: {
      strictTransportSecurity: { accessControlMaxAgeSec: 63072000, includeSubdomains: true, preload: true, override: true },
      frameOptions: { frameOption: "SAMEORIGIN", override: true },
      contentTypeOptions: { override: true },
      referrerPolicy: { referrerPolicy: "strict-origin-when-cross-origin", override: true },
      contentSecurityPolicy: { contentSecurityPolicy: "default-src 'self'", override: true },
      xssProtection: { protection: true, modeBlock: true, override: true },
    },
    customHeadersConfig: { items: [{ header: "Permissions-Policy", value: "camera=()", override: true }] },
  });
  expect(responseHeaders({ "X-Robots-Tag": "noindex" })).toEqual({
    customHeadersConfig: { items: [{ header: "X-Robots-Tag", value: "noindex", override: true }] },
  });
  const fixFor = (headers: Record<string, string>) => {
    try {
      responseHeaders(headers);
    } catch (error) {
      return `${(error as Error).message} ${(error as { fix: string }).fix}`;
    }
  };
  expect(fixFor({ "X-Frame-Options": "ALLOW-FROM x" })).toBe(
    "CloudFront doesn't accept X-Frame-Options: ALLOW-FROM x from dply.json. Use DENY or SAMEORIGIN.",
  );
  expect(fixFor({ "Strict-Transport-Security": "1 year" })).toContain("Use a value with max-age");
  expect(fixFor({ "Referrer-Policy": "sometimes" })).toContain("Use one of no-referrer");
});
