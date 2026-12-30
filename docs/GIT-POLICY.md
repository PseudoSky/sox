# GIT-POLICY.md — how sox-ecosystem uses git

> **Established 2026-09-29; adopted 2026-11-27.** This is the single git policy document for this
> repository, created under the `git-manager` contract
> ([`extensions/agents/git-manager/git-manager.md`](../extensions/agents/git-manager/git-manager.md))
> because no one committed document contained every required section — the rules lived split
> across [`AGENTS.md`](../AGENTS.md) and [`CONTRIBUTING.md`](../CONTRIBUTING.md).
>
> **Both of those files now point here.** Nothing in this file supersedes a rule in them; where a
> rule already lives there, this file cites it (`path §section`) rather than restating it.

Schema version: **1** (see [§6 Provenance](#6-provenance)).

The integration branch is **`main`**; the repository is trunk-based (one long-lived branch, short
feature branches merged into it). All line references below are to the revision of each source at
which this policy was written.

---

## 1. Branching & merge

- **Integration branch.** `main`. CI runs on every push and pull request targeting `main`
  ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml) `on: push/pull_request`).
- **How `main` is advanced.** Two mechanisms are sanctioned: (a) a **direct commit** from the single
  writer (`git-manager`) on `main` in the repository root — no branch, no worktree — for trunk-based
  segments; and (b) a **merge** of an integrated branch. Direct commits are the dominant mechanism in
  practice: measured 2026-09-30, `main` has 2200 commits of which 212 are merges, and the recent
  `S1 → S2 → S5` segment is a linear chain of single-parent commits on `main`. The merge-strategy
  bullet below governs only case (b).
- **Where a change forks from.** From the current tip of `main`, in a dedicated worktree (§4).
  Stacked work may fork from another feature branch; long-running branches merge `main` **into**
  themselves to stay current (`git log` shows `Merge branch 'main' into feat/…`) rather than
  integrating silently.
- **Branch naming.** Convention, **not a gate** — no hook or CI check enforces it:
  `<type>/<slug>` using the change type (`feat/`, `fix/`, `docs/`, `chore/`, `refactor/`, `test/`,
  `perf/`, `proof/`), or a ticket-scoped form `<ticket-id>/t<n>` (e.g. `bug017/t1`, `debt003/t2`).
  This is the pattern observed in refs; treat it as guidance, and do not assume a malformed branch
  name will be rejected — it will not be.
- **Merge strategy.** Integration preserves branch history — never a squash. The shape follows the
  branch's relationship to `main`: an **already-based, linear** branch (its tip descends from the
  current `main` tip) is integrated by **fast-forward**, keeping `main` linear; a branch that has
  **diverged** from `main` is integrated by a **merge commit** (`chore: merge <branch> (…)` or
  `Merge branch '<branch>' into <target>`). Evidence — main reflog, 2026-09-28: six `merge <branch>:
  Fast-forward` entries for linear branches (`fix/embed-iso-611a711e`, `fix/guard-20d01a62`,
  `fix/idle-release-writefree`, `fix/batch-clear-fixes`, `fix/memserver-wedge-fix`,
  `fix/shutdown-bound`) and `Merge made by the 'ort' strategy` only for branches that had diverged
  (`fix/hybrid-search-vector-eviction`, `feat/db-artifact-lifecycle`, `feat/dc-knowledge-layer`).
- **Rebase in flight.** Permitted **only** on a branch that is solely yours and **not yet
  pushed**. Rebasing a pushed or shared branch is refused (§5 hard refusals); bring `main` in by
  merge instead.

## 2. Push & review

- **`main` is shared and is pushed** to `origin` (`git@github.com:PseudoSky/sox.git`). It is advanced
  either by a direct commit from the single writer (§1) or by a merge of an integrated branch —
  never by force.
- **Author ≠ merger.** The implementer of a change does not approve it. `git-manager` *performs*
  merges; the approval decision must come from outside it — a reviewer, CI, or the human. A request
  to approve and merge the same change is refused on the approval half. (Separation-of-duties rule,
  [`git-manager.md`](../extensions/agents/git-manager/git-manager.md) §"Separation of duties".)
