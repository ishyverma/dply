import { expect, test, vi } from "vitest";
import { findAssets, measureSite, readUrl } from "../src/measure.js";

test("reads a web address, with or without https", () => {
  expect(readUrl("example.com").toString()).toBe("https://example.com/");
  expect(readUrl("https://example.com/shop").toString()).toBe("https://example.com/shop");
  expect(readUrl("http://localhost:3000").toString()).toBe("http://localhost:3000/");
  expect(() => readUrl("ftp://example.com")).toThrow("isn't a web address");
  expect(() => readUrl("not a url")).toThrow("isn't a web address");
});

test("finds the files a page loads", () => {
  const base = new URL("https://shop.example.com/catalogue/");
  const html = `
    <link rel="stylesheet" href="/site.css">
    <link rel="preload" href="font.woff2" as="font">
    <link rel="canonical" href="https://shop.example.com/">
    <script src="https://cdn.example.net/app.js"></script>
    <script>var inline = 1;</script>
    <script src='data:text/javascript,0'></script>
    <img src="../hero.png">
    <img src="{{ product.image }}">
  `;
  expect([...findAssets(html, base)].sort()).toEqual([
    "https://cdn.example.net/app.js",
    // Relative to the page's own folder.
    "https://shop.example.com/catalogue/font.woff2",
    "https://shop.example.com/hero.png",
    "https://shop.example.com/site.css",
  ]);
  // rel="canonical" is not a file the browser downloads to show the page.
  expect(findAssets(html, base)).not.toContain("https://shop.example.com/");
});

test("weighs a page and keeps the fastest of several answers", async () => {
  const page = '<html><link rel="stylesheet" href="/a.css"><script src="/b.js"></script><img src="/gone.png"></html>';
  // Slow first, as finding the name and setting up TLS makes it.
  const waits = [900, 120, 80];
  let asked = 0;
  let clock = 0;
  const fetchImpl = vi.fn(async (input: string | URL) => {
    const url = new URL(input);
    if (url.pathname === "/") {
      clock += waits[asked++] ?? 80;
      return new Response(page, { headers: { "cache-control": "public, max-age=60" } });
    }
    if (url.pathname === "/a.css") return new Response(new Uint8Array(3072));
    if (url.pathname === "/b.js") return new Response(new Uint8Array(1024));
    return new Response("missing", { status: 404 });
  }) as unknown as typeof fetch;

  const measured = await measureSite("https://example.com", fetchImpl, () => clock);
  // The fastest answer, not the first.
  expect(measured.serverSeconds).toBeCloseTo(0.08, 3);
  expect(measured.bytes).toBe(Buffer.byteLength(page) + 3072 + 1024);
  // The page plus the two files that answered.
  expect(measured.requests).toBe(3);
  expect(measured.missed).toBe(1);
  expect(measured.largest[0]).toEqual({ url: "https://example.com/a.css", bytes: 3072 });
  // Nothing in the answer suggested a server.
  expect(measured.looksStatic).toBe(true);
});

test("treats cookies and uncacheable answers as a sign of a server", async () => {
  const answer = (headers: Record<string, string>) =>
    vi.fn(async () => new Response("<html></html>", { headers })) as unknown as typeof fetch;
  expect((await measureSite("https://example.com", answer({ "set-cookie": "session=1" }), () => 0)).looksStatic).toBe(false);
  expect((await measureSite("https://example.com", answer({ "cache-control": "no-store" }), () => 0)).looksStatic).toBe(false);
  expect((await measureSite("https://example.com", answer({ "cache-control": "public, max-age=3600" }), () => 0)).looksStatic).toBe(true);
});

test("explains a site it cannot measure", async () => {
  const refused = vi.fn(async () => {
    throw new Error("getaddrinfo ENOTFOUND nope.example");
  }) as unknown as typeof fetch;
  await expect(measureSite("https://nope.example", refused, () => 0)).rejects.toThrow("couldn't reach nope.example");

  const missing = vi.fn(async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
  await expect(measureSite("https://example.com/gone", missing, () => 0)).rejects.toThrow("answered 404");
});
