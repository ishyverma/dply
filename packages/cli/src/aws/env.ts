import {
  DeleteParametersCommand,
  paginateGetParametersByPath,
  PutParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
import { UserError } from "../errors.js";
import { kindOf, type Scope } from "../scope.js";

/** Parameter Store is free at this size. Secrets Manager charges for each secret. */
const MAX_BYTES = 4096;

/** Names that AWS or dply sets. Overriding one would break the app. */
const RESERVED = /^(AWS_|LAMBDA_|_|DPLY_|CACHE_|REVALIDATION_|NODE_OPTIONS$|NODE_PATH$|PATH$|TZ$)/;

export interface EnvVar {
  name: string;
  value: string;
  version: number;
}

export function envPath(scope: Scope): string {
  return `/dply/${scope.name}/${kindOf(scope)}/env/`;
}

/** Names and versions only, so the deployed release always reads the same values. */
export function pinEnv(vars: EnvVar[]): string {
  const pinned = vars.map((v) => `${v.name}:${v.version}`).join(",");
  // Lambda allows 4 KB for all settings together, and dply uses some of it.
  if (Buffer.byteLength(pinned) > 3000) {
    throw new UserError("This app has too many environment variables.", "Combine related values into one JSON variable.");
  }
  return pinned;
}

export function checkEnvName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new UserError(`"${name}" isn't a valid variable name.`, "Use letters, numbers and underscores, for example API_KEY.");
  }
  if (RESERVED.test(name)) {
    throw new UserError(`"${name}" is used by AWS or dply.`, "Choose another name, for example MY_" + name.replace(/^_+/, "") + ".");
  }
}

export function checkEnvValue(value: string): void {
  if (value === "") throw new UserError("The value is empty.", "Enter a value, or use `dply env remove`.");
  if (Buffer.byteLength(value) > MAX_BYTES) {
    throw new UserError(`The value is larger than ${MAX_BYTES} bytes.`, "Store large values in a file or database.");
  }
}

export async function listEnv(scope: Scope, region: string): Promise<EnvVar[]> {
  const path = envPath(scope);
  const found: EnvVar[] = [];
  const pages = paginateGetParametersByPath({ client: new SSMClient({ region }) }, { Path: path, WithDecryption: true });
  for await (const page of pages) {
    for (const { Name, Value, Version } of page.Parameters ?? []) {
      found.push({ name: Name!.slice(path.length), value: Value!, version: Version! });
    }
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

export async function setEnv(scope: Scope, region: string, name: string, value: string): Promise<void> {
  checkEnvName(name);
  checkEnvValue(value);
  await new SSMClient({ region }).send(
    new PutParameterCommand({ Name: envPath(scope) + name, Value: value, Type: "SecureString", Overwrite: true }),
  );
}

/** Returns the names that were actually removed. */
export async function removeEnv(scope: Scope, region: string, names: string[]): Promise<string[]> {
  const path = envPath(scope);
  const client = new SSMClient({ region });
  const removed: string[] = [];
  for (let i = 0; i < names.length; i += 10) {
    const Names = names.slice(i, i + 10).map((name) => path + name);
    const result = await client.send(new DeleteParametersCommand({ Names }));
    removed.push(...(result.DeletedParameters ?? []).map((name) => name.slice(path.length)));
  }
  return removed;
}
