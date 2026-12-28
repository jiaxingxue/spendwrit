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

Create five environments. In every one with a reviewer, leave **Prevent
self-review** unticked: agent pushes run under your identity, so with it ticked
you couldn't approve your own gate.

| Environment | Required reviewer | Deployment branches | Secrets |
|---|---|---|---|
| `tier-b` | you | No restriction | none |
| `preview` | none | No restriction | `CLOUDFLARE_API_TOKEN` (the narrow **preview** token, from the preview account), `CLOUDFLARE_ACCOUNT_ID` (the preview account's), `SESSION_HMAC_KEY` (preview value, not production's) |
| `production` | you | Selected branches: `main` only | every secret in build plan section 4 (list below) |
| `keys` | you | Selected branches: `main` only | `CLOUDFLARE_API_TOKEN` (the production token), `CLOUDFLARE_ACCOUNT_ID` |
| `jev-test` | you | Selected branches: `main` only | `JEV_TEST_KEY`: a test key of its own for the outside decision service, never the production `JEV_API_KEY` |
| `live-model-test` | you | No restriction (it also runs on a PR before merge; every run waits for you) | `LIVE_TEST_OPENROUTER_KEY`: a separate OpenRouter key with a small credit limit, never the production key |

- **`tier-a` (no action needed):** `tier-b-approval` uses an environment named
  `tier-a` for Tier A PRs so the job passes at once. GitHub creates it
  automatically the first time it is used. Leave it with no rules and no secrets.
