import { existsSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import * as random from "@pulumi/random";
import mime from "mime";
import type { Build, NextBuild, Origin, ServerBuild, StaticBuild } from "../build.js";
import { DEFAULT_MEMORY, DEFAULT_TIMEOUT, type Cron } from "../config.js";
import { awsCron } from "../cron.js";
import { resourcePrefix, type Scope } from "../scope.js";
import type { Domains } from "./domains.js";
import { responseHeaders, withRedirects } from "./routing.js";
import { envPath } from "./env.js";

// IDs of policies that AWS manages and publishes.
const CACHING_OPTIMIZED = "658327ea-f89d-4fab-a63d-7e88639e58f6";
const ALL_VIEWER_EXCEPT_HOST = "b689b0a8-53d0-40ab-baf2-68738e2966ac";
const CACHING_DISABLED = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";

const LOG_DAYS = 14;

/**
 * Runs on every request. It separates cached HTML from React's navigation
 * payloads, and passes on the real host because Lambda URLs need their own.
 */
export const VIEWER_REQUEST = `var crypto = require("crypto");
function handler(event) {
  var request = event.request;
  var headers = request.headers;
  var names = request.uri.startsWith("/_next/image")
    ? ["accept"]
    : ["rsc", "next-router-prefetch", "next-router-segment-prefetch", "next-router-state-tree", "next-url", "x-prerender-revalidate"];
  var key = names.map(function (n) { return headers[n] ? headers[n].value : ""; }).join("|");
  var preview = request.cookies["__prerender_bypass"];
  if (preview) key += "|" + preview.value;
  headers["x-open-next-cache-key"] = { value: crypto.createHash("md5").update(key).digest("hex") };
  headers["x-forwarded-host"] = { value: headers.host.value };
  return request;
}`;

interface ExistingResources {
  boundaryArn?: string;
  roleArn?: string;
  bucketName?: string;
}

interface Allow {
  actions: string[];
  resources: pulumi.Input<string>[];
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

export interface SiteOptions {
  domains?: Domains;
  /** The most the functions may do. See permissions.ts. */
  boundaryArn?: string;
}

export function site(scope: Scope, region: string, build: Build, env: string, options: SiteOptions = {}) {
  if (build.kind === "server") return service(scope, region, build, env, options);
  if (build.kind === "static") return staticSite(scope, build, options);
  const backend = server(scope, region, build, env, { boundaryArn: options.boundaryArn });
  const domains = options.domains ?? { names: [] };
  const outputs = cdn(scope, build, backend, domains);
  schedules(scope, backend.serverFunction, build.crons, backend.originSecret, domains.names[0] ?? outputs.cdnDomain, options.boundaryArn);
  return outputs;
}

/**
 * Storage and functions. `env` is the output of pinEnv. Each function gets its own narrow role, unless the
 * account restricts that and existing resources are given.
 */
export function server(scope: Scope, region: string, build: NextBuild, env: string, options: ExistingResources = {}) {
  const prefix = resourcePrefix(scope);
  const lambda = functions(scope, options);
  const bucket = options.bucketName
    ? {
        id: options.bucketName,
        bucket: options.bucketName,
        arn: `arn:aws:s3:::${options.bucketName}`,
        bucketRegionalDomainName: `${options.bucketName}.s3.${region}.amazonaws.com`,
      }
    : new aws.s3.Bucket("files", { bucketPrefix: `${prefix}-`, forceDestroy: true });
  new aws.s3.BucketPublicAccessBlock("files", {
    bucket: bucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });

  const uploads = build.copy.flatMap(({ from, to, cached }) =>
    listFiles(from).map((file) => {
      const immutable = cached && file.startsWith("_next/");
      return new aws.s3.BucketObjectv2(`${to}/${file}`, {
        bucket: bucket.id,
        key: `${to}/${file}`,
        source: new pulumi.asset.FileAsset(join(from, file)),
        contentType: mime.getType(file) ?? "application/octet-stream",
        cacheControl: immutable
          ? "public,max-age=31536000,immutable"
          : "public,max-age=0,s-maxage=86400,stale-while-revalidate=8640",
      });
    }),
  );

  const tags = new aws.dynamodb.Table("cache-tags", {
    billingMode: "PAY_PER_REQUEST",
    hashKey: "tag",
    rangeKey: "path",
    attributes: [
      { name: "tag", type: "S" },
      { name: "path", type: "S" },
      { name: "revalidatedAt", type: "N" },
    ],
    globalSecondaryIndexes: [
      { name: "revalidate", hashKey: "path", rangeKey: "revalidatedAt", projectionType: "ALL" },
    ],
  });

  const queue = new aws.sqs.Queue("revalidation", {
    fifoQueue: true,
    receiveWaitTimeSeconds: 20,
    visibilityTimeoutSeconds: 30,
    sqsManagedSseEnabled: true,
  });

  const account = aws.getCallerIdentityOutput().accountId;
  const originSecret = new random.RandomPassword("origin-secret", { length: 48, special: false });

  const app = lambda("server", build.server, {
    memory: build.memory ?? DEFAULT_MEMORY,
    timeout: build.timeout ?? DEFAULT_TIMEOUT,
    env: {
      CACHE_BUCKET_NAME: bucket.bucket,
      CACHE_BUCKET_KEY_PREFIX: "_cache",
      CACHE_BUCKET_REGION: region,
      CACHE_DYNAMO_TABLE: tags.name,
      REVALIDATION_QUEUE_URL: queue.url,
      REVALIDATION_QUEUE_REGION: region,
      DPLY_ORIGIN_SECRET: originSecret.result,
      DPLY_ENV_PATH: envPath(scope),
      DPLY_ENV: env,
    },
    allow: [
      {
        actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
        resources: [pulumi.interpolate`${bucket.arn}/_cache/*`],
      },
      { actions: ["s3:ListBucket"], resources: [bucket.arn] },
      {
        actions: ["ssm:GetParameters"],
        resources: [pulumi.interpolate`arn:aws:ssm:${region}:${account}:parameter${envPath(scope)}*`],
      },
      { actions: ["sqs:SendMessage"], resources: [queue.arn] },
      {
        actions: ["dynamodb:GetItem", "dynamodb:BatchGetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:BatchWriteItem"],
        resources: [tags.arn, pulumi.interpolate`${tags.arn}/index/*`],
      },
    ],
  });

  const image = lambda("image", build.image, {
    memory: 1536,
    timeout: 25,
    env: { BUCKET_NAME: bucket.bucket, BUCKET_KEY_PREFIX: "_assets" },
    allow: [{ actions: ["s3:GetObject"], resources: [pulumi.interpolate`${bucket.arn}/_assets/*`] }],
  });

  const revalidate = lambda("revalidate", build.revalidate, {
    memory: 256,
    timeout: 30,
    allow: [
      { actions: ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], resources: [queue.arn] },
    ],
  });
  new aws.lambda.EventSourceMapping("revalidate", {
    eventSourceArn: queue.arn,
    functionName: revalidate.arn,
    batchSize: 5,
  });

  const seed = lambda("seed", build.seed, {
    memory: 256,
    timeout: 900,
    env: { CACHE_DYNAMO_TABLE: tags.name },
    allow: [{ actions: ["dynamodb:BatchWriteItem", "dynamodb:PutItem", "dynamodb:DescribeTable"], resources: [tags.arn] }],
  });
  new aws.lambda.Invocation("seed", {
    functionName: seed.name,
    input: JSON.stringify({ RequestType: "Create" }),
    triggers: { build: build.id },
  });

  const serverUrl = new aws.lambda.FunctionUrl("server", { functionName: app.name, authorizationType: "NONE" });
  const imageUrl = new aws.lambda.FunctionUrl("image", { functionName: image.name, authorizationType: "AWS_IAM" });

  // Reachable by anyone, but dply-guard rejects requests without the secret.
  new aws.lambda.Permission("server-url", {
    function: app.name,
    action: "lambda:InvokeFunctionUrl",
    principal: "*",
    functionUrlAuthType: "NONE",
  });
  new aws.lambda.Permission("server-invoke", {
    function: app.name,
    action: "lambda:InvokeFunction",
    principal: "*",
    invokedViaFunctionUrl: true,
  });

  return {
    bucket,
    uploads,
    image,
    serverFunction: app,
    serverUrl: serverUrl.functionUrl,
    imageUrl: imageUrl.functionUrl,
    originSecret: originSecret.result,
  };
}

/** Makes a function with its own log group and a role limited to `allow`. */
function functions(scope: Scope, options: ExistingResources) {
  const prefix = resourcePrefix(scope);
  const createRole = (id: string, allow: Allow[]) => {
    const role = new aws.iam.Role(id, {
      permissionsBoundary: options.boundaryArn,
      namePrefix: `${prefix}-`,
      assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: "lambda.amazonaws.com" }),
    });
    const policy = new aws.iam.RolePolicy(id, {
      role: role.id,
      policy: pulumi.jsonStringify({
        Version: "2012-10-17",
        Statement: allow.map(({ actions, resources }) => ({ Effect: "Allow", Action: actions, Resource: resources })),
      }),
    });
    return { arn: role.arn, ready: [policy] };
  };

  const lambda = (
    id: string,
    code: { zip: string; handler: string },
    settings: {
      memory: number;
      timeout: number;
      env?: Record<string, pulumi.Input<string>>;
      allow: Allow[];
    },
  ) => {
    const logs = new aws.cloudwatch.LogGroup(id, { namePrefix: `/dply/${scope.name}/${scope.stage}/${id}-`, retentionInDays: LOG_DAYS });
    const { arn: role, ready } = options.roleArn
      ? { arn: options.roleArn, ready: [] }
      : createRole(id, [
          { actions: ["logs:CreateLogStream", "logs:PutLogEvents"], resources: [pulumi.interpolate`${logs.arn}:*`] },
          ...settings.allow,
        ]);
    return new aws.lambda.Function(
      id,
      {
        runtime: "nodejs24.x",
        architectures: ["arm64"],
        role,
        handler: code.handler,
        code: new pulumi.asset.FileArchive(code.zip),
        memorySize: settings.memory,
        timeout: settings.timeout,
        environment: { variables: settings.env ?? {} },
        loggingConfig: { logFormat: "Text", logGroup: logs.name },
      },
      { dependsOn: ready },
    );
  };
  return lambda;
}