- **Required checks before a merge is performed.** These are the repo's own pre-merge gates:
  - `npx nx run-many -t build,lint,test,typecheck` green for every affected project — build does
    **not** imply typecheck ([`AGENTS.md`](../AGENTS.md) §"BUILD VIA NX TARGETS").
  - `node scripts/smoke-test.mjs` → `summary.failed === 0` for any change touching extension
    manifests, the install engine, service-lifecycle code, host-runtime, CLI `cmdServe`/`cmdService`,
    or any `libs/data/` package consumed by bundles ([`AGENTS.md`](../AGENTS.md) §"RUN SMOKE TEST").
  - Any branch that adds or changes a `workspace:*` edge has run `pnpm install` and committed the
    `pnpm-lock.yaml` diff ([`AGENTS.md`](../AGENTS.md) §"RELOCK BEFORE MERGE", line 199).
  - CI (build, lint, typecheck, test, tier-1/tier-2 guards, strict manifest validation, registry
    checksum verification) passes for the same revision.
- **Force-push scope.** Force-push is **prohibited on `main`** and on any branch that is not solely
  yours. `--force-with-lease` (never a bare `--force`) is permitted only on a branch solely your
  own. There is no exception for "just this once".
- **Merge queue.** None. There is no repository merge queue; merges **serialize through the
  single-writer rule** — all git operations for this project route through `git-manager`, so two
  merges cannot interleave.

## 3. Commit convention

- **Format.** Conventional Commits, configured in [`commitlint.config.js`](../commitlint.config.js):
  it extends `@commitlint/config-conventional` and adds a project `scope-enum`. Scope is
  **advisory (severity `warn`)**, not blocking; the header comment in that file defines the three
  scope kinds (package name, cross-cutting concern, agent name).
- **Enforcement surface — and its gap.** The rule is enforced by
  [`.husky/commit-msg`](../.husky/commit-msg) (`npx --no -- commitlint --edit "$1"`). Hooks are
  **untracked by git**; install them once per clone/worktree with `node tools/install-git-hooks.mjs`
  ([`AGENTS.md`](../AGENTS.md) line 125, [`tools/install-git-hooks.mjs`](../tools/install-git-hooks.mjs)).
  **CI does not run commitlint** (verified 2026-09-29) — the local hook is the only gate, so an
  un-installed hook silently disables the check. This is a known gap, recorded here rather than
  papered over.
- **Commit by pathspec, never by staging.** `git add -A`, `git add .`, `git add --all`, and a bare
  `git commit` after `git add` are **forbidden** — the index is shared across concurrent agents and
  a bare commit sweeps in their staged work. Commit only explicit paths
  ([`AGENTS.md`](../AGENTS.md) §"COMMIT BY PATHSPEC", line 94; [`CONTRIBUTING.md`](../CONTRIBUTING.md)
  §1.6, line 138).
- **Contended hot files.** When two agents edit different sections of one file, `git commit <path>`
  cannot separate them — use `node tools/commit-mine.mjs` (dry-run first)
  ([`AGENTS.md`](../AGENTS.md) line 102).
- **No `git stash`.** Never `git stash` / `pop` / `drop` / `clear` — commit to a branch instead
  ([`AGENTS.md`](../AGENTS.md) line 154).
- **No pathspec-less `--amend`.** `git commit --amend` commits the **shared index**; name the files
  (`git commit --amend path …`) or use `node tools/commit-mine.mjs --amend-message`
  ([`AGENTS.md`](../AGENTS.md) §"--amend is not a message-only operation", BL-457).
- **Never committed.** `.nx/`, `.DS_Store`, `dist/`, `*.js`/`*.d.ts` inside `src/`, and any secret,
  token, or API key ([`CONTRIBUTING.md`](../CONTRIBUTING.md) §1.6, line 158).
