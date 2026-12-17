import { expect, test } from "vitest";
import { boundary, deployPermissions, githubTrust } from "../src/aws/permissions.js";
import { identity, workflow } from "../src/github.js";
import type { Kind } from "../src/scope.js";

const place = (kind: Kind) => ({ app: "shop", kind, account: "111122223333", region: "us-east-1" });
const permissions = (kind: Kind) =>
  deployPermissions(place(kind), { stateBucket: `state-${kind}`, stateKey: `/dply/key-${kind}`, boundaryArn: "arn:limit" });

test("uses the identity GitHub reports, with or without ID numbers", () => {
  expect(identity("me/shop", { use_default: true, sub_claim_prefix: "repo:me@1/shop@2" }, "main")).toEqual({
    production: "repo:me@1/shop@2:ref:refs/heads/main",
    preview: "repo:me@1/shop@2:pull_request",
  });
  expect(identity("me/shop", { use_default: true }, "main").preview).toBe("repo:me/shop:pull_request");
  expect(() => identity("me/shop", { use_default: false }, "main")).toThrow("custom identity");
  expect(() => identity("me/shop", { sub_claim_prefix: "repo:*" }, "main")).toThrow("recognise");
});

test("trusts one exact branch or repository, never a pattern", () => {
  const [statement] = githubTrust("arn:provider", "repo:me/shop:pull_request").Statement;
  expect(Object.keys(statement!.Condition)).toEqual(["StringEquals"]);
  expect(statement!.Condition.StringEquals["token.actions.githubusercontent.com:aud"]).toBe("sts.amazonaws.com");
});

test("previews can't name anything that belongs to production", () => {
  const text = JSON.stringify([...permissions("preview"), ...boundary(place("preview"))]);
  expect(text).not.toContain("production");
  expect(JSON.stringify(permissions("production"))).not.toContain("pull");
});

test("a site can only be labelled if it already belongs to the same app and kind", () => {
  const [rule] = permissions("preview").filter((s) => s.Action.length === 1 && s.Action[0] === "cloudfront:TagResource");
  expect(rule!.Condition).toEqual({
    StringLike: {
      "aws:RequestTag/dply:app": "shop",
      "aws:RequestTag/dply:environment": "pull*",
      "aws:ResourceTag/dply:app": "shop",
      "aws:ResourceTag/dply:environment": "pull*",
    },
  });
});

test("new roles must carry the limit, and the limit can't be removed", () => {
  for (const kind of ["production", "preview"] as const) {
    const all = permissions(kind);
    for (const action of ["iam:CreateRole", "iam:PutRolePolicy", "iam:PutRolePermissionsBoundary"]) {
      const granting = all.filter((s) => s.Action.includes(action));
      expect(granting).toHaveLength(1);
      expect(granting[0]!.Condition).toEqual({ StringEquals: { "iam:PermissionsBoundary": "arn:limit" } });
    }
    const actions = all.flatMap((s) => s.Action);
    expect(actions).not.toContain("*");
    for (const never of ["iam:*", "iam:DeleteRolePermissionsBoundary", "iam:AttachRolePolicy", "iam:UpdateAssumeRolePolicy", "iam:CreatePolicyVersion", "iam:CreateUser"]) {
      expect(actions).not.toContain(never);
    }
  }
});

test("the limit itself gives no control over permissions", () => {
  expect(JSON.stringify(boundary(place("production")))).not.toMatch(/iam:|sts:|"\*"/);
});

test("each policy fits in AWS's size limit for a role", () => {
  for (const kind of ["production", "preview"] as const) {
    const longest = { ...place(kind), app: "a".repeat(24), region: "ap-southeast-2" };
    const policy = deployPermissions(longest, { stateBucket: "x".repeat(40), stateKey: "/dply/state-key-preview", boundaryArn: "x".repeat(90) });
    expect(JSON.stringify({ Version: "2012-10-17", Statement: policy }).length).toBeLessThan(10_240);
  }
});

test("the workflow never runs code from forks with access, and pins what it uses", () => {
  const file = workflow({ action: `ishyverma/dply@${"a".repeat(40)}`, branch: 'we"ird', roles: { production: "arn:p", preview: "arn:v" }, region: "us-east-1", app: "shop", folder: "." });
  expect(file).not.toContain("pull_request_target");
  expect(file).toContain("head.repo.full_name == github.repository");
  expect(file).toContain('branches: ["we\\"ird"]');
  for (const [, version] of file.matchAll(/uses: \S+@(\S+)/g)) expect(version).toMatch(/^[0-9a-f]{40}$/);
});

test("only production can change a shared headers policy", () => {
  const actions = (kind: "production" | "preview") => permissions(kind).flatMap((s) => s.Action);
  expect(actions("production")).toContain("cloudfront:UpdateResponseHeadersPolicy");
  expect(actions("preview")).toContain("cloudfront:CreateResponseHeadersPolicy");
  expect(actions("preview")).not.toContain("cloudfront:UpdateResponseHeadersPolicy");
});

test("schedules can only be made for this app, and only call its functions", () => {
  const statements = permissions("production");
  const schedules = statements.find((s) => s.Action.includes("scheduler:CreateSchedule"))!;
  expect(schedules.Resource).toEqual(["arn:aws:scheduler:us-east-1:111122223333:schedule/default/shop-production-*"]);
  const pass = statements.find((s) => s.Action.includes("iam:PassRole"))!;
  expect(pass.Condition).toEqual({ StringEquals: { "iam:PassedToService": ["lambda.amazonaws.com", "scheduler.amazonaws.com"] } });
  const invoke = boundary(place("production")).find((s) => s.Action.includes("lambda:InvokeFunction"))!;
  expect(invoke.Resource).toEqual(["arn:aws:lambda:us-east-1:111122223333:function:shop-production-*"]);
});
