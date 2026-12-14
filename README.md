# dply

Deploy Next.js to your own AWS account, without learning AWS first.

`dply` is a working name. The project is an early prototype, so don't use it for production apps yet.

## What works

- `dply plan` builds your app and shows what would change. It creates nothing in AWS.
- `dply deploy` shows the plan, asks for approval and deploys.
- `dply destroy` removes everything a deploy created.

Your app runs on Lambda behind CloudFront, with its files in a private S3 bucket. Nothing it creates has an hourly charge. AWS bills you directly for usage, storage and logs.

## Try it

You need Node.js 22 or later, pnpm, the `zip` command, and an AWS account you are signed in to. Set an [AWS budget alert](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html) first.

```sh
pnpm install
pnpm build
node packages/cli/dist/index.js plan --dir examples/nextjs
node packages/cli/dist/index.js deploy --dir examples/nextjs
node packages/cli/dist/index.js destroy --dir examples/nextjs
```

The first run downloads its own copy of Pulumi to `~/.dply`.

## How it works

1. [OpenNext](https://opennext.js.org) turns the Next.js build into Lambda functions and static files.
2. [Pulumi](https://www.pulumi.com) creates the AWS resources. The code is in `packages/cli/src/aws/site.ts`.
3. The record of what was created goes in a private, versioned S3 bucket in your account, named `dply-state-<account>-<region>`. Its secrets are encrypted with a key kept in AWS Parameter Store.

`dply destroy` keeps that bucket and key, because your other apps share them.

## Security

- The file bucket is private. Only the app's own CloudFront distribution can read public files.
- The server's Lambda URL rejects requests that did not come through CloudFront.
- Each function has its own role, limited to the resources it uses.
- A plan is tied to one AWS account and can't be applied to another.

## Limits

- Next.js 16.5 only. Other versions need `--allow-untested`.
- No custom domains, environment variables, rollback or streaming responses yet.
- A deploy removes the previous build's files, so a browser tab left open may need a refresh.
- macOS and Linux only.

## Development

```sh
pnpm check
pnpm test
pnpm --filter dply-cli prove -- --runs 1   # deploys to real AWS, then removes it
```

AWS Academy labs can't create CloudFront distributions or IAM roles, so `dply deploy` doesn't work there. You can still test everything else with the lab's own role:

```sh
cd packages/cli
pnpm tsx scripts/prove-server.ts --role-arn arn:aws:iam::<account>:role/LabRole
```

## Licence

[Apache-2.0](LICENSE)
