import { CreateOpenIDConnectProviderCommand, GetOpenIDConnectProviderCommand, IAMClient } from "@aws-sdk/client-iam";
import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import * as aws from "@pulumi/aws";
import type { Kind, Scope } from "../scope.js";
import { kindOf } from "../scope.js";
import { boundary, deployPermissions, githubTrust } from "./permissions.js";
import { stateBucket, stateKeyName } from "./state.js";

const ISSUER = "token.actions.githubusercontent.com";

/** An account has one link to GitHub, shared by every app, so it isn't removed with one app. */
export async function ensureGithubProvider(account: string, region: string): Promise<string> {
  const iam = new IAMClient({ region });
  const arn = `arn:aws:iam::${account}:oidc-provider/${ISSUER}`;
  try {
    const found = await iam.send(new GetOpenIDConnectProviderCommand({ OpenIDConnectProviderArn: arn }));
    if (!found.ClientIDList?.includes("sts.amazonaws.com")) {
      throw new Error(`The GitHub link in this AWS account doesn't accept sts.amazonaws.com. Add that audience to ${arn}.`);
    }
  } catch (error) {
    if (!(error instanceof Error) || !error.name.startsWith("NoSuchEntity")) throw error;
    await iam.send(new CreateOpenIDConnectProviderCommand({ Url: `https://${ISSUER}`, ClientIDList: ["sts.amazonaws.com"] }));
  }
  return arn;
}

const boundaryParameter = (app: string, kind: Kind) => `/dply/${app}/${kind}/boundary`;

/** Set once GitHub access exists. Every later deploy then puts the limit on its roles. */
export async function findBoundary(scope: Scope, region: string): Promise<string | undefined> {
  try {
    const name = boundaryParameter(scope.name, kindOf(scope));
    return (await new SSMClient({ region }).send(new GetParameterCommand({ Name: name }))).Parameter?.Value;
  } catch (error) {
    if (error instanceof Error && error.name === "ParameterNotFound") return undefined;
    throw error;
  }
}

export async function saveBoundary(app: string, kind: Kind, region: string, arn: string): Promise<void> {
  await new SSMClient({ region }).send(
    new PutParameterCommand({ Name: boundaryParameter(app, kind), Value: arn, Type: "String", Overwrite: true }),
  );
}

export function githubAccess(input: {
  app: string;
  account: string;
  region: string;
  providerArn: string;
  subjects: Record<Kind, string>;
}) {
  const { app, account, region, providerArn, subjects } = input;
  const make = (kind: Kind) => {
    const place = { app, kind, account, region };
    // Kept when access is removed, because the app's own roles still use it.
    const limit = new aws.iam.Policy(
      `${kind}-limit`,
      { description: `The most that ${app}'s ${kind} functions can do`, policy: JSON.stringify({ Version: "2012-10-17", Statement: boundary(place) }) },
      { retainOnDelete: true },
    );
    const role = new aws.iam.Role(`${kind}-deploy`, {
      description: `Lets GitHub deploy ${app} (${kind})`,
      assumeRolePolicy: JSON.stringify(githubTrust(providerArn, subjects[kind])),
      maxSessionDuration: 3600,
    });
    const policy = new aws.iam.RolePolicy(`${kind}-deploy`, {
      role: role.id,
      policy: limit.arn.apply((boundaryArn) =>
        JSON.stringify({
          Version: "2012-10-17",
          Statement: deployPermissions(place, {
            stateBucket: stateBucket(account, region, kind),
            stateKey: stateKeyName(kind),
            boundaryArn,
          }),
        }),
      ),
    });
    return { role: policy.id.apply(() => role.arn), limit: limit.arn };
  };
  const production = make("production");
  const preview = make("preview");
  return {
    productionRole: production.role,
    productionLimit: production.limit,
    previewRole: preview.role,
    previewLimit: preview.limit,
  };
}
