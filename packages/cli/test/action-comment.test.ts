import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const script = join(import.meta.dirname, "../../../action/comment.sh");

/** Runs the real script with a stand-in for gh that finds the given comments and records what is sent. */
function comment(input: { action: string; result: string; existing?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "dply-comment-"));
  const sent = join(dir, "sent");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\ncase "$*" in *--paginate*) printf '%s' "$EXISTING" ;; *) printf '%s\\n' "$@" > "${sent}" ;; esac\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const { status, stderr } = spawnSync(script, {
    encoding: "utf8",
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      EXISTING: input.existing ?? "",
      REPOSITORY: "me/shop",
      NUMBER: "12",
      APP: "shop",
      ACTION: input.action,
      RESULT: input.result,
      URL: "https://d1.cloudfront.net",
      COMMIT: "abc123",
      RUN_URL: "https://github.com/me/shop/actions/runs/1",
    },
  });
  expect(stderr).toBe("");
  expect(status).toBe(0);
  return existsSync(sent) ? readFileSync(sent, "utf8") : undefined;
}

test("the first deploy adds a comment with the link", () => {
  const sent = comment({ action: "deploy", result: "success" });
  expect(sent).toContain("POST\nrepos/me/shop/issues/12/comments");
  expect(sent).toContain("body=<!-- dply:shop -->\nPreview of **shop**: https://d1.cloudfront.net");
});

test("later runs update the same comment", () => {
  expect(comment({ action: "deploy", result: "success", existing: "77\n78" })).toContain("PATCH\nrepos/me/shop/issues/comments/77\n");
  expect(comment({ action: "destroy", result: "success", existing: "77" })).toContain("was removed");
});

test("failures link to the log and never claim the preview is current", () => {
  const failed = comment({ action: "deploy", result: "failure", existing: "77" });
  expect(failed).toContain("couldn't be updated to abc123");
  expect(failed).toContain("actions/runs/1");
  expect(failed).not.toContain("cloudfront.net");
  expect(comment({ action: "destroy", result: "failure" })).toContain("may still be in your AWS account");
});

test("says nothing when there was never a preview", () => {
  expect(comment({ action: "destroy", result: "success" })).toBeUndefined();
});