- **Orphaned index entries.** A stopped agent leaves staged entries that outlive it; clear only
  byte-identical ones with `node tools/unstage-orphans.mjs` ([`AGENTS.md`](../AGENTS.md) line 146).
- **Registry.** `registry/index.json` is a release artifact; a source-only change must leave it
  unchanged (`git diff --exit-code registry/index.json`) ([`AGENTS.md`](../AGENTS.md) §"registry is
  release-only").

## 4. Worktree layout

- **Root.** `<project>/.worktrees/` — the house rule is that a branch gets its own worktree under
  that directory, and it is gitignored (`.gitignore` lines 67–68). Host-managed agent worktrees
  under `.claude/worktrees/` also exist; they are created by the agent host and are **not** covered
  by this layout.
- **One worktree per branch.** Never check out a different branch in the repository root — create a
  worktree instead:

  ```
  git worktree add <project>/.worktrees/<name> -b <branch>
  ```

- **Provisioning after creation.**
  - `node tools/install-git-hooks.mjs` — hooks live in the **common** gitdir and are shared by
    every worktree, so this is once per clone; re-run it after editing any `.husky/*` file.
  - `pnpm install` when the branch adds or changes a `workspace:*` edge or the lockfile
    ([`AGENTS.md`](../AGENTS.md) line 199).
- **Reap TTL — 7 days.** A worktree is *eligible for reaping* when its branch is merged into `main`,
  its tree is clean, **and** its branch tip commit is older than 7 days. Checkable as the branch tip's
  committer time (`git log -1 --format=%ct <branch>`) versus `date +%s`. **The TTL only makes a
  worktree a candidate for review** — it never authorises removal; §5 gates every removal. Reap one
  at a time, never in a batch.

## 5. Cleanup

### Safe to remove — all three, never any one

```
1. `git status --porcelain` in the worktree is EMPTY
   (untracked files count as NOT clean)
2. the worktree is NOT `locked` in `git worktree list --porcelain`
3. its branch is merged to the integration branch
   (`git merge-base --is-ancestor <head> main` exits 0)
   OR the worktree is explicitly recorded as returned-with-a-named-blocker
```

If all three hold → `git worktree remove`, and **never `--force` on a tree you did not author**.
If any fails → **leave it and report why**. Prefer reap-and-report over silent auto-reap. Before
abandoning any worktree, require its work to be **committed and pushed** — recovery must not depend
on a local, expiring reflog.

### Recovery runbook — and its limit

| Situation | Command |
|-----------|---------|
| Worktree moved | `git worktree repair <path>` |
| Worktree dir deleted, branch intact | `git worktree prune` |
| Lost commits | `git reflog`, then `git fsck --unreachable` |

**The limit.** The reflog is **local and time-bounded** — GC expires it. Git history is durable;
the reflog is best-effort. Never promise a recovery the reflog cannot back, and never substitute a
degraded recovery for one you could not perform without saying so.

### Hard refusals

Refuse, name the rule, and stop:

- `git reset --hard`, `git clean -fd`, or a whole-tree `git restore` — ever.
- `--force` on a worktree containing work you did not author.
- Removing a worktree or deleting a branch whose head is neither merged nor recorded returned.
- Force-pushing `main` or any branch not solely yours (see §2).
- `git stash` in any form (§3).
- Acting on a policy that cannot be read — fail closed, then correct-and-sync.

## 6. Provenance

Schema version **1**. Each edit appends one dated entry; entries are never rewritten.

- **2026-09-29 — created** (`git-manager`, run `dispatch-2026-09-29-8f99`, on explicit owner
  authority granted 2026-09-29). *Reason:* no single committed document contained all six required
  sections — the single-file content-equivalence test failed, with git rules split across
  [`AGENTS.md`](../AGENTS.md) and [`CONTRIBUTING.md`](../CONTRIBUTING.md). Those two documents are
  cited, not duplicated, and remain operative until amended to point here. In the same run
  [`commitlint.config.js`](../commitlint.config.js) `scope-enum` was corrected: `git-manager`,
  `architect`, `dispatcher`, and `doc-steward` added (evidence: agent-name scopes actually used in
  `git log` subjects that were warning under the enum).
- **2026-09-30 — corrected integration mechanism** (`git-manager`, on owner authority for the
  durable-metrics S3 commit). *Reason:* §1/§2 claimed `main` "may only be advanced by a merge of an
  integrated branch", which is false of the repo and omitted the dominant convention. Evidence:
  `main` carries a linear chain of single-parent direct commits (`fc23e143` S1 → `9a9b0c6e` S2 →
  `4435b5a5` S5), and 212 of its 2200 commits are merges — both mechanisms are used. Added the
  "How `main` is advanced" bullet to §1 and restated §2's advance rule to name both; the
  merge-strategy bullet now explicitly governs only the merge case. No other rule changed.
- **Operation log.** This repository has **no dedicated operation-log file**; the tool contract
  requires one entry per git operation (timestamp, operation, target, outcome, policy revision).
  Until a location is chosen by the owner, the record for a `git-manager` operation lives in this
  section and in the operation's own report. (`extensions/agents/git-manager/README.md` specifies
  the entry's *contents* but not a path.)
- **2026-09-30 — added §7 Break-glass; recorded the q2 worktree bypass** (`git-manager`, run
  `dispatch-2026-09-30-q2-teardown`, on the operator authorisation quoted in §7). *Reason:* the
  policy carried **no break-glass section** although the tool contract requires a recorded bypass;
  and two worktrees (`q2-fts-leak-081`, `q2-fts-leak-071`) had to be removed while **dirty**, a §5
  deviation that must be recorded, never silent. In the same operation both branches
  (`q2/fts-leak-081`, `q2/fts-leak-071`) were deleted with `git branch -d` — each tip was
  `4e975fa4`, an ancestor of `main`, with zero unique commits, so the safe `-d` (never `-D`)
  applied. §7 is a new section, not a rewrite; no other rule changed.
- **2026-10-01 — fast-forward integration; recorded the FF-for-already-based rule** (`git-manager`,
  run `dispatch-2026-10-01-fts-preflight-land`). *Reason:* §1's merge-strategy bullet claimed
  "Integration is a merge commit … not fast-forward-only", which omits how the repo actually
  integrates an **already-based, linear** branch. Evidence is the main reflog (2026-09-28): six
  `merge <branch>: Fast-forward` entries for linear branches and `Merge made by the 'ort' strategy`
  only for diverged ones — no FF-able branch received a merge bubble. §1's merge-strategy bullet was
  restated to name both shapes; no other rule changed. In the same operation `spike/fts-preflight`
  (tip `671e136e`, three docs-only commits under `docs/plan/turso-fts-migration/`) was
  fast-forwarded into `main` (`cf341864..671e136e`), and its worktree `.worktrees/spike-fts-preflight`
  was removed under the §5 predicate (clean, unlocked, branch merged) with `git branch -d`. No
  `--force`, `-D`, or break-glass bypass was used.
- **2026-10-01 — recorded the `bl466-wire-guards` break-glass discard** (`git-manager`, run
  `dispatch-2026-10-01-worktree-disposition`, on the operator authorisation quoted in §7).
  *Reason:* the worktree `.worktrees/bl466-wire-guards` was **dirty** (29 modified `*/package.json`),
  so it was not removable under §5's empty-`status` predicate; the operator authorised discarding
  exactly those uncommitted package-metadata edits. The bypass was `git worktree remove --force` on
  that one path; its branch was deleted with `git branch -d` (tip `88a9cee3` is an ancestor of
  `main`, zero unique commits). Independent verification before the discard: 28 of the 29 files are
  value-identical to `main` on `keywords`/`repository`/`homepage`, and the one delta —
  `libs/host-registry/package.json` — is regressive (omits `agent-mcp`, `opencode`; no extras), so
  committing it would have undone metadata already on `main`. §7 gained one entry; no other rule
  changed.
- **2026-10-02 — merged `fix/rollback-image-preopen-and-format` and reaped its worktree**
  (`git-manager`, branch `fix/rollback-image-preopen-and-format`). *Reason:* §6's operation-log
  convention requires one entry per git operation; no policy rule changed. The branch tip `f13c8912`
  (based on `67f929f9`, itself already on `main`) was not fast-forwardable, so §1's diverged-branch
  rule applied: `git merge --no-ff` into `main` produced merge commit `e330a1f9` (parents
  `498a11ee` + `f13c8912`), carrying four files —
  `libs/data/store/store-adapter/src/store-rebuild.ts`,
  `libs/data/store/store-adapter/src/__tests__/store-rebuild-rollback-image.bl-00296157.spec.ts`,
  and the two memory-cli files `…/members/memory-cli/src/index.ts` +
  `…/members/memory-cli/src/fts-rebuild-cli.bl-c5249cdd.spec.ts`. §2's libs/data-consumed-by-bundles
  gate was supplemented before merging: `npx nx run-many -t build` (exit 0) then
  `node scripts/smoke-test.mjs` (exit 0 — **25 passed, 0 failed, 0 skipped**); the branch's own gates
  were `store-adapter` 809/809, `memory-cli` 36/36, lint + typecheck green. The worktree
  `.worktrees/rollback-image-followup` was removed under §5's three-part predicate (empty
  `git status --porcelain`, unlocked, tip merged), with the safe `git branch -d` (never `-D`); no
  `--force` and no §7 break-glass were used. Policy revision read from `main` @ `498a11ee`
  (sha256 `9df92c00…`).
