# Cloudflare environments

Stand up a whole remote environment from your current dev state — for remote
development, a throwaway test box, or a per-PR CI target. See
`planning/CLOUDFLARE_TARGET.md` for the full design.

## Quick start

```bash
# One-time: durable state lives in Cloudflare R2 (S3-compatible).
envbeam storage setup                 # pick "Cloudflare R2"

# Authenticate wrangler (or export CLOUDFLARE_API_TOKEN).
export CLOUDFLARE_API_TOKEN=…          # Workers Scripts + Containers edit
export CLOUDFLARE_ACCOUNT_ID=…

# Push your current work to a fresh environment.
envbeam push --target cloudflare --env my-feature --ttl 24h
#   → prints the environment URL

envbeam env list                      # age, status, ~cost/mo, stale flag
envbeam env status my-feature
envbeam env delete my-feature --purge-state
```

Config (`.envbeam.yaml`), all optional — sensible defaults apply:

```yaml
environments:
  provider: cloudflare
  cloudflare:
    instanceType: standard-2
    sleepAfter: 10m            # scale an idle instance to zero
  db: ephemeral-r2             # ephemeral container DB hydrated from R2 (default)
  naming: "pr-{pr}"            # deterministic CI names ({pr} | {branch} | {sha})
  default: null               # a bare `push --target cloudflare` targets this
  defaultTtl: 24h             # self-delete window; reset on every deploy
  staleAfter: 7d
  autoReap: false
  maxConcurrent: 10           # safety cap so a runaway CI can't spawn 200 envs
```

## Requirements

- **Workers Paid plan** — Cloudflare Containers require it. Deploying/running
  containers costs real (small) money; that's why the TTL/`env gc` safety net
  exists.
- **R2 bucket** — free tier (10 GB, free egress) is plenty for state.
- A **workers.dev subdomain** on the account (for the env URL).

## Per-PR CI target (U3)

`push --target cloudflare` is idempotent (create-or-update), so re-running for
the same PR updates the same env. `--ttl` is a backstop: even if the teardown
job never fires, the env self-deletes after its deadline.

```yaml
# .github/workflows/pr-env.yml
name: PR environment
on:
  pull_request:
    types: [opened, synchronize, reopened, closed]

jobs:
  deploy:
    if: github.event.action != 'closed'
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      # R2 creds for durable state (from `envbeam storage setup`, or set directly)
      ENVBEAM_R2_ACCOUNT_ID: ${{ secrets.ENVBEAM_R2_ACCOUNT_ID }}
      ENVBEAM_R2_ACCESS_KEY: ${{ secrets.ENVBEAM_R2_ACCESS_KEY }}
      ENVBEAM_R2_SECRET_KEY: ${{ secrets.ENVBEAM_R2_SECRET_KEY }}
      ENVBEAM_R2_BUCKET: ${{ secrets.ENVBEAM_R2_BUCKET }}
    steps:
      - uses: actions/checkout@v4
      - run: npm install -g envbeam
      - id: deploy
        run: |
          # idempotent create-or-update; --ttl is the backstop; --json for the URL.
          URL=$(envbeam push --target cloudflare \
                  --env "pr-${{ github.event.number }}" \
                  --ttl 24h --yes --json | jq -r .url)
          echo "url=$URL" >> "$GITHUB_OUTPUT"
      - run: npm run e2e -- --base-url "${{ steps.deploy.outputs.url }}"

  teardown:
    if: github.event.action == 'closed'
    runs-on: ubuntu-latest
    env:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
      CLOUDFLARE_ACCOUNT_ID: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      ENVBEAM_R2_ACCOUNT_ID: ${{ secrets.ENVBEAM_R2_ACCOUNT_ID }}
      ENVBEAM_R2_ACCESS_KEY: ${{ secrets.ENVBEAM_R2_ACCESS_KEY }}
      ENVBEAM_R2_SECRET_KEY: ${{ secrets.ENVBEAM_R2_SECRET_KEY }}
      ENVBEAM_R2_BUCKET: ${{ secrets.ENVBEAM_R2_BUCKET }}
    steps:
      - uses: actions/checkout@v4
      - run: npm install -g envbeam
      - run: envbeam env delete "pr-${{ github.event.number }}" --purge-state --yes
```

**Safety nets**, so a missed teardown never leaks a paid env forever:

- `--ttl 24h` bakes a deadline into the env's Worker cron, which **self-deletes**
  it even if no job ever runs again.
- `envbeam env gc --older-than 7d --yes` (a scheduled cron/`/loop`) reaps any
  stragglers across the account.
- `environments.maxConcurrent` caps how many envs a project can hold at once.

## Non-interactive contract

Every `env` command and `push --target cloudflare` honors `--yes` (no prompts)
and `--json` (machine output). With `--yes` and no `--env`, no `default`, and no
`naming` template, the command **hard-errors** rather than invent a paid env —
CI must name the env (via `--env` or a `naming` template like `pr-{pr}`).
