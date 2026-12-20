# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.29.0] - 2026-07-13

"Push to Cloudflare, get a whole environment" (`planning/CLOUDFLARE_TARGET.md`) — a new first-class **Environment** concept: a named, remote, disposable instance of your workspace, provisioned on Cloudflare from your current dev state, with a full create→update→delete lifecycle and cost governance. Delivered across the plan's five phases (P1–P5). *Implementation + unit tests complete; a live Cloudflare test environment validates the deploy path (needs R2 keys + a Workers-Paid API token).*

### Added
- **CI/PR target hardening (P5).** Deterministic environment naming from an `environments.naming` template (`pr-{pr}` | `{branch}` | `{sha}`), expanded from git + CI env (GitHub Actions `GITHUB_REF`/`GITHUB_HEAD_REF`/`GITHUB_SHA`, with generic/Jenkins fallbacks) so a PR re-run idempotently targets the same env. `--json`/`--yes` are honored across every `env` command and `push --target cloudflare`; with `--yes` and no name, no default, and no naming template, the command hard-errors rather than invent a paid env. A GitHub Actions recipe (deploy-on-open, teardown-on-close, TTL + `env gc` + `maxConcurrent` safety nets) ships in `docs/cloudflare-environments.md`.
- **Cost governance & stale-env notifications (P4).** Every `env list`/`env status` shows an **approximate cost** (instance-type × running time, labeled approximate per O7) and a stale flag; `env list --stale` filters to environments past their TTL deadline. New `envbeam env gc [--older-than 7d] [--idle 48h] [--yes]` bulk-prunes stale/idle envs (non-interactive for CI/cron; purges R2 state). `envbeam doctor` grows an **Environments** section that warns when stale envs are still billing. The generated Worker gets a **cron-triggered `scheduled()` handler** (hourly) that records a liveness heartbeat in R2 and **self-deletes the env once its TTL deadline passes** — the remote safety net that works even if the CLI never runs again (the deadline is baked into the Worker as `ENVBEAM_DELETE_AFTER`, reset on every deploy). Config knobs (`defaultTtl`, `staleAfter`, `autoReap`, `maxConcurrent`) shipped with the schema in P3.
- **Environment lifecycle — `env` command group + `push --target cloudflare` (P3).** The headline capability: stand up a whole remote environment from your current dev state. New `environments` config section and a new **environment registry** (a sibling of the project registry, sharing a newly-extracted compare-and-swap `S3JsonStore` primitive that also works on R2). Commands:
  - `envbeam push --target cloudflare [--env NAME] [--ttl DURATION]` — create-or-update an env (the idempotent headline verb; name resolves via `--env` → project default → prompt).
  - `envbeam env create [NAME]` / `env update NAME` — explicit new / redeploy.
  - `envbeam env list [--stale] [--all] [--json]`, `env status NAME [--json]`, `env delete NAME [--purge-state] [--yes]`.
  - Provisioning engine (§10): capture DB snapshot into the env's R2 prefix (encrypted + hashed, reusing the sync primitives) → generate a `wrangler.jsonc` (single app+DB container, R2 `STATE` binding) + Worker/Dockerfile scaffolds → inject secrets as Cloudflare Worker secrets (never in the image) → `wrangler deploy` → register with a TTL/`deleteAfter` self-delete deadline (reset on every deploy) → report URL. `maxConcurrent` safety cap; `--json`/`--yes` non-interactive throughout. Teardown deletes the Worker, optionally purges R2 state, and deregisters.
- **`cloudflare` container provider (P2).** `container.mode: cloudflare` deploys a Worker + its bound container(s) by shelling out to `wrangler` — the analog of the compose provider driving `docker compose`. `up` = `wrangler deploy`, `down` = `wrangler delete --force`, `status` = `wrangler deployments list`; the deployed `*.workers.dev` URL is parsed from the deploy output. Auto-detected from a `wrangler.toml`/`.jsonc` that declares `[[containers]]` (a plain Worker is not treated as a container target). Auth is via `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` (or `wrangler login`), checked in `requiredTools`; `wrangler` is auto-installed like the other CLIs. The Docker daemon self-heal on `resume` is skipped for this mode (no local Docker). Because the container disk is ephemeral on Cloudflare, durable state lives in R2 and is hydrated on boot — the P3 orchestrator composes app + DB and runs the in-container `resume`.
- **`r2` sync target (P1).** `database.sync.target: r2` stores encrypted snapshots + registry state in Cloudflare R2. R2 is S3-compatible, so this reuses the entire S3 client/Doppler/`storage setup` machinery — the endpoint is derived from a Cloudflare account id (`sync.accountId` or `ENVBEAM_R2_ACCOUNT_ID`, or an explicit `ENVBEAM_R2_ENDPOINT`), region is forced to `auto`, and credentials come from `ENVBEAM_R2_ACCESS_KEY`/`ENVBEAM_R2_SECRET_KEY` (falling back to the generic `ENVBEAM_S3_*` that `envbeam storage setup` already writes when you pick "Cloudflare R2"). At-rest encryption + integrity hashing are inherited unchanged. Both `push`/`pull` (DB snapshots) and `claude-native` (session sync) auto-load R2 credentials from Doppler when unset, exactly as for `s3`.

## [0.28.0] - 2026-07-13

Two policy changes that make the secure path the only path: at-rest encryption is now mandatory, and Claude session sync defaults to envbeam's own built-in provider.

### Changed
- **BREAKING — at-rest encryption is required.** `sync.encrypt` no longer accepts `none`; the enum is `age` (default) | `gpg`, and a config that still sets `encrypt: none` is rejected at load with a clear message. A snapshot is never uploaded in the clear: if no key is available (`age`) or no recipient is set (`gpg`), or the encryption tool can't be installed, `push` **stops and points at `envbeam storage setup`** instead of falling back to plaintext. On `resume`/`pull` the crypto tool is auto-installed alongside the DB client tools, so a snapshot restore no longer dead-ends at preflight.
  - *Migration:* remove any `sync.encrypt: none` from `.envbeam.yaml` (age is the default), and run `envbeam storage setup` once to generate/store an age key if you haven't.
- **Claude session sync now defaults to `claude-native`** — envbeam's own built-in, age-encrypted, integrity-hashed session sync — instead of the external `claude-sync` CLI (which required a separate install and failed with `ENOENT` when absent). The default applies both when `session` is omitted and when `session.provider` is unset. `claude-native` no-ops cleanly (with a setup hint) when there are no sessions or no keys, so it never blocks a push/pull. Set `session.provider: none` to opt out, or `claude-sync` to keep the old behavior.

## [0.27.0] - 2026-07-13

Adds a **Neo4j database provider**, so a graph database can be carried across machines the same way `postgres`/`mysql` already are — snapshot on `pause`/`push`, restore on `resume`/`pull`, with change detection and the same divergence guarantees.

### Added
- **`neo4j` database provider.** Set `database.provider: neo4j` (auto-detected from a `neo4j` compose image/service, a `NEO4J_URI`, or a `bolt://`/`neo4j://` URL). It talks to the server over bolt through `cypher-shell` — the graph analog of how the SQL providers use `psql`/`mysql`:
  - **Snapshot** streams a logical dump over the connection via APOC (`apoc.export.cypher.all(..., {stream:true})`) into a `.cypher` (or `.cypher.gz`) file — no server-side file access needed.
  - **Restore** empties the graph first (`MATCH (n) DETACH DELETE n` + `apoc.schema.assert`) then replays the script, so "restore this snapshot" means the graph ends up holding exactly what the snapshot holds — never appended/duplicated. `cypher-shell` aborts on the first error, so a failed restore is never mis-reported as success.
  - **Change detection** fingerprints node + relationship counts (or exact per-label counts when `database.changeTables` pins labels).
  - **Connection** resolves from `NEO4J_URI`/`NEO4J_URL`, `bolt://`/`neo4j://`(+`s`/`+ssc` TLS) URLs, discrete `NEO4J_*` vars, or Docker's combined `NEO4J_AUTH=user/password`. The password is passed via the `NEO4J_PASSWORD` environment variable, never in argv.