- **2026-10-02 — merged `fix/deep-verify-fake-sleep-orphan` and reaped its worktree**
  (`git-manager`, branch `fix/deep-verify-fake-sleep-orphan`). *Reason:* §6's operation-log
  convention requires one entry per git operation; no policy rule changed. The branch tip `619e8a49`
  was based directly on the then-current `main` tip `bd669a0b` and was therefore **fast-forwardable**
  (`git merge-base --is-ancestor main fix/deep-verify-fake-sleep-orphan` exited 0) — §1's
  already-based-linear rule would have integrated it by fast-forward. The operator explicitly
  directed `git merge --no-ff` instead; that instruction was followed, producing merge commit
  `fa93b5e4` (parents `bd669a0b` + `619e8a49`). This is a recorded deviation for this one operation,
  not an amendment: §1's merge-strategy rule stands unchanged and the next FF-able branch fast-forwards.
  The merge carried four files: `libs/data/store/store-adapter/src/__tests__/deep-verify-offthread.bl-fc5ab895.test.ts`,
  `libs/data/store/store-adapter/src/__tests__/fixtures/deep-verify-fake-sleep.mjs` (deleted),
  `libs/data/store/store-adapter/src/__tests__/fixtures/deep-verify-fake-sleep.ts` (added), and
  `extensions/bundles/sox-memory-bundle/members/memory-cli/src/fts-rebuild-cli.bl-c5249cdd.spec.ts`.
  §2's libs/data-consumed-by-bundles gate was supplemented before merging: `npx nx run-many -t build`
  (exit 0) then `node scripts/smoke-test.mjs` (exit 0 — **25 passed, 0 failed, 0 skipped**); the
  branch's own gates were `store-adapter` 811/811, `memory-cli` 36/36, lint + typecheck green. The
  worktree `.worktrees/deep-verify-fake-sleep-orphan` was removed under §5's three-part predicate
  (empty `git status --porcelain`, unlocked, tip `619e8a49` merged), with the safe `git branch -d`
  (never `-D`); no `--force` and no §7 break-glass were used. Policy revision read from `main` @
  `bd669a0b`.
