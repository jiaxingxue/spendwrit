# Repository setup: Chris's Batch B steps (Sat 19 Dec)

These are the build plan's section 4 Batch B and section 5 settings, plus what
the workflows in this PR expect. About 30 minutes in the GitHub web UI. Do the
steps in order: the ruleset (step 5) comes after this PR merges, because
`tier-b-approval` only exists once it is on `main`.

## 1. Merge this PR (Tier C)

Review and squash-merge the setup PR yourself. While it is open, its
`tier-b-approval` check doesn't run (that workflow runs from `main`, which
doesn't have it yet). That's expected.

## 2. Settings > General

- Tick **Allow auto-merge**.
- Tick **Automatically delete head branches**.
- Pull requests: allow **squash merging** only (untick merge commits and rebase merging).

## 3. Settings > Actions > General

- Workflow permissions: **Read repository contents and packages permissions**.
- Untick **Allow GitHub Actions to create and approve pull requests**.
- Fork pull request workflows: **Require approval for first-time contributors**.

## 4. Settings > Environments

Create four environments. In every one with a reviewer, leave **Prevent
self-review** unticked: agent pushes run under your identity, so with it ticked
you couldn't approve your own gate.

| Environment | Required reviewer | Deployment branches | Secrets |
|---|---|---|---|
| `tier-b` | you | No restriction | none |
| `preview` | none | No restriction | `CLOUDFLARE_API_TOKEN` (the narrow **preview** token), `CLOUDFLARE_ACCOUNT_ID` |
| `production` | you | Selected branches: `main` only | every secret in build plan section 4 (list below) |
| `keys` | you | Selected branches: `main` only | `CLOUDFLARE_API_TOKEN` (the production token), `CLOUDFLARE_ACCOUNT_ID` |

- **`tier-a` (no action needed):** `tier-b-approval` uses an environment named
  `tier-a` for Tier A PRs so the job passes at once. GitHub creates it
  automatically the first time it is used. Leave it with no rules and no secrets.
- **`production` secrets:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `LLM_DEFAULT_KEY`, `LLM_DEFAULT_BASE_URL` (a secret or an environment
  variable, either works), and from Batch C: `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, `STRIPE_SIM_ACQUIRER_KEY`, `SLACK_BOT_TOKEN`,
  `SLACK_SIGNING_SECRET`, `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `JEV_API_KEY`.
  The production deploy pushes each one into its Worker only when it is set, so
  missing Batch C secrets don't break a deploy.
- **Preview token scope:** Account > Cloudflare Pages: Edit, and Workers
  Scripts: Edit (preview Workers are named `<name>-preview`). A PR that edits a
  workflow can reach this token before you see it, so keep it narrow and
  replaceable.

## 5. Settings > Rules > Rulesets > New branch ruleset `main`

- Enforcement: **Active**. Target: **Include default branch**.
- Tick **Restrict deletions** and **Block force pushes**.
- Tick **Require linear history**.
- Tick **Require a pull request before merging**: required approvals **0**
  (agents act as you); tick **Dismiss stale pull request approvals when new
  commits are pushed**; tick **Require conversation resolution before merging**.
- Tick **Require status checks to pass**, tick **Require branches to be up to
  date before merging**, and add these 13 checks (source: GitHub Actions). Type
  each name exactly:
  `lint`, `typecheck`, `unit`, `contracts`, `mandate-must-reject`,
  `conformance`, `e2e-preview`, `eval-gate`, `secret-scan`,
  `dependency-review`, `codeql`, `size-check`, `tier-b-approval`.
- Bypass list: only you (for emergencies).

## 6. Settings > Code security

- **Secret scanning**: on, with **Push protection** on.
- **Dependabot alerts**: on. Leave **Dependabot security updates** off; version
  updates come from `.github/dependabot.yml` (GitHub Actions only).
- **CodeQL: do NOT turn on "default setup".** The `codeql` check is the
  advanced workflow `.github/workflows/codeql.yml` (DECISIONS.md D6). GitHub
  rejects advanced uploads while default setup is on, which would break the check.

## 7. Label and issue

- Create the label `tier-b` (the command is below). Adding it to any PR makes
  `tier-b-approval` wait for you and lets `size-check` pass a PR over 400 lines
  (DECISIONS.md D7). Labels can only make a PR stricter.
- **Pin the "Needs Chris" issue** (open it > Pin issue, in the right sidebar).
  The coordinator creates it but can't pin it (no REST endpoint).

## 8. Identity check (build plan step 11)