function cdn(scope: Scope, build: NextBuild, backend: ReturnType<typeof server>, domains: Domains) {
  const { bucket, uploads, image } = backend;

  const accessControl = (id: string, type: "s3" | "lambda") =>
    new aws.cloudfront.OriginAccessControl(id, {
      name: pulumi.interpolate`${bucket.bucket}-${id}`,
      originAccessControlOriginType: type,
      signingBehavior: "always",
      signingProtocol: "sigv4",
    });
  const filesAccess = accessControl("files", "s3");
  const imageAccess = accessControl("image", "lambda");

  const viewerRequest = new aws.cloudfront.Function("viewer-request", {
    runtime: "cloudfront-js-2.0",
    code: withRedirects(VIEWER_REQUEST, build.redirects),
  });

  const pageCache = new aws.cloudfront.CachePolicy("pages", {
    minTtl: 0,
    defaultTtl: 0,
    maxTtl: 31536000,
    parametersInCacheKeyAndForwardedToOrigin: {
      cookiesConfig: { cookieBehavior: "none" },
      headersConfig: {
        headerBehavior: "whitelist",
        headers: { items: ["x-open-next-cache-key", "x-forwarded-host"] },
      },
      queryStringsConfig: { queryStringBehavior: "all" },
      enableAcceptEncodingBrotli: true,
      enableAcceptEncodingGzip: true,
    },
  });

  const headers = headersPolicy(build.headers);
  const behavior = (origin: Origin) => ({
    targetOriginId: origin,
    viewerProtocolPolicy: "redirect-to-https",
    compress: true,
    responseHeadersPolicyId: headers?.id,
    ...(origin === "s3"
      ? {
          allowedMethods: ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: CACHING_OPTIMIZED,
        }
      : {
          allowedMethods:
            origin === "default"
              ? ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
              : ["GET", "HEAD"],
          cachedMethods: ["GET", "HEAD"],
          cachePolicyId: pageCache.id,
          originRequestPolicyId: ALL_VIEWER_EXCEPT_HOST,
          functionAssociations: [{ eventType: "viewer-request", functionArn: viewerRequest.arn }],
        }),
  });

  const host = (url: pulumi.Output<string>) => url.apply((value) => new URL(value).hostname);
  const lambdaOrigin = {
    httpPort: 80,
    httpsPort: 443,
    originProtocolPolicy: "https-only",
    originSslProtocols: ["TLSv1.2"],
    // CloudFront waits as long as the server may take.
    originReadTimeout: build.timeout ?? DEFAULT_TIMEOUT,
  };

  const distribution = new aws.cloudfront.Distribution(
    "cdn",
    {
      enabled: true,
      comment: `dply: ${resourcePrefix(scope)}`,
      httpVersion: "http2and3",
      isIpv6Enabled: true,
      priceClass: "PriceClass_100",
      origins: [
        {
          originId: "s3",
          domainName: bucket.bucketRegionalDomainName,
          originPath: "/_assets",
          originAccessControlId: filesAccess.id,
        },
        {
          originId: "default",
          domainName: host(backend.serverUrl),
          customOriginConfig: lambdaOrigin,
          customHeaders: [{ name: "x-dply-origin", value: backend.originSecret }],
        },
        {
          originId: "imageOptimizer",
          domainName: host(backend.imageUrl),
          customOriginConfig: lambdaOrigin,
          originAccessControlId: imageAccess.id,
        },
      ],
      defaultCacheBehavior: behavior("default"),
      orderedCacheBehaviors: build.behaviors.map(({ pattern, origin }) => ({
        pathPattern: pattern,
        ...behavior(origin),
      })),
      restrictions: { geoRestriction: { restrictionType: "none" } },
      aliases: domains.names,
      viewerCertificate: domains.names.length
        ? {
            acmCertificateArn: domains.certificate,
            sslSupportMethod: "sni-only",
            minimumProtocolVersion: "TLSv1.2_2021",
          }
        : { cloudfrontDefaultCertificate: true },
    },
    { dependsOn: uploads },
  );

  new aws.s3.BucketPolicy("files", {
    bucket: bucket.id,
    policy: pulumi.jsonStringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Service: "cloudfront.amazonaws.com" },
          Action: "s3:GetObject",
          Resource: pulumi.interpolate`${bucket.arn}/_assets/*`,
          Condition: { StringEquals: { "AWS:SourceArn": distribution.arn } },
        },
      ],
    }),
  });

  new aws.lambda.Permission("image-url", {
    function: image.name,
    action: "lambda:InvokeFunctionUrl",
    principal: "cloudfront.amazonaws.com",
    sourceArn: distribution.arn,
  });
  new aws.lambda.Permission("image-invoke", {
    function: image.name,
    action: "lambda:InvokeFunction",
    principal: "cloudfront.amazonaws.com",
    sourceArn: distribution.arn,
    invokedViaFunctionUrl: true,
  });

  return {
    url: domains.names.length ? `https://${domains.names[0]}` : pulumi.interpolate`https://${distribution.domainName}`,
    cdnDomain: distribution.domainName,
    distributionId: distribution.id,
    bucket: bucket.bucket,
  };
}