- **2026-10-06 — added §8 Release** (`git-manager`, run `dispatch-2026-10-04-b7d4`, committing
  `docs/spec/graph-store-batched-edge-read.md`). *Reason:* the policy carried **no Release section**,
  although the tool contract requires one (versioning & tag scheme; changelog / release-note
  generation; rollback; deploy triggers; monorepo release coordination) — the single-file
  content-equivalence test therefore failed on a missing required section. §8 cites
  [`PUBLISHING.md`](../PUBLISHING.md), [`AGENTS.md`](../AGENTS.md),
  [`.github/workflows/release.yml`](../.github/workflows/release.yml), [`CHANGELOG.md`](../CHANGELOG.md)
  and [`package.json`](../package.json) rather than restating them. It is appended as §8 after §7 so
  that no existing section number changes and every `§`-reference inside earlier entries stays
  accurate; no other rule changed. Policy revision read from `main` @ `b06e0d7e`.
- **2026-10-06 — fast-forwarded `feat/getedges-batched-b7d4` and reaped its worktree**
  (`git-manager`, run `dispatch-2026-10-04-b7d4`, backlog `89cc3a30`). *Reason:* §6's operation-log
  convention requires one entry per git operation; no policy rule changed. The branch tip
  `60892e9a` (one commit, four paths: `libs/data/graph/graph-store/src/index.ts`, its `README.md`,
  `src/batched-edge-read.perf.spec.ts`, `.changeset/getedges-batched-srcs-dsts-rels.md`) was based
  on the then-current `main` tip `fc67c02e`, so §1's already-based-linear rule applied:
  `git merge --ff-only` moved `main` `fc67c02e..60892e9a`. The feature commit passed the
  repo's commit hooks (lint green). The worktree `.worktrees/getedges-batched-b7d4` was removed
  under §5's three-part predicate (empty `git status --porcelain`, unlocked, tip merged) with the
  safe `git branch -d`; no `--force`, `-D`, or §7 break-glass was used. Not pushed (awaiting
  separate approval), so §5's "committed and pushed" recovery preference is unmet for this
  branch's content until `main` is pushed; the commit is durable on `main`. Policy revision read
  from `main` @ `fc67c02e`.
