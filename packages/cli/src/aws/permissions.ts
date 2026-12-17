import { PRODUCTION, type Kind } from "../scope.js";

export interface Statement {
  Effect: "Allow";
  Action: string[];
  Resource: string[];
  Condition?: Record<string, Record<string, string | string[]>>;
}

interface Place {
  app: string;
  kind: Kind;
  account: string;
  region: string;
}

/** Matches every AWS name of one app and kind. The dash after "production" matters. */
const names = ({ app, kind }: Place) => (kind === PRODUCTION ? `${app}-production-*` : `${app}-pull*`);
const stages = (kind: Kind) => (kind === PRODUCTION ? PRODUCTION : "pull*");

function arns(place: Place) {
  const { app, kind, account, region } = place;
  const name = names(place);
  const at = `${region}:${account}`;
  return {
    bucket: `arn:aws:s3:::${name}`,
    functions: `arn:aws:lambda:${at}:function:${name}`,
    table: `arn:aws:dynamodb:${at}:table/${name}`,
    queue: `arn:aws:sqs:${at}:${name}`,
    logs: `arn:aws:logs:${at}:log-group:/dply/${app}/${stages(kind)}/*`,
    role: `arn:aws:iam::${account}:role/${name}`,
    env: `arn:aws:ssm:${at}:parameter/dply/${app}/${kind}/env`,
    schedule: `arn:aws:scheduler:${at}:schedule/default/${name}`,
  };
}

/**
 * The most any of the app's functions can ever do. GitHub's role can only create
 * roles that carry this limit, so it can't create a stronger one for itself.
 */
