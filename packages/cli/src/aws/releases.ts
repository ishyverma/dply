import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  paginateListObjectsV2,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { s3Client } from "./s3.js";
import { loadBuild, type Build } from "../build.js";
import { UserError } from "../errors.js";

/** Only the account owner can read this folder: no function or CloudFront rule covers it. */
const PREFIX = "_releases/";
export const KEEP = 10;

const releaseSchema = z.object({
  /** Raised when saved builds change shape, so an old dply never deploys one it can't read. */
  format: z.literal(1),
  id: z.string(),
  /** Variable names and versions, from pinEnv. Never values. */
  env: z.string(),
  /** Short description, such as the commit message. */
  note: z.string(),
});
export type Release = z.infer<typeof releaseSchema>;

/** Sorts by time, and is short enough to type. */
export function newReleaseId(now = new Date()): string {
  return now.toISOString().replace(/\D/g, "").slice(0, 14);
}

export function releaseTime(id: string): Date {
  return new Date(id.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, "$1-$2-$3T$4:$5:$6Z"));
}

/** Releases to delete: everything past the newest KEEP, except the live one. */
export function expired(ids: string[], live: string): string[] {
  return [...ids].sort().reverse().slice(KEEP).filter((id) => id !== live);
}

/** The release to return to: the one asked for, or the newest one older than what is live. */
export function chooseRelease(releases: Release[], live: string, wanted?: string): Release {
  if (wanted === live) throw new UserError(`Release ${live} is already live.`, "Run `dply releases` to see the others.");
  const found = wanted
    ? releases.find((r) => r.id === wanted)
    : releases.filter((r) => r.id < live).sort((a, b) => b.id.localeCompare(a.id))[0];
  if (!found) {
    throw new UserError(
      wanted ? `There is no saved release ${wanted}.` : "There is no earlier release to return to.",
      "Run `dply releases` to see what is saved.",
    );
  }
  return found;
}

export class ReleaseStore {
  private readonly s3: ReturnType<typeof s3Client>;

  constructor(
    private readonly bucket: string,
    region: string,
  ) {
    this.s3 = s3Client(region);
  }

  async save(release: Release, build: Build): Promise<void> {
    const temp = mkdtempSync(join(tmpdir(), "dply-release-"));
    try {
      const file = join(temp, "build.zip");
      execFileSync("zip", ["-qryX", file, "."], { cwd: build.folder });
      await this.put(`${release.id}/build.zip`, createReadStream(file), statSync(file).size);
      // Written last, so a half-finished upload never shows up as a release.
      await this.put(`${release.id}/release.json`, JSON.stringify(release));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Newest first. */
  async list(): Promise<Release[]> {
    const ids = (await this.keys()).filter((key) => key.endsWith("/release.json"));
    const releases = await Promise.all(
      ids.map(async (key) => {
        const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
        return releaseSchema.safeParse(JSON.parse(await object.Body!.transformToString()));
      }),
    );
    return releases.flatMap((r) => (r.success ? [r.data] : [])).sort((a, b) => b.id.localeCompare(a.id));
  }

  /** Downloads a saved build. The caller deletes `build.folder` when done. */
  async load(id: string): Promise<Build> {
    const folder = mkdtempSync(join(tmpdir(), "dply-build-"));
    const object = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: `${PREFIX}${id}/build.zip` }));
    const file = join(folder, "build.zip");
    await pipeline(object.Body as Readable, createWriteStream(file));
    try {
      execFileSync("unzip", ["-q", file, "-d", folder]);
    } catch (error) {
      // Many systems package zip and unzip apart, so saving a release can work while opening one doesn't.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        throw new UserError(
          "The unzip command isn't installed, so dply can't open the saved release.",
          "Install unzip with your system's package manager, for example `sudo apt install unzip`, then try again.",
        );
      }
      throw error;
    }
    rmSync(file);
    return loadBuild(folder);
  }

  async removeExpired(live: string): Promise<void> {
    const keys = await this.keys();
    const old = expired([...new Set(keys.map((key) => key.slice(PREFIX.length).split("/")[0]!))], live);
    const Objects = keys.filter((key) => old.some((id) => key.startsWith(`${PREFIX}${id}/`))).map((Key) => ({ Key }));
    if (Objects.length > 0) {
      await this.s3.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects } }));
    }
  }

  private put(key: string, body: Readable | string, size?: number) {
    return this.s3.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: PREFIX + key, Body: body, ContentLength: size }),
    );
  }

  private async keys(): Promise<string[]> {
    const keys: string[] = [];
    for await (const page of paginateListObjectsV2({ client: this.s3 }, { Bucket: this.bucket, Prefix: PREFIX })) {
      keys.push(...(page.Contents ?? []).map((object) => object.Key!));
    }
    return keys;
  }
}