- **2026-10-06 — created worktree `.worktrees/getedges-review-b7d4`, committed `67348657`,
  fast-forwarded `main`, and reaped the worktree** (`git-manager`, run `dispatch-2026-10-04-b7d4`,
  backlog `f8e4e689`, successor of `89cc3a30`). *Reason:* §6's operation-log convention requires one
  entry per git operation; no policy rule changed. (1) Worktree created from `main` @ `5b0cfcae` on
  branch `fix/getedges-review-b7d4` under §4's layout; `pnpm install` exit 0. (2) One commit
  `67348657` ("fix(graph-store): bound batched getEdges bind budget, linear srcs×dsts, validate
  ids — 89cc3a30") on exactly four paths (`.changeset/getedges-batched-srcs-dsts-rels.md`,
  `libs/data/graph/graph-store/README.md`, `src/batched-edge-read.perf.spec.ts`, `src/index.ts`),
  committed with an explicit pathspec; hooks ran (no `--no-verify`). The first attempt was rejected by
  commitlint `header-max-length` (102 > 100), so the header's trailing " review" was dropped (body
  unchanged); no commit was made by the rejected attempt. (3) `main` `5b0cfcae..67348657` by
  `git merge --ff-only` (§1 already-based-linear; `main` unmoved since the fork, so no rebase and no
  re-test was required). (4) The worktree was removed under §5's three-part predicate (empty
  `git status --porcelain`, unlocked, tip merged) with the safe `git branch -d`; no `--force`, `-D`,
  or §7 break-glass. Not pushed (awaiting separate approval). Policy revision read from `main` @
  `5b0cfcae`.

- **2026-10-06 — committed `4133fba2` on `main` by pathspec** (`git-manager`, requested by the
  dispatcher). *Reason:* §6's operation-log convention; no policy rule changed. One commit on 16
  explicit paths (dispatcher 1.14.0 and the dispatch-contract/direct/status skills, `AGENTS.md`,
  `tools/guards-manifest.mjs`, and the new untracked test, added with `git add -N` on that path only);
  hooks ran (no `--no-verify`). Two attempts were rejected by commitlint (`header-max-length` 113 >
  100, then `body-max-line-length`), so the header's trailing ", single dispatch record" moved to the
  body; no commit resulted from the rejected attempts. Not pushed. Policy revision read from `main`
  @ `b53ef491`.

