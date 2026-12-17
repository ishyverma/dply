/**
 * Deploys, checks and removes everything except CloudFront, for accounts that
 * can't create CloudFront distributions or IAM roles (such as AWS Academy labs).
 * It can't check the CDN, the per-function roles or creating the file bucket.
 * Use prove.ts for those. Runs in us-east-1.
 * Run: tsx scripts/prove-server.ts --role-arn <existing Lambda role>
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { listEnv, pinEnv, removeEnv, setEnv } from "../src/aws/env.js";
import { server } from "../src/aws/site.js";
import { openStack } from "../src/aws/stack.js";
import { chooseRelease, newReleaseId, ReleaseStore, type Release } from "../src/aws/releases.js";
import { findLogGroup, readLogs } from "../src/aws/logs.js";
import { createState, getAccount } from "../src/aws/state.js";
import { buildApp, type NextBuild } from "../src/build.js";

const { values } = parseArgs({
  options: { "role-arn": { type: "string" } },
});
const roleArn = values["role-arn"];
if (!roleArn) throw new Error("Pass --role-arn with a role that Lambda can use.");

const region = "us-east-1";
const name = "dply-prove";
const scope = { name, stage: "production" };
const dir = resolve(import.meta.dirname, "../../../examples/nextjs");
const account = await getAccount(region);
let output = "";
await setEnv(scope, region, "GREETING", "first, with = and spaces");
const makeRelease = async (version: string) => ({
  build: buildApp(dir, { NEXT_PUBLIC_VERSION: version }, (line) => (output = line)),
  release: { format: 1, id: newReleaseId(), env: pinEnv(await listEnv(scope, region)), note: version } as Release,
});
let { build, release } = await makeRelease("one");
// Labs block a setting Pulumi reads on new buckets, so this script makes its own.
const s3 = new S3Client({ region });
const bucketName = `${name}-${randomBytes(6).toString("hex")}`;
const stack = await openStack({
  scope,
  account,
  region,
  state: await createState(account, region, "production"),
  program: async () => {
    const { serverUrl, imageUrl, originSecret } = server(scope, region, build, release.env, { roleArn, bucketName });
    return { serverUrl, imageUrl, originSecret };
  },
});

let failed = 0;
function expect(condition: boolean, message: string, detail?: unknown) {
  console.log(`  ${condition ? "ok" : "FAILED"}: ${message}${condition || detail === undefined ? "" : ` (${detail})`}`);
  if (!condition) failed++;
}

const onOutput = (text: string) => process.stdout.write(text);
try {
  await s3.send(new CreateBucketCommand({ Bucket: bucketName }));
  console.time("deploy");
  const { outputs } = await stack.up({ onOutput, color: "never" });
  console.timeEnd("deploy");

  const url: string = outputs.serverUrl!.value;
  const headers = { "x-dply-origin": outputs.originSecret!.value as string, "x-forwarded-host": "app.example" };
  const get = (path: string, extra = {}) => fetch(new URL(path, url), { headers: { ...headers, ...extra } });

  const direct = await fetch(url);
  expect(direct.status === 403, "requests that skip CloudFront are rejected", direct.status);
  const home = await get("/");
  const html = await home.text();
  expect(home.status === 200 && html.includes("It works"), "the home page loads", `${home.status} ${html.slice(0, 200)}`);
  expect(html.includes("app.example"), "the app sees its public host name");
  const echo = await fetch(new URL("/api/echo", url), { method: "POST", headers, body: '{"a":1}' });
  expect((await echo.text()) === '{"received":{"a":1}}', "POST requests reach the app", echo.status);
  const greeting = async () => (await (await get("/api/echo")).json()).greeting;
  const first = await greeting();
  expect(first === "first, with = and spaces", "the app reads its variables", first);
  const image = await fetch(outputs.imageUrl!.value);
  expect(image.status === 403, "the image function rejects unsigned requests", image.status);
  const file = await fetch(`https://${bucketName}.s3.${region}.amazonaws.com/_assets/hello.txt`);
  expect(file.status === 403, "the file bucket is private", file.status);

  // CloudFront would route this call. Here we make it ourselves.
  const rendered = async (extra = {}) =>
    (await (await get("/isr", extra)).text()).match(/\d{4}-\d\d-\d\dT[\d:.]+Z/)?.[0];
  const before = await rendered();
  const manifest = JSON.parse(readFileSync(resolve(dir, ".next/prerender-manifest.json"), "utf8"));
  await rendered({ "x-prerender-revalidate": manifest.preview.previewModeId });
  const after = await rendered();
  expect(before !== undefined && before !== after, "a refreshed page is saved and served", `${before} ${after}`);

  // New lines can take a few seconds to reach CloudWatch.
  const group = await findLogGroup(scope, region);
  const follow = readLogs({ group, region, start: Date.now() - 600_000, search: "greeting requested", follow: true });
  const line = await Promise.race([
    follow.next(),
    new Promise<undefined>((done) => setTimeout(done, 60_000)),
  ]);
  expect(line?.value?.message?.includes("greeting requested") ?? false, "app output appears in the logs");

  console.time("no-change deploy");
  const again = await stack.up();
  console.timeEnd("no-change deploy");
  const changes = again.summary.resourceChanges;
  expect(!changes?.create && !changes?.update && !changes?.delete, "deploying again changes nothing", JSON.stringify(changes));

  const store = new ReleaseStore(bucketName, region);
  await store.save(release, build);
  const firstId = release.id;

  await setEnv(scope, region, "GREETING", "second");
  ({ build, release } = await makeRelease("two"));
  await stack.up();
  await store.save(release, build);
  const second = await greeting();
  expect(second === "second", "a changed variable applies on the next deploy", second);
  // React puts a marker between fixed text and values.
  const version = async () => (await (await get("/")).text()).match(/Version (?:<!-- -->)?(\w+)/)?.[1];
  expect((await version()) === "two", "the new version is live");

  console.time("rollback");
  release = chooseRelease(await store.list(), release.id);
  build = (await store.load(release.id)) as NextBuild;
  await stack.up();
  console.timeEnd("rollback");
  expect(release.id === firstId, "the previous release is chosen");
  expect((await version()) === "one", "the old version is live again without a rebuild");
  expect((await greeting()) === "first, with = and spaces", "its variables have their old values");
  const uploaded = await s3.send(new GetObjectCommand({ Bucket: bucketName, Key: "_assets/BUILD_ID" }));
  expect((await uploaded.Body!.transformToString()).trim() === build.id, "its files are back");
  expect((await store.list()).length === 2, "the newer release is still saved");

  const state = JSON.stringify(await stack.exportStack());
  expect(!state.includes("first, with") && !state.includes('"second"'), "values are not in the deploy record");
} catch (error) {
  failed++;
  console.error(output.slice(-2000), error);
} finally {
  console.time("remove");
  await removeEnv(scope, region, ["GREETING"]);
  await stack.destroy({ remove: true });
  const { Contents = [] } = await s3.send(new ListObjectsV2Command({ Bucket: bucketName }));
  if (Contents.length > 0) {
    const Objects = Contents.map(({ Key }) => ({ Key }));
    await s3.send(new DeleteObjectsCommand({ Bucket: bucketName, Delete: { Objects } }));
  }
  await s3.send(new DeleteBucketCommand({ Bucket: bucketName }));
  console.timeEnd("remove");
}
process.exit(failed ? 1 : 0);