export function boundary(place: Place): Statement[] {
  const arn = arns(place);
  return [
    { Effect: "Allow", Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket"], Resource: [arn.bucket, `${arn.bucket}/*`] },
    { Effect: "Allow", Action: ["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], Resource: [arn.queue] },
    {
      Effect: "Allow",
      Action: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:BatchWriteItem", "dynamodb:DescribeTable"],
      Resource: [arn.table],
    },
    { Effect: "Allow", Action: ["logs:CreateLogStream", "logs:PutLogEvents"], Resource: [arn.logs] },
    { Effect: "Allow", Action: ["ssm:GetParameters"], Resource: [`${arn.env}/*`] },
    // Lets the scheduler's role start the app for scheduled jobs.
    { Effect: "Allow", Action: ["lambda:InvokeFunction"], Resource: [arn.functions] },
  ];
}

/** What GitHub may do in AWS: deploy and remove this app and kind, and nothing else. */
export function deployPermissions(place: Place, input: { stateBucket: string; stateKey: string; boundaryArn: string }): Statement[] {
  const { app, kind, account, region } = place;
  const arn = arns(place);
  const state = `arn:aws:s3:::${input.stateBucket}`;
  const parameter = (path: string) => `arn:aws:ssm:${region}:${account}:parameter${path}`;
  const limited = { StringEquals: { "iam:PermissionsBoundary": input.boundaryArn } };
  // Without a star, StringLike only matches the exact text.
  const tagged = (key: "ResourceTag" | "RequestTag") => ({
    StringLike: { [`aws:${key}/dply:app`]: app, [`aws:${key}/dply:environment`]: stages(kind) },
  });

  return [
    { Effect: "Allow", Action: ["s3:ListBucket"], Resource: [state] },
    { Effect: "Allow", Action: ["s3:GetObject"], Resource: [`${state}/.pulumi/meta.yaml`] },
    {
      Effect: "Allow",
      Action: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      Resource: [`${state}/.pulumi/*/dply-${app}/*`, `${state}/.pulumi/locks/*/dply-${app}/*`],
    },
    {
      Effect: "Allow",
      Action: ["ssm:GetParameter"],
      Resource: [input.stateKey, `/dply/${app}/${kind}/domains`, `/dply/${app}/${kind}/boundary`].map(parameter),
    },
    { Effect: "Allow", Action: ["ssm:GetParametersByPath"], Resource: [arn.env, `${arn.env}/*`] },

    { Effect: "Allow", Action: ["s3:*"], Resource: [arn.bucket, `${arn.bucket}/*`] },
    { Effect: "Allow", Action: ["dynamodb:*"], Resource: [arn.table] },
    { Effect: "Allow", Action: ["sqs:*"], Resource: [arn.queue] },
    { Effect: "Allow", Action: ["logs:*"], Resource: [arn.logs] },
    { Effect: "Allow", Action: ["logs:DescribeLogGroups"], Resource: ["*"] },
    { Effect: "Allow", Action: ["lambda:*"], Resource: [arn.functions] },
    {
      Effect: "Allow",
      Action: ["lambda:CreateEventSourceMapping", "lambda:UpdateEventSourceMapping", "lambda:DeleteEventSourceMapping"],
      Resource: ["*"],
      Condition: { ArnLike: { "lambda:FunctionArn": arn.functions } },
    },
    // Pulumi asks whether a deleted one is gone, and by then it belongs to no function.
    { Effect: "Allow", Action: ["lambda:GetEventSourceMapping"], Resource: ["*"] },
    {
      // Lets an interrupted removal be repeated. One that still exists always has a function.
      Effect: "Allow",
      Action: ["lambda:DeleteEventSourceMapping"],
      Resource: ["*"],
      Condition: { Null: { "lambda:FunctionArn": "true" } },
    },
    {
      Effect: "Allow",
      Action: ["lambda:ListTags"],
      Resource: [`arn:aws:lambda:${region}:${account}:event-source-mapping:*`],
    },
    {
      // A queue link has no name yet when it is tagged, so this limits the tags instead.
      Effect: "Allow",
      Action: ["lambda:TagResource"],
      Resource: ["*"],
      Condition: tagged("RequestTag"),
    },

    {
      Effect: "Allow",
      Action: ["iam:CreateRole", "iam:PutRolePolicy", "iam:PutRolePermissionsBoundary"],
      Resource: [arn.role],
      Condition: limited,
    },
    {
      Effect: "Allow",
      Action: [
        "iam:GetRole",
        "iam:GetRolePolicy",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies",
        "iam:ListInstanceProfilesForRole",
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:TagRole",
      ],
      Resource: [arn.role],
    },
    {
      Effect: "Allow",
      Action: ["iam:PassRole"],
      Resource: [arn.role],
      Condition: { StringEquals: { "iam:PassedToService": ["lambda.amazonaws.com", "scheduler.amazonaws.com"] } },
    },
    {
      Effect: "Allow",
      Action: ["scheduler:CreateSchedule", "scheduler:GetSchedule", "scheduler:UpdateSchedule", "scheduler:DeleteSchedule"],
      Resource: [arn.schedule],
    },

    // AWS has no way to limit what a new one is called.
    { Effect: "Allow", Action: ["cloudfront:CreateDistribution", "cloudfront:CreateFunction"], Resource: ["*"] },
    {
      // AWS counts a new distribution's tags as already its own. Checking both stops
      // a preview from relabelling production's distribution.
      Effect: "Allow",
      Action: ["cloudfront:TagResource"],
      Resource: [`arn:aws:cloudfront::${account}:distribution/*`],
      Condition: { StringLike: { ...tagged("RequestTag").StringLike, ...tagged("ResourceTag").StringLike } },
    },
    {
      Effect: "Allow",
      Action: [
        "cloudfront:GetDistribution",
        "cloudfront:GetDistributionConfig",
        "cloudfront:UpdateDistribution",
        "cloudfront:DeleteDistribution",
        "cloudfront:CreateInvalidation",
        "cloudfront:ListTagsForResource",
      ],
      Resource: [`arn:aws:cloudfront::${account}:distribution/*`],
      Condition: tagged("ResourceTag"),
    },
    {
      // A deleted distribution has no tags, and Pulumi has to ask whether it is gone.
      // This also allows reading distributions that dply didn't make.
      Effect: "Allow",
      Action: ["cloudfront:GetDistribution"],
      Resource: [`arn:aws:cloudfront::${account}:distribution/*`],
      Condition: { Null: { "aws:ResourceTag/dply:app": "true" } },
    },
    {
      Effect: "Allow",
      Action: [
        "cloudfront:DescribeFunction",
        "cloudfront:GetFunction",
        "cloudfront:PublishFunction",
        "cloudfront:UpdateFunction",
        "cloudfront:DeleteFunction",
        "cloudfront:ListTagsForResource",
        "cloudfront:TagResource",
      ],
      Resource: [`arn:aws:cloudfront::${account}:function/${names(place)}`],
    },
    {
      // These can't be limited by name or tag. AWS refuses to delete one in use,
      // and only production may change one.
      Effect: "Allow",
      Action: [
        "cloudfront:CreateCachePolicy",
        "cloudfront:GetCachePolicy",
        "cloudfront:DeleteCachePolicy",
        "cloudfront:CreateOriginAccessControl",
        "cloudfront:GetOriginAccessControl",
        "cloudfront:DeleteOriginAccessControl",
        "cloudfront:CreateResponseHeadersPolicy",
        "cloudfront:GetResponseHeadersPolicy",
        "cloudfront:DeleteResponseHeadersPolicy",
        ...(kind === PRODUCTION
          ? ["cloudfront:UpdateCachePolicy", "cloudfront:UpdateOriginAccessControl", "cloudfront:UpdateResponseHeadersPolicy"]
          : []),
      ],
      Resource: ["*"],
    },
  ];
}

/** Lets one branch or one repository's pull requests in, and nobody else. */
export function githubTrust(providerArn: string, subject: string) {
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Principal: { Federated: providerArn },
        Action: "sts:AssumeRoleWithWebIdentity",
        Condition: {
          StringEquals: {
            "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
            "token.actions.githubusercontent.com:sub": subject,
          },
        },
      },
    ],
  };
}