## 7. Break-glass

A break-glass bypass is permitted **only** for a genuine emergency, **only** with explicit
operator authorisation, and **only** ever with a record. The procedure:

1. State the emergency.
2. Name the operator who authorised it.
3. Perform the **minimum** bypass operation — never wider than the authorised scope.
4. Record it below in a dated entry: the emergency, the operator, the exact scope, and the
   justification — including why nothing of value is lost.

An **unrecorded** bypass is the failure, not the bypass. A bypass is never a precedent: the
next operation re-applies §5 in full.

### 2026-09-30 — discard of two measurement-only worktrees (`q2-fts-leak-081`, `q2-fts-leak-071`)

- **Operator authorisation.** The operator (dispatcher) directed this teardown and authorised
  *"discarding the uncommitted contents of these two named paths, and only these two"* —
  `.worktrees/q2-fts-leak-081` and `.worktrees/q2-fts-leak-071`.
- **Emergency / justified deviation.** §5's safe-to-remove predicate requires an **empty**
  `git status --porcelain`; both worktrees were dirty, so neither was removable under §5. The
  bypass was `git worktree remove --force` on **exactly** those two paths.
- **Why nothing of value was lost.** The uncommitted content was measurement-only and its result
  was already recorded — a temporary `console.log` instrumentation (+4 lines) in
  `libs/data/store/store-adapter/src/__tests__/fts-optimize-leak-gate.bl-c5249cdd.spec.ts`, a
  `@tursodatabase/database` `^0.7.1`→`0.8.1` bump in `store-adapter/package.json`, and the
  resulting `pnpm-lock.yaml` churn. The measurement concluded (verdict: `page_count` flat on
  0.8.1 — 264 vs 266 — with a 0.7.1 control that still reproduces the leak) and is recorded.
- **Scope honoured.** No other worktree, branch, or file was touched; every byte of
  `.worktrees/s1-reclaim-engine` (in-flight work) was left intact.

### 2026-10-01 — discard of `bl466-wire-guards` (regressive package metadata)

- **Operator authorisation.** The operator (dispatcher) directed this teardown and authorised
  discarding the uncommitted contents of `.worktrees/bl466-wire-guards`, having verified read-only
  that the worktree is discard-safe.
- **Emergency / justified deviation.** §5's safe-to-remove predicate requires an **empty**
  `git status --porcelain`; the worktree carried 29 modified `*/package.json` files, so it was not
  removable under §5. The bypass was `git worktree remove --force` on **exactly** that one path.
- **Why nothing of value was lost.** The worktree tip `88a9cee3` is an ancestor of `main` with zero
  unique commits — every committed change it holds is already in `main`. Its only uncommitted work
  was a bulk edit of `keywords`/`repository`/`homepage` across 29 `package.json` files; independent
  value comparison against `main` found 28 value-identical and 1 regressive
  (`libs/host-registry/package.json` omits `agent-mcp`, `opencode` relative to `main`, with no
  extras), so committing it would have **regressed** metadata already on `main`. The branch was
  deleted with the safe `git branch -d` (never `-D`), which succeeded because the tip is merged.
- **Scope honoured.** No other worktree, branch, or file was touched.

## 8. Release

- **Versioning & tags.** SemVer, driven by **Changesets** (`@changesets/cli`); a `version` field is
  never hand-bumped and `npm publish`/`pnpm publish` is never run by hand
  ([`AGENTS.md`](../AGENTS.md) §"RELEASING A PACKAGE TO NPM GOES THROUGH CHANGESETS", line 270).
  `changeset publish` creates one git tag per published package, `<pkg>@<version>`
  (`git tag --sort=-creatordate`). A purely additive public-API change may ship as a **patch**
  (owner-accepted exception, [`PUBLISHING.md`](../PUBLISHING.md) §"Patch-for-additive-API exception").
