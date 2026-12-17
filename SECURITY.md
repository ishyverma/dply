# Security

dply deploys into your own AWS account and handles your app's secrets, so security problems matter more than most bugs.

## Reporting a problem

Please don't open a public issue. Report it privately through GitHub instead: open the **Security** tab of this repository and choose **Report a vulnerability**.

Include what you found, how to reproduce it, and what an attacker could do with it. You'll get a reply within a week.

## What counts

For example:

- A way to read an app's environment variables, or dply's state, without the AWS access dply expects
- A way to reach the server's Lambda URL without going through CloudFront
- A role that can do more than the README's security section says
- A way for a pull request, especially one from a fork, to reach production or its secrets through the GitHub Action
- A crafted GitHub link, `dply.json` or project file that makes dply run commands or write files it shouldn't

Problems in your own app's code, and in AWS itself, are out of scope.

## Supported versions

dply is an early prototype. Only the latest commit on `main` gets fixes.
