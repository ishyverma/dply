import { expect, test } from "vitest";
import { checkCaa, currentRecords, formatRecord, parseDomain, shortName } from "../src/dns.js";

const missing = () => Promise.reject(Object.assign(new Error("none"), { code: "ENODATA" }));
const dns = (answers: object) =>
  ({ resolveCname: missing, resolve4: missing, resolve6: missing, resolveCaa: missing, ...answers }) as unknown as Parameters<typeof currentRecords>[1];

test("understands domain names, including two-part endings", () => {
  expect(parseDomain("Shop.Example.com.")).toEqual({ name: "shop.example.com", root: "example.com" });
  expect(parseDomain("example.co.in")).toEqual({ name: "example.co.in", root: "example.co.in" });
  expect(parseDomain("münchen.de").name).toBe("xn--mnchen-3ya.de");
});

test("rejects things that aren't domain names", () => {
  for (const bad of ["", "https://example.com", "example.com/path", "*.example.com", "localhost", "1.2.3.4", "com", "example.com:80", "a b.com"]) {
    expect(() => parseDomain(bad), bad).toThrow("isn't a domain name");
  }
});

test("writes records the way DNS websites ask for them", () => {
  expect(shortName("example.com", "example.com")).toBe("@");
  expect(shortName("_x.shop.example.com.", "example.com")).toBe("_x.shop");
  expect(formatRecord({ type: "CNAME", name: "_x.example.com.", value: "_y.acm-validations.aws." }, "example.com")).toBe(
    "  Type   CNAME\n  Name   _x\n  Value  _y.acm-validations.aws",
  );
});

test("shows what a name points to now", async () => {
  expect(await currentRecords("a.example.com", dns({ resolveCname: async () => ["old.example"] }))).toEqual(["CNAME old.example"]);
  expect(await currentRecords("a.example.com", dns({ resolve4: async () => ["1.2.3.4"] }))).toEqual(["A 1.2.3.4"]);
  expect(await currentRecords("a.example.com", dns({}))).toEqual([]);
});

test("finds rules that block AWS certificates", async () => {
  const domain = { name: "shop.example.com", root: "example.com" };
  const rules = (at: string, ...issue: string[]) =>
    dns({ resolveCaa: async (name: string) => (name === at ? issue.map((value) => ({ critical: 0, issue: value })) : missing()) });
  await expect(checkCaa(domain, dns({}))).resolves.toBeUndefined();
  await expect(checkCaa(domain, rules("example.com", "letsencrypt.org"))).rejects.toThrow("example.com has a CAA record");
  await expect(checkCaa(domain, rules("example.com", "letsencrypt.org", "amazon.com"))).resolves.toBeUndefined();
  await expect(checkCaa(domain, rules("shop.example.com", "amazon.com; account=1"))).resolves.toBeUndefined();
  // A record above the registered domain isn't ours to check.
  await expect(checkCaa(domain, rules("com", "letsencrypt.org"))).resolves.toBeUndefined();
});