- **Changelog / release notes.** `changeset version` consumes `.changeset/*.md` and writes each
  package's `CHANGELOG.md` entry ([`PUBLISHING.md`](../PUBLISHING.md) line 255); repo-level notes are
  wave-scoped — one release train per wave
  ([`CHANGELOG.md`](../CHANGELOG.md) §"BL-444: one release train").
- **Deploy trigger.** [`.github/workflows/release.yml`](../.github/workflows/release.yml) runs **on
  push to `main`**: with pending changesets, `@changesets/action` opens/updates a `Version Packages`
  PR; merging that PR publishes via `pnpm release:prepared` (clean-tree gate → portable registry →
  build → `changeset publish`; a local run approves each publish by passkey,
  [`PUBLISHING.md`](../PUBLISHING.md) §"Passkey approval") and commits the regenerated `registry/index.json` back to `main`
  ([`.github/workflows/release.yml`](../.github/workflows/release.yml) lines 1–16, 95–103).
- **Rollback.** A published npm version can never be replaced and is not rolled back in place
  ([`PUBLISHING.md`](../PUBLISHING.md) §"Publish to PUBLIC npm (irreversible…)"). A bad release is
  superseded by a new version; its registry row is corrected by re-pinning, never by re-publishing
  the same version or force-pushing a tag.
- **Monorepo coordination.** One release train per wave; `pnpm release:prepared` is the only
  sanctioned publish entrypoint — `pnpm release` is deliberately disabled because it once published a
  stale bundled registry (PROD-BREAK-SOXCLI-121) ([`package.json`](../package.json)
  `scripts.release`). A source-only change must leave `registry/index.json` unchanged
  ([`AGENTS.md`](../AGENTS.md) §"registry is release-only").

- **2026-10-06 — created worktree `.worktrees/getedges-review2-b7d4`, committed `05751d98`,
  fast-forwarded `main`, and reaped the worktree** (`git-manager`, run `dispatch-2026-10-04-b7d4`,
  backlog `cbf985e1`, successor of `89cc3a30`). *Reason:* §6's operation-log convention; no policy
  rule changed. (1) Worktree created from `b53ef491` on branch `fix/getedges-review2-b7d4` under
  §4's layout; `pnpm install` exit 0. (2) One commit (originally `131f3bd0`) "test(graph-store):
  cover JS-filter path + avail<2 guard; document plural-only id validation" on exactly two paths
  (`libs/data/graph/graph-store/README.md`,
  `libs/data/graph/graph-store/src/batched-edge-read.perf.spec.ts`), committed with an explicit
  pathspec; hooks ran (no `--no-verify`). The first attempt was rejected by commitlint
  `body-max-line-length` (body line > 100), so the body was re-wrapped with its words unchanged; no
  commit resulted from the rejected attempt. (3) `main` had moved `b53ef491..de4a8fe4` (dispatcher
  1.14.0), so the branch was rebased onto `main` (`131f3bd0` -> `05751d98`) and the graph-store suite
  re-run (`npx vitest run --config libs/data/graph/graph-store/vitest.config.ts`: exit 0, 254 passed,
  1 skipped); `main` `de4a8fe4..05751d98` by `git merge --ff-only`. (4) The worktree was removed
  under §5's three-part predicate (empty `git status --porcelain`, unlocked, tip an ancestor of
  `main`) with the safe `git branch -d`; no `--force`, `-D`, or §7 break-glass. Not pushed. Policy
  revision read from `main` @ `de4a8fe4`.

- **2026-12-30 — described local publish approval.** *Reason:* the publish step of
  `pnpm release:prepared` now runs `tools/release-publish.mjs`. §8 "Deploy trigger" says that a local
  run approves each publish by passkey ([`PUBLISHING.md`](../PUBLISHING.md) §"Passkey approval").
  No rule changed.
