# Contributing

Thanks for helping. dply is an early prototype, so bug reports from real use are as valuable as code.

## Set up

You need Node.js 22 or later, pnpm, and the `zip` command. Go is only needed for the Go tests, which are skipped without it.

```sh
pnpm install
pnpm check      # types
pnpm test       # unit tests, no AWS needed
pnpm build
```

## Test without paying for AWS

[Floci](https://github.com/floci-io/floci) runs a copy of AWS locally in Docker:

```sh
docker run -d --name dply-floci -p 4566:4566 -v /var/run/docker.sock:/var/run/docker.sock floci/floci:2.6.0
export AWS_ENDPOINT_URL=http://localhost:4566 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_REGION=us-east-1
cd examples/node-api
node ../../packages/cli/dist/index.js deploy --yes
node ../../packages/cli/dist/index.js destroy --yes
docker rm -f dply-floci
```

Floci can't connect CloudFront to the server, so send requests with `aws lambda invoke` instead.

## Making a change

- Keep a pull request to one change, with tests.
- Every error a user can hit should say what went wrong and what to do next. Throw a `UserError` with both.
- Write messages and docs in plain words. Say "private network" before "VPC".
- Nothing dply creates may cost money while idle, unless the plan shows the cost first.
- Changes to `src/config.ts` also need `pnpm --filter dply-cli schema`, which updates `dply.schema.json`.

## Security

Report security problems privately, as [SECURITY.md](SECURITY.md) explains, not in an issue.
