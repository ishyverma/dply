# dply

Deploy web apps to your own AWS account, without learning AWS first: Next.js, Node.js and TypeScript servers such as Express, Go servers, and static sites such as Vite, React and Astro.

`dply` is a working name. The project is an early prototype: every command works on [Floci](https://github.com/floci-io/floci), a local copy of AWS, but hasn't yet been tested from start to finish on real AWS. Don't use it for production apps yet.

## What works

- `dply init` writes a `dply.json` with your app's settings, such as memory, timeout and how to build and start it.
- `dply.json` also sets redirects, response headers and scheduled jobs.
- `dply plan` builds your app, then shows what would change and what it may cost. It creates nothing in AWS.
- `dply deploy` shows the plan, asks for approval and deploys. Give it a GitHub link to deploy a repository without downloading it yourself.
- `dply destroy` removes the app, its data and its environment variables.
- `dply env` sets, lists and removes environment variables.
- `dply rollback` returns to an earlier release without a rebuild.
- `dply domain` connects your own domain name, with HTTPS.
- `dply logs` shows, searches and follows what your app printed.
- `dply doctor` finds problems and explains how to fix each one. It changes nothing.
- `dply github` deploys on every push and gives each pull request its own preview. The sign-in from GitHub to AWS hasn't been tested yet.

### How it has been tested

| Part | Real AWS | [Floci](https://github.com/floci-io/floci), a local copy of AWS |
| --- | --- | --- |
| Server, storage, variables, releases and logs | Yes | Yes |
| CloudFront and the per-function roles | Not yet | Yes |
| `deploy`, `rollback` and `destroy` from start to finish | Not yet | Yes |
| Custom domains, with made-up names and certificates | Not yet | Yes |
| `doctor` checks of the AWS account and the live site, except an invalid certificate | Not yet | Yes |
| CloudFront caching, image resizing and automatic page refresh | Not yet | Not possible |
| Node.js and Go servers: `deploy`, requests, variables, logs, rollback, `doctor` | Not yet | Yes |
| Settings from `dply.json`, including after a rollback | Not yet | Yes |
| Static sites: files, `/about` paths and the cost estimate | Not yet | Yes |
| Scheduled jobs: the schedule, the call, and refusing a faked `x-dply-cron` | Not yet | Yes, by sending the schedule's own call |
| Redirects and headers: CloudFront accepts them | Not yet | Yes. What visitors see is tested by running the function's code |

In the Floci runs, a small forwarder connected CloudFront to the server, because Floci can't do that itself. The Node.js and Go servers were sent requests through Lambda directly.

Your app runs on Lambda behind CloudFront, with its files in a private S3 bucket. Nothing it creates has an hourly charge. AWS bills you directly for usage, storage and logs.

## Try it

You need Node.js 22 or later, pnpm, the `zip` and `unzip` commands, and an AWS account you are signed in to. Set an [AWS budget alert](https://docs.aws.amazon.com/cost-management/latest/userguide/budgets-create.html) first.

```sh
pnpm install
pnpm build
node packages/cli/dist/index.js plan --dir examples/nextjs
node packages/cli/dist/index.js deploy --dir examples/nextjs
node packages/cli/dist/index.js destroy --dir examples/nextjs
```

`examples/node-api` (Express in TypeScript) and `examples/go-api` work the same way.

The first run downloads its own copy of Pulumi to `~/.dply`.

### From a GitHub link

```sh
dply deploy https://github.com/you/app
dply deploy https://github.com/you/monorepo/tree/main/apps/web   # an app in a folder: copy the folder's link
dply plan https://github.com/you/app                             # see the plan and cost first
```

dply downloads the repository into a temporary folder, installs its dependencies with the tool its lock file names (pnpm, npm, yarn or bun), deploys, and deletes the folder. If the link points to a repository whose app is in a folder, dply finds it and shows the link to use.

- **Private repositories** use your own GitHub sign-in. If the download is refused, run `gh auth login` and `gh auth setup-git`.
- **Installing runs the repository's install scripts** on your computer, as cloning and installing it yourself would. They don't get your AWS or GitHub keys. Only deploy code you trust.
- After the first deploy, manage the app with `--name`, for example `dply logs --name app`, or from a copy of the code.

### Without paying

AWS gives [new customers](https://aws.amazon.com/free/faqs/) $100 in credits and a free plan that lasts up to six months. Most people don't need a card to sign up, and AWS says it won't charge you unless you move to a paid plan. You can't get it if you already have an AWS account or had one before. AWS limits the free plan to selected services, and dply has not been tested on it yet.

When the plan ends, AWS closes the account unless you upgrade. Use it for testing, not for a site you want to keep.

## Settings

Most apps need no settings. To change them, run `dply init` in the app's folder. It writes a `dply.json` with what dply would use anyway:

```json
{
  "$schema": "https://raw.githubusercontent.com/ishyverma/dply/main/dply.schema.json",
  "name": "shop-api",
  "type": "node",
  "memory": 1024,
  "timeout": 30
}
```

Your editor suggests and checks every setting as you type, and dply stops with a clear message if one is wrong.

| Setting | What it does | Default |
| --- | --- | --- |
| `name` | The app's name in AWS | The name in package.json or go.mod |
| `region` | The AWS region | `AWS_REGION`, or `us-east-1` |
| `type` | `nextjs`, `node`, `go` or `static` | Worked out from the files |
| `build` | The command that builds the app. For Go, it runs before `go build` | The `build` script |
| `start` | Node.js: the command that starts the server, such as `node dist/server.js`. Go: the program, such as `./cmd/api` | The `start` script, or the only program |
| `port` | The port the server listens on, if it can't read `PORT` | `8080` |
| `memory` | Memory in MB, from 128 to 10240. More memory also gives more CPU | `1024` |
| `timeout` | Seconds a request may take, up to 60 | `30` |
| `include` | Files or folders the server reads while running | `public`, `static`, `views`, `templates` and `assets` |
| `output` | Static sites: the folder the build writes | The first of `dist`, `build`, `out` and `public` with an `index.html` |
| `spa` | Static sites: answer unknown paths with `index.html`, for apps that route in the browser | `true` for Vite and Create React App |
| `redirects` | Send visitors from one address to another. See below | None |
| `headers` | Headers added to every response. See below | None |
| `crons` | Paths dply calls on a schedule. See below | None |

`build`, `start`, `port` and `include` are for Node.js and Go servers. A command-line option such as `--region` wins over the file.

### Redirects

```json
"redirects": [
  { "host": "www.example.com", "to": "https://example.com/*" },
  { "from": "/old-menu", "to": "/menu" },
  { "from": "/blog/*", "to": "https://blog.example.com/*", "permanent": false }
]
```

- `from` is a path, or a path ending in `/*` for everything below it. A `*` at the end of `to` is replaced by what it matched.
- `host` limits a rule to one host name. To send `www.example.com` to `example.com`, connect both with `dply domain add`, then add the first rule above.
- Redirects are permanent (308) unless `"permanent": false` (307). Both keep the method, so a form still arrives.
- The query string is kept. Rules are checked in order, before your app sees the request.

### Headers

```json
"headers": {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'",
  "Permissions-Policy": "camera=(), microphone=()"
}
```

Up to 10 headers, added to every response, including Next.js's static files. They replace any header of the same name that your app sends.

### Scheduled jobs

```json
"crons": [
  { "path": "/api/send-reminders", "schedule": "0 9 * * 1-5", "timezone": "Asia/Kolkata" },
  { "path": "/api/cleanup", "schedule": "@daily" }
]
```

dply calls each path with `GET` on its schedule, in the usual cron format: minute, hour, day, month, weekday. Times are in UTC unless you give a `timezone`. Works for Next.js, Node.js and Go apps, and the plan lists them before you deploy.

A scheduled call has the header `x-dply-cron: 1`. dply removes that header from visitors' requests, so your app can trust it:

```js
if (request.headers["x-dply-cron"] !== "1") return new Response("Not found", { status: 404 });
```

- A job has the app's `timeout`, at most 60 seconds, and a failed job isn't retried, since it may not be safe to run twice.
- AWS can't limit both the day of the month and the weekday in one schedule, and doesn't allow steps such as `*/2` in the weekday.
- Up to 20 jobs. AWS's free use covers 14 million calls a month.

### Saved with each release

Memory, timeout, redirects, headers and scheduled jobs are saved with each release, so `dply rollback` brings back the settings that release had. `dply doctor` tells you when to change them, for example when the server runs out of memory.

## Node.js and Go servers

dply tells apps apart by their files:

| The folder has | dply deploys it as |
| --- | --- |
| `package.json` that lists `next` | A Next.js app |
| `go.mod` | A Go server |
| `package.json` with a `start` script, or no site tool | A Node.js server, in JavaScript or TypeScript |
| `package.json` with a site tool such as Vite, Astro or Create React App, and no `start` script | A static site |
| `index.html`, and no `package.json` | A static site of plain files |

**Node.js and TypeScript.** dply runs your `build` script if there is one, then bundles the server and its packages into one file with [esbuild](https://esbuild.github.io). It starts from the file your `start` script runs, such as `node dist/server.js`, or from `main` in package.json. Express, Fastify, Hono, Koa and plain `node:http` all work.

**Go.** dply compiles your program for Lambda's ARM processors, so you need Go installed. If the module has several programs, it picks the one at the top, or the one named like the app (`--name`).

**Your server must listen on the port in the `PORT` environment variable.** Then it runs unchanged. dply starts it inside Lambda and passes each request to it. Folders such as `public`, `static`, `views`, `templates` and `assets` are copied next to it, so files the server reads at run time are still there.

Variables, logs, rollback, domains, previews and `doctor` work the same as for Next.js. CloudFront doesn't cache these apps' answers.

Limits for these apps:

- No WebSockets, and each request has 30 seconds.
- Nothing keeps running between requests, such as timers or background jobs.
- Answers are sent whole, not streamed, and go back base64-encoded, so about 4.5 MB of content fits in Lambda's 6 MB reply.
- Memory and files on disk are lost when Lambda starts a new copy, so keep data in a database.
- Packages with native code, such as `bcrypt`, can't be bundled yet. Most have a JavaScript version, such as `bcryptjs`.

## Static sites

A site of files, with no server: Vite, React, Vue, Astro, Eleventy, Docusaurus and the like, or a folder of plain HTML. `examples/static-site` is one.

dply runs your build, takes the folder it writes, and puts the files in a private S3 bucket that only CloudFront can read. Nothing runs while nobody visits, so an idle site costs only its storage, usually well under a cent a month.

- `/about` serves `about/index.html`, as most site tools expect.
- An app that routes in the browser gets `index.html` for every unknown path. dply turns this on for Vite and Create React App. Set `"spa"` in `dply.json` to choose.
- Otherwise a `404.html`, if the site has one, answers for missing pages.
- Files in `assets`, `_astro` and `static` with a hash in their name, such as `index-Bx81kP2a.js`, are cached for a year. Everything else is checked on each visit, so a deploy shows at once.
- Redirects, headers, custom domains, previews and rollback work as for other apps. Logs, memory, timeout and scheduled jobs don't apply, since there is no server.

## Costs

`dply plan` estimates the monthly bill at four traffic levels, using AWS's current prices for your region. For the example app in `us-east-1` on 14 December 2026:

| Page views a month | With AWS's free monthly use | Without it |
| --- | --- | --- |
| None | Under $0.01 | $0.33 |
| 100,000 | $0.06 | $2.26 |
| 1 million | $0.53 | $19.61 |
| 10 million | $91.45 | $193.08 |

The free use is shared by everything in your AWS account. The numbers assume 0.2 seconds of server time and 100 KB per view, so a heavier app costs more. They leave out your database, image resizing and tax.

## What a site would cost

`dply estimate` measures any live site and shows what serving the same traffic
would cost on AWS. It needs no AWS account and deploys nothing, so you can point
it at a site before you move it.

```sh
dply estimate https://example.com
dply estimate example.com --type server     # a Node.js or Go API
dply estimate https://example.com --region ap-south-1
```

It asks for the page a few times, keeps the fastest answer so the connection's
own cost is left out, weighs every file the page loads, and prices that against
AWS's current published prices for the region.

Two things it can't know, and says so: it counts every file on each view, as a
first visit does, so returning visitors make a real bill lower; and it is not a
comparison with what the site costs today, which only its owner can see.

## Environment variables

```sh
dply env set DATABASE_URL          # asks for the value and hides it
dply env set API_KEY < key.txt     # or reads it from a file
dply env list                      # names only
dply env remove API_KEY
```

Run `dply deploy` after a change. Each deploy uses the exact values that were saved at that moment. Removing a variable is different: it can affect the running app before the next deploy.

Values are encrypted in AWS Parameter Store, which has no extra charge at this size. Two things to know:

- Values are available during the build, and Next.js puts any variable starting with `NEXT_PUBLIC_` into code that visitors can read.
- Next.js packages a local `.env` file with the server. Keep secrets in `dply env` instead.

## Custom domains

```sh
dply domain add shop.example.com     # shows a DNS record that proves you own the domain
dply domain add shop.example.com     # run it again once the record is added
dply domain                          # check whether your domains are working
dply domain remove shop.example.com
```

Connecting a domain takes two records at the company where you manage your DNS:

1. One proves you own the domain, so AWS can make a free certificate. Keep it there, because AWS uses it to renew.
2. One sends visitors to your site. Add it after the command says the domain is connected, so visitors never see a certificate error.

If the name already points somewhere, the command shows the old record next to the new one. It never changes your DNS itself.

A root domain such as `example.com` needs a DNS provider that offers ALIAS, ANAME or flattened CNAME records. If yours doesn't, use `www.example.com`.

Deploys and rollbacks keep your domains. `dply destroy` disconnects them.

## Rollback

```sh
dply rollback                      # the release before the live one
dply releases                      # list saved releases
dply rollback 20261214090503       # a specific release, older or newer
```

Every successful deploy is saved in the app's private bucket, and the newest ten are kept. In testing, the switch took a little over a minute, not counting CloudFront.

- **Variables go back too.** The command names the ones that will change. If you replaced a leaked or expired secret, set it again and deploy instead.
- **Your database does not go back.** Make sure the older code still works with its current structure.

## Deploy from GitHub

You need [GitHub's command-line tool](https://cli.github.com), signed in.

```sh
dply github setup                  # creates the AWS access and writes .github/workflows/dply.yml
dply env set DATABASE_URL --preview   # variables that all previews share
dply github remove                 # stops GitHub from deploying. Your site keeps running
```

Commit the workflow file and push it. From then on:

- A push to your main branch deploys the live site.
- A pull request gets its own preview, with the link in a comment. Closing it removes the preview.

Some things to know:

- **No AWS keys are stored in GitHub.** GitHub signs in for each run with one of two roles. The preview role can't change the live site or read its variables.
- **Anyone who can push to your main branch can deploy.** Protect the branch if you work with others.
- **Pull requests from forks are skipped**, because their code isn't trusted.
- **A closed pull request with merge conflicts keeps its preview**, because GitHub doesn't run workflows for it. Remove it with `dply destroy --pr 12`.
- **The workflow uses one exact version of dply.** Run `dply github setup` again to update it.

## Doctor

```sh
dply doctor                        # checks, and explains each problem
dply doctor --json                 # the same, for scripts and coding agents
```

Doctor checks this computer, the project, your AWS account and the live site. Each problem says what happened, why, and what to do. It exits with an error when it finds a problem, so you can run it in CI.

It looks for:

- A missing AWS sign-in, an old Node.js or no `zip` command
- Next.js that isn't installed, or a version dply hasn't tested
- `.env` files with secrets, which Next.js packages with the server
- Variables starting with `NEXT_PUBLIC_` whose names look secret, since visitors can read them
- Variables the live site uses that were removed, or that changed since the last deploy
- No AWS budget alert in the account
- A live release that wasn't saved for rollback
- Domains that don't show the site, and certificates that aren't valid
- In the last day of logs: requests stopped after 30 seconds, running out of memory, errors, and slow starts

## Logs

```sh
dply logs                          # the last hour
dply logs --since 1d --search "payment failed"
dply logs --follow
```

Logs are kept for 14 days.

## How it works

1. [OpenNext](https://opennext.js.org) turns a Next.js build into Lambda functions and static files. For a Node.js or Go server, dply bundles or compiles it, and a small bridge in the same function starts it and passes requests to it.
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
- For Node.js and Go servers, see [their limits](#nodejs-and-go-servers).
- No streaming responses yet.
- No previews for pull requests from forks.
- A deploy or rollback removes the other build's live files, so a browser tab left open may need a refresh.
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