Look at who GitHub names as the author of the first agent PR and note it in
"Needs Chris". If it is the Claude app rather than you, edit the `main` ruleset
and also tick **Require review from Code Owners** (`.github/CODEOWNERS` gives
you every protected path). That is a second, independent lock.

## What fails until a step is done

- `e2e-preview` fails on every PR once any `sites/<origin>` exists, until the
  `preview` environment has `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
  PRs from forks and from Dependabot get no preview (no secrets), so they fail
  `e2e-preview` once sites exist; merge those yourself if needed.
- Until something exists under `sites/` or `services/`, the production deploy
  does nothing and doesn't ask for approval. After that, every push to `main`
  waits for you to approve `production`.
- **Generate keys** must run after the first production deploy (the Workers
  must exist). It pushes a branch `keys/jwks-<run id>`; the coordinator opens
  the PR, which is Tier B.

## Keys (Generate keys workflow)

| Worker | Secret | Algorithm | Public key published at |
|---|---|---|---|
| `spendwrit-authority` | `MANDATE_SIGNING_JWK` | ES256 | `sites/buyer/public/.well-known/jwks.json` |
| `spendwrit-authority` | `RECEIPT_SIGNING_JWK` | ES256 | `sites/buyer/public/.well-known/jwks.json` |
| `spendwrit-authority` | `WEB_BOT_AUTH_SIGNING_JWK` | Ed25519 (RFC 9421, Web Bot Auth) | `sites/buyer/public/.well-known/http-message-signatures-directory` |
| `spendwrit-supplier-kit-a` / `-b` / `-c` | `QUOTE_SIGNING_JWK` | ES256 | each supplier site's `public/.well-known/jwks.json` |

Mandates and receipts use separate keys (separate `kid`s, one buyer JWKS), so
a receipt key can never mint a mandate. The verifier signs nothing and has no
key. Each secret holds a private JWK (with `kid`); ES256 `kid`s look like
`buyer-mandate-20261219-ab12cd34`; the Ed25519 `kid` is its RFC 7638 thumbprint,
as Web Bot Auth expects. Rotation (`rotate` ticked) replaces the private key and
keeps the old public key in the file.

## Terminal alternative (one command per line)

Each `gh secret set` prompts for the value. Run from any directory.

```
gh label create tier-b --repo jiaxingxue/spendwrit --color B60205 --description "Force Chris's review (tier-b-approval) and allow >400 lines"
gh secret set CLOUDFLARE_API_TOKEN --env preview --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env preview --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_API_TOKEN --env keys --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env keys --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_API_TOKEN --env production --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env production --repo jiaxingxue/spendwrit
gh secret set LLM_DEFAULT_KEY --env production --repo jiaxingxue/spendwrit
gh secret set LLM_DEFAULT_BASE_URL --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_SECRET_KEY --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_WEBHOOK_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_SIM_ACQUIRER_KEY --env production --repo jiaxingxue/spendwrit
gh secret set SLACK_BOT_TOKEN --env production --repo jiaxingxue/spendwrit
gh secret set SLACK_SIGNING_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set QBO_CLIENT_ID --env production --repo jiaxingxue/spendwrit
gh secret set QBO_CLIENT_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set JEV_API_KEY --env production --repo jiaxingxue/spendwrit
```

The environments themselves (reviewers, branch rules) and the ruleset are
easiest in the web UI as above.

## Conventions the workflows rely on (for builders)

- Deploy mapping: `.github/deploy/targets.json` (Tier C to change). A target
  deploys only when its directory exists.
- Pages sites deploy from inside `sites/<origin>` (so `functions/` and the
  site's `wrangler.toml` apply), output dir `public` unless targets.json says
  otherwise; a `build` script in the site's package.json runs first.
- Workers: `name` in each wrangler config must match targets.json
  (`spendwrit-authority`, `spendwrit-sim-acquirer`, `spendwrit-supplier-kit-a/b/c`
  from `services/supplier-kit/wrangler.{a,b,c}.toml`). A worker gets a PR
  preview only if its config has an `[env.preview]` section (deployed as
  `<name>-preview`, mocks only); the buyer site's `[env.preview]` service
  binding should point `AUTHORITY` at `spendwrit-authority-preview`.
- Consent UI lives in `sites/<origin>/src/consent/` and site-action dispatch
  and write confirmation in `sites/<origin>/src/actions/` (both protected).
- `packages/mandates` must have a `test:must-reject` script; it reads the
  fixtures from `MUST_REJECT_DIR` (`packages/contracts/fixtures/must-reject`).
- The eval gate is an `eval:gate` script in the root or `eval/` package.json.
- Test signing keys are generated at test time, never committed (the
  secret-scan check fails on private JWKs and PEM private keys).
