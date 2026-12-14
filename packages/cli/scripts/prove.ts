/**
 * Deploys the example app to a real AWS account, checks it, and removes it,
 * as many times as asked. Costs a few cents. Run: pnpm prove -- --runs 1
 */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: { runs: { type: "string", default: "1" }, region: { type: "string", default: "us-east-1" } },
});
const root = resolve(import.meta.dirname, "../../..");
const dply = (command: string) =>
  execFileSync(
    process.execPath,
    [resolve(root, "packages/cli/dist/index.js"), command, "--dir", resolve(root, "examples/nextjs"), "--yes", "--name", "dply-prove", "--region", values.region],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );

function expect(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
  console.log(`  ok: ${message}`);
}

async function check(url: string) {
  const home = await fetch(url);
  const html = await home.text();
  expect(home.status === 200 && html.includes("It works"), "the home page loads");
  expect(html.includes(new URL(url).host), "the app sees its public host name");

  const script = html.match(/\/_next\/static\/[^"]+\.js/)?.[0];
  const asset = await fetch(new URL(script ?? "/missing", url));
  expect(asset.headers.get("cache-control")?.includes("immutable") ?? false, "scripts are cached for a year");
  expect((await (await fetch(new URL("/hello.txt", url))).text()).includes("hello"), "public files load");

  const echo = await fetch(new URL("/api/echo", url), { method: "POST", body: '{"a":1}' });
  expect((await echo.text()) === '{"received":{"a":1}}', "POST requests reach the app");

  const isr = async () => (await (await fetch(new URL("/isr", url))).text()).match(/\d{4}-\d\d-\d\dT[\d:.]+Z/)?.[0];
  const before = await isr();
  let after = before;
  for (let i = 0; i < 12 && after === before; i++) {
    await new Promise((done) => setTimeout(done, 5000));
    after = await isr();
  }
  expect(before !== undefined && after !== before, "cached pages refresh in the background");
}

const runs = Number(values.runs);
for (let run = 1; run <= runs; run++) {
  console.log(`Run ${run} of ${runs}`);
  try {
    const url = dply("deploy").match(/https:\/\/\S+\.cloudfront\.net/)?.[0];
    if (!url) throw new Error("The deploy finished without a URL.");
    await check(url);
  } finally {
    dply("destroy");
    console.log("  removed");
  }
}
console.log(`${runs} of ${runs} runs passed`);
