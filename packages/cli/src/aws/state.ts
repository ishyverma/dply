import { randomBytes } from "node:crypto";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
  PutPublicAccessBlockCommand,
  type BucketLocationConstraint,
} from "@aws-sdk/client-s3";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { customEndpoint, s3Client } from "./s3.js";
import { UserError } from "../errors.js";
import type { Kind } from "../scope.js";

/** Previews get their own record and key, so their permissions never reach production's. */
const KEY_NAMES: Record<Kind, string> = { production: "/dply/state-key", preview: "/dply/state-key-preview" };
const BUCKETS: Record<Kind, string> = { production: "dply-state", preview: "dply-preview" };

export interface State {
  backendUrl: string;
  passphrase: string;
}

const isNamed = (error: unknown, ...names: string[]) => error instanceof Error && names.includes(error.name);

export async function getAccount(region: string): Promise<string> {
  try {
    const identity = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
    return identity.Account!;
  } catch (error) {
    throw new UserError(
      `Can't sign in to AWS: ${error instanceof Error ? error.message : error}`,
      "Sign in with `aws sso login` or `aws configure`, or set AWS_PROFILE, then try again.",
    );
  }
}

/** Returns the saved state location, or undefined if this account was never set up. Changes nothing. */
export async function findState(account: string, region: string, kind: Kind): Promise<State | undefined> {
  const bucket = stateBucket(account, region, kind);
  try {
    await s3Client(region).send(new HeadBucketCommand({ Bucket: bucket, ExpectedBucketOwner: account }));
  } catch (error) {
    if (isNamed(error, "NotFound", "NoSuchBucket")) return undefined;
    throw error;
  }
  const passphrase = await readKey(region, kind);
  return passphrase ? { backendUrl: backendUrl(bucket, region), passphrase } : undefined;
}

/** Creates the private bucket and encryption key that hold the record of what dply made. */
export async function createState(account: string, region: string, kind: Kind): Promise<State> {
  const s3 = s3Client(region);
  const bucket = stateBucket(account, region, kind);
  try {
    await s3.send(
      new CreateBucketCommand({
        Bucket: bucket,
        ...(region === "us-east-1"
          ? {}
          : { CreateBucketConfiguration: { LocationConstraint: region as BucketLocationConstraint } }),
      }),
    );
  } catch (error) {
    // Another account owning the name is a different error, and must stop us.
    if (!isNamed(error, "BucketAlreadyOwnedByYou")) throw error;
  }
  const owned = { Bucket: bucket, ExpectedBucketOwner: account };
  await s3.send(
    new PutPublicAccessBlockCommand({
      ...owned,
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    }),
  );
  await s3.send(new PutBucketVersioningCommand({ ...owned, VersioningConfiguration: { Status: "Enabled" } }));

  let passphrase = await readKey(region, kind);
  if (!passphrase) {
    passphrase = randomBytes(32).toString("base64");
    // Overwrite is off: replacing this key would make existing state unreadable.
    await new SSMClient({ region }).send(
      new PutParameterCommand({ Name: KEY_NAMES[kind], Type: "SecureString", Value: passphrase, Overwrite: false }),
    );
  }
  return { backendUrl: backendUrl(bucket, region), passphrase };
}

export const stateKeyName = (kind: Kind) => KEY_NAMES[kind];
export const stateBucket = (account: string, region: string, kind: Kind) => `${BUCKETS[kind]}-${account}-${region}`;
const backendUrl = (bucket: string, region: string) => 
  `s3://${bucket}?region=${region}${customEndpoint ? "&s3ForcePathStyle=true" : ""}`;

async function readKey(region: string, kind: Kind): Promise<string | undefined> {
  try {
    const found = await new SSMClient({ region }).send(
      new GetParameterCommand({ Name: KEY_NAMES[kind], WithDecryption: true }),
    );
    return found.Parameter?.Value;
  } catch (error) {
    if (isNamed(error, "ParameterNotFound")) return undefined;
    throw error;
  }
}