- **`production` secrets:** `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`,
  `SESSION_HMAC_KEY`, `LLM_DEFAULT_KEY`, `LLM_DEFAULT_BASE_URL` (a secret or an environment
  variable, either works), and from Batch C: `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, `STRIPE_SIM_ACQUIRER_KEY`, `SLACK_BOT_TOKEN`,
  `SLACK_SIGNING_SECRET`, `QBO_CLIENT_ID`, `QBO_CLIENT_SECRET`, `QBO_TOKEN_KEY` (32 random bytes in base64url;
  encrypts the stored QuickBooks refresh token), `JEV_API_KEY`.
  The production deploy pushes each one into its Worker or Pages project only
  when it is set, so missing Batch C secrets don't break a deploy. Two are exceptions.
  `JEV_API_KEY`: see the next item.
  `SIM_NETWORK_WEBHOOK_SECRET` (a random value of at least 32 characters; goes to
  `spendwrit-authority` and `spendwrit-sim-acquirer`) is required while production
  runs the Simulated card network. The deploy refuses to start without it, or if it
  is the public preview value or equals `STRIPE_WEBHOOK_SECRET`. Set it without
  printing it, by piping a random value straight in (bash):
  `openssl rand -hex 32 | gh secret set SIM_NETWORK_WEBHOOK_SECRET --env production --repo jiaxingxue/spendwrit`.
  The deploy pushes it into both Workers; don't run `wrangler secret put` for it.
- **`JEV_API_KEY`** goes into `production` only after the live tests pass (Actions > Jev live
  test > Run workflow, from `main`). `JEV_TEST_KEY` is only for those tests. While production has
  the outside decision check on (`JEV_MODE = "live"`), the deploy refuses to start without
  `JEV_API_KEY`, and stores it before it deploys the Worker that uses it. No preview gets it. To
  switch the check off: `services/authority/README.md`, "Switching the outside check off".
- **Where the LLM site key goes:** `LLM_DEFAULT_KEY` and `LLM_DEFAULT_BASE_URL`
  go only into the **`spendwrit-buyer` Pages project, production environment**
  (`runtimeSecrets` of the buyer page in `.github/deploy/targets.json`), because
  the buyer site's `/llm/default` Pages Function (`sites/buyer/functions/llm/`)
  reads them; no Worker reads them, so the authority Worker no longer gets them.
  The deploy job creates any missing Pages project, then runs
  `wrangler pages secret put <NAME> --project-name spendwrit-buyer --env production`
  with the value on stdin (never in argv or the log), then deploys the site, so
  the new value reaches that same deploy. Pages accepts only the names in
  `PAGES_SECRET_ALLOWLIST` (`.github/scripts/lib/targets.mjs`); integration keys
  never go into a Pages project. `LLM_DEFAULT_MODEL` is not a secret: it goes
  in `sites/buyer/wrangler.toml` `[vars]` (PR 27). Don't also put `LLM_DEFAULT_BASE_URL`
  in `[vars]`. **Previews get no LLM key:** no preview Pages project or preview
  Worker ever receives an `LLM_*` secret (`deploy.mjs` and the targets.json
  check refuse it), so `/llm/default` on a preview fails closed with no
  upstream call (PR 27). One-time cleanup (optional): copies pushed into the authority Worker by
  earlier deploys stay there until you delete them, from any directory:
  `npx wrangler secret delete LLM_DEFAULT_KEY --name spendwrit-authority` and
  `npx wrangler secret delete LLM_DEFAULT_BASE_URL --name spendwrit-authority`
  (with the production account logged in).
- **`/llm/default` model and budget counter:** `LLM_DEFAULT_MODEL` is not a secret; it is
  set in one place, `sites/buyer/wrangler.toml` `[vars]` (today `anthropic/claude-haiku-5.5`,
  production only; `[env.preview.vars]` leaves it empty). No workflow reads a GitHub variable
  for it. The site key itself (`LLM_DEFAULT_KEY`, `LLM_DEFAULT_BASE_URL`) reaches the buyer
  Pages project as the item above describes (#39). **When you change the model,** recheck the per-call numbers in the
  same `[vars]` (`LLM_MAX_TOKENS`, `LLM_CALL_RESERVE_MICROS`, `LLM_PRICE_*`) against its prices.
  **Budget counter:** the `LlmBudget` Durable Object runs in its own Worker,
  `spendwrit-llm-budget` (`services/llm-budget`, no secrets, no URL), which the buyer
  binds as `LLM_BUDGET` (`script_name`); its `[vars]` hold the $25 total, the $10
  judging-week reserve, the date the reserve opens (`LLM_RESERVE_OPENS_AT`, Sun 10 Jan
  2027 00:00 PST) and the per-visitor limits (200 calls and $1 of settled spend per
  visitor per UTC day), and 60 calls a minute for all visitors together. The OpenRouter key's own $25 limit is the
  hard backstop behind it. Previews bind `spendwrit-llm-budget-preview`, whose budget is $0.
- **Stripe sandbox Issuing balance (automatic):** you don't need to top it
  up by hand. On every production deploy, after the Workers and sites are
  deployed (so only once you have approved the `production` environment), the
  deploy job's last step runs `.github/scripts/stripe-sandbox-fund.mjs`. It
  refuses to run unless `STRIPE_SECRET_KEY` starts with `sk_test_`, skips when
  that secret isn't set, and adds at most $1,000 of test funds per deploy. It
  reads `GET /v1/balance` and handles two setups:
  - **v1 Issuing balance** (`issuing.available`, USD): if below $500, one call
    to the test-only `POST /v1/test_helpers/issuing/fund_balance` brings it
    back to $1,000.
  - **v2 financial account** ("Issuing for your business": no
    `issuing.available`): it lists the financial accounts and needs exactly
    one USD one (Stripe-Version `2026-12-16.preview`). Before any credit it
    reads that account's `status` and `status_details`: if the status is not
    `open` (Stripe documents `open`, `pending`, `closed`) or any
    `status_details` entry is set, it makes no further request. If available
    plus inbound pending is below $500 it finds the account's USD financial
    address: uses an `active` one, waits briefly (3 re-reads, 2 s apart) for a
    `pending` one, or creates one when there is none (`failed` and `archived`
    ones don't count). If Stripe refuses the create, or the address is
    `failed` or still `pending`, it makes no credit. Otherwise it makes one
    test-helper credit (`ach`) to bring the account back to about $1,000.

  Every outcome is one line in the job summary, made only of amounts, HTTP
  statuses and Stripe's enum-like codes (never the key, Stripe's free-text
  messages or any link). When Stripe reports that the account can't take money
  the line reads `NOT FUNDED: Stripe reports ...`, for example
  `financial account not open: pending`, `financial account restricted:
  financial_account_capability_restricted (...)` (the create or credit was
  refused with one of the documented restriction codes:
  `financial_account_capability_not_enabled`,
  `financial_account_capability_restricted`,
  `financial_account_feature_restricted`,
  `financial_account_not_in_open_status`, `storer_capability_missing`,
  `storer_capability_not_active`), `financial address pending`, or `Stripe
  refused to credit $... by test helper: HTTP 400 (...)` for any other 4xx.
  Other errors read `FAILED: ...`. Either way the step exits 1 so the run
  shows it, but the step is continue-on-error: it never stops or undoes the
  app deploy, smoke or tag, and a refused credit is never retried within the
  run. A sandbox USD financial account that the Dashboard shows greyed out at
  $0.00 asking for more information is expected to give a `NOT FUNDED` line;
  ask Chris before changing anything in Stripe, and don't complete live-account
  onboarding for this. To top up by hand otherwise, use the Stripe Dashboard
  (sandbox) > Balances > Issuing balance > Add to balance, or for a financial
  account, Balances > Add funds > Manually transfer from your bank account >
  Sandbox shortcut. Floor and target are constants in the script.
- **Preview account (decided 22 Dec: a separate Cloudflare account).** PR
  previews deploy into their own Cloudflare account, never the production
  one. It holds only the preview Pages projects (`previewProject` in
  `.github/deploy/targets.json`: `spendwrit-pv-buyer`, `spendwrit-pv-supplier-a`,
  `-b`, `-c`, `spendwrit-pv-verifier`; pages.dev names are global, so they
  can't reuse the production names), the `<name>-preview` Workers and the
  preview D1 database. Each PR is served at
  `https://pr-<N>.<previewProject>.pages.dev`. The preview deploy creates
  missing preview Pages projects itself. In that account, create the preview
  D1 database and pin its `database_name` and `database_id` as `previewD1` in
  targets.json and in `services/authority/wrangler.toml` `[env.preview]`.