/**
 * Calls the server on each schedule, as if a visitor had asked for the path. The
 * call carries the origin secret twice: to get past the server's check, and to
 * mark it as scheduled.
 */
function schedules(
  scope: Scope,
  server: aws.lambda.Function,
  crons: Cron[] = [],
  secret: pulumi.Output<string>,
  host: pulumi.Input<string>,
  boundaryArn?: string,
) {
  if (crons.length === 0) return;
  const role = new aws.iam.Role("scheduler", {
    permissionsBoundary: boundaryArn,
    namePrefix: `${resourcePrefix(scope)}-`,
    assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: "scheduler.amazonaws.com" }),
  });
  const policy = new aws.iam.RolePolicy("scheduler", {
    role: role.id,
    policy: pulumi.jsonStringify({
      Version: "2012-10-17",
      Statement: [{ Effect: "Allow", Action: ["lambda:InvokeFunction"], Resource: [server.arn] }],
    }),
  });
  crons.forEach((cron, i) => {
    const [path, query = ""] = cron.path.split("?") as [string, string?];
    new aws.scheduler.Schedule(
      `cron-${i}`,
      {
        description: `dply: GET ${cron.path} on ${cron.schedule}`,
        scheduleExpression: awsCron(cron.schedule),
        scheduleExpressionTimezone: cron.timezone ?? "UTC",
        flexibleTimeWindow: { mode: "OFF" },
        target: {
          arn: server.arn,
          roleArn: role.arn,
          // A job that fails isn't run twice, since it may not be safe to repeat.
          retryPolicy: { maximumRetryAttempts: 0 },
          input: pulumi.jsonStringify({
            version: "2.0",
            rawPath: path,
            rawQueryString: query,
            headers: {
              host,
              "x-forwarded-host": host,
              "x-dply-origin": secret,
              "x-dply-cron": secret,
              "user-agent": "dply-cron/1",
            },
            requestContext: { http: { method: "GET", path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1" } },
            isBase64Encoded: false,
          }),
        },
      },
      { dependsOn: [policy] },
    );
  });
}

/** The headers from dply.json, or nothing when there are none. */
function headersPolicy(headers: Record<string, string> = {}) {
  if (Object.keys(headers).length === 0) return undefined;
  return new aws.cloudfront.ResponseHeadersPolicy("headers", responseHeaders(headers));
}

/** Passes the visitor's host name on, because the Lambda URL needs its own. */
export const SERVER_VIEWER_REQUEST = `function handler(event) {
  var request = event.request;
  request.headers["x-forwarded-host"] = { value: request.headers.host.value };
  return request;
}`;

/**
 * Any other web server, such as a Node.js or Go app: one function behind
 * CloudFront, with no caching, since an API's answers usually change.
 */
export function service(scope: Scope, region: string, build: ServerBuild, env: string, options: SiteOptions = {}) {
  const prefix = resourcePrefix(scope);
  const domains = options.domains ?? { names: [] };
  const lambda = functions(scope, { boundaryArn: options.boundaryArn });
  // Holds nothing public: saved releases only.
  const bucket = new aws.s3.Bucket("files", { bucketPrefix: `${prefix}-`, forceDestroy: true });
  new aws.s3.BucketPublicAccessBlock("files", {
    bucket: bucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });

  const account = aws.getCallerIdentityOutput().accountId;
  const originSecret = new random.RandomPassword("origin-secret", { length: 48, special: false });
  const app = lambda("server", build.server, {
    memory: build.memory ?? DEFAULT_MEMORY,
    timeout: build.timeout ?? DEFAULT_TIMEOUT,
    env: {
      PORT: "8080",
      NODE_ENV: "production",
      DPLY_ORIGIN_SECRET: originSecret.result,
      DPLY_ENV_PATH: envPath(scope),
      DPLY_ENV: env,
    },
    allow: [
      {
        actions: ["ssm:GetParameters"],
        resources: [pulumi.interpolate`arn:aws:ssm:${region}:${account}:parameter${envPath(scope)}*`],
      },
    ],
  });

  const serverUrl = new aws.lambda.FunctionUrl("server", { functionName: app.name, authorizationType: "NONE" });
  // Reachable by anyone, but the bridge rejects requests without the secret.
  new aws.lambda.Permission("server-url", {
    function: app.name,
    action: "lambda:InvokeFunctionUrl",
    principal: "*",
    functionUrlAuthType: "NONE",
  });
  new aws.lambda.Permission("server-invoke", {
    function: app.name,
    action: "lambda:InvokeFunction",
    principal: "*",
    invokedViaFunctionUrl: true,
  });

  const viewerRequest = new aws.cloudfront.Function("viewer-request", {
    runtime: "cloudfront-js-2.0",
    code: withRedirects(SERVER_VIEWER_REQUEST, build.redirects),
  });
  const headers = headersPolicy(build.headers);
  const distribution = new aws.cloudfront.Distribution("cdn", {
    enabled: true,
    comment: `dply: ${prefix}`,
    httpVersion: "http2and3",
    isIpv6Enabled: true,
    priceClass: "PriceClass_100",
    origins: [
      {
        originId: "default",
        domainName: serverUrl.functionUrl.apply((value) => new URL(value).hostname),
        customOriginConfig: {
          httpPort: 80,
          httpsPort: 443,
          originProtocolPolicy: "https-only",
          originSslProtocols: ["TLSv1.2"],
          originReadTimeout: build.timeout ?? DEFAULT_TIMEOUT,
        },
        customHeaders: [{ name: "x-dply-origin", value: originSecret.result }],
      },
    ],
    defaultCacheBehavior: {
      targetOriginId: "default",
      viewerProtocolPolicy: "redirect-to-https",
      compress: true,
      allowedMethods: ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"],
      cachedMethods: ["GET", "HEAD"],
      cachePolicyId: CACHING_DISABLED,
      originRequestPolicyId: ALL_VIEWER_EXCEPT_HOST,
      responseHeadersPolicyId: headers?.id,
      functionAssociations: [{ eventType: "viewer-request", functionArn: viewerRequest.arn }],
    },
    restrictions: { geoRestriction: { restrictionType: "none" } },
    aliases: domains.names,
    viewerCertificate: domains.names.length
      ? { acmCertificateArn: domains.certificate, sslSupportMethod: "sni-only", minimumProtocolVersion: "TLSv1.2_2021" }
      : { cloudfrontDefaultCertificate: true },
  });

  schedules(scope, app, build.crons, originSecret.result, domains.names[0] ?? distribution.domainName, options.boundaryArn);

  return {
    url: domains.names.length ? `https://${domains.names[0]}` : pulumi.interpolate`https://${distribution.domainName}`,
    cdnDomain: distribution.domainName,
    distributionId: distribution.id,
    bucket: bucket.bucket,
  };
}

/**
 * Lets /about find /about/index.html, as most static site tools expect. Paths
 * with a file extension are left alone.
 */
export const STATIC_VIEWER_REQUEST = `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.endsWith("/")) request.uri = uri + "index.html";
  else if (uri.split("/").pop().indexOf(".") === -1) request.uri = uri + "/index.html";
  return request;
}`;

/** Folders where site tools put built files. They need no path rewriting. */
const ASSET_FOLDERS = ["assets", "_astro", "static"];

/** Files whose names change when they do, so browsers may keep them for a year. */
const HASHED = /(^|\/)(assets|_astro|static)\/.*[.-][A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;

/** A site of files only: a private bucket behind CloudFront, with no server to pay for. */
export function staticSite(scope: Scope, build: StaticBuild, options: SiteOptions = {}) {
  const prefix = resourcePrefix(scope);
  const domains = options.domains ?? { names: [] };
  const bucket = new aws.s3.Bucket("files", { bucketPrefix: `${prefix}-`, forceDestroy: true });
  new aws.s3.BucketPublicAccessBlock("files", {
    bucket: bucket.id,
    blockPublicAcls: true,
    blockPublicPolicy: true,
    ignorePublicAcls: true,
    restrictPublicBuckets: true,
  });
  const uploads = listFiles(build.files).map(
    (file) =>
      new aws.s3.BucketObjectv2(`_assets/${file}`, {
        bucket: bucket.id,
        key: `_assets/${file}`,
        source: new pulumi.asset.FileAsset(join(build.files, file)),
        contentType: mime.getType(file) ?? "application/octet-stream",
        cacheControl: HASHED.test(file) ? "public,max-age=31536000,immutable" : "public,max-age=0,s-maxage=86400,must-revalidate",
      }),
  );

  const access = new aws.cloudfront.OriginAccessControl("files", {
    name: pulumi.interpolate`${bucket.bucket}-files`,
    originAccessControlOriginType: "s3",
    signingBehavior: "always",
    signingProtocol: "sigv4",
  });
  const viewerRequest = new aws.cloudfront.Function("viewer-request", {
    runtime: "cloudfront-js-2.0",
    code: withRedirects(STATIC_VIEWER_REQUEST, build.redirects),
  });
  const headers = headersPolicy(build.headers);
  // The bucket answers 403 for a missing file, because CloudFront may not list it.
  const page = (path: string, status: number) =>
    [403, 404].map((errorCode) => ({ errorCode, responseCode: status, responsePagePath: path, errorCachingMinTtl: 0 }));

  const distribution = new aws.cloudfront.Distribution(
    "cdn",
    {
      enabled: true,
      comment: `dply: ${prefix}`,
      httpVersion: "http2and3",
      isIpv6Enabled: true,
      priceClass: "PriceClass_100",
      defaultRootObject: "index.html",
      origins: [
        {
          originId: "s3",
          domainName: bucket.bucketRegionalDomainName,
          originPath: "/_assets",
          originAccessControlId: access.id,
        },
      ],
      defaultCacheBehavior: {
        targetOriginId: "s3",
        viewerProtocolPolicy: "redirect-to-https",
        compress: true,
        allowedMethods: ["GET", "HEAD"],
        cachedMethods: ["GET", "HEAD"],
        cachePolicyId: CACHING_OPTIMIZED,
        responseHeadersPolicyId: headers?.id,
        functionAssociations: [{ eventType: "viewer-request", functionArn: viewerRequest.arn }],
      },
      // CloudFront's function costs a little per run, so built files skip it.
      orderedCacheBehaviors: ASSET_FOLDERS.filter((name) => existsSync(join(build.files, name))).map((name) => ({
        pathPattern: `${name}/*`,
        targetOriginId: "s3",
        viewerProtocolPolicy: "redirect-to-https",
        compress: true,
        allowedMethods: ["GET", "HEAD"],
        cachedMethods: ["GET", "HEAD"],
        cachePolicyId: CACHING_OPTIMIZED,
        responseHeadersPolicyId: headers?.id,
      })),
      customErrorResponses: build.spa ? page("/index.html", 200) : build.notFound ? page("/404.html", 404) : [],
      restrictions: { geoRestriction: { restrictionType: "none" } },
      aliases: domains.names,
      viewerCertificate: domains.names.length
        ? { acmCertificateArn: domains.certificate, sslSupportMethod: "sni-only", minimumProtocolVersion: "TLSv1.2_2021" }
        : { cloudfrontDefaultCertificate: true },
    },
    { dependsOn: uploads },
  );

  new aws.s3.BucketPolicy("files", {
    bucket: bucket.id,
    policy: pulumi.jsonStringify({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { Service: "cloudfront.amazonaws.com" },
          Action: "s3:GetObject",
          Resource: pulumi.interpolate`${bucket.arn}/_assets/*`,
          Condition: { StringEquals: { "AWS:SourceArn": distribution.arn } },
        },
      ],
    }),
  });

  return {
    url: domains.names.length ? `https://${domains.names[0]}` : pulumi.interpolate`https://${distribution.domainName}`,
    cdnDomain: distribution.domainName,
    distributionId: distribution.id,
    bucket: bucket.bucket,
  };
}