- **Auto-install of `cypher-shell`** on the push/pull path (and `doctor`), like the other DB clients.
- **APOC self-provisioning (confirmed first).** APOC is a server-side plugin, so when envbeam owns the Neo4j **compose** service and APOC is missing, it offers to add `NEO4J_PLUGINS=["apoc"]` to that service (a format-preserving edit of the compose file) and recreate the container — prompting before any mutating action, and warning that a recreate drops data not held in a named volume. Neo4j Aura ships APOC Core already; a self-managed server envbeam can't reach gets a precise enable instruction rather than a dead-end.

## [0.26.0] - 2026-07-10

Answers open question **§12.3** of `planning/SYNC_SAFETY.md`. The doc proposed replacing the single `revision` counter with a per-domain revision map, and called that a schema change. It isn't one: the checkpoint already names one artifact per domain, so recording the checkpoint we last *observed* and comparing it field by field gives the same answer with no schema change and no migration.

### Changed
- **Divergence is now attributed to the domains that actually diverged.** A single counter says *that* the remote moved, never *what*. So a machine holding an unpushed commit, whose remote had pushed only a database snapshot, was told the two had "BOTH changed" and the entire pull was refused — over work that was never in contention. `pull` now fast-forwards the domains that agree and stops only on the ones where both sides moved the same thing:

  ```
  ! this machine and the remote have BOTH changed database since they last synced (base r3, remote r5).
        database: diverged — you changed it (data changed → ~7.4 MB, ~4 rows) and so did the remote
        git, session: only the remote moved — would fast-forward
  ```

- **`WorkspaceState.baseCheckpoint`** records the remote checkpoint as it looked when we last observed it, written on every pull that applies and every push that registers. It is deliberately *not* the existing `base*` fields: those record where **this machine** ended up, and a commit pushed with plain `git push` moves `baseGitCommit` past whatever the checkpoint names — comparing the two would report the remote as having moved git forever after, and any local change would then read as divergence. Only a checkpoint can be compared with a checkpoint. (Caught by the end-to-end rig within a minute of writing the naive version.)
- **A checkpoint now describes the state of the world at its revision**, not merely what one push uploaded: a push that carries no database snapshot re-states the previous checkpoint's `snapshotName` rather than blanking it. The named artifact still exists on the sync target, which is what §9 requires; what it must not do is *forget* a domain and let a puller read the gap as "the remote never moved it".
- An **absent** checkpoint field is not evidence of movement. A push from a machine that never pulled has no `secretsHash`; a `migrations-only` project never has a `snapshotName`. Reading "absent" as "moved" would invent divergences, which is what this exists to stop — and each domain's own guard (D4, S2, T3) still refuses to overwrite anything without consent, so under-reporting here is safe and over-reporting is not.
- Registry entries written before checkpoints existed, and machines that have not observed one yet, fall back to the coarse whole-project verdict and report no attribution rather than guessing at one. A single pull or push earns the precise answer.