- **Preview token scope:** created in the preview account, scoped to **that
  account only**: Account > Cloudflare Pages: Edit, Workers Scripts: Edit
  (preview Workers are named `<name>-preview`; also covers
  `wrangler secret put`), and D1: Edit (the preview deploy applies
  migrations to the preview database). The `preview` environment's
  `CLOUDFLARE_ACCOUNT_ID` is the preview account's ID. A PR that edits a
  workflow can reach this token before you see it, so keep it narrow and
  replaceable.
- **Preview secrets:** the preview deploy pushes only the names in a worker's
  `previewSecrets` (targets.json) into `<name>-preview`, and `deploy.mjs`
  refuses any name outside its allowlist (today only `SESSION_HMAC_KEY`) and
  any `LLM_*` name outright. Pages previews get no secrets at all. Use
  a different value from production's.
- **What the preview token can reach.** The preview job runs the PR's OWN
  copy of `preview.yml` and of the scripts under `.github/scripts/`, with the
  preview token and `SESSION_HMAC_KEY` in its environment. Our scripts refuse
  any Pages branch but `pr-<N>`, only deploy `<name>-preview` Workers and
  only migrate the pinned preview database, but a same-repo PR can change
  those scripts and the workflow, so none of that is a boundary against the
  PR. Cloudflare can't scope these permissions to one project, Worker or
  database, so the boundary is the account: the preview token holds no
  permission on the production account (production sites, Workers, their
  secrets and the production D1). **Remaining exposure:** a same-repo PR can
  do anything those three permissions allow **inside the preview account**:
  replace or delete other PRs' previews, deploy any Worker there, read or
  change the preview D1 (synthetic data only), and read the preview
  `SESSION_HMAC_KEY`. If the token leaks, roll it in the preview account and
  re-set the `preview` secret; nothing in production needs checking.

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
- **Dependency graph**: on. The `dependency-review` check gets HTTP 403 until it is, so it stays red on every PR.
- **Dependabot alerts**: on. Leave **Dependabot security updates** off; version
  updates come from `.github/dependabot.yml` (GitHub Actions only).