### Note
`pull` still does not probe the database (it isn't reachable that early — container down, secrets unwritten), so a database divergence is caught by D4 once the container is up, not by the guard. `push` probes it and reports it up front.

## [0.25.0] - 2026-07-10

`planning/SYNC_SAFETY.md` called G1 — `pushWork` running `git add -A` — "out of scope; worth its own issue." It is not a style nit. Reproduced:

```
$ envbeam push --yes          # api-key.txt is untracked and not gitignored
    committed working changes
    pushed main → origin
$ git log -p --all | grep sk-live
sk-live-DO-NOT-COMMIT         # now in the remote's history, unprompted
```

### Security
- **`push` no longer sweeps untracked files into a commit it then pushes.** `git add -A` staged every file git had never seen — a `.env.local`, an `api-key.txt` nobody remembered to gitignore — and `pushWork` published the commit. Under `--yes` this happened with no prompt at all, because `AutoPrompter.select` returns the default choice, which was "Commit them". A push is not undoable, and neither is history. Untracked files are now staged **only on an explicit yes**:
  - **Interactive:** tracked and untracked files are listed *separately*, and "Commit everything" stays the default — a new source file is work too, and you have just been shown the list. Someone who spots a stray secret there can now choose "Commit only the tracked change(s)".
  - **Non-interactive (`--yes`):** commits the tracked changes, leaves untracked files alone, and names each one it did not carry. `--yes` means "don't ask me the routine questions", not "publish whatever is lying around" — the same rule the pull-side divergence guard follows.
  - **`--include-untracked`** opts in explicitly, for scripted pushes that really do want new files carried.
- `GitPushResult.untrackedLeftBehind` reports what was skipped, so `push` can say so rather than let you discover it on the other machine.

### Removed
- **`src/commands/pause.ts` and `src/commands/resume.ts`**, which nothing imported. The CLI has always used `push`/`pull` with `pause`/`resume` as aliases. These were stale copies carrying the old `add -A` path and none of this release line's guards — a trap for whoever wired them up next.

## [0.24.3] - 2026-07-10

Closes the asymmetry 0.24.0 left behind: the Postgres provider replaced data on restore, the MySQL one still appended to it.

### Fixed
- **A MySQL data-only restore now replaces the data instead of appending to it.** `mysqldump --no-create-info` emits `INSERT` statements, so restoring a snapshot into tables that still hold rows collided on every primary key. The MySQL client does abort at the first error and exit non-zero — so unlike Postgres it never *reported* a phantom success — but the restore simply could not succeed against a database that had any data in it, which is the only case that matters when switching machines. The tables the dump loads into are now read off its `LOCK TABLES` / `INSERT INTO` statements (streamed, never held in memory) and truncated first.
  - Foreign keys are disabled for the duration: `TRUNCATE` is refused outright on a table another table references, and the dump's tables reference each other in no order we can sort.
  - Tables the database does not have yet are skipped rather than truncated — `TRUNCATE` on a missing table is an error, and a fresh clone restores before every migration has created every table.

### Added
- **`test/integration/mysql.integration.test.ts`** — a real `mysql:8` container, exercising conflicting-row restore, restore across a foreign key, restore into an empty table, gzipped round-trip, and failure reporting. Three of the seven fail against the previous code.
  - The MySQL client tools are usually not installed on a developer machine, and this suite does not install them: it puts `mysql`/`mysqldump` shims on `PATH` that run the real clients *inside* the server container, over a bind-mount that gives host and container the same absolute paths. The provider runs unmodified. The suite skips cleanly when Docker is unavailable.

## [0.24.2] - 2026-07-10

### Fixed
- **A hand-edited `.env` no longer blocks a pull under `sync: pull-only`.** The sync guard counted any edit to the materialized dotenv as local divergence, so a scratch value in `.env` made `pull` refuse with *"this machine and the remote have BOTH changed"*. Under `pull-only` — the default — the provider is the source of truth and `.env` is a generated artifact: an edit to it conflicts with nothing on the remote. That case is handled where it belongs, by the backup-and-confirm in `materializeSecrets` (S2). Under `sync: two-way`, where `.env` is where local secret edits actually live and a push uploads them, an edit is still divergence.

## [0.24.1] - 2026-07-10

### Fixed
- **A snapshot taken by a newer `pg_dump` now restores into an older server.** `pg_dump` opens every dump by setting session parameters, and it names ones that did not exist when the target server was released — `transaction_timeout` arrived in PostgreSQL 17, so a dump from client 18 aborts on a 16 server. Turning on `ON_ERROR_STOP` in 0.24.0 (which is what made a failed restore visible at all) turned that from a printed-and-ignored notice into a hard failure *before a single row loaded*. Those settings are preamble, not data: envbeam now asks the server which settings it actually has (`pg_settings` — not a hardcoded version table) and drops only the ones it does not. Real errors remain fatal. For custom-format archives, `pg_restore` is retried through the same path only when it fails with `unrecognized configuration parameter`, so the fast path is unchanged.
- Dumps are scanned line by line rather than read into memory; a multi-gigabyte snapshot no longer has to fit in the heap to find its `COPY` statements.

## [0.24.0] - 2026-07-10

More findings from the two-machine end-to-end run. The worst one: **`pull` reported restoring a snapshot it had not restored.**

### Fixed
- **A Postgres restore that failed was reported as a success.** `restoreFromFile` ran `psql -f <dump>` without `-v ON_ERROR_STOP=1`. psql's default is to print each error, carry on, and **exit 0**. A data-only dump applied to a table that already holds rows collides on every primary key, so nothing was written — and envbeam printed `restored snapshot from …`, recorded it as the new `lastRestoredTimestamp`, and advanced `baseRevision`. The machine then believed it held the remote's data while holding its own. `psql` now runs with `ON_ERROR_STOP=1` and `pg_restore` with `--exit-on-error`.
- **A data-only restore now replaces the data instead of appending to it.** "Restore this snapshot" has to mean the tables end up holding what the snapshot holds. The tables the dump loads into are read from its `COPY`/`INSERT` statements (plain format) or from `pg_restore -l` (custom format), and truncated first — skipping any that don't exist yet, so a fresh clone still restores before every migration has run. Table names that would need quoting are refused rather than escaped: not truncating is always safe, guessing at quoting is not.
- **`push --snapshot` now records the change-detection fingerprint.** Forcing a snapshot skips the change-detection branch, which is the only place `dbFingerprint` was written — so after a forced push the D4 divergence guard had no baseline, and the next `pull` would happily restore over locally-changed data. It is now re-baselined against the data actually published, on every snapshot.

### Changed
- The Postgres integration suite gained a restore-over-conflicting-rows case (both dump formats) and a restore-must-fail case. The existing round-trip truncated the table before restoring, which is precisely why it never caught any of this.
- Noted in `mysql.ts` that its client *does* abort on error (so it fails loudly rather than silently), but that it does not truncate before a data-only restore either.

## [0.23.2] - 2026-07-10

Two bugs found by running the whole thing end to end on two machines against a real remote, a real Hetzner bucket, and real Doppler — neither of which any unit test could have surfaced.

### Fixed
- **The Doppler-anchored integrity hash for database snapshots was erased on every push, so `pull` could never verify one.** The manifest is a single per-workspace Doppler secret shared by both artifact families. `push` records the snapshot hash, pruning the manifest against the live *snapshots*; the session step then records its archive hash, pruning against the live *session archives* — deleting the snapshot's entry. Whichever ran last won, and session runs last. Every `pull` therefore printed *"no integrity hash on record for this snapshot — cannot verify it was not tampered"* and restored it anyway. Pruning is now scoped to the recorded artifact's own family (`artifactKind`), so 0.16.0's tamper detection actually detects tampering. It was inert whenever session sync was enabled, which is the default.
- **An untracked file no longer counts as divergence.** The sync guard read `git status --porcelain`, which includes `??` entries, so a stray `.env.local` made `pull` report *"this machine and the remote have BOTH changed"* and refuse. Untracked files belong to no synced domain and cannot have diverged from anything. `GitStatus.untrackedFiles` splits them out: they are reported (git still will not fast-forward over them, which can leave the checkpoint unapplied) but they no longer force a `diverged` verdict.

## [0.23.1] - 2026-07-10

Answers open question **§12.2** of `planning/SYNC_SAFETY.md` by probing a real S3-compatible endpoint, and fixes what that revealed.

**Finding.** Hetzner Object Storage (Ceph RGW) honors `If-None-Match: *` correctly — create when absent (200), refuse when present (412) — but refuses `If-Match` with **412 even when the ETag matches**. Worse, RGW's 412 body carries an empty `<Message/>`, which aws-cli 2.x cannot parse: it dies with `TypeError: argument of type 'NoneType' is not a container or iterable` and exit 255. A genuine lost race and an unsupported header therefore produce **byte-identical stderr**.

### Fixed
- **Conditional-write failures are classified by re-reading the object, not by parsing stderr.** 0.20.0's regexes matched neither of the two messages Hetzner actually produces, so `registerProject` would have thrown `Failed to save registry to S3` on every push and the registry would never have advanced. The store now asks the object what happened: for `If-Match`, a *changed* ETag means we lost a race (reload and re-apply), while an *unchanged* ETag means the precondition held and the write was refused anyway — the endpoint does not support it. For `If-None-Match`, the object existing means someone else created it.
- **An endpoint that refuses `If-Match` is remembered**, so subsequent pushes go straight to the fallback instead of burning five retries and then reporting "it is being written concurrently", which would have been a lie.
- The non-CAS fallback no longer claims to detect a dropped project. It cannot: a project another machine created between our read and our write was never in our copy, so its loss is neither preventable nor detectable. It verifies that *our own* entry landed, and says plainly that concurrent pushes are unsafe on this endpoint. Registry **creation** is still race-safe there, since `If-None-Match` works.

## [0.23.0] - 2026-07-10

Phase 5 of `planning/SYNC_SAFETY.md`: the sleeper. Every earlier phase treats a domain in isolation; the worse bug is that envbeam's steps can **partially apply**, producing a state no machine was ever in.

### Added
- **A checkpoint is now the unit of sync.** `push` writes `{revision, gitCommit, gitBranch, snapshotName?, sessionName?, secretsHash?, machineId, at}` to the registry once, at the end, naming **only the artifacts that actually uploaded**. The revision is stamped by the store inside the CAS loop, so the entry and its checkpoint can never disagree about which revision they are.
- **`pull` refuses to apply a checkpoint whose `gitCommit` it cannot reach.** `runResume` runs git → secrets → deps → session → container → database, and a dirty tree makes `git.pull()` return `skipped-dirty` while the pipeline *continues* — then restores a snapshot taken against a newer commit. Old migrations, new data; the app breaks in ways that look like a migration bug. After the git step, `gitHasCommit` + `gitIsAncestor` ask whether HEAD contains the commit the data was captured against. If not, the restore is skipped with the reason, and the sync base is not advanced.
- **When a checkpoint names a snapshot, that is the only one `pull` may restore.** `entries[0]` could be a newer dump from a push whose git step never landed. A checkpoint naming a snapshot that is no longer on the target (pruned) refuses rather than silently restoring a different one.
- **A partial push is reported as a failure, loudly.** `PauseReport.incoherent` lists the steps that did not land — git not pushed, a snapshot skipped by the size cap, missing client tools, an unreadable database, an upload refused by the D2 lineage check, secrets not pushed. When it is non-empty, `push` prints *"this push is incomplete — the remote checkpoint was NOT advanced"*, names what did land (`git pushed at abc12345`), does not touch the registry, and **exits 1**. A snapshot skipped on purpose (`--no-snapshot`, no data changes, migrations-only) keeps the push coherent.

### Fixed
- **`push --dry-run` no longer writes to the project registry.** It called `registerProject` unconditionally after `runPause`.

## [0.22.0] - 2026-07-10

Phase 4 of `planning/SYNC_SAFETY.md`: per-domain merges. The guards in 0.21.0 stop a whole operation; this makes the operations themselves lossless, so there is far less to stop.

### Fixed
- **Session restore merges per file instead of copying over the tree (T3).** `safeCopySessionTree` `copyFile`d each file, so restoring an archive whose `<uuid>.jsonl` was shorter than the local one truncated it, unrecoverably. The new `session/merge.ts` classifies each file: absent locally → copy; local is a byte-prefix of remote → fast-forward; remote is a prefix of local → we're ahead, leave it; neither → **diverged**, keep local and write the remote as `<uuid>.remote-<machine>.jsonl`. Nothing is ever truncated. The prefix test *verifies* append-only rather than assuming it — an in-place rewrite (compaction, redaction) fails the test and is classified diverged.
- **Session restore takes the union of the latest archive per machine (T5).** It restored a single archive, so with three machines the sessions that existed only in machine C's older archive were silently omitted and session sync never converged. Archives are now merged oldest-first, so where a rule is "newest wins" the newest genuinely writes last.
- **`memory/**` has an explicit rule (T6).** It is shared, mutable, rewritten in place, and keyed by nothing, so union does nothing for it. Newest mtime wins — and the displaced bytes are always written beside the winner (`.local-backup` / `.remote-<machine>`), because "last writer wins" must not mean "the other writer's notes are gone."
- **Two-way secrets push does a three-way merge instead of a blind upload (S1).** It read `.env` and uploaded it wholesale: a machine whose file predated another's push published a set that had never seen the newer key. `secrets/threeWay.ts` compares each key's `sha256` against the recorded base to attribute the change to a side, folds in non-conflicting changes from both, and prompts per conflicting key (refusing non-interactively, since `--yes` is not consent to discard a secret). **This closes open question §12.1 without needing its answer:** the merged *union* is uploaded, which is safe whether `doppler secrets upload` replaces the config's secret set or merges into it. Deletions never propagate implicitly — a key gone from `.env` but still in Doppler is reported, not deleted.
- **`.env` is no longer overwritten silently on pull (S2).** A hand-edited file is detected against `dotenvHash`, copied to `<path>.envbeam-backup` (0600, gitignored), and — interactively — you are asked before it is replaced. Only key *names* are ever printed, never values. `--yes` keeps the historical overwrite behavior, with the backup as the safety net.
- **`push` refuses to publish a database snapshot older than the newest one on the sync target (D2).** `hasRemoteSnapshot()` only asked *whether* a snapshot existed, never whether it was newer than our base. A machine offline for a week would upload week-old data under today's timestamp, and every other machine would restore it. The check runs *before* the dump, so a refused push doesn't spend minutes writing a plaintext database dump it then throws away. Escape hatch: `--overwrite-remote`.
- **`secrets.sync: two-way` on the `onepassword` provider is now a config error (S4).** The provider has no `push` method, so `pause.ts` skipped it and the push silently did nothing.

### Added
- `AutoPrompter({interactive})` so both sides of the interactive/non-interactive guards are exercised in tests.
- `MaterializeResult.backupPath` / `.skipped`.

## [0.21.0] - 2026-07-10

Phase 3 of `planning/SYNC_SAFETY.md`: the guards. Both pipelines now compute where this machine stands relative to the remote **before** touching anything, and refuse the operations that would destroy state nobody else has a copy of.

### Added
- **`core/pipeline/guard.ts`** — `syncStatus()` returns one of five verdicts by comparing the local `baseRevision` against the registry's `revision`, and listing what moved locally (uncommitted files, unpushed commits, changed database data, hand-edited `.env`):

  | verdict | meaning | default |
  |---|---|---|
  | `first-sync` | nothing in the registry yet | proceed |
  | `in-sync` | neither side moved | proceed |
  | `ahead` | only we moved | push proceeds; pull says "nothing to pull" |
  | `behind` | only the remote moved | pull fast-forwards; **push refuses** |
  | `diverged` | both moved | **stop, explain, ask** |

- **`assertCanPush` runs first in `runPause`**, before git — the last point where aborting is free. It refuses on `behind` as well as `diverged`: a machine offline for a week has *no local changes*, and that is exactly why publishing its week-old snapshot and session archive is dangerous (**D2**). Escape hatch: `envbeam push --overwrite-remote`.
- **`assertCanPull` runs first in `runResume`.** A `diverged` pull prompts, and — since `AutoPrompter.confirm` answers yes to everything — **refuses outright when non-interactive** rather than letting `--yes` stand in for consent. Escape hatch: `envbeam pull --force`.
- **`--overwrite-remote` is deliberately not `--force`.** On push the state at risk is the *remote*; on pull it is the *local* machine. Consenting to leave uncommitted files behind (`push --force`) must not silently consent to overwriting another machine's published checkpoint. This answers open question §12.5.
- **Both guards run under `--dry-run`** and print the verdict they would have acted on ("a real push would be refused here"), which is how you check safety before committing to a push.
- The verdict appears in the run report: `sync: behind (base r3, remote r5)`.

### Changed
- **`push` claims its expected revision** when writing the registry (`registerProject(entry, {expectedRevision})`), so a remote that moves *during* a push is caught too, and records the granted revision as the new base.
- **`pull` advances `baseRevision` only if it actually applied the remote checkpoint.** A pull that skipped the git fast-forward (dirty tree) or declined a snapshot restore has not observed the remote; it now says so, leaves the base where it was, and `push` keeps refusing until it's resolved. This is the §9 partial-apply report, arriving early.
- The guard degrades quietly when the registry can't be consulted (offline, `ENVBEAM_DISABLE_STORAGE`, no global storage): it reports `unavailable` and gets out of the way rather than blocking the pipeline.

## [0.20.0] - 2026-07-10

Phase 2 of `planning/SYNC_SAFETY.md`: give the registry a total order that does not depend on any machine's clock, and stop concurrent pushes from silently deleting each other.

### Added
- **`revision` on every project entry** — a monotonic integer, incremented on each successful push. This is the ordering envbeam has been missing: `lastPush` is a local wall-clock string, so a laptop three minutes fast permanently won every race. `lastPush` and `machineId` are now documented as human-readable metadata, never read for ordering. Old registries parse: `revision` defaults to `0`.
- **`checkpoint` on every project entry** (`registry/types.ts`) — `{revision, gitCommit, gitBranch, snapshotName?, sessionName?, secretsHash?, machineId, at}`. Schema only; Phase 5 writes it.
- **`registerProject(entry, {expectedRevision})`** returns the stored entry with its new revision, and refuses with a `SafetyError` when the remote entry has moved past the caller's base — so an old machine can't overwrite a newer push's `configSnapshot` and checkpoint (**R2**).

### Fixed
- **Concurrent pushes of different projects no longer drop one of them (R1).** The registry is a single JSON object holding every project, and `registerProject` was a plain read-modify-write against S3: two machines pushing at once, and the second `save()` erased the first machine's entry. Writes are now conditional on the ETag read (`aws s3api put-object --if-match`), with a bounded retry that reloads and re-applies *only our own entry*, leaving the other machine's write intact. A registry that doesn't exist yet is created with `--if-none-match '*'`, so exactly one racing machine creates it.
- **`initializeIfNeeded` no longer has a check-then-write window** where two machines setting up at once could have one overwrite the other's freshly-populated registry with an empty one.
- Endpoints without conditional-write support (some MinIO/R2 versions) are detected from the CLI/endpoint error, fall back to an unconditional write, and then **read back and verify** — a lost update cannot be prevented there, but it is reported loudly with the names of the dropped projects rather than passing silently.

## [0.19.1] - 2026-07-10

Phase 1 of `planning/SYNC_SAFETY.md`: start recording a **base** — the remote state this machine last observed, whether by pulling it or by pushing it. No behavior depends on it yet; the guards in the next phase do. Shipping it first means machines have a base by the time those guards start reading one.

### Added
- **`WorkspaceState` gains `baseRevision`, `baseGitCommit`, `baseSnapshotName`, `baseSessionName`, `secretsBase`, and `dotenvHash`** (`core/state.ts`). `secretsBase` holds a set hash plus per-key value hashes — never a plaintext value — so a two-way push can later do a key-level three-way diff.
- **Write points:** `baseGitCommit` on every resume and on a successful push; `baseSnapshotName` on snapshot upload and on restore; `baseSessionName` on session push and pull; `secretsBase` + `dotenvHash` whenever secrets are materialized (both `dotenv` and `run-wrapper` output modes). Nothing is recorded under `--dry-run`.
- **`GitStatus.commit`** — the full sha of HEAD, absent on an unborn branch.
- **`gitIsAncestor()` / `gitHasCommit()`** in `providers/git/git.ts`. Commit ancestry is the only decidable lineage test envbeam has; anchoring the other domains' checkpoints to a commit sha is what will let `pull` verify that the code it restores data *into* contains the migrations that data expects.

## [0.19.0] - 2026-07-10

Phase 0 of `planning/SYNC_SAFETY.md`: the four paths where `pull` could destroy data that existed nowhere else. Each is a real, reachable bug, not a hypothetical, and each now has a regression test that fails against the previous code.

### Fixed
- **`pull` no longer restores a snapshot this machine pushed, over data changed since (D1).** `lastSnapshotTimestamp` was written on every push and then never read — only `lastRestoredTimestamp` gated the restore. So: push at T5, keep working, `pull` → `restore: auto` silently overwrote the newer local rows with your own T5 dump (and `restore: prompt` defaulted to yes). The new `snapshotBase()` in `core/state.ts` considers both timestamps, so a snapshot this machine produced can never look "newer" than this machine.
- **`pull` warns loudly instead of restoring when the newest remote snapshot is *older* than local state.** Previously this case was indistinguishable from "up to date" and printed a dim one-liner. It now names both timestamps and the machine that pushed the stale snapshot, and points at `--force`.
- **`pull` never auto-restores over a locally-changed database (D4).** `hasChanged()` existed but ran only on the push path. A restore is a whole-database overwrite; if local data moved since the recorded base, the two sides have genuinely diverged and no timestamp can adjudicate that. `restore: auto` is downgraded to a prompt that defaults to **no**, and the local database is dumped to `<state>/pre-restore/` before any forced overwrite. Divergence is never resolved non-interactively — `--yes` declines rather than discarding data, since `AutoPrompter.confirm` answers *yes* to every prompt regardless of its default.
- **Session pull no longer deliberately prefers a stale archive (T1).** `claudeNative.pull` chose `candidates.find(c => c.machine !== thisMachine)` — "prefer not-mine" — so a machine holding the newest archive would restore an older one from elsewhere over its own transcripts. It now takes the newest archive, whoever pushed it.
- **Session pull compares the archive against local activity before copying (T2).** `newestActivity()` existed and was only used to pick a config dir. An archive older than the local `.jsonl` transcripts is now refused with an explanation rather than copied over them. `safeCopySessionTree` also preserves mtimes from the archive, so a restored transcript keeps the time it was last *written* — without which this comparison is meaningless after the first pull.
- **`restore` re-baselines the change-detection fingerprint**, so the next `push` doesn't read the restore itself as a local data change.

### Added
- **`envbeam pull --force`** — the single, explicit escape hatch for all of the above. Every guard that honors it logs what it overrode. Threaded through `RunContext.force` → `ProviderContext.force`.
- `ResumeReport.database.restoreSkipped` records *why* an available snapshot was not restored; it appears in the run report.

## [0.18.3] - 2026-07-10

### Changed
- **README** — dropped the "run `envbeam storage setup` once" prompt from the quick start (`init` handles it, and the commands are already listed), and collapsed the Development section into a pointer to `DEVELOPMENT.md` rather than duplicating its command table.
- **DEVELOPMENT.md** — refreshed the status block: 241 tests across 27 files, the `postgres:14` version-skew integration failure is resolved, and the unfixed data-loss paths in `planning/SYNC_SAFETY.md` are now called out.

## [0.18.2] - 2026-07-10

### Changed
- **README** — dropped the decorative emoji (terminal glyphs in the sample output are untouched, since that's what envbeam actually prints); scoped the pitch to switching between computers rather than cloud VMs; and corrected the secrets note — they *are* beamed, they just never land in envbeam's storage, since both machines re-materialize them from Doppler/1Password.

## [0.18.1] - 2026-07-10

### Changed
- **Published to the public npm registry** — install with `npm install -g envbeam` instead of a `git+ssh` URL. README's install section and the stale-build reinstall hint printed by `cli.ts` both now point at npm, which is also the channel the 0.18.0 update check reads.
- Added `LICENSE` (MIT was declared in `package.json` but the file was missing) and `repository`/`homepage`/`bugs` metadata so the npm page links back to the source.

### Fixed
- **Regenerated `schema/envbeam.schema.json`**, which had drifted from `src/core/config/schema.ts` — it was missing the `claude-native` session provider and carried a stale `session.provider` default. The schema ships in the published tarball, so 0.18.0 shipped the stale copy.

## [0.18.0] - 2026-07-09

### Added
- **Update check + self-upgrade before every command** — envbeam now checks the npm registry for a newer release before a command runs (`src/core/util/updateCheck.ts`, wired as a commander `preAction` hook in `src/cli.ts`). When a newer version exists on an interactive **global npm** install, it asks and, on yes, runs `npm install -g envbeam@latest` **for you** and re-execs your original command against the new code — never dead-ending with "run X yourself". The check is bounded (2s registry timeout via `AbortController`; any failure silently continues on the current version) and throttled (result cached in `stateDir()/update-check.json`, at most one registry hit per 24h — and a *failed* read is cached for an hour, so an offline machine doesn't pay the timeout on every command). A declined version is snoozed so it won't nag again the same day.
  - **Safe by context:** never prompts or mutates in non-interactive/CI, under `--yes`, or under `--dry-run` — it prints a one-line stderr notice and continues (auto-upgrading mid-pipeline under `--yes` would be surprising). `-V`/`-h` skip the check entirely (no action fires). Disable with `--no-update-check` or `ENVBEAM_NO_UPDATE_CHECK=1`.
  - **Install-method aware:** only a global npm install is auto-upgraded. A git/source checkout (self-heals via the build stamp instead), an `npx` cache, or a project-local `node_modules` dependency is detected and left untouched with an explanation.
  - `compareSemver` gives real semver precedence (`0.9.0 < 0.10.0`, `0.18.0-beta.1 < 0.18.0`) rather than string comparison.

## [0.17.0] - 2026-07-09

### Changed
- **`init <name>` no longer pulls implicitly** — when the name already exists in the registry, `init` used to silently delegate to the pull bootstrap, which clones and runs a full resume (fast-forwards git, overwrites `.env`, may start containers and apply migrations). It now reports the existing entry (remote, last push), states what a pull would do, and **asks**. Declining scaffolds a local `.envbeam.yaml`, which is what `init` implies. `--yes` still consents to the pull.
- **`init <name>` run inside the project's own checkout no longer nests a clone** — the pull bootstrap targets `./<name>`, so confirming a pull from inside `synthetic-signals/` used to clone a second copy at `synthetic-signals/synthetic-signals`. When the current directory is already a checkout of the project's remote, it is used as the target.

### Added
- **Divergence check before pulling into an existing checkout** — `pull <name>` now fetches and reports the local branch's state against its upstream (commits ahead/behind, the ahead commits themselves, uncommitted files) before running resume. If the checkout holds work the remote hasn't seen, or the branch has no upstream, it requires confirmation and exits non-zero when declined. Clean, in-sync checkouts proceed unprompted.
- `inspectLocalGit` / `hasUnsyncedWork` / `sameRemote` helpers in `core/util/gitSync.ts`.

### Fixed
- **`pull <name>` into a config-less checkout of the right repo no longer dead-ends** — instead of erroring with "Remove the directory", it restores `.envbeam.yaml` from the registry snapshot when the directory is a checkout of the project's own remote.

## [0.16.0] - 2026-07-08

### Security
- **Doppler-anchored integrity hashes for backups** — on `push`, envbeam records the `sha256` of every uploaded artifact (encrypted DB snapshot, encrypted session archive, and the session metadata) in a per-workspace manifest secret in the **Doppler `envbeam-global` project** — a different trust domain than the storage bucket. On `pull`/`resume` it verifies the downloaded artifact against that hash **before** decrypting/restoring and **refuses** on mismatch. So tampering with or rolling back a bucket object is now detectable unless the attacker also has Doppler write access (and age already makes tampering-without-the-key fail on decrypt). The plaintext session metadata is now hash-verified too, so a bad `workspaceRoot` can't drive path translation. The manifest is pruned to what's still on the sync target, and a missing hash (artifact pushed before this version, or Doppler unavailable) warns rather than blocking.

## [0.15.0] - 2026-07-08

### Added
- **Detect all database URLs by scheme + warn on ambiguity** — `findDatabaseUrls` finds every Postgres/MySQL connection URL in the environment by its scheme (not by a hard-coded var name). When more than one URL of the same engine is present, `push`/`pull` now warn (naming the one envbeam picked) so you can pin `database.connection` and not silently snapshot/restore the wrong database.

## [0.14.1] - 2026-07-08

### Security
- **Command injection via detected Alembic path** — a scanned `alembic.ini` path was interpolated into a `sh -c` migrate command, so a repo with a maliciously-named nested directory could execute arbitrary code on `resume`/`pull`. The path is now shell-quoted (`shellArgQuote`).
- **No silent `curl | sh` tool installs in CI/non-interactive runs** — auto-install now requires a real prompt on a TTY, or an explicit `--yes` non-interactively; it never installs (piping vendor scripts to `sh`) by default in piped/CI contexts.
- **Secrets no longer leak to the command trace** — `--verbose`/`ENVBEAM_TRACE` output now redacts URL credentials (`postgres://user:***@…`, token git remotes). The recorded `ENVBEAM_GIT_REMOTE` also strips any embedded token before it reaches `doppler secrets set` argv.
- **Bootstrap validates the registry-supplied git remote/branch** — refuses code-executing transports (`ext::`, `file:`) and flag-looking values before `git clone`/`checkout`.
- **Untrusted session archives handled safely on restore** — extraction uses `--no-same-owner`, refuses any archive containing a symlink (tar breakout), copies plain files only, and never overwrites security-sensitive Claude config (`settings*.json`, `*.mcp.json`) that could inject hooks.
- **No plaintext left on disk** — DB snapshots and session archives are written to private `mkdtemp` (0700) dirs and removed in `finally` on every path; the age private key is written with `O_EXCL` inside a fresh 0700 dir instead of a predictable tmp name.

### Fixed
- Change-detection fingerprint no longer folds in volatile planner estimates (`pg_database_size`, `n_live_tup`, MySQL `table_rows`) when change tables are configured, so `push` stops reporting spurious "data changed".
- `envbeam -V`/`--help` no longer trigger a full self-rebuild; the rebuild re-exec now maps a signal-killed child to a non-zero exit instead of 0.
- Shallow detection scan no longer skips `.github`/`.gitlab` (the `.startsWith('.git')` over-match); `.git` is still ignored.
- Doppler `ensureReady` no longer hard-blocks a scoped service token that lacks `projects list` permission.
- `parsePortConflict` now also matches Docker Desktop's "address already in use" wording.

## [0.14.0] - 2026-07-08

### Changed
- **Database snapshots are now encrypted at rest by default** — previously `sync.encrypt` defaulted to `none`, so a full DB dump (potentially your entire dataset) uploaded in plaintext, while sessions were always encrypted. Now, when age keys are available (they're set up as part of session sync / `envbeam storage setup`), snapshots are age-encrypted by default — no config needed. An explicit `sync.encrypt` still wins; if no keys exist, envbeam warns that the snapshot is stored unencrypted rather than failing. Restore now detects encryption from the **file extension** (`.age`/`.gpg`), so it decrypts correctly regardless of local config, auto-installing `age` and fetching keys from Doppler as needed.

### Added
- **Post-restore session hint** — after `pull`/`resume` restores Claude sessions, envbeam tells you how to use them: *"Your Claude sessions are restored — run `claude --resume` in this project to pick one up."*

## [0.13.3] - 2026-07-08

### Fixed
- **`pull` couldn't find pushed sessions ("no session backups found")** — the sync target's `list()` parses every object as a database-snapshot filename (`<workspace>__<ts>__<machine>`) and filtered out session archives (`claude-session-…`), so they were invisible even though the push succeeded. Added a raw name-prefix `listNames()` to the sync target (S3 + local-folder/syncthing); session pull now uses it, so pushed sessions are found and restored.

## [0.13.2] - 2026-07-08

### Fixed
- **Session encryption auto-installs `age`** — pushing a session on a machine without `age` crashed the whole push with `spawn age ENOENT`. The session provider now installs `age` for you before encrypting/decrypting (it was already in the tool registry — just never requested), and the Session step in both `push` and `pull` is best-effort: a session-sync failure warns and continues instead of aborting the checkpoint after git has already pushed.

## [0.13.1] - 2026-07-08

### Fixed
- **Session push failed with `tar: Invalid replacement flag`** — Claude project dir names start with a dash (`-Users-…`), which tar parsed as bundled options (`-U -s …`). The tar invocation now passes `--` before the directory name (verified against real bsdtar).

## [0.13.0] - 2026-07-08

### Fixed
- **Claude session sync never found any sessions** — three bugs made the Session step a permanent no-op:
  1. the project-dir name stripped Claude Code's **leading dash** (`projects/Users-…` instead of `projects/-Users-…`), so the session folder was never found even in `~/.claude`;
  2. only `~/.claude` was searched — users running Claude with an aliased `CLAUDE_CONFIG_DIR` (e.g. `~/.claude-personal`) were invisible;
  3. the archive-name parser assumed dash-free workspace/machine names, so restore failed for names like `synthetic-signals`.

### Added
- **Claude config-dir discovery** — honors `CLAUDE_CONFIG_DIR`/`CLAUDE_HOME`, otherwise scans every `~/.claude*` dir and picks the one with the most recent session activity for the project (logged: `using Claude config ~/.claude-personal`). Restore resolves the destination on the **target** machine the same way, extracts to a temp dir, merges into the locally-correct project dir (source and target sanitized names differ when paths differ), and translates absolute paths inside the session files. Push logs the archive size; pull prefers the newest archive from a *different* machine and logs where it restored to.

## [0.12.0] - 2026-07-08

### Added
- **Language dependency sync on `pull`/`resume`** — a new Dependencies step detects the project's toolchains from lockfiles (root + two levels deep, vendor dirs skipped), **installs the package manager itself if missing** (uv, poetry, pipenv, pnpm, yarn, bun, npm, bundler, composer, go, cargo — per the auto-install rule), then syncs dependencies against the just-pulled lockfiles: `uv sync`, `poetry install`, `pnpm install`, `npm ci` (or `npm install` when `node_modules` exists), `go mod download`, `cargo fetch`, `bundle install`, `composer install`. Monorepos work naturally (workspace lockfiles live at the root; per-app lockfiles like `apps/web/package-lock.json` get their own install). Best-effort: failures warn and are listed in the report (`deps: 2 synced`), never block the resume. So after `envbeam pull`, things like `make api` (`uv run uvicorn …`) work immediately.

## [0.11.7] - 2026-07-08

### Added
- **Port-conflict self-heal on `compose up`** — when a published port is already allocated (e.g. another Postgres on 5432), envbeam now finds the culprit: if it's another container it names it (with its compose project) and offers to **stop it and retry**; if it's a host process it identifies it via `lsof` (e.g. a brew postgres) so you know exactly what to stop. Failure hints are now tailored to the actual error (port conflict / daemon down / image pull) instead of a generic "ensure Docker is running".
- Verbose trace failure summaries now surface the real error line (e.g. `Error response from daemon: …`) instead of progress noise like `db Pulling`.

## [0.11.6] - 2026-07-08

### Fixed
- **Shadowed/stale installs are now self-evident and self-repairing** — verified empirically that a fresh git install of 0.11.5 always prints the `(build …)` stamp, so a bare version in `-V` proves the shell is resolving a *different, stale* install (e.g. an old `npm link`ed checkout shadowing the global bin). Now: (a) a compiled `dist/` with **no** build stamp counts as stale and triggers the in-place rebuild + re-exec; (b) `--verbose` leads with `envbeam <version+build> · <cli path>`; (c) **every non-zero exit** prints the same identity footer — so the running install is visible in any error output. Diagnose duplicates with `which -a envbeam`.

## [0.11.5] - 2026-07-08

### Fixed
- **Stale builds can no longer masquerade as new versions** — root cause of "the fix didn't work": `-V` read `package.json` at runtime, so a `git pull` without a rebuild reported the new version while executing old compiled code (which predated the Docker auto-start entirely). The build now stamps `dist/build-info.json` (version + git sha + timestamp); `-V` prints it (`0.11.5 (build abc1234, …)`), and on a version mismatch the CLI **rebuilds itself and re-runs your command** (source checkouts) or prints the exact reinstall command. Escape hatch: `ENVBEAM_SKIP_REBUILD=1`.
- Empirically verified the Docker 25.0.3 daemon quirk against the real 25.0.3 CLI: dead daemon → exit 0, empty stdout, error on stderr — the digit-check from 0.11.4 handles it correctly.

## [0.11.4] - 2026-07-08

### Fixed
- **Docker now actually starts itself (macOS + Windows), no user action** — the daemon check now treats any non-version `docker info` output as "down" (docker 25.x prints the connect error to stdout and exits 0, which fooled the previous check), so envbeam reliably detects a stopped daemon and launches it. macOS tries Docker Desktop → OrbStack → colima; Windows tries the system-wide and per-user Docker Desktop paths; Linux starts the docker service. A reactive backstop also retries `compose up` after force-starting Docker if the daemon error still surfaces. No prompt, no waiting on the user.

### Added
- **`ENVBEAM_TRACE=1` also enables command tracing** — same output as `--verbose` but from process start and independent of flag position, so you can verify a deployed build (`ENVBEAM_TRACE=1 envbeam list`) and debug non-interactively.

## [0.11.3] - 2026-07-08

### Added
- **`--verbose` now traces every external command** — with `-v`/`--verbose`, envbeam prints each shell-out (`$ docker info …`, `$ doppler secrets …`, `$ aws s3 cp …`) and its exit code to stderr, so you can see exactly what it's doing and where a step fails. (Global flag: put it before the subcommand, e.g. `envbeam --verbose pull`.)

## [0.11.2] - 2026-07-08

### Fixed
- **Docker daemon detection was a false positive on Docker CLI 25.x** — `docker info --format '{{.ServerVersion}}'` exits **0** with empty output (error on stderr) when the daemon is down on older CLIs, so envbeam thought Docker was up, skipped starting it, and then failed at `compose up`. The check now requires a real server version, not just exit 0 — so `ensureDockerRunning` actually starts Docker, and preflight reports the daemon honestly. Shared `isDockerDaemonUp` is reused by the compose/devcontainer auth-checks.

## [0.11.1] - 2026-07-08

### Fixed
- **Updates now actually take effect** — added a `prepare` script so `dist/` (which is gitignored and drives the `envbeam` bin) is rebuilt on every install, local or from a git URL. Previously `git pull` without a manual `npm run build`, or `npm i -g github:…`, left the CLI running stale/absent compiled code — so pushed fixes never reached the machine.

## [0.11.0] - 2026-07-07

### Added
- **Shared secrets-auth gate that offers to sign you in** — a single set of helpers (`probeSecretsAuth` → `ensureSecretsAuth`) reuses each provider's own `authCheck` and honours a resolved token identity, and now backs every entry point. When the provider isn't signed in on an interactive terminal, envbeam **prompts and runs the login command for you** (`doppler login` / `op signin`) instead of dead-ending:
  - `init` offers to log in the moment you pick Doppler/1Password (interactive terminals only), before writing config.
  - `push`/`pause` gate **before touching git** when two-way sync would push to the provider — offering login, and only erroring if you decline or it's non-interactive (previously git was committed and pushed, then the run died at the secrets step, leaving a half-applied checkpoint).
  - `resume`/`pull` gate the same way up front (they pull secrets, so they need auth).
  - Read-only commands (`status`, `doctor`) are unaffected; `doctor` reports auth state without blocking. Non-interactive runs (CI, pipes) never hang on a login prompt — they fail with a clear hint.
- **Automatic secrets-project provisioning** — the secrets provider gains an `ensureReady` step: on an interactive `init`/`push`/`resume`, envbeam verifies the backing Doppler project exists and, if not, offers to create it (`doppler projects create`). When it already exists, it says so and reuses it (the provider stays the source of truth). Non-interactive runs surface a clear "create it with …" hint rather than creating silently.
- **`envbeam init <name>` bootstraps an existing project** — if the named project is already registered, `init` reuses the `pull` bootstrap (clone → restore `.envbeam.yaml` from the registry snapshot → pull secrets → sync) instead of scaffolding a duplicate. A bare `envbeam init` in an already-initialized repo is now idempotent: it reports "already initialized" with next steps (exit 0) instead of erroring, and still re-scaffolds under `--force`.
- **Git remote + branch recorded in Doppler** — on `push`, envbeam writes `ENVBEAM_GIT_REMOTE` and `ENVBEAM_GIT_BRANCH` into the project's Doppler config (best-effort, both sync modes) so the provider alone tells you what repo and branch to pull. These `ENVBEAM_`-prefixed keys are filtered out of the materialized `.env` (like `DOPPLER_` vars) and never pushed back as app secrets.

### Changed
- **Self-heal Docker on resume/pull — install it *and* start it** — if the Docker CLI is missing, envbeam installs it for you (`brew install --cask docker` on macOS, etc.); if the daemon is down, it starts Docker Desktop (macOS/Windows) or the docker service (Linux) and waits for it to be ready. This runs **before preflight**, so a missing/stopped Docker no longer hard-blocks (previously preflight failed before the container step could fix it). Container `up()` keeps an idempotent check as a backstop. After the container starts, resume waits for the database to accept connections before migrations/restore.
- **Resume no longer false-warns "psql cannot connect to postgres"** — the database connectivity probe was running at preflight, before secrets were materialized and the container was up, so it always failed. Preflight now checks only that the DB client tools are present; actual connectivity is validated after the container is up and secrets are written.
- **Storage-gated commands self-heal instead of dead-ending** — `list`, `pull <project>`, and `delete` no longer stop at "Global storage not configured. Run `envbeam setup`". A shared `ensureStorageReady` helper installs the Doppler CLI if needed, offers to sign you in, then imports the `ENVBEAM_S3_*` settings from the Doppler `envbeam-global` project (its usual home) and continues with the requested command. It only falls back to guiding you to `envbeam setup` when no settings exist anywhere. `push`/`init` reuse the same helper (silently — no extra prompts) so a project auto-registers as soon as storage is available.
- **`ENVBEAM_DISABLE_STORAGE` escape hatch** — set it to keep envbeam fully offline (no Doppler/S3 registry access). Used to make the CLI integration tests hermetic so they no longer register junk projects in the real registry.
- **Auto-install missing DB client tools on `push`/`pull`** — when a snapshot needs `pg_dump`/`psql` (or `mysqldump`/`mysql`) and they're absent, envbeam now offers to install them for you (via the existing `ensureTools` flow; added Postgres/MySQL client entries to the tool registry) instead of telling you to install them by hand. It prints the resolved connection target too (e.g. `connecting to agentlab@localhost:5432/agentlab`). If the install is declined/fails, it skips the snapshot with an honest reason rather than the old misleading "database not reachable".
- **Smarter DB connection discovery from `.env`** — connection resolution now (a) recognizes SQLAlchemy/driver-qualified URL schemes like `postgresql+psycopg://` (normalized to `postgresql://` for the CLI), (b) discovers app-prefixed URL vars such as `AGENTLAB_DATABASE_URL` when no standard `DATABASE_URL` is set, and (c) merges `.env.local` / `.env.development` (filling gaps) in addition to the primary `.env`.
- **First push now backs up the database when nothing exists yet** — instead of only recording a change-detection baseline, `push` checks the sync target: if no snapshot has ever been uploaded for the workspace, it takes an **initial snapshot** so the data actually exists remotely. Subsequent pushes fall back to change-detection. When the DB can't be read (down, or client tools like `pg_dump`/`psql` missing), the step now says so plainly instead of falsely claiming "baseline recorded".
- **Change-detection works without configured tables** — the fingerprint now always includes the whole-database on-disk size and approximate row count (Postgres: `pg_database_size` + `pg_stat_user_tables`; MySQL: `information_schema.tables`), read via the `.env` connection. Pinning `changeTables` still adds exact per-table counts. Messages report the signal, e.g. `data changed → ~48.2 MB, ~12,043 row(s)`.
- **Clearer per-step messaging for `push`/`pull`** — each step now says what it did and why. In particular the database step explains the first-push case ("recorded a change-detection baseline (first push) — no snapshot yet; … run `envbeam push --snapshot` to force one now") instead of the terse "baseline recorded", and the summary line reports a concrete reason ("no snapshot — baseline recorded (first push)") rather than the misleading "no changes". Session outcomes read "synced" / "nothing to sync" instead of "noop", and pull reports where secrets were written.

### Fixed
- **`push` registry update recorded an empty git remote** — it read a non-existent `git.remoteUrl` detection field (should be `git.url`), so re-pushing a project reported a spurious "already exists with a different git remote" conflict. It now records the real remote.
- **Bootstrap landed on the wrong branch** — the registry stored the config's `branch` value, which defaults to the literal sentinel `current`, so `git checkout current` failed during `pull`/`init <name>` and you fell back to the default branch. A new `resolveBranch` helper records the actual detected branch (e.g. `wave-1-identity`); both `init` and `push` use it, so the bootstrap checks out the branch the project was pushed from.
- **Subdirectory-aware compose detection** — `envbeam init`/`doctor` now find Docker Compose files kept under `infra/`, `deploy/`, `docker/`, `.devcontainer/`, and similar subdirectories (a shallow, depth-2 scan), not just the repo root. Monorepos that don't keep a root-level compose file are now correctly detected as `container.mode: compose`, which also unblocks database provider/service detection. Root-level files still take priority; among sibling subdirectories, dev-oriented locations (`infra/`, `docker/`, …) win over `deploy/`/prod ones. Well-known vendor/build directories (`node_modules/`, `.venv/`, `dist/`, …) are skipped.
- **Alembic migration detection** — `detectMigrateCommand` now recognizes SQLAlchemy/Alembic projects via `alembic.ini` (root or nested), emitting `alembic upgrade head` (or `alembic -c <path> upgrade head` when nested).

### Tests
- Added coverage for subdirectory compose detection, root-over-subdir and dev-over-deploy preference, ignored-directory skipping, and Alembic (root + nested) migration detection.
- Added coverage for `checkSecretsAuth` (missing CLI, installed-but-unauthenticated, authenticated, 1Password, and the no-op `none` provider) and for `push` fail-fast: two-way sync aborts before git when the provider is unauthenticated, and proceeds when authenticated.

## [0.10.0] - 2026-06-29

### Added
- **Storage provider picker** — `envbeam storage setup` now asks which S3-compatible provider you use (Cloudflare R2, Hetzner, Backblaze B2, AWS S3, or any other) and pre-fills the endpoint and region accordingly. AWS S3 no longer requires a custom endpoint.
- **Reuse existing Doppler storage settings** — if `ENVBEAM_S3_*` secrets already exist in the `envbeam-global` Doppler project, setup offers to reuse them instead of re-entering credentials.
- **Import storage during `envbeam init`** — when the Doppler secrets provider is selected and no global storage is configured yet, init offers to import existing storage settings from Doppler so projects auto-register without a separate setup step.

### Changed
- **`envbeam storage setup` no longer assumes AWS** — the AWS CLI (used purely as the S3 client for any provider) is now checked only after you choose to proceed, with Doppler verified first. The wizard makes clear envbeam works with any S3-compatible storage.

### Tests
- Added unit coverage for `readExistingDopplerStorage` (the Doppler reuse-detection logic shared by `storage setup` and `init`): full credentials, AWS-style missing endpoint/region defaults, missing required secrets, command failure, and unparseable output.

## [0.9.0] - 2026-06-29

### Added
- **Cross-machine project registry** — projects are now tracked in S3 for seamless sync across machines
- **`envbeam setup`** — one-time global S3 storage configuration for cross-machine sync
- **`envbeam list`** — list all registered projects across all machines
- **`envbeam delete <project>`** — delete a project from registry and remote storage (requires confirmation)
- **Bootstrap pull** — `envbeam pull <project-name>` clones, configures, and restores any registered project
- **Auto-registration** — `envbeam init` automatically registers projects when storage is configured
- **Unregistered project detection** — commands prompt to register local projects not yet in the registry

### Changed
- **Command renames** — `pause` renamed to `push`, `resume` renamed to `pull` (aliases preserved for backwards compatibility)
- **Push workflow** — `envbeam push` now updates the project registry after successful completion

## [0.8.2] - 2026-06-29

### Fixed
- **Claude commit message generation** — use stdin piping instead of command-line arguments to avoid shell escaping issues with multiline prompts on Windows

## [0.8.1] - 2026-06-28

### Added
- **Auto-install missing tools** — setup commands now prompt to install missing CLI tools (doppler, age, aws, git, docker, tar)
- **Platform-specific install commands** — provides correct install instructions for Windows (winget), macOS (brew), and Linux (apt/curl)
- **`ensureTools` helper** — reusable utility for checking and installing required tools

### Changed
- `envbeam storage setup` now checks for doppler and aws CLI before proceeding
- `envbeam session setup` now checks for doppler and age-keygen before proceeding

## [0.8.0] - 2026-06-28

### Added
- **Native Claude session sync (`claude-native`)** — built-in session sync to S3/storage without external CLI
- **Session scope options** — `project` (default, ~/.claude/projects/<path>/), `workspace` (.claude/ in repo), `global` (~/.claude/)
- **Session encryption** — uses same age/gpg encryption as database snapshots for secure transfer
- **Cross-machine path translation** — automatically translates workspace paths when restoring sessions from another machine
- **`remotePaths` config** — map machine names to workspace paths for multi-machine setups

### Changed
- Session provider default changed from `claude-sync` to `none` (opt-in)
- Session scope renamed from `sessions`/`full` to `project`/`workspace`/`global`
- `envbeam init` now prompts for `claude-native` as the recommended session sync option

## [0.7.0] - 2026-06-28

### Added
- **`envbeam storage setup`** — CLI command to configure S3-compatible storage (Hetzner, MinIO, AWS S3) and store credentials in Doppler
- **`envbeam storage status`** — show current storage configuration from environment variables or Doppler
- **S3-compatible endpoint support** — S3Target now supports custom endpoints via `ENVBEAM_S3_ENDPOINT` environment variable
- **Environment-based S3 credentials** — S3Target reads `ENVBEAM_S3_ACCESS_KEY`, `ENVBEAM_S3_SECRET_KEY`, `ENVBEAM_S3_BUCKET`, `ENVBEAM_S3_REGION` from environment

### Changed
- S3 sync target now supports Hetzner Object Storage, MinIO, and other S3-compatible services via custom endpoints

## [0.6.0] - 2026-06-28

### Added
- **Sync target verification in doctor** — `envbeam doctor` now verifies that the database snapshot sync target (S3, local-folder, syncthing) is accessible
- **S3 bucket connectivity check** — verifies credentials and bucket access via `aws s3api head-bucket`
- **Local folder write check** — verifies the snapshot directory exists and is writable

## [0.5.0] - 2026-06-28

### Added
- **Two-way secrets sync** — new `sync: two-way` config option enables pushing local .env changes back to Doppler on `envbeam pause`
- **Doppler push support** — `SecretsProvider.push()` method uploads local secrets to the provider
- **Doppler auto-setup** — `SecretsProvider.setup()` method auto-creates Doppler projects and imports existing .env files

### Changed
- Secrets sync mode is now configurable: `pull-only` (default, provider is source of truth) or `two-way`

## [0.4.1] - 2026-06-28

### Fixed
- CLI now reads version from package.json instead of hardcoded value
- CLI integration test now reads expected version from package.json dynamically

## [0.4.0] - 2026-06-28

### Added
- **Database detection from ORM configs** — detect database provider from Prisma schema, Django settings, Rails database.yml, .NET appsettings.json, Go go.mod, and Java application.properties/yml when no compose file is present
- **Secrets detection from .env files** — extract secret key names (never values) from existing `.env`, `.env.local`, `.env.development` files as fallback when no `.env.example` exists
- **Cross-language env var detection** — scan code for environment variable references in Python (`os.environ.get`), Java/Kotlin (`${VAR}`), .NET (`Environment.GetEnvironmentVariable`), Ruby (`ENV[]`), and Go (`os.Getenv`)

## [0.3.0] - 2026-06-28

### Added
- Initial MVP release
- Two main commands: `resume` and `pause` for environment sync
- Commands: `init`, `status`, `doctor`, `identity`, `config`
- Providers: git, doppler, onepassword, devcontainer, compose, postgres, mysql, claude-sync, remote-control
- Sync targets: local-folder, syncthing, s3 with optional age/gpg encryption
- Detection-first config with auto-detection of git, container, database, and secrets
- Global identities with OS keychain / file credential store
- 134 tests with ~85% coverage