- **CodeQL: do NOT turn on "default setup".** The `codeql` check is the
  advanced workflow `.github/workflows/codeql.yml` (DECISIONS.md D6). GitHub
  rejects advanced uploads while default setup is on, which would break the check.

## 7. Label and issue

- Create the label `tier-b` (the command is below). Adding it to any PR makes
  `tier-b-approval` wait for you and lets `size-check` pass a PR over 1,500 lines
  (DECISIONS.md D7, D31). Labels can only make a PR stricter.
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
  does nothing and doesn't ask for approval. After that, see "Deploying to
  production" below.
- **Generate keys** must run after the first production deploy (the Workers
  must exist). It pushes a branch `keys/jwks-<run id>`; the coordinator opens
  the PR, which is Tier B, and its checks run then (see "Keys").

## Deploying to production

Merging to `main` doesn't deploy. **Deploy production** is started by hand, once
per batch of merges:

1. Actions > **Deploy production** > **Run workflow**, with the branch set to
   `main`. The coordinator may start it too. From any other branch the run
   skips every job, and the `production` environment refuses that branch as well.
2. Approve that one run when it asks for `production`. It deploys `main` as it
   was when the run started, so merges made after that wait for the next run.
   Only one run goes at a time: cancel or reject an older one that is still
   waiting for approval, or the new one queues behind it.

After a failure, start a new run once the fix or revert is on `main`. A re-run of
the old one deploys the old commit again.

## Why builds have no secrets (and what counts as Tier B)

Site build scripts, bundler configs, dependency install scripts and the
dependency tree itself can all be changed by a Tier A PR that merges without
you seeing it. So nothing like that ever runs in a job that holds a secret:

- **Builds run in a separate job with no secrets.** `deploy-production.yml`
  and `preview.yml` each have a `build` job (no environment, no secrets) that
  runs `npm ci` and each site's `build` script, then passes the output to the
  deploy job as an artifact. `deploy.mjs build` refuses to start if any
  `CLOUDFLARE_*` variable is set and strips secret-looking variables from
  each build's environment as a second guard.
- **Secret-holding jobs install with `npm ci --ignore-scripts`** (production
  `deploy`, `preview-deploy`, Generate keys `generate`). The only code they run
  is our scripts in `.github/` (Tier B) and wrangler, pinned in
  `package-lock.json`. Worker bundling is done by wrangler/esbuild without
  running project code; a `[build]` command in a wrangler config would run,
  but wrangler configs are protected paths.
- **What a Tier A PR can't do to the installed code** (`tier-b-approval`
  decides these from the files as JSON data, comparing each file with its own
  version on `main`, never running anything):
  - a package.json change to `scripts`, `workspaces`, `overrides`,
    `resolutions`, `pnpm`, `dependenciesMeta` or `bin` is Tier B;
  - a dependency name new to that package.json is Tier B (a brand-new
    package.json counts as adding all its names; depending on a workspace
    package that is on `main` doesn't count);
  - a lockfile that adds an installed package, or changes the `resolved` host
    or the `integrity` of an existing one, is Tier B (so version bumps are
    Tier B); removing packages is Tier A;
  - a migration is Tier A only if it is a new file that creates tables or
    indexes, adds columns or fills a table it creates itself; anything else in
    `services/*/migrations/` is Tier B (DECISIONS.md D31);
  - a package.json or lockfile the PR doesn't delete but that can't be read
    (for example a fork commit) is Tier B.
- **Remaining exposure, accepted:** the preview workflow runs the PR's own
  copy of `preview.yml`, so a PR can reach the preview token; that token only
  reaches the separate preview account (see "Preview token scope" above).

## Keys (Generate keys workflow)

| Worker | Secret | Algorithm | Public key published at |
|---|---|---|---|
| `spendwrit-authority` | `MANDATE_SIGNING_JWK` | ES256 | `sites/buyer/public/.well-known/jwks.json` |
| `spendwrit-authority` | `RECEIPT_SIGNING_JWK` | ES256 | `sites/buyer/public/.well-known/jwks.json` |
| `spendwrit-authority` | `APPROVAL_SIGNING_JWK` | ES256 | `sites/buyer/public/.well-known/jwks.json` |
| `spendwrit-authority` | `WEB_BOT_AUTH_SIGNING_JWK` | Ed25519 (RFC 9421, Web Bot Auth) | `sites/buyer/public/.well-known/http-message-signatures-directory` |
| `spendwrit-supplier-kit-a` / `-b` / `-c` | `QUOTE_SIGNING_JWK` | ES256 | each supplier site's `public/.well-known/jwks.json` |

Mandates, receipts and approvals use separate keys (separate `kid`s, one buyer
JWKS), so a receipt key can never mint a mandate or sign an approval. The verifier signs nothing and has no
key. Each secret holds a private JWK (with `kid`); ES256 `kid`s look like
`buyer-mandate-20261219-ab12cd34`; the Ed25519 `kid` is its RFC 7638 thumbprint,
as Web Bot Auth expects.

The generate job asserts every public JWK has no private member (`d` etc.)
before the private half is stored. Each key is handled on its own: if one
`wrangler secret put` fails, the others go on, and `public-keys.json` is
always written (even after an error) so every key that reached a Worker gets
its public JWK published. The run then fails after publish-jwks, telling you
what to re-run.

**The keys PR and CI.** publish-jwks pushes `keys/jwks-<run id>` with
`GITHUB_TOKEN`, which starts no workflow. That's fine: the required checks run
when the coordinator opens the PR, because that `pull_request` event comes from
the coordinator's identity, not `GITHUB_TOKEN`. If checks are ever missing on
it, close and reopen the PR.

### Rotating a key

One run can't publish the new public key before the Worker starts signing
with the new private key (the private key is put first, and the public half
only reaches the site when the keys PR merges and deploys). So:

1. Run **Generate keys** with `rotate` ticked. The Workers now sign with the
   new keys.
2. The coordinator opens the PR from `keys/jwks-<run id>`; you merge it
   (Tier B). Start **Deploy production** from `main` and approve it.
3. From that deploy on, signatures from the new keys verify. Between step 1
   and step 3, new signatures don't verify, so rotate when no demo is running.

Old public keys are never removed from the JWKS, so mandates and receipts
signed earlier keep verifying. `kid` overlap: each ES256 `kid` is
`<purpose>-<yyyymmdd>-<8 chars of the key's thumbprint>` and each Ed25519
`kid` is the full thumbprint, so a new key never reuses an old `kid`; the JWKS
merge skips a key whose `kid` is already present, so a `kid` collision could
never replace a published key. Verifiers must select by `kid`, not take the
first key.

## Terminal alternative (one command per line)

Each `gh secret set` prompts for the value, except `SIM_NETWORK_WEBHOOK_SECRET` and
`QBO_TOKEN_KEY`, which are generated and piped straight in so they are never printed or pasted. Run
from any directory.

```
gh label create tier-b --repo jiaxingxue/spendwrit --color B60205 --description "Force Chris's review (tier-b-approval) and allow >1500 lines"
gh secret set CLOUDFLARE_API_TOKEN --env preview --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env preview --repo jiaxingxue/spendwrit
gh secret set SESSION_HMAC_KEY --env preview --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_API_TOKEN --env keys --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env keys --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_API_TOKEN --env production --repo jiaxingxue/spendwrit
gh secret set CLOUDFLARE_ACCOUNT_ID --env production --repo jiaxingxue/spendwrit
gh secret set SESSION_HMAC_KEY --env production --repo jiaxingxue/spendwrit
gh secret set LLM_DEFAULT_KEY --env production --repo jiaxingxue/spendwrit
gh secret set LLM_DEFAULT_BASE_URL --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_SECRET_KEY --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_WEBHOOK_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set STRIPE_SIM_ACQUIRER_KEY --env production --repo jiaxingxue/spendwrit
openssl rand -hex 32 | gh secret set SIM_NETWORK_WEBHOOK_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set SLACK_BOT_TOKEN --env production --repo jiaxingxue/spendwrit
gh secret set SLACK_SIGNING_SECRET --env production --repo jiaxingxue/spendwrit
gh secret set QBO_CLIENT_ID --env production --repo jiaxingxue/spendwrit
gh secret set QBO_CLIENT_SECRET --env production --repo jiaxingxue/spendwrit
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' | gh secret set QBO_TOKEN_KEY --env production --repo jiaxingxue/spendwrit
gh secret set JEV_TEST_KEY --env jev-test --repo jiaxingxue/spendwrit
gh secret set JEV_API_KEY --env production --repo jiaxingxue/spendwrit
```

The environments themselves (reviewers, branch rules) and the ruleset are
easiest in the web UI as above.

## Conventions the workflows rely on (for builders)

- Deploy mapping: `.github/deploy/targets.json` (Tier C to change). A target
  deploys only when its directory exists.
- Pages sites deploy from inside `sites/<origin>` (so `functions/` and the
  site's `wrangler.toml` apply), output dir `public` unless targets.json says
  otherwise; a `build` script in the site's package.json runs first, in a job
  with no secrets (its output, including `.well-known/`, is passed on as an
  artifact). Deploy jobs install with `--ignore-scripts`, so nothing a deploy
  needs may depend on an install script.
- Workers: `name` in each wrangler config must match targets.json
  (`spendwrit-nonce-ledger`, `spendwrit-authority`, `spendwrit-sim-acquirer`, `spendwrit-supplier-kit-a/b/c`
  from `services/supplier-kit/wrangler.{a,b,c}.toml`). A worker gets a PR
  preview (deployed as `<name>-preview`, mocks only) only if its config has an
  `[env.preview]` section that declares its own bindings: every binding kind
  the top level has (D1, KV, R2, Durable Objects, queues, ...) must be
  declared again under `[env.preview]` with different identities (D1
  `database_name`/`database_id`, KV `id`, R2 bucket, ...), no Durable Object
  `script_name` and no service binding may name a production Worker, and no
  route may equal a production route. Otherwise the preview is refused (the
  summary says why) and the worker is not deployed. If production pins a D1
  `database_id`, each preview D1 must pin its own. Each `[[d1_databases]]` with
  a `migrations_dir` gets `wrangler d1 migrations apply <database_name>
  --remote` (previews add `--env preview`) right before its worker deploys,
  so a migration must be safe to run before the new code is live. The buyer site's
  `wrangler.toml` binds `AUTHORITY` to `spendwrit-authority` (top level, production)
  and to `spendwrit-authority-preview` (`[[env.preview.services]]`), and `LLM_BUDGET`
  to the `LlmBudget` Durable Object of `spendwrit-llm-budget` (top level) and of
  `spendwrit-llm-budget-preview` (`[[env.preview.durable_objects.bindings]]`). deploy.mjs
  checks every Pages site's service bindings and Durable Object `script_name`s (each
  kind on its own; a Durable Object binding without `script_name` is refused, since
  Pages can't host the class) before anything deploys: production
  may bind only Workers in targets.json and never a `-preview` name; previews may
  bind only `<production Worker>-preview` Workers that the same preview deploys
  (a top-level binding with no `[env.preview]` override is refused, since Pages
  would apply it to previews). Workers deploy before Pages in both modes.
- `size-check` counts every changed line except fixtures and
  `package-lock.json` files (`docs/handoff/` counts); a binary file counts as
  1 line and is listed in the summary. If `main` has no
  `.github/protected-paths.txt`, every PR is Tier B (a PR's own copy is never
  used).
- Consent UI lives in `sites/<origin>/src/consent/` and site-action dispatch
  and write confirmation in `sites/<origin>/src/actions/` (both protected).
- `packages/mandates` must have a `test:must-reject` script; it reads the
  fixtures from `MUST_REJECT_DIR` (`packages/contracts/fixtures/must-reject`).
- The eval gate is an `eval:gate` script in the root or `eval/` package.json.
- Test signing keys are generated at test time, never committed (the
  secret-scan check fails on private JWKs and PEM private keys).
